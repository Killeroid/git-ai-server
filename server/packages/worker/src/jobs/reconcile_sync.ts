// Owned by T33 (09 section 6.2). `reconcile_sync {pr_id, previous_head_sha, head_sha}`: after a PR rebase or force-push,
// run the stock pinned `git-ai ci local sync` in a sandbox so its daemon uploads notes for the rewritten head commits,
// then queue the PR snapshot (REC-018, FUN-001, NFR-017). An ordinary push that only extends the head needs neither
// sandbox nor note gate (09 section 10 G29 item 2).
import { AppError, db, jobs, settings, type JobOutcome, type Uuid } from "@gitai/core";
import type { Mirror } from "@gitai/gitops";
import { z } from "zod";
import { GhError } from "../github/index.js";
import { ensureFresh } from "../mirrors.js";
import {
  DEFAULT_DEPS,
  RECONCILE_JOB_TIMEOUT_MS,
  ReconcileError,
  classifySources,
  commitMissing,
  confirmUpload,
  expectedUploads,
  failureOutcome,
  flushAfterNoAuthorship,
  inSandbox,
  loadPr,
  runCi,
  sourceRows,
  syncArgs,
  uploadMissing,
  type ReconcileDeps,
} from "../reconcile/index.js";
import type { JobCtx, JobHandler } from "./types.js";

const HOUR_MS = 3_600_000;

interface Summary {
  pr_id: Uuid;
  head_sha: string;
  new_commits?: number;
  ci_result?: string;
}

async function snapshot(
  ctx: JobCtx,
  org: Uuid,
  summary: Summary,
  started: number,
  why: string,
): Promise<JobOutcome> {
  const now = ctx.stores.clock.now();
  await db.withOrg(ctx.stores, org, (tx) =>
    jobs.enqueue(tx, org, jobs.newJob.prSnapshot(summary.pr_id, summary.head_sha), now),
  );
  ctx.log.info(
    { ...summary, duration_ms: Math.round(performance.now() - started) },
    `reconcile_sync finished: ${why}`,
  );
  return { kind: "done" };
}

/** The park deadline: when this job was first created plus the grace period (so a re-park never extends it). */
async function deadline(ctx: JobCtx, org: Uuid): Promise<Date> {
  return db.withOrg(ctx.stores, org, async (tx) => {
    const grace = await settings.value(tx, org, "untracked_grace_hours", z.number().int().nonnegative());
    const job = await tx
      .selectFrom("jobs")
      .select("created_at")
      .where("id", "=", ctx.job.id)
      .executeTakeFirst();
    const created = job?.created_at ?? ctx.stores.clock.now();
    return new Date(created.getTime() + grace * HOUR_MS);
  });
}

