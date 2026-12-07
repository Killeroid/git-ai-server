// Owned by T36 (09 section 6.2, 10 E1, E2). `pr_attribution_render {pr_id, head_sha}`: the line-by-line AI attribution
// of one PR (09 section 4.4 `PrAttribution`, DSH-018) as JSON in the Blob container `cache`, key
// `pr-attribution/{org_id}/{pr_id}/{head_sha}.json`. The api pods have no git mirrors, so the worker computes it and
// `GET /v1/prs/{id}/attribution` serves the blob. The same `(pr_id, head_sha)` always writes the same bytes. No person
// field appears anywhere in the blob (D41, PRV-013); the PR cost is added by the api when it answers, not stored here.
//
// Which lines: the net diff of the PR, classified by blame at its tip (as T34's snapshot and final do, so the share here
// is the share in `pull_requests`). An open or closed PR: `merge_base(base branch, head)..head`. A merged PR: what the
// merge added to the base branch, `before..merge_commit_sha`, where `before` is the first parent of a merge commit, else
// the first parent of the oldest commit the PR landed (`pr_landed_commits`: one squash commit, or the rebased commits).
// Blame leads each line to the landed commit whose current note classifies it (D37), so a merge-commit PR shows the
// notes of its own commits (D36), and a line that the PR added and later removed is not shown.
import { defaultIgnorePatterns } from "@gitai/compat";
import { db, jobs, type Stores, type Uuid } from "@gitai/core";
import { GitError, type FileLines, type Mirror } from "@gitai/gitops";
import { z } from "zod";
import { classifyLinesViaBlame, usableNoteSources, type ClassifiedLine } from "../attribution.js";
import { loadPullRequest, mirrorWith, type PullRequestRow } from "./pr_snapshot.js";
import type { JobHandler, JobOutcome } from "./types.js";

/** More changed lines than this: the files are listed with `lines: []` and `truncated: true` (task step 4.5). */
export const MAX_LINES = 20_000;
/** A merged PR whose landed commits T33 has not recorded yet is retried this many times, then rendered from the merge commit's parent. */
const LANDED_WAIT_ATTEMPTS = 5;
/** A landed commit with a usable note that T24 has not turned into `tracked` yet is waited for this many runs, then rendered as it stands. */
const TRACKING_WAIT_ATTEMPTS = 6;

const prState = z.enum(["open", "closed", "merged"]);
const mergeMethod = z.enum(["merge", "squash", "rebase"]);

interface RenderedLine {
  line: number;
  kind: "ai" | "human" | "untracked";
  session_key: string | null;
  agent: string | null;
  model: string | null;
}

/** The blob: `PrAttribution` of 09 section 4.4 without `cost` (the api adds it from ClickHouse, which changes after the render). */
export interface RenderedAttribution {
  pr_id: Uuid;
  repo_id: Uuid;
  number: number;
  title: string;
  merge_method: "merge" | "squash" | "rebase" | null;
  state: "open" | "closed" | "merged";
  ai_share_landed: number | null;
  truncated?: true;
  /** The note and tracking state the render saw (`noteFingerprint`); the api re-renders when it differs from the current one. */
  fingerprint: string;
  files: { path: string; lines: RenderedLine[] }[];
}

/** Where the blob lives (09 section 10 E2). */
export const attributionKey = (org: Uuid, pr_id: Uuid, head_sha: string): string =>
  `pr-attribution/${org}/${pr_id}/${head_sha}.json`;

const countLines = (files: readonly FileLines[]): number => files.reduce((n, f) => n + f.lines.length, 0);

function toRendered(c: ClassifiedLine): RenderedLine {
  const o = c.origin;
  if (o.kind !== "ai") {
    return { line: c.line, kind: o.kind, session_key: null, agent: null, model: null };
  }
  // a bot commit has no session; its identity is the agent
  return {
    line: c.line,
    kind: "ai",
    session_key: o.session_key === "" ? null : o.session_key,
    agent: o.agent === "" ? null : o.agent,
    model: o.model === "" ? null : o.model,
  };
}

