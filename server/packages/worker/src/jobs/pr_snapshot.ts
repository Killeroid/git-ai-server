// Owned by T34 (09 section 6.2). `pr_snapshot {pr_id, head_sha}`: the AI, human and untracked lines of a PR's net diff
// at one head, per AI session, in ClickHouse `fact_pr_snapshot` (FUN-001 to FUN-003). `pr_final` (T34) reads the
// snapshots for the peak; T32 benchmarks `snapshot`.
import { defaultIgnorePatterns } from "@gitai/compat";
import { AppError, ch, db, jobs, type Database, type Stores, type Uuid } from "@gitai/core";
import { GitError, type Mirror } from "@gitai/gitops";
import type { Selectable } from "kysely";
import { classifyLinesViaBlame, type ClassifiedLine } from "../attribution.js";
import { ensureFresh } from "../mirrors.js";
import type { JobCtx, JobHandler } from "./types.js";

export type PullRequestRow = Selectable<Database["pull_requests"]>;

export interface SnapshotSession {
  session_key: string;
  agent: string;
  model: string;
  ai_lines: number;
}

export interface SnapshotCounts {
  sessions: SnapshotSession[];
  human_lines: number;
  untracked_lines: number;
}

const MIRROR_MAX_AGE_MS = 60_000;
/** `ensureFresh` found no commit: wait for the push or webhook that brings it, then give up (FUN-001, task step 3.1). */
const HEAD_WAIT_ATTEMPTS = 5;

/** Counts lines per AI session (agent and model of its first line), plus human and untracked lines. */
export function countOrigins(origins: readonly ClassifiedLine[]): SnapshotCounts {
  const sessions = new Map<string, SnapshotSession>();
  let human_lines = 0;
  let untracked_lines = 0;
  for (const { origin } of origins) {
    if (origin.kind === "human") {
      human_lines += 1;
    } else if (origin.kind === "untracked") {
      untracked_lines += 1;
    } else {
      const s = sessions.get(origin.session_key) ?? {
        session_key: origin.session_key,
        agent: origin.agent,
        model: origin.model,
        ai_lines: 0,
      };
      s.ai_lines += 1;
      sessions.set(origin.session_key, s);
    }
  }
  return {
    sessions: [...sessions.values()].sort((a, b) => a.session_key.localeCompare(b.session_key)),
    human_lines,
    untracked_lines,
  };
}

/** The PR row of `org`, or undefined when it is not visible there. */
export function loadPullRequest(stores: Stores, org: Uuid, pr_id: Uuid): Promise<PullRequestRow | undefined> {
  return db.withOrg(stores, org, (tx) =>
    tx
      .selectFrom("pull_requests")
      .selectAll()
      .where("org_id", "=", org)
      .where("id", "=", pr_id)
      .executeTakeFirst(),
  );
}

/**
 * The base of the net diff: `merge_base(base branch tip, head)`. Once the head is part of the base branch (the PR is
 * merged, or the branch is gone) that merge base is the head itself, so the PR's recorded `base_sha` is used instead.
 */
async function mergeBaseFor(mirror: Mirror, pr: PullRequestRow, head_sha: string): Promise<string> {
  try {
    const base = await mirror.mergeBase(`refs/heads/${pr.base_ref}`, head_sha);
    if (base !== head_sha) {
      return base;
    }
  } catch (e) {
    if (!(e instanceof GitError)) {
      throw e;
    }
  }
  if (pr.base_sha !== null && (await mirror.hasCommit(pr.base_sha))) {
    return mirror.mergeBase(pr.base_sha, head_sha);
  }
  return head_sha;
}

/**
 * Classifies every added line of the net diff of `pr` at `head_sha` (09 section 5.6 `classifyLinesViaBlame`, FUN-002)
 * and logs `blame_ms`, `diff_ms` and `classify_ms` (T32 reads them to see which step dominates).
 */
