// Owned by T24 (09 section 6.2). `landed_scan {repo_id, before_sha, after_sha, push_id | null}`: every commit newly
// reachable from the default branch head lands (full ancestry, D36, ATT-001), gets its class (07 section 1.1) and,
// when tracked, bot or untracked, an `attribution_fact` job. Commits a force-push removed are un-landed (ATT-023).
// The watermark is `repos.landed_tip_sha` (T23 migration 2301). It is set by the initial scan (`before_sha` is the
// zero sha) and moved only forward by later scans; a live push scanned before the initial scan lands its commits but
// leaves the watermark NULL, so the initial scan still walks the history (review note T24-R2).
import { AppError, db, jobs, settings, type JobOutcome, type Tx, type Uuid } from "@gitai/core";
import { GitError, type CommitInfo, type Mirror } from "@gitai/gitops";
import { sql } from "kysely";
import { z } from "zod";
import {
  classifyCommit,
  ensureAgentIdentitiesSeeded,
  resolvePersonByEmail,
  trackCommitsWithNotes,
  usableNoteSources,
  type ClassResult,
} from "../attribution.js";
import { ensureFresh, ZERO_SHA } from "../mirrors.js";
import type { JobCtx, JobHandler } from "./types.js";

const BATCH = 500;
/** Commits classified at once: merges run `git diff-tree --cc`, the rest only cached lookups (09 section 10.8 TS8). */
const CONCURRENCY = 4;
const DAY_MS = 86_400_000;
/** When the old tip's objects are gone, landed commits of this window are checked one by one instead. */
const UNLAND_WINDOW_MS = 30 * DAY_MS;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const FACT_CLASSES = new Set(["tracked", "bot", "untracked"]);

/** Thrown when the job's signal aborts mid-scan; becomes `retry` (the rows written so far are kept and skipped). */
class Interrupted extends Error {}

function checkSignal(ctx: JobCtx): void {
  if (ctx.signal.aborted) {
    throw new Interrupted("landed_scan interrupted");
  }
}

export const handler: JobHandler = {
  kind: "landed_scan",
  // a first scan walks up to `github_backfill_days` of history; below the runtime's 35-minute stale window (T05-R8)
  timeout_ms: 1_800_000,
  async run(ctx, payload) {
    const parsed = jobs.landedScanPayload.safeParse(payload);
    if (!parsed.success || !SHA.test(parsed.data.after_sha)) {
      return { kind: "fail", reason: "invalid landed_scan payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "landed_scan needs an org" };
    }
    try {
      return await scan(ctx, org, parsed.data);
    } catch (e) {
      if (e instanceof AppError && e.kind === "not_found") {
        return { kind: "retry", after_ms: 30_000, reason: "landed_scan: head commit not in the mirror yet" };
      }
      if (e instanceof Interrupted) {
        return { kind: "retry", after_ms: 60_000, reason: e.message };
      }
      throw e;
    }
  },
};

async function scan(ctx: JobCtx, org: Uuid, p: jobs.LandedScanPayload): Promise<JobOutcome> {
  await ensureAgentIdentitiesSeeded(ctx.stores);
  const repo = await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .selectFrom("repos")
      .select(["landed_tip_sha", "default_branch"])
      .where("id", "=", p.repo_id)
      .executeTakeFirst(),
  );
  if (repo === undefined) {
    ctx.log.warn({ org_id: org, repo_id: p.repo_id }, "landed_scan: repo not found in the org");
    return { kind: "done" };
  }
  const mirror = await ensureFresh(ctx, p.repo_id, p.after_sha, 0);
  const now = ctx.stores.clock.now();
  const read = repo.landed_tip_sha;
  const knownTip = read !== null && SHA.test(read) && (await mirror.hasCommit(read)) ? read : null;
  if (await isStale(mirror, p, knownTip, repo.default_branch)) {
    ctx.log.info({ org_id: org, repo_id: p.repo_id, after_sha: p.after_sha }, "landed_scan: stale, skipped");
    return { kind: "done" };
  }
  const before =
    p.before_sha !== ZERO_SHA && SHA.test(p.before_sha) && (await mirror.hasCommit(p.before_sha));
  // live: from the watermark, or before the initial scan from the push's own `before`; otherwise initial mode
  const from = knownTip ?? (read === null && before ? p.before_sha : null);
  let dropped = 0;
  if (from !== null) {
    dropped = await unlandFrom(ctx, org, p.repo_id, mirror, from, p.after_sha, now);
  } else if (read !== null) {
    dropped = await unlandRecent(ctx, org, p.repo_id, mirror, p.after_sha, now);
  }

  let shas: string[];
  let landedAt: (sha: string) => Date;
  if (from !== null) {
    shas = await mirror.revListNew(p.after_sha, [from]);
    const at = await pushTime(ctx, org, p.push_id, now);
    landedAt = () => at;
  } else {
    // initial mode (also when the old tip's objects are gone): history inside the backfill window
    const days = await db.withOrg(ctx.stores, org, (tx) =>
      settings.value(tx, org, "github_backfill_days", z.number().int().positive()),
    );
    const boundary = await mirror.revListBefore(p.after_sha, new Date(now.getTime() - days * DAY_MS));
    shas = await mirror.revListNew(p.after_sha, boundary === null ? [] : [boundary]);
    const at = await initialLandingTimes(ctx, mirror, p.after_sha, boundary);
    landedAt = (sha) => at.get(sha) ?? now;
  }

  let landed = 0;
  let facts = 0;
  for (let i = 0; i < shas.length; i += BATCH) {
    checkSignal(ctx);
    const r = await landBatch(ctx, org, p.repo_id, mirror, shas.slice(i, i + BATCH), landedAt, now);
    landed += r.landed;
    facts += r.facts;
  }
  // the watermark is written by the initial scan and moved forward by later scans (R1, R2)
  const tip =
    read !== null || from === null
      ? await advanceTip(ctx, org, p.repo_id, mirror, read, p.after_sha)
      : "kept";
  ctx.log.info(
    { org_id: org, repo_id: p.repo_id, after_sha: p.after_sha, new_commits: landed, dropped, facts, tip },
    "landed scan",
  );
  return tip === "conflict"
    ? { kind: "retry", after_ms: 5_000, reason: "landed_scan: the watermark moved meanwhile" }
    : { kind: "done" };
}

