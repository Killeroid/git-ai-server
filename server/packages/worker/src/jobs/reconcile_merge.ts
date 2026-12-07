// Owned by T33 (09 section 6.2). `reconcile_merge {pr_id}`: after a PR is merged, record the merge method and the commits
// it landed, and for squash and rebase merges run the stock pinned `git-ai ci local merge` in a sandbox so its daemon
// uploads notes for the commits GitHub created (REC-001 to REC-017, REC-020, REC-021, NOT-018, NFR-017, ATT-003).
import { AppError, db, jobs, settings, type JobOutcome, type Uuid } from "@gitai/core";
import type { Mirror } from "@gitai/gitops";
import { sql } from "kysely";
import { z } from "zod";
import { GhError, installationForRepo } from "../github/index.js";
import { ensureFresh } from "../mirrors.js";
import {
  DEFAULT_DEPS,
  RECONCILE_JOB_TIMEOUT_MS,
  ReconcileError,
  baseFromGraph,
  classifySources,
  commitMissing,
  confirmUpload,
  detectMergeMethod,
  expectedUploads,
  failureOutcome,
  flushAfterNoAuthorship,
  inSandbox,
  isFork,
  loadPr,
  mergeArgs,
  prSourceRows,
  runCi,
  uploadMissing,
  type MergeMethod,
  type PrRow,
  type ReconcileDeps,
} from "../reconcile/index.js";
import type { JobCtx, JobHandler } from "./types.js";

const HOUR_MS = 3_600_000;
/** Bounded wait for a rebase merge's push, below the queue's `max_attempts` (10) so the job fails with its reason. */
const PUSH_WAIT_ATTEMPTS = 8;

/** The default-branch tip just before the merge: `before_sha` of the push that moved `base_ref` to the merge commit. */
async function baseBefore(ctx: JobCtx, org: Uuid, pr: PrRow, merge: string): Promise<string | null> {
  const push = await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .selectFrom("pushes")
      .select("before_sha")
      .where("org_id", "=", org)
      .where("repo_id", "=", pr.repo_id)
      .where("ref", "=", `refs/heads/${pr.base_ref}`)
      .where("after_sha", "=", merge)
      .orderBy("pushed_at", "desc")
      .executeTakeFirst(),
  );
  return push?.before_sha ?? null;
}

/** The PR's own commits (`pr_commits`, in PR order). */
async function prCommitShas(ctx: JobCtx, org: Uuid, pr_id: Uuid): Promise<string[]> {
  const rows = await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .selectFrom("pr_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("pr_id", "=", pr_id)
      .orderBy("position")
      .execute(),
  );
  return rows.map((r) => r.commit_sha);
}

/**
 * One transaction: `merge_method`, `pr_landed_commits` and, for the commits the merge created, `repo_commits` with
 * `created_by_platform = true` (inserted `pending` and not landed when T24 has not seen them; `landed` is never
 * touched). Unchanged values are not rewritten, so a second run changes no row (REC-020). Returns the landed SHAs.
 */
async function recordMerge(
  ctx: JobCtx,
  org: Uuid,
  pr: PrRow,
  method: MergeMethod,
  new_commits: string[],
  brought_in: string[],
): Promise<string[]> {
  const now = ctx.stores.clock.now();
  return db.withOrg(ctx.stores, org, async (tx) => {
    const own = (
      await tx
        .selectFrom("pr_commits")
        .select("commit_sha")
        .where("org_id", "=", org)
        .where("pr_id", "=", pr.id)
        .orderBy("position")
        .execute()
    ).map((r) => r.commit_sha);
    // merge commit and fast-forward: the PR's own commits; when GitHub listed none (`pr_commits` empty), the commits
    // the merge brought in, read from the graph, so the PR never ends with nothing landed
    const merged_own = own.length > 0 ? own : brought_in;
    const landed = method === "merge" || new_commits.length === 0 ? merged_own : new_commits;
    await tx
      .updateTable("pull_requests")
      .set({ merge_method: method })
      .where("id", "=", pr.id)
      .where(sql<boolean>`merge_method IS DISTINCT FROM ${method}`)
      .execute();
    await tx
      .deleteFrom("pr_landed_commits")
      .where("org_id", "=", org)
      .where("pr_id", "=", pr.id)
      .where("commit_sha", "not in", landed.length > 0 ? landed : [""])
      .execute();
    if (landed.length > 0) {
      await tx
        .insertInto("pr_landed_commits")
        .values(landed.map((commit_sha) => ({ org_id: org, pr_id: pr.id, commit_sha })))
        .onConflict((oc) => oc.columns(["pr_id", "commit_sha"]).doNothing())
        .execute();
    }
    for (const commit_sha of new_commits) {
      await tx
        .insertInto("repo_commits")
        .values({
          org_id: org,
          repo_id: pr.repo_id,
          commit_sha,
          landed: false,
          tracking: "pending",
          pending_since: now,
          created_by_platform: true,
        })
        .onConflict((oc) =>
          oc
            .columns(["org_id", "repo_id", "commit_sha"])
            .doUpdateSet({ created_by_platform: true })
            .where("repo_commits.created_by_platform", "=", false),
        )
        .execute();
    }
    return landed;
  });
}

