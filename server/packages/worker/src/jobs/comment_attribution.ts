// Owned by T28 (09 section 6.2). `comment_attribution {comment_id}` (the GitHub comment id, 09 section 10 D4): blames
// the commented line, classifies its origin commit and writes `target_origin_commit`, `target_kind` and
// `target_session_key` on the `pr_review_comments` row (ATT-025, ATT-026). Reads line metadata only, never the body.
import { AppError, db, jobs } from "@gitai/core";
import { GitError, type Mirror } from "@gitai/gitops";
import { sql } from "kysely";
import { classifyLinesViaBlame, type ClassifiedLine } from "../attribution.js";
import { ensureFresh } from "../mirrors.js";
import type { JobHandler, JobOutcome } from "./types.js";

const MIRROR_MAX_AGE_MS = 600_000;
const RECENT_MS = 48 * 3_600_000;
const RECHECK_MS = 14_400_000;
const NOT_FOUND_RETRY_MS = 120_000;
const MAX_NOT_FOUND_ATTEMPTS = 3;
const MAX_UNTRACKED_ATTEMPTS = 9;

export type TargetKind = "ai" | "human" | "untracked" | "unknown";

export interface Target {
  origin_commit: string | null;
  kind: TargetKind;
  session_key: string | null;
}

/** The columns of `pr_review_comments` that decide which revision and line to blame. */
export interface CommentLine {
  path: string;
  commit_id: string;
  line: number | null;
  original_line: number | null;
  original_commit_id: string | null;
  side: string | null;
  github_created_at: Date;
}

/** The only seam (task file): tests substitute the classifier; the handler binds `stores` and the job's org. */
export interface AttributeDeps {
  classify(
    mirror: Mirror,
    rev: string,
    files: { path: string; lines: number[] }[],
  ): Promise<ClassifiedLine[]>;
}

const UNKNOWN: Target = { origin_commit: null, kind: "unknown", session_key: null };
const HEX_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** The pull request facts that locate the base side of a LEFT comment. */
export interface PrBase {
  base_ref: string;
  base_sha: string | null;
  merged: boolean;
}

type Plan = { kind: "unknown" } | { kind: "blame"; base: boolean; commit: string; line: number };

/**
 * Which commit and line the comment points at (ATT-025).
 * - `line` set: that line of `commit_id`.
 * - `line` NULL (outdated) with `original_line`: that line of `original_commit_id`; a row from before migration 2501
 *   has no `original_commit_id`, so `commit_id` is tried (best effort: a path or line that is not there is `unknown`).
 * - otherwise (file-level comment), or a commit id that is not a hex SHA: `unknown`.
 * A LEFT comment (`side = 'LEFT'`) refers to the base side of the same commit; `resolveRev` finds that version.
 */
export function planBlame(row: CommentLine): Plan {
  const commit = row.line !== null ? row.commit_id : (row.original_commit_id ?? row.commit_id);
  const line = row.line ?? row.original_line;
  if (line === null || !HEX_SHA.test(commit)) {
    return { kind: "unknown" };
  }
  return { kind: "blame", base: row.side === "LEFT", commit, line };
}

/**
 * The revision whose file the line number refers to. RIGHT: `commit` itself. LEFT: GitHub numbers the left side in the
 * file at the base of the pull request, so the merge base of the PR's `base_sha` and `commit` (never the base branch
 * tip: after a merge it contains `commit` and the numbers would be the head side's). When that merge base is `commit`
 * itself (the base already holds it) or there is no `base_sha` and the PR is merged, `commit^1` stands in: exact for a
 * one-commit PR, an approximation otherwise. A path that does not exist at that revision (a renamed file) is
 * `unknown`, never followed through the rename.
 */
async function resolveRev(mirror: Mirror, plan: Plan & { kind: "blame" }, pr: PrBase): Promise<string> {
  if (!plan.base) {
    return plan.commit;
  }
  const baseRev = pr.base_sha ?? (pr.merged ? null : `refs/heads/${pr.base_ref}`);
  const merge_base = baseRev === null ? null : await mirror.mergeBase(baseRev, plan.commit);
  return merge_base === null || merge_base === plan.commit ? `${plan.commit}^1` : merge_base;
}

export interface Attributed {
  target: Target;
  outcome: JobOutcome;
}

/**
 * Attributes one comment. `getMirror` is called only when a line has to be blamed, so a file-level comment never
 * fetches. A path missing at the revision, a binary file or a line git cannot blame is `unknown`.
 */