/**
 * A delayed job must neither un-land nor move the watermark back (review notes T24-R1, F1). Stale: (1) its head is a
 * strict ancestor of the watermark and its `before` is not the watermark (a delayed forward push; a rewind force-push
 * and repo_sync's catch-up both start from the watermark); or (2) its head is no longer on the default branch the
 * mirror just fetched (a push that a later force-push replaced). A branch the mirror does not have skips rule 2.
 */
async function isStale(
  mirror: Mirror,
  p: jobs.LandedScanPayload,
  knownTip: string | null,
  default_branch: string,
): Promise<boolean> {
  if (
    knownTip !== null &&
    knownTip !== p.after_sha &&
    p.before_sha !== knownTip &&
    (await isAncestor(mirror, p.after_sha, knownTip))
  ) {
    return true;
  }
  let head: string | null;
  try {
    head = await mirror.resolve(`refs/heads/${default_branch}`);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    head = null; // a branch name git refuses: rule 2 does not apply
  }
  return head !== null && head !== p.after_sha && !(await isAncestor(mirror, p.after_sha, head));
}

/** `a` is an ancestor of `b`; a commit the mirror lacks is an ancestor of nothing. */
async function isAncestor(mirror: Mirror, a: string, b: string): Promise<boolean> {
  try {
    return await mirror.isAncestor(a, b);
  } catch (e) {
    if (e instanceof GitError && e.code === "command") {
      return false;
    }
    throw e;
  }
}

/**
 * Lands one batch: commits this repo already has as landed are skipped (that is the persisted progress of an
 * interrupted scan, and a rescan writes nothing); the rest are read with one `git show`, classified with one note
 * lookup for the batch, upserted in one transaction, and queued for facts.
 */