export async function snapshot(
  stores: Stores,
  mirror: Mirror,
  pr: PullRequestRow,
  head_sha: string,
): Promise<SnapshotCounts> {
  const started = performance.now();
  const base = await mergeBaseFor(mirror, pr, head_sha);
  const files = await mirror.netAddedLines(base, head_sha, defaultIgnorePatterns());
  const diffed = performance.now();
  let blame_ms = 0;
  const timedBlame: Mirror["blame"] = async (rev, path, lines) => {
    const t = performance.now();
    try {
      return await mirror.blame(rev, path, lines);
    } finally {
      blame_ms += performance.now() - t;
    }
  };
  const timed = new Proxy(mirror, {
    get: (target, prop): unknown => (prop === "blame" ? timedBlame : Reflect.get(target, prop, target)),
  });
  const origins = await classifyLinesViaBlame(stores, timed, head_sha, files, pr.org_id);
  const counts = countOrigins(origins);
  const diff_ms = diffed - started;
  const classify_ms = performance.now() - diffed - blame_ms;
  stores.log.info(
    {
      org_id: pr.org_id,
      pr_id: pr.id,
      head_sha,
      lines: origins.length,
      diff_ms: Math.round(diff_ms),
      blame_ms: Math.round(blame_ms),
      classify_ms: Math.round(classify_ms),
    },
    "pr snapshot computed",
  );
  return counts;
}

/** One row per AI session and the `''` row with the human and untracked lines (always written: it marks the snapshot). */
export async function insertSnapshot(
  stores: Stores,
  pr: PullRequestRow,
  head_sha: string,
  counts: SnapshotCounts,
): Promise<void> {
  const base = {
    org_id: pr.org_id,
    repo_id: pr.repo_id,
    pr_id: pr.id,
    head_sha,
    snapshot_at: stores.clock.now().toISOString(),
  };
  await ch.insertRows(stores, "fact_pr_snapshot", [
    ...counts.sessions.map((s) => ({ ...base, ...s, human_lines: 0, untracked_lines: 0 })),
    {
      ...base,
      session_key: "",
      agent: "",
      model: "",
      ai_lines: 0,
      human_lines: counts.human_lines,
      untracked_lines: counts.untracked_lines,
    },
  ]);
}

/** The mirror with `sha` present, or the outcome that waits for it (`retry`, then `fail` at the fifth run). */
export async function mirrorWith(
  ctx: JobCtx,
  repo_id: Uuid,
  sha: string,
  reason: string,
): Promise<Mirror | { kind: "retry"; after_ms: number; reason: string } | { kind: "fail"; reason: string }> {
  try {
    return await ensureFresh(ctx, repo_id, sha, MIRROR_MAX_AGE_MS);
  } catch (e) {
    if (e instanceof AppError && e.kind === "not_found") {
      return ctx.attempt >= HEAD_WAIT_ATTEMPTS
        ? { kind: "fail", reason }
        : { kind: "retry", after_ms: 60_000, reason };
    }
    throw e;
  }
}

export const handler: JobHandler = {
  kind: "pr_snapshot",
  async run(ctx, payload) {
    const parsed = jobs.prSnapshotPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid pr_snapshot payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "pr_snapshot needs an org" };
    }
    const { pr_id, head_sha } = parsed.data;
    const started = performance.now();
    const pr = await loadPullRequest(ctx.stores, org, pr_id);
    if (pr === undefined) {
      return { kind: "fail", reason: "pr not found" };
    }
    // FUN-003: a snapshot that exists is never rewritten (and never deleted)
    const found = await ctx.stores.ch.query({
      query:
        "SELECT count() AS n FROM fact_pr_snapshot WHERE org_id = {org:UUID} AND pr_id = {pr:UUID} AND head_sha = {sha:String}",
      query_params: { org, pr: pr_id, sha: head_sha },
      format: "JSONEachRow",
    });
    // the client returns a UInt64 as a string or a number depending on its JSON settings: compare as a number
    const [row] = await found.json<{ n: string | number }>();
    if (row !== undefined && Number(row.n) > 0) {
      ctx.log.info({ org_id: org, pr_id, head_sha }, "pr snapshot exists");
      return { kind: "done" };
    }
    const mirror = await mirrorWith(ctx, pr.repo_id, head_sha, "head unavailable");
    if ("kind" in mirror) {
      return mirror;
    }
    const counts = await snapshot(ctx.stores, mirror, pr, head_sha);
    await insertSnapshot(ctx.stores, pr, head_sha, counts);
    ctx.log.info(
      {
        org_id: org,
        pr_id,
        head_sha,
        sessions: counts.sessions.length,
        ai_lines: counts.sessions.reduce((n, s) => n + s.ai_lines, 0),
        human_lines: counts.human_lines,
        untracked_lines: counts.untracked_lines,
        duration_ms: Math.round(performance.now() - started),
      },
      "pr snapshot stored",
    );
    return { kind: "done" };
  },
};