/** T24 fills `fact_landed_attribution.pr_id` (ATT-003); the dedupe key makes repeats no-ops. */
async function queueFacts(ctx: JobCtx, org: Uuid, repo_id: Uuid, landed: string[]): Promise<void> {
  const now = ctx.stores.clock.now();
  await db.withOrg(ctx.stores, org, async (tx) => {
    for (const sha of landed) {
      await jobs.enqueue(tx, org, jobs.newJob.attributionFact(repo_id, sha), now);
    }
  });
}

/**
 * REC-021, 09 section 10 G28 item 4, G33 item 6: every run uses a fresh sandbox with no local notes, so the CLI does
 * not see its earlier note and normally writes the note again. If it still reports `already_exists` while a source
 * note is newer than the newest server note of the new commits, the late note was not applied: log it and complete.
 */
async function reportLateNote(ctx: JobCtx, org: Uuid, pr: PrRow, new_commits: string[]): Promise<void> {
  if (new_commits.length === 0) {
    return;
  }
  const late = await db.withOrg(ctx.stores, org, async (tx) => {
    const r = await sql<{ late: boolean | null }>`
      SELECT (SELECT max(first_at) FROM (
                SELECT min(v.created_at) AS first_at FROM note_versions v
                JOIN pr_commits pc ON pc.org_id = v.org_id AND pc.commit_sha = v.commit_sha
                WHERE v.org_id = ${org} AND pc.pr_id = ${pr.id} GROUP BY v.commit_sha) firsts)
           > (SELECT max(created_at) FROM note_versions
              WHERE org_id = ${org} AND commit_sha IN (${sql.join(new_commits)}) AND source = 'server_reconcile')
           AS late`.execute(tx);
    return r.rows[0]?.late === true;
  });
  if (late) {
    ctx.log.warn({ pr_id: pr.id }, "late_note_not_applied");
  }
}

/** The fork's clone URL with an installation token (REC-013); it reaches only the CLI's argument list, never a log. */
async function forkCloneUrl(ctx: JobCtx, org: Uuid, pr: PrRow, fork_full_name: string): Promise<string> {
  const [installation] = await installationForRepo(ctx.stores, org, pr.repo_id);
  const token = await ctx.github.installationToken(installation);
  return ctx.github.cloneUrl(fork_full_name, token);
}

interface Summary {
  pr_id: Uuid;
  merge_method: MergeMethod;
  new_commits: number;
  ci_result?: string;
}

async function finish(ctx: JobCtx, org: Uuid, summary: Summary, started: number): Promise<JobOutcome> {
  const now = ctx.stores.clock.now();
  await db.withOrg(ctx.stores, org, (tx) => jobs.enqueue(tx, org, jobs.newJob.prFinal(summary.pr_id), now));
  ctx.log.info(
    { ...summary, duration_ms: Math.round(performance.now() - started) },
    "reconcile_merge finished",
  );
  return { kind: "done" };
}

