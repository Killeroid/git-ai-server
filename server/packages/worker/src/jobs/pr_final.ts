// Owned by T34 (09 section 6.2). `pr_final {pr_id}`: when a PR closes, the peak, landed and rejected AI lines per
// session in ClickHouse `fact_pr_final` (funnel stage 3, 07 M14) and the PR's AI shares on `pull_requests` (FUN-004 to
// FUN-009; T30 copies the shares to `fact_pr`, 09 section 10 E3). A reopened PR gets its rows deleted (G29, FUN-008).
import { defaultIgnorePatterns } from "@gitai/compat";
import { ch, db, jobs, type Stores, type Uuid } from "@gitai/core";
import type { Mirror } from "@gitai/gitops";
import { z } from "zod";
import { classifyLinesViaBlame, usableNoteSources } from "../attribution.js";
import {
  countOrigins,
  insertSnapshot,
  loadPullRequest,
  mirrorWith,
  snapshot,
  type PullRequestRow,
  type SnapshotCounts,
} from "./pr_snapshot.js";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

/** The waits below stay under the queue's max_attempts (10): a non-planned retry counts toward it. Waits for T33 to set `merge_method` (it enqueues this job only after it did), then gives up. */
const METHOD_WAIT_ATTEMPTS = 8;
/** Waits for the merge push of a rebase merge (`before_sha`), then gives up. */
const PUSH_WAIT_ATTEMPTS = 8;
/** Waits for T24's `note_arrived` to track a commit the merge created, then classifies it as it stands. */
const TRACKING_WAIT_ATTEMPTS = 6;
/** At most this many created commits are checked (a rebase of a very long PR is not waited for). */
const TRACKING_CHECK_LIMIT = 500;

interface Peak {
  session_key: string;
  agent: string;
  model: string;
  ai_lines: number;
}

/** What the snapshots of a PR say: per-session peaks and the AI plus human lines of its last snapshot. */
export interface SnapshotSummary {
  peaks: Peak[];
  last_ai_human_lines: number;
}

export interface FinalRow {
  session_key: string;
  agent: string;
  model: string;
  peak_ai_lines: number;
  landed_ai_lines: number;
  rejected_ai_lines: number;
  landed_human_lines: number;
}