async function landBatch(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  mirror: Mirror,
  batch: string[],
  landedAt: (sha: string) => Date,
  now: Date,
): Promise<{ landed: number; facts: number }> {
  const { todo, sources } = await db.withOrg(ctx.stores, org, async (tx) => {
    const done = new Set(
      (
        await tx
          .selectFrom("repo_commits")
          .select("commit_sha")
          .where("org_id", "=", org)
          .where("repo_id", "=", repo_id)
          .where("landed", "=", true)
          .where("commit_sha", "in", batch)
          .execute()
      ).map((r) => r.commit_sha),
    );
    const todo = batch.filter((s) => !done.has(s));
    return { todo, sources: await usableNoteSources(tx, org, todo) };
  });
  if (todo.length === 0) {
    return { landed: 0, facts: 0 };
  }
  const infos = await commitInfos(mirror, todo);
  const rows = await mapLimit(infos, CONCURRENCY, async (info) => ({
    info,
    person: await resolvePersonByEmail(ctx.stores, org, info.author_email, now),
    cls: await classifyCommit(ctx.stores, org, mirror, info, sources.get(info.sha) ?? null),
    landed_at: landedAt(info.sha),
  }));
  const facts = await db.withOrg(ctx.stores, org, async (tx) => {
    const queue = new Set<string>();
    for (const r of rows) {
      const tracking = await upsertLanded(tx, org, repo_id, r.info, r.person, r.cls, r.landed_at, now);
      if (FACT_CLASSES.has(tracking)) {
        queue.add(r.info.sha);
      }
    }
    // A note stored under another org (the author's home org) is readable for this org only once the commit is in
    // this org's `repo_commits`, so classification before the upsert could not see it (ORG-005).
    for (const changed of await trackCommitsWithNotes(tx, org, { repo_id, shas: todo })) {
      queue.add(changed.commit_sha);
    }
    for (const sha of queue) {
      await jobs.enqueue(tx, org, jobs.newJob.attributionFact(repo_id, sha), now);
    }
    return queue.size;
  });
  return { landed: todo.length, facts };
}

const COMMIT_FORMAT =
  "%H%x00%P%x00%an%x00%ae%x00%ce%x00%aI%x00%cI%x00%s%x00%(trailers:unfold=true,separator=%x1f)%x1e";

/**
 * `CommitInfo` of many commits with one `git show -s` (review note T24-R6) instead of a process per commit. The format
 * and field parsing are those of `Mirror.commitInfo` (T07); a record that does not parse falls back to it.
 */
async function commitInfos(mirror: Mirror, shas: string[]): Promise<CommitInfo[]> {
  const out = await mirror.git(["show", "-s", "--no-color", `--format=${COMMIT_FORMAT}`, ...shas, "--"]);
  const parsed = new Map<string, CommitInfo>();
  for (const record of out.split("\x1e")) {
    const f = record.replace(/^\n+/, "").split("\0");
    const [H, P, an, ae, ce, aI, cI, s, trailers] = f;
    if (f.length !== 9 || H === undefined || P === undefined || an === undefined || ae === undefined) {
      continue;
    }
    const authored_at = new Date(aI ?? "");
    const committed_at = new Date(cI ?? "");
    if (Number.isNaN(authored_at.getTime()) || Number.isNaN(committed_at.getTime())) {
      continue;
    }
    const pairs: [string, string][] = [];
    for (const entry of (trailers ?? "").split("\x1f")) {
      const at = entry.indexOf(": ");
      if (at > 0) pairs.push([entry.slice(0, at).trim(), entry.slice(at + 2).trim()]);
    }
    parsed.set(H, {
      sha: H,
      parents: P === "" ? [] : P.split(" "),
      author_name: an,
      author_email: ae,
      committer_email: ce ?? "",
      authored_at,
      committed_at,
      subject: s ?? "",
      trailers: pairs,
    });
  }
  const infos: CommitInfo[] = [];
  for (const sha of shas) {
    infos.push(parsed.get(sha) ?? (await mirror.commitInfo(sha)));
  }
  return infos;
}

/**
 * Moves `repos.landed_tip_sha` from `read` to `after` (compare and set). If another scan moved it meanwhile: a newer
 * descendant of `after` is kept, an older ancestor is moved forward, anything else is a conflict and the job retries
 * with a fresh view (parallel scans, review note T24-R1).
 */