/** Files sorted by path, lines by number. */
function toFiles(classified: readonly ClassifiedLine[]): RenderedAttribution["files"] {
  const byPath = new Map<string, RenderedLine[]>();
  for (const c of classified) {
    byPath.set(c.path, [...(byPath.get(c.path) ?? []), toRendered(c)]);
  }
  return [...byPath]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, lines]) => ({ path, lines: lines.sort((a, b) => a.line - b.line) }));
}

/** AI lines over AI plus human lines: untracked lines (and commits of the other classes) stay out (07 M01, D10). */
function shareOf(classified: readonly ClassifiedLine[]): number | null {
  const ai = classified.filter((c) => c.origin.kind === "ai").length;
  const human = classified.filter((c) => c.origin.kind === "human").length;
  return ai + human === 0 ? null : ai / (ai + human);
}

/**
 * The base of an open PR's net diff: `merge_base(base branch tip, head)`; when that is the head itself (the branch is
 * part of the base) the PR's recorded `base_sha` is used instead (the same rule as T34's snapshot).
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
 * What a render depends on besides the head: the notes and the tracking class of the PR's commits (its own and landed).
 * An open PR is usually rendered before the CLI uploads its notes; the api compares this with the current value and has the
 * blob rendered again when a note arrived or a class changed. The api computes the same string (`routes/dashboard.ts`).
 */
const millis = (d: Date | null): number => (d === null ? 0 : d.getTime());

export function noteFingerprint(stores: Stores, org: Uuid, pr_id: Uuid): Promise<string> {
  return db.withOrg(stores, org, async (tx) => {
    const commits = tx
      .selectFrom("pr_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("pr_id", "=", pr_id)
      .union(
        tx
          .selectFrom("pr_landed_commits")
          .select("commit_sha")
          .where("org_id", "=", org)
          .where("pr_id", "=", pr_id),
      );
    const notes = await tx
      .selectFrom("notes")
      .select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.max("updated_at").as("t")])
      .where("org_id", "=", org)
      .where("commit_sha", "in", commits)
      .executeTakeFirstOrThrow();
    const tracking = await tx
      .selectFrom("repo_commits")
      .select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.max("updated_at").as("t")])
      .where("org_id", "=", org)
      .where("commit_sha", "in", commits)
      .executeTakeFirstOrThrow();
    return [notes.n, millis(notes.t), tracking.n, millis(tracking.t)].join(":");
  });
}

