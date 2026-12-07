// Owned by T29 (09 section 6.2). `production_mark {repo_id, deployment_id}`: a successful production deployment of the
// repo's configured provider marks every landed commit it released (`repo_commits.in_production_at`, PRD-009, PRD-010)
// and records how many commits and AI lines that was on the `deployments` row (migration 2901; T30 copies it into
// `fact_deployment`). T25 enqueues the job for every successful GitHub production status and T38 for its providers
// without looking at the provider: the gate for "only the configured provider marks production" is here (PRD-002).
import {
  AppError,
  db,
  jobs,
  settings,
  toSafeInt,
  type JobOutcome,
  type JsonValue,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import { GitError } from "@gitai/gitops";
import { ensureFresh } from "../mirrors.js";
import type { JobCtx, JobHandler } from "./types.js";

const DEFAULT_PROVIDER = "github_deployments";
const MAX_ATTEMPTS = 5;
const LANDED_SCAN_RETRIES = 6;
/** Recounting AI lines waits for late facts at most until this attempt, then writes the best count and finishes. */
const FACTS_RETRIES = 6;
/** A commit that landed this recently and has no attribution_fact job yet may still get one (the landed scan queues it). */
const FRESH_LANDING_MS = 30 * 60_000;
const MIRROR_MAX_AGE_MS = 600_000;
/** Commit classes that get fact rows once `attribution_fact` ran (merge, pending and automation commits get none). */
const FACT_CLASSES = ["tracked", "bot", "untracked"];

/**
 * Chunk sizes, exported so tests can use small ones. `update`: a first deployment of an old repo can release 100 000
 * commits, so UPDATE in chunks. `facts`: ClickHouse query parameters travel in the URL (16 KB header limit), 100 shas of
 * 40 characters stay far below it. `page`: commits read per page when recounting.
 */
export const limits = { update: 5_000, facts: 100, page: 1_000 };

/** Thrown when the job's signal aborts between chunks; becomes `retry` (a marking transaction rolls back whole). */
class Interrupted extends Error {}

function checkSignal(ctx: JobCtx): void {
  if (ctx.signal.aborted) {
    throw new Interrupted("production_mark interrupted");
  }
}

/** Case-insensitive match of a deployment environment against the `production_environments` setting. */
export function isProductionEnvironment(
  environment: string,
  production_environments: readonly string[],
): boolean {
  const wanted = environment.toLowerCase();
  return production_environments.some((e) => e.toLowerCase() === wanted);
}

/**
 * The provider that marks production for a repo: the repo's own `repo_production_config` row, else the org default
 * row, else `github_deployments`. The caller passes a transaction of `db.withOrg` for the org: outside it row-level
 * security returns no rows and the answer would always be the default (09 section 10 G34 item 11).
 */
export async function effectiveProvider(
  tx: Tx,
  org: Uuid,
  repo_id: Uuid,
): Promise<{ provider: string; params: JsonValue }> {
  const result = await sql<{ provider: string; params: JsonValue }>`
    SELECT provider, params FROM repo_production_config
    WHERE org_id = ${org} AND (repo_id = ${repo_id} OR repo_id IS NULL)
    ORDER BY repo_id NULLS LAST LIMIT 1`.execute(tx);
  return result.rows[0] ?? { provider: DEFAULT_PROVIDER, params: {} };
}

interface Gated {
  succeeded_at: Date;
  environment: string;
  sha: string;
  prev_sha: string | null;
  provider: string;
}

/** What the gate decides: a deployment to mark from, or the outcome to return. */
type Gate = { kind: "go"; deployment: Gated } | { kind: "stop"; outcome: JobOutcome };

async function gate(ctx: JobCtx, org: Uuid, repo_id: Uuid, deployment_id: Uuid): Promise<Gate> {
  const stop = (outcome: JobOutcome): Gate => ({ kind: "stop", outcome });
  return db.withOrg(ctx.stores, org, async (tx) => {
    const d = await tx
      .selectFrom("deployments")
      .select(["provider", "sha", "environment", "is_production", "succeeded_at"])
      .where("id", "=", deployment_id)
      .where("repo_id", "=", repo_id)
      .executeTakeFirst();
    if (d === undefined) {
      return stop(
        ctx.attempt >= MAX_ATTEMPTS
          ? { kind: "fail", reason: "deployment not found" }
          : { kind: "retry", after_ms: 30_000, reason: "deployment not found" },
      );
    }
    const active = await effectiveProvider(tx, org, repo_id);
    if (d.provider !== active.provider) {
      ctx.log.info(
        { deployment_id, provider: d.provider, active: active.provider },
        "provider not active for repo",
      );
      return stop({ kind: "done" });
    }
    let is_production = d.is_production;
    if (d.provider === DEFAULT_PROVIDER) {
      const environments = await settings.value(tx, org, "production_environments", z.array(z.string()));
      const recomputed = isProductionEnvironment(d.environment, environments);
      if (recomputed !== is_production) {
        await tx
          .updateTable("deployments")
          .set({ is_production: recomputed })
          .where("id", "=", deployment_id)
          .execute();
        is_production = recomputed;
      }
    }
    if (!is_production) {
      return stop({ kind: "done" });
    }
    let succeeded_at = d.succeeded_at;
    if (succeeded_at === null) {
      const status = await tx
        .selectFrom("deployment_statuses")
        .select("created_at")
        .where("deployment_id", "=", deployment_id)
        .where("state", "=", "success")
        .orderBy("created_at", "desc")
        .limit(1)
        .executeTakeFirst();
      if (status === undefined) {
        return stop({ kind: "done" });
      }
      succeeded_at = status.created_at;
      await tx.updateTable("deployments").set({ succeeded_at }).where("id", "=", deployment_id).execute();
    }
    // an earlier production deployment still waiting for its own run would be counted into this one: wait for it
    const earlier = await sql<{ id: Uuid }>`
      SELECT e.id FROM deployments e
      WHERE e.org_id = ${org} AND e.repo_id = ${repo_id} AND e.environment = ${d.environment}
        AND e.provider = ${d.provider} AND e.is_production AND e.succeeded_at IS NOT NULL
        AND (e.succeeded_at, e.id) < (${succeeded_at}::timestamptz, ${deployment_id}::uuid)
        AND e.commits_released IS NULL
        AND EXISTS (SELECT 1 FROM jobs j WHERE j.org_id = ${org} AND j.kind = 'production_mark'
                    AND j.dedupe_key = 'prod:' || e.id::text AND j.status IN ('queued','running','parked'))
        AND EXISTS (SELECT 1 FROM repo_commits rc WHERE rc.org_id = ${org} AND rc.repo_id = ${repo_id}
                    AND rc.commit_sha = e.sha)
      LIMIT 1`.execute(tx);
    if (earlier.rows.length > 0 && ctx.attempt < MAX_ATTEMPTS) {
      return stop({
        kind: "retry",
        after_ms: 120_000,
        reason: "an earlier production deployment is not processed yet",
      });
    }
    const previous = await tx
      .selectFrom("deployments")
      .select("sha")
      .where("org_id", "=", org)
      .where("repo_id", "=", repo_id)
      .where("environment", "=", d.environment)
      .where("is_production", "=", true)
      .where((eb) =>
        eb.or([
          eb("succeeded_at", "<", succeeded_at),
          eb.and([eb("succeeded_at", "=", succeeded_at), eb("id", "<", deployment_id)]),
        ]),
      )
      .orderBy("succeeded_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return {
      kind: "go",
      deployment: {
        succeeded_at,
        environment: d.environment,
        sha: d.sha,
        prev_sha: previous?.sha ?? null,
        provider: d.provider,
      },
    };
  });
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Marks the released commits in one transaction (no ClickHouse call inside) and adds the number of newly marked
 * commits to the deployment in the same one, so a crash or abort never leaves commits marked without their count.
 */
async function mark(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  deployment_id: Uuid,
  released: readonly string[],
  at: Date,
): Promise<{ newly: number; missing: number }> {
  return db.withOrg(ctx.stores, org, async (tx) => {
    let newly = 0;
    let known = 0;
    for (const part of chunks(released, limits.update)) {
      checkSignal(ctx);
      const marked = await sql<{ commit_sha: string }>`
        UPDATE repo_commits SET in_production_at = ${at}, in_production_deployment_id = ${deployment_id}
        WHERE org_id = ${org} AND repo_id = ${repo_id} AND commit_sha = ANY(${part}::text[])
          AND landed AND in_production_at IS NULL
        RETURNING commit_sha`.execute(tx);
      newly += marked.rows.length;
      const present = await sql<{ n: string }>`
        SELECT count(*) AS n FROM repo_commits
        WHERE org_id = ${org} AND repo_id = ${repo_id} AND commit_sha = ANY(${part}::text[])`.execute(tx);
      known += toSafeInt(present.rows[0]?.n ?? "0");
    }
    await sql`
      UPDATE deployments SET commits_released = COALESCE(commits_released, 0) + ${newly}
      WHERE id = ${deployment_id} AND (${newly} > 0 OR commits_released IS NULL)`.execute(tx);
    return { newly, missing: released.length - known };
  });
}

/** Per-commit AI lines of `shas` that have fact rows; the sum is a UInt64 string (09 section 5.0). */
async function factLines(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  shas: readonly string[],
): Promise<Map<string, number>> {
  const lines = new Map<string, number>();
  for (const part of chunks(shas, limits.facts)) {
    checkSignal(ctx);
    const result = await ctx.stores.ch.query({
      query: `SELECT commit_sha, toString(sumIf(lines, origin_kind = 'ai')) AS lines FROM fact_landed_attribution FINAL
        WHERE org_id = {org:UUID} AND repo_id = {repo:UUID} AND commit_sha IN {shas:Array(String)}
        GROUP BY commit_sha`,
      query_params: { org, repo: repo_id, shas: part },
      format: "JSONEachRow",
    });
    for (const row of z
      .array(z.object({ commit_sha: z.string(), lines: z.string() }))
      .parse(await result.json())) {
      lines.set(row.commit_sha, toSafeInt(row.lines));
    }
  }
  return lines;
}

/**
 * Recomputes `ai_lines_released` from scratch over the commits this deployment marked (`in_production_deployment_id`),
 * outside any transaction, and sets it with `=`: a re-run or a late recount is idempotent, and with `commits_released`
 * (also counted per marking) the two cover the same commits. A marked commit that was un-landed later still counts for
 * `commits_released`; its AI lines are whatever fact rows it still has (un-landing deletes them), and it is never waited
 * for. Returns how many commits are still expected to get a fact row: a tracked, bot or untracked landed commit with
 * none, and either an `attribution_fact` job for it is queued, running or parked, or no such job exists and it landed
 * less than 30 minutes ago. Zero-added-line, merge, pending and automation commits get no fact row and never wait.
 */
async function recount(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  deployment_id: Uuid,
): Promise<{ ai_lines: number; waiting: number }> {
  const fresh_since = new Date(ctx.stores.clock.now().getTime() - FRESH_LANDING_MS);
  let ai_lines = 0;
  let waiting = 0;
  let after = "";
  for (;;) {
    checkSignal(ctx);
    const page = await db.withOrg(ctx.stores, org, async (tx) => {
      const r = await sql<{ commit_sha: string; expected: boolean }>`
        SELECT rc.commit_sha,
          (rc.landed AND rc.tracking = ANY(${FACT_CLASSES}::text[]) AND (
            EXISTS (SELECT 1 FROM jobs j WHERE j.org_id = rc.org_id AND j.kind = 'attribution_fact'
                    AND j.dedupe_key = 'attr:' || rc.repo_id::text || ':' || rc.commit_sha
                    AND j.status IN ('queued','running','parked'))
            OR (NOT EXISTS (SELECT 1 FROM jobs j WHERE j.org_id = rc.org_id AND j.kind = 'attribution_fact'
                            AND j.dedupe_key = 'attr:' || rc.repo_id::text || ':' || rc.commit_sha)
                AND rc.landed_at > ${fresh_since}))) AS expected
        FROM repo_commits rc
        WHERE rc.org_id = ${org} AND rc.repo_id = ${repo_id} AND rc.in_production_deployment_id = ${deployment_id}
          AND rc.commit_sha > ${after}
        ORDER BY rc.commit_sha LIMIT ${limits.page}`.execute(tx);
      return r.rows;
    });
    const last = page.at(-1);
    if (last === undefined) {
      break;
    }
    after = last.commit_sha;
    const lines = await factLines(
      ctx,
      org,
      repo_id,
      page.map((c) => c.commit_sha),
    );
    for (const c of page) {
      const n = lines.get(c.commit_sha);
      if (n === undefined) {
        waiting += c.expected ? 1 : 0;
      } else {
        ai_lines += n;
      }
    }
  }
  await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .updateTable("deployments")
      .set({ ai_lines_released: ai_lines })
      .where("id", "=", deployment_id)
      .execute(),
  );
  return { ai_lines, waiting };
}

export const handler: JobHandler = {
  kind: "production_mark",
  async run(ctx, payload) {
    const parsed = jobs.productionMarkPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: `invalid production_mark payload: ${parsed.error.message}` };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "production_mark needs an org" };
    }
    const { repo_id, deployment_id } = parsed.data;
    const started = performance.now();
    const decision = await gate(ctx, org, repo_id, deployment_id);
    if (decision.kind === "stop") {
      return decision.outcome;
    }
    const d = decision.deployment;
    try {
      return await markAndCount(ctx, org, repo_id, deployment_id, d, started);
    } catch (e) {
      if (e instanceof Interrupted) {
        return { kind: "retry", after_ms: 60_000, reason: e.message };
      }
      if (e instanceof GitError && e.code === "parse") {
        return { kind: "fail", reason: "invalid deployment sha" };
      }
      if (e instanceof AppError && e.kind === "not_found") {
        return ctx.attempt >= MAX_ATTEMPTS
          ? { kind: "fail", reason: "deployment sha not in mirror" }
          : { kind: "retry", after_ms: 120_000, reason: "deployment sha not in mirror" };
      }
      throw e;
    }
  },
};

async function markAndCount(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  deployment_id: Uuid,
  d: Gated,
  started: number,
): Promise<JobOutcome> {
  const mirror = await ensureFresh(ctx, repo_id, d.sha, MIRROR_MAX_AGE_MS);
  const released = await mirror.revListNew(d.sha, d.prev_sha === null ? [] : [d.prev_sha]);
  const { newly, missing } = await mark(ctx, org, repo_id, deployment_id, released, d.succeeded_at);
  const { ai_lines, waiting } = await recount(ctx, org, repo_id, deployment_id);
  ctx.log.info(
    {
      deployment_id,
      provider: d.provider,
      commits_released: newly,
      released: released.length,
      missing,
      ai_lines_released: ai_lines,
      facts_waiting: waiting,
      attempt: ctx.attempt,
      duration_ms: Math.round(performance.now() - started),
    },
    "production_mark done",
  );
  if (missing > 0 && ctx.attempt < LANDED_SCAN_RETRIES) {
    return { kind: "retry", after_ms: 600_000, reason: "landed scan behind" };
  }
  if (waiting > 0 && ctx.attempt < FACTS_RETRIES) {
    return { kind: "retry", after_ms: 600_000, reason: "attribution facts behind" };
  }
  return { kind: "done" };
}