export async function advanceTip(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  mirror: Mirror,
  read: string | null,
  after: string,
): Promise<"moved" | "kept" | "conflict"> {
  let expected = read;
  for (let round = 0; round < 3; round++) {
    if (expected === after) {
      return "kept";
    }
    const moved = await db.withOrg(ctx.stores, org, async (tx) => {
      const r = await sql`UPDATE repos SET landed_tip_sha = ${after}
        WHERE id = ${repo_id} AND landed_tip_sha IS NOT DISTINCT FROM ${expected}`.execute(tx);
      return Number(r.numAffectedRows ?? 0n) > 0;
    });
    if (moved) {
      return "moved";
    }
    const current = await db.withOrg(
      ctx.stores,
      org,
      async (tx) =>
        (await tx.selectFrom("repos").select("landed_tip_sha").where("id", "=", repo_id).executeTakeFirst())
          ?.landed_tip_sha ?? null,
    );
    if (current !== null && current !== after && (await isAncestor(mirror, after, current))) {
      return "kept";
    }
    if (current !== null && current !== after && !(await isAncestor(mirror, current, after))) {
      return "conflict";
    }
    expected = current;
  }
  return "conflict";
}

/** `pushes.pushed_at` of the push that landed the commits, else now. */
async function pushTime(ctx: JobCtx, org: Uuid, push_id: Uuid | null, now: Date): Promise<Date> {
  if (push_id === null) {
    return now;
  }
  const push = await db.withOrg(ctx.stores, org, (tx) =>
    tx.selectFrom("pushes").select("pushed_at").where("id", "=", push_id).executeTakeFirst(),
  );
  return push?.pushed_at ?? now;
}

/**
 * Landing time of history that no push landed (ATT-002, 09 section 10 G28 item 3): walking the first-parent chain from
 * the boundary to the head, oldest first, each first-parent commit lands at its own commit time, and a merge also lands
 * every commit it brought in that has no time yet (so a commit reachable through several merges keeps the earliest).
 * Commit infos are read in batches; the signal is checked on every batch and merge.
 */
async function initialLandingTimes(
  ctx: JobCtx,
  mirror: Mirror,
  head: string,
  boundary: string | null,
): Promise<Map<string, Date>> {
  const chain =
    boundary === null
      ? (await mirror.git(["rev-list", "--reverse", "--first-parent", head, "--"]))
          .split("\n")
          .filter((l) => l !== "")
      : await mirror.firstParentChain(boundary, head);
  const at = new Map<string, Date>();
  for (let i = 0; i < chain.length; i += BATCH) {
    checkSignal(ctx);
    for (const ci of await commitInfos(mirror, chain.slice(i, i + BATCH))) {
      if (!at.has(ci.sha)) {
        at.set(ci.sha, ci.committed_at);
      }
      const [first] = ci.parents;
      if (ci.parents.length >= 2 && first !== undefined) {
        checkSignal(ctx);
        for (const sha of await mirror.revListNew(ci.sha, boundary === null ? [first] : [first, boundary])) {
          if (!at.has(sha)) {
            at.set(sha, ci.committed_at);
          }
        }
      }
    }
  }
  return at;
}

/**
 * Un-lands the commits reachable from the old tip `from` but not from `after` (a force-push, ATT-023) and queues
 * `attribution_fact` for them, which deletes their facts.
 */
async function unlandFrom(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  mirror: Mirror,
  from: string,
  after: string,
  now: Date,
): Promise<number> {
  if (await isAncestor(mirror, from, after)) {
    return 0;
  }
  return markUnlanded(ctx, org, repo_id, await mirror.revListNew(from, [after]), now);
}

/**
 * The old tip's objects are gone: every commit landed in the last 30 days is checked against the new head (one git
 * call per commit; a commit missing from the mirror is not reachable).
 */
async function unlandRecent(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  mirror: Mirror,
  after: string,
  now: Date,
): Promise<number> {
  const recent = await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .selectFrom("repo_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("repo_id", "=", repo_id)
      .where("landed", "=", true)
      .where("landed_at", ">", new Date(now.getTime() - UNLAND_WINDOW_MS))
      .execute(),
  );
  const dropped: string[] = [];
  for (const { commit_sha } of recent) {
    checkSignal(ctx);
    if (!SHA.test(commit_sha) || !(await isAncestor(mirror, commit_sha, after))) {
      dropped.push(commit_sha);
    }
  }
  return markUnlanded(ctx, org, repo_id, dropped, now);
}