/** The commits the PR landed on its base branch (`pr_landed_commits`, T33). */
function landedCommits(stores: Stores, org: Uuid, pr_id: Uuid): Promise<string[]> {
  return db.withOrg(stores, org, async (tx) => {
    const rows = await tx
      .selectFrom("pr_landed_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("pr_id", "=", pr_id)
      .execute();
    return rows.map((r) => r.commit_sha);
  });
}

/**
 * The tip of the base branch just before the merge: the first parent of a merge commit; else the first parent of the
 * oldest landed commit (the one whose own parent is not landed), which is the squash commit itself or the first rebased
 * commit. Null when nothing says (no landed commits recorded).
 */
async function baseBefore(
  mirror: Mirror,
  merge: string,
  landed: readonly string[],
  method: string | null,
): Promise<string | null> {
  const { parents } = await mirror.commitInfo(merge);
  if (parents.length > 1) {
    return parents[0] ?? null;
  }
  if (landed.length === 0) {
    // a squash commit has the base tip as its parent; a rebase has no such commit, and a guess would be cached
    return method === "rebase" ? null : (parents[0] ?? null);
  }
  const infos = await Promise.all(landed.map((sha) => mirror.commitInfo(sha)));
  const set = new Set(landed);
  const oldest = infos.find((i) => i.parents[0] !== undefined && !set.has(i.parents[0]));
  return oldest?.parents[0] ?? null;
}

/**
 * True while a landed commit has a usable note that T24's `note_arrived` has not yet turned into `tracked` (the reconciled
 * note of a squash or rebase arrives with the upload): classified now its lines would be untracked, and the blob is cached
 * under the same key for 30 days. A commit with no note stays `pending` until the grace period and is not waited for.
 */
function trackingPending(stores: Stores, org: Uuid, repo_id: Uuid, commits: string[]): Promise<boolean> {
  return db.withOrg(stores, org, async (tx) => {
    const pending = await tx
      .selectFrom("repo_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("repo_id", "=", repo_id)
      .where("commit_sha", "in", commits)
      .where("tracking", "=", "pending")
      .execute();
    return (
      (
        await usableNoteSources(
          tx,
          org,
          pending.map((r) => r.commit_sha),
        )
      ).size > 0
    );
  });
}

export const handler: JobHandler = {
  kind: "pr_attribution_render",
  async run(ctx, payload): Promise<JobOutcome> {
    const parsed = jobs.prAttributionRenderPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid pr_attribution_render payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "pr_attribution_render needs an org" };
    }
    const { pr_id, head_sha } = parsed.data;
    const { stores } = ctx;
    const started = performance.now();
    const pr = await loadPullRequest(stores, org, pr_id);
    if (pr === undefined) {
      return { kind: "fail", reason: "pr not found" };
    }
    const state = prState.safeParse(pr.state);
    if (!state.success) {
      return { kind: "fail", reason: "unknown pr state" };
    }
    const method = mergeMethod.safeParse(pr.merge_method);
    // the blob of an older head is never read again: a merged PR is keyed by its merge commit, any other by its head
    const current = state.data === "merged" ? (pr.merge_commit_sha ?? pr.head_sha) : pr.head_sha;
    if (current !== head_sha) {
      ctx.log.info({ org_id: org, pr_id: pr.id, head_sha }, "pr attribution render skipped, the head moved");
      return { kind: "done" };
    }
    const fingerprint = await noteFingerprint(stores, org, pr.id);
    const mirror = await mirrorWith(ctx, pr.repo_id, head_sha, "head unavailable");
    if ("kind" in mirror) {
      return mirror;
    }

    let base: string;
    if (state.data === "merged") {
      const landed = await landedCommits(stores, org, pr.id);
      if (landed.length === 0 && ctx.attempt < LANDED_WAIT_ATTEMPTS) {
        return { kind: "retry", after_ms: 30_000, reason: "landed commits not recorded yet" };
      }
      if (
        landed.length > 0 &&
        ctx.attempt < TRACKING_WAIT_ATTEMPTS &&
        (await trackingPending(stores, org, pr.repo_id, landed))
      ) {
        return { kind: "retry", after_ms: 15_000, reason: "note of a landed commit not tracked yet" };
      }
      const before = await baseBefore(mirror, head_sha, landed, pr.merge_method);
      if (before === null) {
        return { kind: "fail", reason: "base of the merge not found" };
      }
      base = before;
    } else {
      base = await mergeBaseFor(mirror, pr, head_sha);
    }

    const files = await mirror.netAddedLines(base, head_sha, defaultIgnorePatterns());
    const total = countLines(files);
    const truncated = total > MAX_LINES;
    // a truncated PR lists no lines, so it needs no blame: its landed share is the one T34 stored on the PR
    const classified = truncated ? [] : await classifyLinesViaBlame(stores, mirror, head_sha, files, org);
    const share = state.data !== "merged" ? null : truncated ? pr.ai_share_landed : shareOf(classified);
    const rendered: RenderedAttribution = {
      pr_id: pr.id,
      repo_id: pr.repo_id,
      number: pr.number,
      title: pr.title,
      merge_method: method.success ? method.data : null,
      state: state.data,
      ai_share_landed: share,
      fingerprint,
      ...(truncated ? { truncated: true as const } : {}),
      files: truncated
        ? files
            .map((f) => ({ path: f.path, lines: [] }))
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        : toFiles(classified),
    };
    const bytes = Buffer.from(JSON.stringify(rendered), "utf8");
    await stores
      .blobContainer("cache")
      .put(attributionKey(org, pr.id, head_sha), bytes, { content_type: "application/json" });
    ctx.log.info(
      {
        org_id: org,
        pr_id: pr.id,
        head_sha,
        state: state.data,
        lines: total,
        truncated,
        bytes: bytes.length,
        duration_ms: Math.round(performance.now() - started),
      },
      "pr attribution rendered",
    );
    return { kind: "done" };
  },
};