async function reconcile(ctx: JobCtx, deps: ReconcileDeps, org: Uuid, pr_id: Uuid): Promise<JobOutcome> {
  const started = performance.now();
  const pr = await loadPr(ctx, org, pr_id);
  if (pr?.state !== "merged" || pr.merge_commit_sha === null || pr.head_sha === null) {
    ctx.log.info({ pr_id, state: pr?.state ?? null }, "reconcile_merge: PR not merged, nothing to do");
    return { kind: "done" };
  }
  const merge = pr.merge_commit_sha;
  const head = pr.head_sha;

  let mirror: Mirror;
  try {
    mirror = await ensureFresh(ctx, pr.repo_id, merge, 60_000);
  } catch (error) {
    if (error instanceof AppError && error.kind === "not_found") {
      return commitMissing(ctx.attempt);
    }
    throw error;
  }
  if (!(await mirror.hasCommit(head))) {
    return commitMissing(ctx.attempt);
  }
  // the merge push gives the tip before the merge; without it the graph does for merge commits and squashes
  const base_before =
    (await baseBefore(ctx, org, pr, merge)) ??
    (await baseFromGraph(mirror, merge, head, await prCommitShas(ctx, org, pr.id)));
  if (base_before === null) {
    // a rebase merge whose push is not recorded (yet): wait, and fail before the runtime's max_attempts (10)
    return ctx.attempt >= PUSH_WAIT_ATTEMPTS
      ? { kind: "fail", reason: "merge push not recorded" }
      : { kind: "retry", after_ms: 60_000, reason: "merge push not recorded" };
  }

  const { method, new_commits, brought_in } = await detectMergeMethod(mirror, merge, head, base_before);
  const landed = await recordMerge(ctx, org, pr, method, new_commits, brought_in);
  await queueFacts(ctx, org, pr.repo_id, landed);
  const summary: Summary = { pr_id, merge_method: method, new_commits: new_commits.length };

  const fork = pr.head_repo_full_name !== null && isFork(pr.head_repo_full_name, pr.repo_full_name);
  if (method === "merge" && !fork) {
    // the CLI would report a simple merge; T24's full-ancestry scan lands the PR's commits (D36, REC-012)
    return finish(ctx, org, summary, started);
  }

  const sources = await prSourceRows(ctx, pr_id);
  const gate = classifySources(sources, ctx.deadline_passed);
  if (gate.kind === "all_untracked") {
    // REC-006: no CLI; the new commits stay pending and T24's sweep makes them untracked, never human (D10)
    return finish(ctx, org, summary, started);
  }
  if (gate.kind === "any_pending") {
    const grace = await db.withOrg(ctx.stores, org, (tx) =>
      settings.value(tx, org, "untracked_grace_hours", z.number().int().nonnegative()),
    );
    // REC-003: fixed from the merge time, so a re-park after a wake keeps the same deadline
    const merged_at = pr.merged_at ?? ctx.stores.clock.now();
    return {
      kind: "park",
      waiting_on: `note:${gate.first_pending_sha}`,
      deadline: new Date(merged_at.getTime() + grace * HOUR_MS),
    };
  }

  const fork_url =
    fork && pr.head_repo_full_name !== null ? await forkCloneUrl(ctx, org, pr, pr.head_repo_full_name) : null;
  const runner = deps.runner(ctx);
  const run = await inSandbox(ctx, runner, mirror, pr.url_normalized, async (sandbox) => {
    const missing = await sandbox.prepare(mirror, pr.number, pr.base_ref, [merge, head, base_before], merge);
    if (missing.length > 0) {
      return { outcome: commitMissing(ctx.attempt), ci_result: null };
    }
    const args = mergeArgs({
      merge_commit_sha: merge,
      base_ref: pr.base_ref,
      head_ref: pr.head_ref,
      head_sha: head,
      base_sha: base_before,
      fork_clone_url: fork_url,
    });
    let result;
    try {
      result = await runCi(ctx, runner, sandbox, args);
    } catch (error) {
      if (error instanceof ReconcileError) {
        return { outcome: failureOutcome(error, ctx.attempt), ci_result: null };
      }
      throw error;
    }
    if (result.kind === "authorship_rewritten" || result.kind === "fork_notes_preserved") {
      const absent = await confirmUpload(
        ctx,
        deps,
        runner,
        sandbox,
        org,
        expectedUploads(method, sources, new_commits),
      );
      if (absent.length > 0) {
        return { outcome: uploadMissing(absent, ctx.attempt), ci_result: result.kind };
      }
    } else if (result.kind === "no_authorship_available") {
      // the pinned CLI judges a rebase by its tip only: with an untracked tip it reports this although it rewrote
      // the earlier commits' notes, so let the daemon upload whatever it wrote (nothing is required of it)
      const flushed = await flushAfterNoAuthorship(ctx, runner, sandbox);
      if (flushed !== null) {
        return { outcome: flushed, ci_result: result.kind };
      }
    } else if (result.kind === "already_exists") {
      await reportLateNote(ctx, org, pr, new_commits);
    }
    const done: JobOutcome = { kind: "done" };
    return { outcome: done, ci_result: result.kind };
  });
  if (run.outcome.kind !== "done") {
    ctx.log.info({ ...summary, outcome: run.outcome.kind }, "reconcile_merge not finished");
    return run.outcome;
  }
  return finish(
    ctx,
    org,
    { ...summary, ...(run.ci_result === null ? {} : { ci_result: run.ci_result }) },
    started,
  );
}

export function reconcileMerge(deps: ReconcileDeps): JobHandler {
  return {
    kind: "reconcile_merge",
    timeout_ms: RECONCILE_JOB_TIMEOUT_MS,
    async run(ctx, payload) {
      const parsed = jobs.reconcileMergePayload.safeParse(payload);
      if (!parsed.success) {
        return { kind: "fail", reason: "invalid reconcile_merge payload" };
      }
      const org = ctx.job.org_id;
      if (org === null) {
        return { kind: "fail", reason: "reconcile_merge needs an org" };
      }
      if (ctx.stores.config.gitai_service_api_key === null) {
        return { kind: "fail", reason: "GITAI_SERVICE_API_KEY is not set" };
      }
      try {
        return await reconcile(ctx, deps, org, parsed.data.pr_id);
      } catch (error) {
        if (error instanceof GhError) {
          return error.intoOutcome(ctx.stores.clock.now(), ctx.attempt);
        }
        throw error;
      }
    },
  };
}

export const handler: JobHandler = reconcileMerge(DEFAULT_DEPS);