async function reconcile(
  ctx: JobCtx,
  deps: ReconcileDeps,
  org: Uuid,
  p: { pr_id: Uuid; previous_head_sha: string; head_sha: string },
): Promise<JobOutcome> {
  const started = performance.now();
  const { pr_id, previous_head_sha: previous, head_sha: head } = p;
  const pr = await loadPr(ctx, org, pr_id);
  if (pr?.state !== "open") {
    ctx.log.info({ pr_id, state: pr?.state ?? null }, "reconcile_sync: PR not open, nothing to do");
    return { kind: "done" };
  }
  const summary: Summary = { pr_id, head_sha: head };

  let mirror: Mirror;
  try {
    mirror = await ensureFresh(ctx, pr.repo_id, head, 60_000);
  } catch (error) {
    if (error instanceof AppError && error.kind === "not_found") {
      return commitMissing(ctx.attempt);
    }
    throw error;
  }
  if (!(await mirror.hasCommit(previous))) {
    return snapshot(ctx, org, summary, started, "previous head unavailable");
  }
  if (await mirror.isAncestor(previous, head)) {
    // REC-018 AC2: the head only moved forward; nothing to rewrite
    return snapshot(ctx, org, summary, started, "ordinary push");
  }
  const base_sha = await mirror.resolve(`refs/heads/${pr.base_ref}`);
  if (base_sha === null) {
    return { kind: "fail", reason: `base branch ${pr.base_ref} not in mirror` };
  }

  const previous_commits = await mirror.revListNew(previous, [await mirror.mergeBase(previous, base_sha)]);
  const sources = await sourceRows(ctx, org, pr.repo_id, previous_commits);
  const gate = classifySources(sources, ctx.deadline_passed);
  if (gate.kind === "all_untracked") {
    return snapshot(ctx, org, summary, started, "all source commits untracked");
  }
  if (gate.kind === "any_pending") {
    return { kind: "park", waiting_on: `note:${gate.first_pending_sha}`, deadline: await deadline(ctx, org) };
  }

  const new_commits = await mirror.revListNew(head, [await mirror.mergeBase(head, base_sha)]);
  const runner = deps.runner(ctx);
  const run = await inSandbox(ctx, runner, mirror, pr.url_normalized, async (sandbox) => {
    const missing = await sandbox.prepare(mirror, pr.number, pr.base_ref, [previous, head, base_sha], head);
    if (missing.length > 0) {
      return { outcome: commitMissing(ctx.attempt), ci_result: null };
    }
    let result;
    try {
      result = await runCi(
        ctx,
        runner,
        sandbox,
        syncArgs({ previous_head_sha: previous, head_sha: head, base_ref: pr.base_ref, base_sha }),
      );
    } catch (error) {
      if (error instanceof ReconcileError) {
        return { outcome: failureOutcome(error, ctx.attempt), ci_result: null };
      }
      throw error;
    }
    if (result.kind === "sync_authorship_rewritten") {
      const absent = await confirmUpload(
        ctx,
        deps,
        runner,
        sandbox,
        org,
        expectedUploads("rebase", sources, new_commits),
      );
      if (absent.length > 0) {
        return { outcome: uploadMissing(absent, ctx.attempt), ci_result: result.kind };
      }
    } else if (result.kind === "no_authorship_available") {
      // whatever the CLI rewrote before deciding there was nothing to track is still uploaded
      const flushed = await flushAfterNoAuthorship(ctx, runner, sandbox);
      if (flushed !== null) {
        return { outcome: flushed, ci_result: result.kind };
      }
    }
    const done: JobOutcome = { kind: "done" };
    return { outcome: done, ci_result: result.kind };
  });
  if (run.outcome.kind !== "done") {
    ctx.log.info({ ...summary, outcome: run.outcome.kind }, "reconcile_sync not finished");
    return run.outcome;
  }
  return snapshot(
    ctx,
    org,
    {
      ...summary,
      new_commits: new_commits.length,
      ...(run.ci_result === null ? {} : { ci_result: run.ci_result }),
    },
    started,
    "ci local sync",
  );
}

export function reconcileSync(deps: ReconcileDeps): JobHandler {
  return {
    kind: "reconcile_sync",
    timeout_ms: RECONCILE_JOB_TIMEOUT_MS,
    async run(ctx, payload) {
      const parsed = jobs.reconcileSyncPayload.safeParse(payload);
      if (!parsed.success) {
        return { kind: "fail", reason: "invalid reconcile_sync payload" };
      }
      const org = ctx.job.org_id;
      if (org === null) {
        return { kind: "fail", reason: "reconcile_sync needs an org" };
      }
      if (ctx.stores.config.gitai_service_api_key === null) {
        return { kind: "fail", reason: "GITAI_SERVICE_API_KEY is not set" };
      }
      try {
        return await reconcile(ctx, deps, org, parsed.data);
      } catch (error) {
        if (error instanceof GhError) {
          return error.intoOutcome(ctx.stores.clock.now(), ctx.attempt);
        }
        throw error;
      }
    },
  };
}

export const handler: JobHandler = reconcileSync(DEFAULT_DEPS);