export interface FinalResult {
  rows: FinalRow[];
  landed_lines: number;
  landed_ai_lines: number;
  ai_share_landed: number | null;
  ai_share_peak: number | null;
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/**
 * Peak, landed and rejected per session plus the PR shares (FUN-004 to FUN-009). `landed` is null for a PR closed
 * without merging: it lands nothing. A session seen only in the landed lines, or landing more than its peak (lines
 * added after the last snapshot), has `peak = landed`; `rejected = max(0, peak - landed)`. `ai_share_landed` is
 * landed AI / (landed AI + landed human), untracked lines excluded (07 M01); `ai_share_peak` is the sum of the peaks
 * over the AI plus human lines of the last snapshot, which is never smaller than the peaks (a share stays at most 1).
 */
export function computeFinal(snapshots: SnapshotSummary, landed: SnapshotCounts | null): FinalResult {
  const sessions = new Map<string, FinalRow>();
  for (const p of snapshots.peaks) {
    sessions.set(p.session_key, {
      session_key: p.session_key,
      agent: p.agent,
      model: p.model,
      peak_ai_lines: p.ai_lines,
      landed_ai_lines: 0,
      rejected_ai_lines: 0,
      landed_human_lines: 0,
    });
  }
  for (const l of landed?.sessions ?? []) {
    const row = sessions.get(l.session_key) ?? {
      session_key: l.session_key,
      agent: l.agent,
      model: l.model,
      peak_ai_lines: 0,
      landed_ai_lines: 0,
      rejected_ai_lines: 0,
      landed_human_lines: 0,
    };
    row.landed_ai_lines = l.ai_lines;
    sessions.set(l.session_key, row);
  }
  const rows = [...sessions.values()].sort((a, b) => a.session_key.localeCompare(b.session_key));
  for (const r of rows) {
    r.peak_ai_lines = Math.max(r.peak_ai_lines, r.landed_ai_lines);
    r.rejected_ai_lines = r.peak_ai_lines - r.landed_ai_lines;
  }
  const peak_ai = sum(rows.map((r) => r.peak_ai_lines));
  const landed_ai_lines = sum(rows.map((r) => r.landed_ai_lines));
  const landed_human = landed?.human_lines ?? 0;
  const tracked_landed = landed_ai_lines + landed_human;
  const peak_denominator = Math.max(peak_ai, snapshots.last_ai_human_lines);
  return {
    rows: [
      ...rows,
      {
        session_key: "",
        agent: "",
        model: "",
        peak_ai_lines: 0,
        landed_ai_lines: 0,
        rejected_ai_lines: 0,
        landed_human_lines: landed_human,
      },
    ],
    landed_lines: tracked_landed + (landed?.untracked_lines ?? 0),
    landed_ai_lines,
    ai_share_landed: landed === null || tracked_landed === 0 ? null : landed_ai_lines / tracked_landed,
    ai_share_peak: peak_denominator === 0 ? null : peak_ai / peak_denominator,
  };
}

const snapshotRow = z.object({
  head_sha: z.string(),
  snapshot_at: z.string(),
  session_key: z.string(),
  agent: z.string(),
  model: z.string(),
  ai_lines: z.number(),
  human_lines: z.number(),
});

/** Reads the PR's snapshots (`FINAL`, 09 section 10 C2) and reduces them to peaks and the last snapshot's size. */
async function readSnapshots(
  stores: Stores,
  org: Uuid,
  pr: PullRequestRow,
): Promise<SnapshotSummary & { rows: number }> {
  const res = await stores.ch.query({
    query:
      "SELECT head_sha, toString(snapshot_at) AS snapshot_at, session_key, agent, model, ai_lines, human_lines " +
      "FROM fact_pr_snapshot FINAL WHERE org_id = {org:UUID} AND pr_id = {pr:UUID}",
    query_params: { org, pr: pr.id },
    format: "JSONEachRow",
  });
  const rows = z.array(snapshotRow).parse(await res.json());
  // the last snapshot: the one at the PR's head, else the newest
  const newest = rows.reduce<(typeof rows)[number] | undefined>(
    (m, r) => (m === undefined || r.snapshot_at > m.snapshot_at ? r : m),
    undefined,
  );
  const last_head = rows.some((r) => r.head_sha === pr.head_sha) ? pr.head_sha : newest?.head_sha;
  const last = rows.filter((r) => r.head_sha === last_head);
  const peaks = new Map<string, Peak>();
  for (const r of rows) {
    if (r.session_key === "") {
      continue;
    }
    const p = peaks.get(r.session_key);
    peaks.set(r.session_key, {
      session_key: r.session_key,
      agent: p?.agent ?? r.agent,
      model: p?.model ?? r.model,
      ai_lines: Math.max(p?.ai_lines ?? 0, r.ai_lines),
    });
  }
  return {
    rows: rows.length,
    peaks: [...peaks.values()],
    last_ai_human_lines: sum(last.map((r) => r.ai_lines + r.human_lines)),
  };
}

const finalSessionKeys = async (stores: Stores, org: Uuid, pr_id: Uuid): Promise<string[]> => {
  const res = await stores.ch.query({
    query: "SELECT session_key FROM fact_pr_final FINAL WHERE org_id = {org:UUID} AND pr_id = {pr:UUID}",
    query_params: { org, pr: pr_id },
    format: "JSONEachRow",
  });
  return (await res.json<{ session_key: string }>()).map((r) => r.session_key);
};

/** FUN-008, G29: a reopened PR has no final rows and no PR shares until it closes again. */
async function clearFinal(ctx: JobCtx, org: Uuid, pr: PullRequestRow): Promise<JobOutcome> {
  if ((await finalSessionKeys(ctx.stores, org, pr.id)).length > 0) {
    await ch.exec(ctx.stores, "DELETE FROM fact_pr_final WHERE org_id = {org:UUID} AND pr_id = {pr:UUID}", {
      org,
      pr: pr.id,
    });
  }
  await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .updateTable("pull_requests")
      .set({ ai_share_landed: null, ai_share_peak: null, landed_lines: null, landed_ai_lines: null })
      .where("org_id", "=", org)
      .where("id", "=", pr.id)
      .where((eb) =>
        eb.or([
          eb("ai_share_landed", "is not", null),
          eb("ai_share_peak", "is not", null),
          eb("landed_lines", "is not", null),
          eb("landed_ai_lines", "is not", null),
        ]),
      )
      .execute(),
  );
  ctx.log.info({ org_id: org, pr_id: pr.id, state: pr.state }, "pr final cleared");
  return { kind: "done" };
}