export async function attributeComment(
  run: { attempt: number; now: Date },
  row: CommentLine,
  pr: PrBase,
  getMirror: () => Promise<Mirror>,
  deps: AttributeDeps,
): Promise<Attributed> {
  const done: JobOutcome = { kind: "done" };
  const plan = planBlame(row);
  if (plan.kind === "unknown") {
    return { target: UNKNOWN, outcome: done };
  }
  const mirror = await getMirror();
  try {
    const rev = await resolveRev(mirror, plan, pr);
    await mirror.git(["cat-file", "-e", `${rev}:${row.path}`]);
    const blamed = await mirror.blame(rev, row.path, [plan.line]);
    const origin_commit = blamed[0]?.orig_commit ?? null;
    const classified = await deps.classify(mirror, rev, [{ path: row.path, lines: [plan.line] }]);
    const origin = classified[0]?.origin;
    if (origin === undefined) {
      return { target: { origin_commit, kind: "unknown", session_key: null }, outcome: done };
    }
    const target: Target = {
      origin_commit,
      kind: origin.kind,
      session_key: origin.kind === "ai" && origin.session_key !== "" ? origin.session_key : null,
    };
    const recent = run.now.getTime() - row.github_created_at.getTime() < RECENT_MS;
    if (origin.kind === "untracked" && recent && run.attempt < MAX_UNTRACKED_ATTEMPTS) {
      // a late note may still arrive (ATT-026): keep the interim value and look again. Planned, so the wait does not
      // use up the job's attempts; the 48 h bound ends it.
      return {
        target,
        outcome: {
          kind: "retry",
          after_ms: RECHECK_MS,
          reason: "origin commit untracked; re-checking",
          planned: true,
        },
      };
    }
    return { target, outcome: done };
  } catch (e) {
    if (e instanceof GitError && e.code === "command") {
      return { target: UNKNOWN, outcome: done };
    }
    throw e;
  }
}

export const handler: JobHandler = {
  kind: "comment_attribution",
  async run(ctx, payload) {
    const parsed = jobs.commentAttributionPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid comment_attribution payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "comment_attribution needs an org" };
    }
    const started = performance.now();
    const comment_id = parsed.data.comment_id;
    const found = await db.withOrg(ctx.stores, org, (tx) =>
      tx
        .selectFrom("pr_review_comments as c")
        .innerJoin("pull_requests as p", (j) =>
          j.onRef("p.id", "=", "c.pr_id").onRef("p.org_id", "=", "c.org_id"),
        )
        .select([
          "c.path",
          "c.commit_id",
          "c.line",
          "c.original_line",
          "c.original_commit_id",
          "c.side",
          "c.github_created_at",
          "p.repo_id",
          "p.base_ref",
          "p.base_sha",
          "p.state",
        ])
        .where("c.org_id", "=", org)
        .where("c.github_comment_id", "=", String(comment_id))
        .executeTakeFirst(),
    );
    if (found === undefined) {
      if (ctx.attempt >= 5) {
        return { kind: "fail", reason: "comment not found" };
      }
      ctx.log.warn({ comment_id, reason: "comment row not committed yet" }, "comment attribution retry");
      return { kind: "retry", after_ms: 30_000, reason: "comment row not committed yet" };
    }
    const row: CommentLine = { ...found, github_created_at: new Date(found.github_created_at) };
    let result: Attributed;
    try {
      result = await attributeComment(
        { attempt: ctx.attempt, now: ctx.stores.clock.now() },
        row,
        { base_ref: found.base_ref, base_sha: found.base_sha, merged: found.state === "merged" },
        () => ensureFresh(ctx, found.repo_id, row.commit_id, MIRROR_MAX_AGE_MS),
        { classify: (mirror, rev, files) => classifyLinesViaBlame(ctx.stores, mirror, rev, files, org) },
      );
    } catch (e) {
      // the commit is not in the mirror (not_found) or git could not fetch or read it: retry, then settle on unknown
      // so a permanent failure never leaves target_kind NULL
      if (!(e instanceof GitError || (e instanceof AppError && e.kind === "not_found"))) {
        throw e;
      }
      if (ctx.attempt < MAX_NOT_FOUND_ATTEMPTS) {
        const reason =
          e instanceof GitError ? "git could not read the mirror" : "commit not in the mirror yet";
        ctx.log.warn({ comment_id, reason }, "comment attribution retry");
        return { kind: "retry", after_ms: NOT_FOUND_RETRY_MS, reason };
      }
      ctx.log.warn({ comment_id }, "comment attribution gave up: unknown");
      result = { target: UNKNOWN, outcome: { kind: "done" } };
    }
    const { target } = result;
    await db.withOrg(ctx.stores, org, (tx) =>
      tx
        .updateTable("pr_review_comments")
        .set({
          target_origin_commit: target.origin_commit,
          target_kind: target.kind,
          target_session_key: target.session_key,
        })
        .where("org_id", "=", org)
        .where("github_comment_id", "=", String(comment_id))
        .where(
          sql<boolean>`(target_kind IS DISTINCT FROM ${target.kind}
            OR target_origin_commit IS DISTINCT FROM ${target.origin_commit}
            OR target_session_key IS DISTINCT FROM ${target.session_key})`,
        )
        .execute(),
    );
    if (result.outcome.kind === "retry") {
      ctx.log.warn({ comment_id, reason: result.outcome.reason }, "comment attribution retry");
    }
    ctx.log.info(
      { comment_id, target_kind: target.kind, duration_ms: Math.round(performance.now() - started) },
      "comment attributed",
    );
    return result.outcome;
  },
};