async function markUnlanded(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  dropped: string[],
  now: Date,
): Promise<number> {
  if (dropped.length === 0) {
    return 0;
  }
  return db.withOrg(ctx.stores, org, async (tx) => {
    const r = await sql<{ commit_sha: string }>`
      UPDATE repo_commits SET landed = false, landed_at = NULL
      WHERE org_id = ${org} AND repo_id = ${repo_id} AND commit_sha = ANY(${dropped}::text[]) AND landed
      RETURNING commit_sha`.execute(tx);
    for (const row of r.rows) {
      await jobs.enqueue(tx, org, jobs.newJob.attributionFact(repo_id, row.commit_sha), now);
    }
    return r.rows.length;
  });
}

/**
 * Upserts the landed commit (T24 task file step 6.7). A `tracked` row stays tracked; a commit the sweep already made
 * `untracked`, `bot` or `automation` is not set back to `pending`; `created_by_platform` and `first_pushed_at` are
 * never touched. Only rows not yet landed reach it (`landBatch`). Returns the row's class.
 */
async function upsertLanded(
  tx: Tx,
  org: Uuid,
  repo_id: Uuid,
  info: CommitInfo,
  person: Uuid | null,
  cls: ClassResult,
  landed_at: Date,
  now: Date,
): Promise<string> {
  const tracking = sql`(CASE
      WHEN repo_commits.tracking = 'tracked' THEN 'tracked'
      WHEN EXCLUDED.tracking = 'pending' AND repo_commits.tracking IN ('untracked', 'bot', 'automation')
        THEN repo_commits.tracking
      ELSE EXCLUDED.tracking END)`;
  const r = await sql<{ tracking: string }>`
    INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, author_person_id, committer_email,
        authored_at, committed_at, parent_count, subject, trailers, landed, landed_at, created_by_platform,
        tracking, tracking_source, bot_identity, combined_diff_lines, pending_since)
    VALUES (${org}, ${repo_id}, ${info.sha}, lower(${info.author_email}), ${person}, lower(${info.committer_email}),
        ${info.authored_at}, ${info.committed_at}, ${info.parents.length}, ${info.subject},
        ${JSON.stringify(info.trailers)}::jsonb, true, ${landed_at}, false,
        ${cls.tracking}, ${cls.tracking_source}, ${cls.bot_identity}, ${cls.combined_diff_lines},
        CASE WHEN ${cls.tracking} = 'pending' THEN ${now}::timestamptz END)
    ON CONFLICT (org_id, repo_id, commit_sha) DO UPDATE SET
        landed = true,
        landed_at = COALESCE(repo_commits.landed_at, EXCLUDED.landed_at),
        author_email = COALESCE(repo_commits.author_email, EXCLUDED.author_email),
        committer_email = COALESCE(repo_commits.committer_email, EXCLUDED.committer_email),
        authored_at = COALESCE(repo_commits.authored_at, EXCLUDED.authored_at),
        committed_at = COALESCE(repo_commits.committed_at, EXCLUDED.committed_at),
        parent_count = EXCLUDED.parent_count, subject = EXCLUDED.subject, trailers = EXCLUDED.trailers,
        author_person_id = COALESCE(repo_commits.author_person_id, EXCLUDED.author_person_id),
        tracking = ${tracking},
        tracking_source = CASE WHEN ${tracking} = 'tracked'
                               THEN COALESCE(EXCLUDED.tracking_source, repo_commits.tracking_source) END,
        bot_identity = CASE WHEN ${tracking} <> 'bot' THEN NULL
                            WHEN EXCLUDED.tracking = 'bot' THEN EXCLUDED.bot_identity
                            ELSE repo_commits.bot_identity END,
        combined_diff_lines = EXCLUDED.combined_diff_lines,
        pending_since = CASE WHEN ${tracking} = 'pending'
                             THEN COALESCE(repo_commits.pending_since, EXCLUDED.pending_since) END
    RETURNING tracking`.execute(tx);
  return r.rows[0]?.tracking ?? cls.tracking;
}

/** `fn` over `items` with at most `limit` running at once; results in input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  const next = items.entries();
  const worker = async (): Promise<void> => {
    for (const [i, item] of next) {
      out[i] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