/** The tip of the base branch just before the merge (09 section 10 D5): the first parent, or the push's `before_sha`. */
async function baseBefore(
  ctx: JobCtx,
  org: Uuid,
  pr: PullRequestRow,
  merge: string,
  method: string,
  parents: string[],
): Promise<string | null> {
  if (method !== "rebase") {
    return parents[0] ?? null;
  }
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

/**
 * True while a commit the merge created has a usable note that T24 has not yet turned into `tracked` (the reconciled
 * note of a squash or rebase arrives with the upload, `note_arrived` follows): classified now, its lines would be
 * untracked. A commit without a note stays `pending` until the grace period and is not waited for.
 */
async function trackingPending(
  ctx: JobCtx,
  org: Uuid,
  pr: PullRequestRow,
  mirror: Mirror,
  merge: string,
  before: string,
): Promise<boolean> {
  const created = (await mirror.revListNew(merge, [before])).slice(0, TRACKING_CHECK_LIMIT);
  if (created.length === 0) {
    return false;
  }
  return db.withOrg(ctx.stores, org, async (tx) => {
    const pending = await tx
      .selectFrom("repo_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("repo_id", "=", pr.repo_id)
      .where("commit_sha", "in", created)
      .where("tracking", "=", "pending")
      .execute();
    const noted = await usableNoteSources(
      tx,
      org,
      pending.map((r) => r.commit_sha),
    );
    return noted.size > 0;
  });
}

/** The lines the merge added to the base branch, classified by blame at the merge commit; or the outcome to wait with. */
async function landedCounts(
  ctx: JobCtx,
  org: Uuid,
  pr: PullRequestRow,
): Promise<SnapshotCounts | JobOutcome> {
  if (pr.merge_method === null) {
    return ctx.attempt >= METHOD_WAIT_ATTEMPTS
      ? { kind: "fail", reason: "merge_method not set" }
      : { kind: "retry", after_ms: 60_000, reason: "merge_method not set" };
  }
  if (pr.merge_commit_sha === null) {
    return { kind: "fail", reason: "merged pr has no merge_commit_sha" };
  }
  const merge = pr.merge_commit_sha;
  const mirror = await mirrorWith(ctx, pr.repo_id, merge, "merge commit unavailable");
  if ("kind" in mirror) {
    return mirror;
  }
  const { parents } = await mirror.commitInfo(merge);
  const before = await baseBefore(ctx, org, pr, merge, pr.merge_method, parents);
  if (before === null) {
    return ctx.attempt >= PUSH_WAIT_ATTEMPTS
      ? { kind: "fail", reason: "merge push not recorded" }
      : { kind: "retry", after_ms: 60_000, reason: "merge push not recorded" };
  }
  if (ctx.attempt < TRACKING_WAIT_ATTEMPTS && (await trackingPending(ctx, org, pr, mirror, merge, before))) {
    return { kind: "retry", after_ms: 15_000, reason: "note of a merge commit not tracked yet" };
  }
  const files = await mirror.netAddedLines(before, merge, defaultIgnorePatterns());
  return countOrigins(await classifyLinesViaBlame(ctx.stores, mirror, merge, files, org));
}

/** False when the PR was reopened (or removed) while the job ran: its final rows must not be written (G29). */
export function stillSettled(
  fresh: Pick<PullRequestRow, "state"> | undefined,
  pr: Pick<PullRequestRow, "state">,
): boolean {
  return fresh?.state === pr.state;
}

const isOutcome = (x: SnapshotCounts | JobOutcome): x is JobOutcome => "kind" in x;

export const handler: JobHandler = {
  kind: "pr_final",
  async run(ctx, payload) {
    const parsed = jobs.prFinalPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid pr_final payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "pr_final needs an org" };
    }
    const started = performance.now();
    const pr = await loadPullRequest(ctx.stores, org, parsed.data.pr_id);
    if (pr === undefined) {
      return { kind: "fail", reason: "pr not found" };
    }
    if (pr.state === "open") {
      return clearFinal(ctx, org, pr);
    }

    // a PR with no snapshot (merged before the stack saw it) is snapshotted at its last head first
    let snapshots = await readSnapshots(ctx.stores, org, pr);
    if (snapshots.rows === 0 && pr.head_sha !== null) {
      const mirror = await mirrorWith(ctx, pr.repo_id, pr.head_sha, "head unavailable");
      if ("kind" in mirror) {
        // the head is gone for good (force-pushed away and collected): the final runs on what exists
        if (mirror.kind === "retry") {
          return mirror;
        }
      } else {
        await insertSnapshot(
          ctx.stores,
          pr,
          pr.head_sha,
          await snapshot(ctx.stores, mirror, pr, pr.head_sha),
        );
        snapshots = await readSnapshots(ctx.stores, org, pr);
      }
    }

    let landed: SnapshotCounts | null = null;
    if (pr.state === "merged") {
      const counted = await landedCounts(ctx, org, pr);
      if (isOutcome(counted)) {
        return counted;
      }
      landed = counted;
    }
    const result = computeFinal(snapshots, landed);

    // a reopen that arrived while this ran has already cleared the rows: writing now would bring them back
    if (!stillSettled(await loadPullRequest(ctx.stores, org, pr.id), pr)) {
      ctx.log.info({ org_id: org, pr_id: pr.id }, "pr final skipped, the PR changed state");
      return { kind: "done" };
    }
    const now = ctx.stores.clock.now();
    const closed_at = pr.closed_at ?? pr.merged_at ?? now;
    const stale = (await finalSessionKeys(ctx.stores, org, pr.id)).filter(
      (key) => !result.rows.some((r) => r.session_key === key),
    );
    await ch.insertRows(
      ctx.stores,
      "fact_pr_final",
      result.rows.map((r) => ({
        org_id: org,
        repo_id: pr.repo_id,
        pr_id: pr.id,
        outcome: pr.state === "merged" ? "merged" : "closed",
        merge_method: pr.merge_method ?? "",
        closed_at: closed_at.toISOString(),
        ...r,
        computed_at: now.toISOString(),
      })),
    );
    if (stale.length > 0) {
      // a session that no longer appears (a note arrived late): its old row would otherwise survive the replacement
      await ch.exec(
        ctx.stores,
        "DELETE FROM fact_pr_final WHERE org_id = {org:UUID} AND pr_id = {pr:UUID} AND session_key IN {keys:Array(String)}",
        { org, pr: pr.id, keys: stale },
      );
    }
    await storeShares(ctx, org, pr, result);
    ctx.log.info(
      {
        org_id: org,
        pr_id: pr.id,
        outcome: pr.state,
        sessions: result.rows.length - 1,
        peak_ai_lines: sum(result.rows.map((r) => r.peak_ai_lines)),
        landed_ai_lines: result.landed_ai_lines,
        landed_lines: result.landed_lines,
        duration_ms: Math.round(performance.now() - started),
      },
      "pr final stored",
    );
    return { kind: "done" };
  },
};

const same = (a: number | null, b: number | null): boolean =>
  a === b || (a !== null && b !== null && Math.fround(a) === Math.fround(b));

/** FUN-009: the PR columns, written only when a value changes (a re-run leaves the row, and its `updated_at`, alone). */
async function storeShares(ctx: JobCtx, org: Uuid, pr: PullRequestRow, r: FinalResult): Promise<void> {
  const next = {
    landed_lines: r.landed_lines,
    landed_ai_lines: r.landed_ai_lines,
    ai_share_landed: r.ai_share_landed === null ? null : Math.fround(r.ai_share_landed),
    ai_share_peak: r.ai_share_peak === null ? null : Math.fround(r.ai_share_peak),
  };
  if (
    pr.landed_lines === next.landed_lines &&
    pr.landed_ai_lines === next.landed_ai_lines &&
    same(pr.ai_share_landed, next.ai_share_landed) &&
    same(pr.ai_share_peak, next.ai_share_peak)
  ) {
    return;
  }
  await db.withOrg(ctx.stores, org, (tx) =>
    tx.updateTable("pull_requests").set(next).where("org_id", "=", org).where("id", "=", pr.id).execute(),
  );
}
