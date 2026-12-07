// Owned by T26 (09 section 6.2). Imports up to `github_backfill_days` of GitHub history for one repo (PRs, commits,
// reviews, comments, threads, timeline, check runs, deployments) through T25's normalization functions, so backfilled
// rows equal webhook rows (GH-024, GH-025, GH-026, MET-046). It runs again daily with a 2 day `since` (GH-043).
//
// Resumable: `backfill_progress` (migration 2601) holds the stage and the next page URL per repo and `since`. A PR is
// written in one transaction after all its API calls, so a stop never leaves half a PR. Idempotent: a finished
// backfill is `done` without a call. Rate limits keep 500 requests in reserve for live jobs (GH-027).
import {
  AppError,
  audit,
  db,
  jobs,
  type Database,
  type JobOutcome,
  type JsonValue,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { sql, type Updateable } from "kysely";
import { z } from "zod";
import { GhError, installationForRepo, normalize, type GhPage } from "../github/index.js";
import type { JobCtx, JobHandler } from "./types.js";

/** The handler's own limit, well below the runtime's 35 minute stale window (T05-R8); a run ends long before it. */
const TIMEOUT_MS = 30 * 60_000;
/**
 * A run works for at most this long and then yields with a planned retry, so a re-claim lets live jobs (priority 0)
 * go first and no worker slot is held for long (R3).
 */
const SLICE_MS = 120_000;
/** Requests kept for live jobs: below this the backfill stops until the limit resets. */
const RATE_RESERVE = 500;
const MIN_RATE_WAIT_MS = 60_000;
const SLICE_RETRY_MS = 1000;
/** One PR or deployment that fails this many runs in a row (a transient error each time) is skipped and counted. */
const MAX_ITEM_FAILURES = 3;
/** Runs after live work, and so do the jobs it queues. */
const BACKFILL_PRIORITY = -10;
const COMMITS_LIMIT = 250;
/** Empty planned pauses in a row (no item handled, no page passed) after which the job fails instead of pausing again. */
const MAX_EMPTY_PAUSES = 50;
/** More than this share of the handled items skipped means something is wrong (a missing permission): the job fails. */
const MAX_SKIPPED_SHARE = 0.5;
/** A `closed` timeline event this close to a stored `closed` row is the same event (the webhook stamps `updated_at`). */
const SAME_EVENT_MS = 10 * 60_000;

const { newJob } = jobs;

const isoTime = normalize.timestamp;
const listItem = z.looseObject({ number: z.number().int(), updated_at: isoTime });
const pullInfo = z.looseObject({
  state: z.string(),
  created_at: isoTime,
  updated_at: isoTime,
  merged: z.boolean().nullish(),
  merged_at: isoTime.nullish(),
  merge_commit_sha: z.string().nullish(),
  draft: z.boolean().nullish(),
  user: z.looseObject({ id: z.number().int() }).nullish(),
  head: z.looseObject({ sha: z.string() }),
});
const timelineEvent = z.looseObject({
  event: z.string(),
  created_at: isoTime.nullish(),
  actor: z.looseObject({ id: z.number().int() }).nullish(),
});
const stateOnly = z.looseObject({ state: z.string() });
const deploymentItem = z.looseObject({ id: z.number().int(), created_at: isoTime });
const statusItem = z.looseObject({ state: z.string() });
const threadsReply = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviewThreads: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
        nodes: z.array(
          z.looseObject({
            id: z.string(),
            isResolved: z.boolean(),
            path: z.string().nullish(),
            line: z.number().int().nullish(),
            diffSide: z.string().nullish(),
            resolvedBy: z.looseObject({ databaseId: z.number().int().nullish() }).nullish(),
            comments: z.object({ nodes: z.array(z.looseObject({ databaseId: z.number().int().nullish() })) }),
          }),
        ),
      }),
    }),
  }),
});

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved path line diffSide
                resolvedBy { databaseId }
                comments(first: 100) { nodes { databaseId createdAt } } }
      }
    }
  }
}`;

/** Timeline `event` to `pr_events.action`; `merged` is covered by `closed`, anything else is not recorded. */
const TIMELINE_ACTIONS: Record<string, string> = {
  ready_for_review: "ready_for_review",
  convert_to_draft: "converted_to_draft",
  review_requested: "review_requested",
  labeled: "labeled",
  closed: "closed",
  reopened: "reopened",
};

/** Ends the run with this outcome, from anywhere below the handler. */
class Pause extends Error {
  readonly outcome: JobOutcome;
  constructor(outcome: JobOutcome) {
    super(outcome.kind === "retry" ? outcome.reason : outcome.kind);
    this.name = "Pause";
    this.outcome = outcome;
  }
}

interface Run {
  /** Set by a reply that left fewer than 500 requests: the next call pauses first (the reply itself is used). */
  low: { reset: Date | null } | null;
  ctx: JobCtx;
  org: Uuid;
  repo_id: Uuid;
  full_name: string;
  installation: number;
  since: Date;
  started_at: Date;
  now(): Date;
  skipped: number;
  prs: number;
  /** True once this run handled an item or passed a page. */
  progressed: boolean;
}

interface Progress {
  stage: string;
  next_url: string | null;
  page_pos: number;
}

/** A pause the handler chose: it does not count as an attempt, so a big repo can pause as often as it needs. */
function retryAfter(run: Run, reset: Date | null, reason: string): Pause {
  const wait = reset === null ? 0 : reset.getTime() - run.now().getTime();
  return new Pause({ kind: "retry", after_ms: Math.max(wait, MIN_RATE_WAIT_MS), reason, planned: true });
}

/** Stops the run when the abort signal fired or its 2 minute slice is used up. */
function checkRunBudget(run: Run): void {
  if (run.ctx.signal.aborted) {
    throw new Pause({ kind: "retry", after_ms: SLICE_RETRY_MS, reason: "aborted", planned: true });
  }
  if (run.now().getTime() - run.started_at.getTime() >= SLICE_MS) {
    throw new Pause({
      kind: "retry",
      after_ms: SLICE_RETRY_MS,
      reason: "run budget used up (2 minute slice), continuing",
      planned: true,
    });
  }
}

/** One GitHub page; the reply that leaves fewer than 500 requests is used, and the next call pauses first (GH-027). */
async function call(run: Run, path: string): Promise<GhPage> {
  if (run.low !== null) {
    throw retryAfter(run, run.low.reset, "github rate limit reserve reached");
  }
  const page = await run.ctx.github.getPage(run.installation, path);
  if (page.rate_remaining !== null && page.rate_remaining < RATE_RESERVE) {
    run.low = { reset: page.rate_reset };
  }
  return page;
}

/** Every page of a list endpoint. */
async function allPages(run: Run, path: string): Promise<JsonValue[]> {
  const items: JsonValue[] = [];
  for (let next: string | null = path; next !== null;) {
    const page: GhPage = await call(run, next);
    if (!Array.isArray(page.body)) {
      throw AppError.invalidRequest("GitHub list reply is not an array");
    }
    items.push(...page.body);
    next = page.next;
  }
  return items;
}

type ProgressPatch = Updateable<Database["backfill_progress"]>;

function progressRow(tx: Tx, run: Run) {
  return tx
    .updateTable("backfill_progress")
    .where("org_id", "=", run.org)
    .where("repo_id", "=", run.repo_id)
    .where("since", "=", run.since);
}

function save(run: Run, patch: ProgressPatch): Promise<void> {
  return db.withOrg(run.ctx.stores, run.org, async (tx) => {
    await progressRow(tx, run).set(patch).execute();
  });
}

type Verdict = "rate" | "skip" | "transient" | "fatal";

/**
 * What an error of one item means. A rate limit (also a 403 or 429 that says so in words, and any 429) pauses the run.
 * A definite "this item cannot be read" (404, 410, 422, a 403 that is no rate limit) is skipped. A configuration
 * problem ends the job. Everything else (5xx, 401, 408, a network error, a GraphQL error) may pass: retried, and
 * skipped only after `MAX_ITEM_FAILURES` runs in a row.
 */
function classify(e: GhError): Verdict {
  const worded = /secondary rate limit|abuse|rate limit/i.test(e.message);
  if (e.kind === "rate_limited" || e.status === 429 || ((e.status === 403 || e.status === 200) && worded)) {
    return "rate";
  }
  if (e.kind === "not_configured") {
    return "fatal";
  }
  if (e.kind === "not_found" || e.kind === "forbidden" || e.status === 410 || e.status === 422) {
    return "skip";
  }
  return "transient";
}

/** Counts one more failed run of this item (kept in the progress row, so it survives the job's retries). */
function bumpFailure(run: Run, id: number): Promise<number> {
  return db.withOrg(run.ctx.stores, run.org, async (tx) => {
    const row = await tx
      .selectFrom("backfill_progress")
      .select(["fail_item", "fail_count"])
      .where("org_id", "=", run.org)
      .where("repo_id", "=", run.repo_id)
      .where("since", "=", run.since)
      .executeTakeFirstOrThrow();
    const count = row.fail_item === String(id) ? row.fail_count + 1 : 1;
    await progressRow(tx, run)
      .set({ fail_item: String(id), fail_count: count })
      .execute();
    return count;
  });
}

/**
 * Runs one PR or deployment (`pos` is its place in the page). A definite failure of that item alone is skipped and
 * recorded in the progress row (`prs_skipped`, `last_skipped`); a rate limit stops the run; a transient error stops it
 * too until the item has failed `MAX_ITEM_FAILURES` runs in a row, because a skipped item is not visited again.
 */
async function guarded(
  run: Run,
  what: string,
  id: number,
  pos: number,
  work: () => Promise<void>,
): Promise<void> {
  try {
    await work();
    return;
  } catch (e) {
    if (e instanceof Pause) {
      throw e;
    }
    if (e instanceof GhError) {
      const verdict = classify(e);
      if (verdict === "rate") {
        throw retryAfter(run, e.retry_at, "github rate limit");
      }
      if (verdict === "fatal") {
        throw e;
      }
      if (verdict === "transient" && (await bumpFailure(run, id)) < MAX_ITEM_FAILURES) {
        throw e;
      }
      run.ctx.log.warn(
        { repo_id: run.repo_id, id, what, kind: e.kind, status: e.status },
        "github_backfill: item skipped",
      );
    } else if (e instanceof AppError && e.kind === "invalid_request") {
      run.ctx.log.warn(
        { repo_id: run.repo_id, id, what },
        "github_backfill: item skipped, a value cannot be stored",
      );
    } else {
      throw e;
    }
    run.skipped += 1;
    await db.withOrg(run.ctx.stores, run.org, async (tx) => {
      await progressRow(tx, run)
        .set({
          page_pos: pos,
          prs_skipped: sql<number>`prs_skipped + 1`,
          last_skipped: String(id),
          fail_item: null,
          fail_count: 0,
        })
        .execute();
    });
  }
}

// ---- pull requests ----------------------------------------------------------------------------------------------

function checkRunList(body: JsonValue): JsonValue[] {
  if (typeof body === "object" && body !== null && !Array.isArray(body) && Array.isArray(body.check_runs)) {
    return body.check_runs;
  }
  throw AppError.invalidRequest("check runs reply has no check_runs array");
}

/** Check runs of one commit; GitHub hides a fork's commits (404, 403 or 422), which is not an error here. */
async function checkRunsOf(run: Run, sha: string): Promise<JsonValue[]> {
  const runs: JsonValue[] = [];
  try {
    for (let next: string | null = `/repos/${run.full_name}/commits/${sha}/check-runs`; next !== null;) {
      const page: GhPage = await call(run, next);
      runs.push(...checkRunList(page.body));
      next = page.next;
    }
  } catch (e) {
    if (e instanceof GhError && (e.kind === "not_found" || e.kind === "forbidden" || e.status === 422)) {
      return runs;
    }
    throw e;
  }
  return runs;
}

/** Review threads of a PR through GraphQL, as the objects `upsertReviewThread` reads (`resolved_at` is not exposed). */
async function threadsOf(run: Run, number: number): Promise<JsonValue[]> {
  const [owner, name] = run.full_name.split("/");
  const token = await run.ctx.github.installationToken(run.installation);
  const threads: JsonValue[] = [];
  let cursor: string | null = null;
  for (;;) {
    const data = await run.ctx.github.graphql(token, THREADS_QUERY, {
      owner: owner ?? "",
      name: name ?? "",
      number,
      cursor,
    });
    const reply = normalize.parseWith(threadsReply, data, "review threads reply").repository.pullRequest
      .reviewThreads;
    for (const t of reply.nodes) {
      threads.push({
        node_id: t.id,
        comments: t.comments.nodes.flatMap((c) =>
          c.databaseId === null || c.databaseId === undefined
            ? []
            : [{ id: c.databaseId, path: t.path ?? null, line: t.line ?? null, side: t.diffSide ?? null }],
        ),
        resolved: t.isResolved,
        resolved_by_github_user_id: t.resolvedBy?.databaseId ?? null,
        resolved_at: null,
      });
    }
    if (
      !reply.pageInfo.hasNextPage ||
      reply.pageInfo.endCursor === null ||
      reply.pageInfo.endCursor === undefined
    ) {
      return threads;
    }
    cursor = reply.pageInfo.endCursor;
  }
}

/** Whether the PR was opened as a draft: the first draft change in its timeline says so, else its current state. */
function openedAsDraft(draft: boolean, events: { event: string; at: Date | null }[]): boolean {
  const first = events
    .filter((e) => (e.event === "ready_for_review" || e.event === "convert_to_draft") && e.at !== null)
    .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0))[0];
  return first === undefined ? draft : first.event === "ready_for_review";
}

async function importPr(run: Run, number: number, pos: number): Promise<void> {
  const base = `/repos/${run.full_name}/pulls/${String(number)}`;
  const pr = (await call(run, base)).body;
  const info = normalize.parseWith(pullInfo, pr, "pull request");
  const merged = normalize.isMerged(info);
  const commits = await allPages(run, `${base}/commits`);
  if (commits.length >= COMMITS_LIMIT) {
    run.ctx.log.warn(
      { repo_id: run.repo_id, number, commits: commits.length },
      "github_backfill: commit list may be cut at 250",
    );
  }
  const reviews = await allPages(run, `${base}/reviews`);
  const comments = await allPages(run, `${base}/comments`);
  const threads = await threadsOf(run, number);
  const timeline = (await allPages(run, `/repos/${run.full_name}/issues/${String(number)}/timeline`)).map(
    (raw) => ({
      raw,
      ...normalize.parseWith(timelineEvent, raw, "timeline event"),
    }),
  );
  const shas = new Set([
    info.head.sha,
    ...(merged && typeof info.merge_commit_sha === "string" ? [info.merge_commit_sha] : []),
  ]);
  const checks: JsonValue[] = [];
  for (const sha of shas) {
    checks.push(...(await checkRunsOf(run, sha)));
  }

  const now = run.now();
  const author = info.user?.id ?? null;
  const commentIds: number[] = [];
  await db.withOrg(run.ctx.stores, run.org, async (tx: Tx) => {
    const { org, repo_id } = run;
    // a live webhook may have stored a newer state since the page was read: it wins, and nothing of this PR is written
    const stored = await tx
      .selectFrom("pull_requests")
      .select("gh_updated_at")
      .where("repo_id", "=", repo_id)
      .where("number", "=", number)
      .executeTakeFirst();
    if (stored?.gh_updated_at != null && stored.gh_updated_at > info.updated_at) {
      run.ctx.log.info(
        { repo_id, number },
        "github_backfill: live data is newer, pull request left as it is",
      );
      await progressRow(tx, run).set({ page_pos: pos, fail_item: null, fail_count: 0 }).execute();
      return;
    }
    const pr_id = await normalize.upsertPullRequest(tx, org, repo_id, pr);
    await normalize.upsertPrCommits(tx, org, pr_id, commits, now);
    const stored_events = await tx
      .selectFrom("pr_events")
      .select(["action", "occurred_at"])
      .where("pr_id", "=", pr_id)
      .where("action", "in", ["opened", "closed"])
      .execute();
    const have = (action: string, at: Date): boolean =>
      stored_events.some(
        (e) =>
          e.action === action &&
          (action === "opened" || Math.abs(e.occurred_at.getTime() - at.getTime()) <= SAME_EVENT_MS),
      );
    for (const review of reviews) {
      if (normalize.normalizeReviewState(normalize.parseWith(stateOnly, review, "review").state) !== null) {
        await normalize.upsertReview(tx, org, pr_id, review);
        await normalize.updateReviewTimestamps(tx, pr_id, review);
      }
    }
    for (const comment of comments) {
      commentIds.push(await normalize.upsertReviewComment(tx, org, pr_id, comment));
    }
    for (const thread of threads) {
      await normalize.upsertReviewThread(tx, org, pr_id, thread);
    }
    if (!have("opened", info.created_at)) {
      await normalize.recordPrEvent(tx, org, pr_id, "opened", author, {}, info.created_at);
    }
    if (
      !openedAsDraft(
        info.draft ?? false,
        timeline.map((e) => ({ event: e.event, at: e.created_at ?? null })),
      )
    ) {
      await normalize.markReadyForReview(tx, pr_id, info.created_at, "opened");
    }
    for (const e of timeline) {
      const action = TIMELINE_ACTIONS[e.event];
      if (action === undefined || e.created_at === null || e.created_at === undefined) {
        continue;
      }
      // a merged PR's `closed` carries `merged`, as the webhook payload does; a webhook row of the same event stays
      if (action === "closed" && have(action, e.created_at)) {
        continue;
      }
      await normalize.recordPrEvent(
        tx,
        org,
        pr_id,
        action,
        e.actor?.id ?? null,
        action === "closed" ? { merged } : e.raw,
        e.created_at,
      );
      if (action === "ready_for_review") {
        await normalize.markReadyForReview(tx, pr_id, e.created_at, "ready");
      }
    }
    for (const check of checks) {
      await normalize.upsertCheckRun(tx, org, repo_id, check);
    }
    for (const id of commentIds) {
      await jobs.enqueue(tx, org, { ...newJob.commentAttribution(id), priority: BACKFILL_PRIORITY }, now);
    }
    await progressRow(tx, run)
      .set({ prs_done: sql<number>`prs_done + 1`, page_pos: pos, fail_item: null, fail_count: 0 })
      .execute();
  });
  run.prs += 1;
}

/** Stage `pulls`: newest first until a PR is older than `since`; a resume skips the part of the page already handled. */
async function pullsStage(run: Run, progress: Progress): Promise<void> {
  let url =
    progress.next_url ?? `/repos/${run.full_name}/pulls?state=all&sort=updated&direction=desc&per_page=100`;
  let done = progress.page_pos;
  for (;;) {
    checkRunBudget(run);
    const page = await call(run, url);
    if (!Array.isArray(page.body)) {
      throw AppError.invalidRequest("GitHub pull request list is not an array");
    }
    for (const [i, raw] of page.body.entries()) {
      const item = normalize.parseWith(listItem, raw, "pull request list item");
      if (item.updated_at < run.since) {
        await save(run, { stage: "deployments", next_url: null, page_pos: 0 });
        return;
      }
      if (i < done) {
        continue;
      }
      checkRunBudget(run);
      await guarded(run, "pull_request", item.number, i + 1, () => importPr(run, item.number, i + 1));
      run.progressed = true;
    }
    if (page.next === null) {
      await save(run, { stage: "deployments", next_url: null, page_pos: 0 });
      return;
    }
    await save(run, { next_url: page.next, page_pos: 0 });
    run.progressed = true;
    url = page.next;
    done = 0;
  }
}

// ---- deployments ------------------------------------------------------------------------------------------------

async function importDeployment(run: Run, raw: JsonValue, id: number, pos: number): Promise<void> {
  const statuses = await allPages(run, `/repos/${run.full_name}/deployments/${String(id)}/statuses`);
  const succeeded = statuses.some(
    (s) => normalize.parseWith(statusItem, s, "deployment status").state === "success",
  );
  const now = run.now();
  await db.withOrg(run.ctx.stores, run.org, async (tx) => {
    const deployment_id = await normalize.upsertDeployment(tx, run.org, run.repo_id, raw);
    for (const status of statuses) {
      await normalize.upsertDeploymentStatus(tx, run.org, deployment_id, status);
    }
    const row = await tx
      .selectFrom("deployments")
      .select("is_production")
      .where("id", "=", deployment_id)
      .executeTakeFirstOrThrow();
    if (succeeded && row.is_production) {
      await jobs.enqueue(
        tx,
        run.org,
        { ...newJob.productionMark(run.repo_id, deployment_id), priority: BACKFILL_PRIORITY },
        now,
      );
    }
    await progressRow(tx, run).set({ page_pos: pos, fail_item: null, fail_count: 0 }).execute();
  });
}

/** Stage `deployments`: newest first until one is older than `since`. */
async function deploymentsStage(run: Run, progress: Progress): Promise<void> {
  let url = progress.next_url ?? `/repos/${run.full_name}/deployments`;
  let done = progress.page_pos;
  for (;;) {
    checkRunBudget(run);
    const page = await call(run, url);
    if (!Array.isArray(page.body)) {
      throw AppError.invalidRequest("GitHub deployment list is not an array");
    }
    for (const [i, raw] of page.body.entries()) {
      const item = normalize.parseWith(deploymentItem, raw, "deployment");
      if (item.created_at < run.since) {
        return;
      }
      if (i < done) {
        continue;
      }
      checkRunBudget(run);
      await guarded(run, "deployment", item.id, i + 1, () => importDeployment(run, raw, item.id, i + 1));
      run.progressed = true;
    }
    if (page.next === null) {
      return;
    }
    await save(run, { next_url: page.next, page_pos: 0 });
    run.progressed = true;
    url = page.next;
    done = 0;
  }
}

// ---- the job ----------------------------------------------------------------------------------------------------

/** Removes the finished 2 day catch-ups of more than 30 days ago, then starts (or finds) this run's progress row. */
async function startProgress(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  since: Date,
  now: Date,
): Promise<Progress & { done: boolean }> {
  return db.withOrg(ctx.stores, org, async (tx) => {
    await sql`DELETE FROM backfill_progress WHERE org_id = ${org} AND repo_id = ${repo_id} AND stage = 'done'
      AND finished_at < ${now}::timestamptz - interval '30 days' AND since > started_at - interval '7 days'`.execute(
      tx,
    );
    await tx
      .insertInto("backfill_progress")
      .values({ org_id: org, repo_id, since, stage: "pulls", started_at: now })
      .onConflict((oc) => oc.columns(["org_id", "repo_id", "since"]).doNothing())
      .execute();
    const row = await tx
      .selectFrom("backfill_progress")
      .select(["stage", "next_url", "page_pos"])
      .where("org_id", "=", org)
      .where("repo_id", "=", repo_id)
      .where("since", "=", since)
      .executeTakeFirstOrThrow();
    return { ...row, done: row.stage === "done" };
  });
}

/**
 * A planned pause that handled nothing is counted in the progress row; a run that did something resets the count. After
 * `MAX_EMPTY_PAUSES` such pauses in a row the job fails (and says so in the audit log) instead of pausing for ever.
 */
async function countPause(run: Run, outcome: JobOutcome): Promise<JobOutcome> {
  return db.withOrg(run.ctx.stores, run.org, async (tx) => {
    const row = await tx
      .selectFrom("backfill_progress")
      .select("empty_pauses")
      .where("org_id", "=", run.org)
      .where("repo_id", "=", run.repo_id)
      .where("since", "=", run.since)
      .executeTakeFirstOrThrow();
    const empty = run.progressed ? 0 : row.empty_pauses + 1;
    if (empty > MAX_EMPTY_PAUSES) {
      await audit.record(tx, run.org, null, "github_backfill.stalled", run.repo_id, {
        repo_id: run.repo_id,
        since: run.since.toISOString(),
        empty_pauses: empty - 1,
      });
      run.ctx.log.error(
        { repo_id: run.repo_id, empty_pauses: empty - 1 },
        "github_backfill: no progress, giving up",
      );
      return {
        kind: "fail",
        reason: `github_backfill made no progress in ${String(empty - 1)} pauses in a row`,
      };
    }
    await progressRow(tx, run).set({ empty_pauses: empty }).execute();
    return outcome;
  });
}

async function backfill(ctx: JobCtx, org: Uuid, repo_id: Uuid, since: Date): Promise<JobOutcome> {
  const now = (): Date => ctx.stores.clock.now();
  const repo = await db.withOrg(ctx.stores, org, (tx) =>
    tx.selectFrom("repos").select("active").where("id", "=", repo_id).executeTakeFirst(),
  );
  if (repo === undefined) {
    return { kind: "fail", reason: "repo not found" };
  }
  if (!repo.active) {
    ctx.log.info({ repo_id }, "github_backfill: repo is inactive, nothing to do");
    return { kind: "done" };
  }
  let installation: number;
  let full_name: string;
  try {
    [installation, full_name] = await installationForRepo(ctx.stores, org, repo_id);
  } catch (e) {
    if (e instanceof AppError && e.kind === "not_found") {
      return { kind: "fail", reason: e.message };
    }
    throw e;
  }
  const started_at = now();
  const progress = await startProgress(ctx, org, repo_id, since, started_at);
  if (progress.done) {
    ctx.log.info({ repo_id }, "github_backfill: already done for this since");
    return { kind: "done" };
  }
  const run: Run = {
    low: null,
    ctx,
    org,
    repo_id,
    full_name,
    installation,
    since,
    started_at,
    now,
    skipped: 0,
    prs: 0,
    progressed: false,
  };
  try {
    if (progress.stage === "pulls") {
      await pullsStage(run, progress);
      progress.next_url = null;
      progress.page_pos = 0;
    }
    await deploymentsStage(run, progress);
  } catch (e) {
    if (e instanceof Pause && e.outcome.kind === "retry" && e.outcome.planned === true) {
      return countPause(run, e.outcome);
    }
    if (e instanceof GhError && classify(e) === "rate") {
      return countPause(run, retryAfter(run, e.retry_at, "github rate limit").outcome);
    }
    throw e;
  }
  await save(run, { stage: "done", next_url: null, page_pos: 0, finished_at: now() });
  const total = await db.withOrg(ctx.stores, org, async (tx) => {
    const row = await tx
      .selectFrom("backfill_progress")
      .select(["prs_skipped", "prs_done"])
      .where("org_id", "=", org)
      .where("repo_id", "=", repo_id)
      .where("since", "=", since)
      .executeTakeFirstOrThrow();
    if (row.prs_skipped > 0) {
      // the history of this repo is incomplete: ids and counts only, for the operator (see the hand-off)
      await audit.record(tx, org, null, "github_backfill.skipped", repo_id, {
        repo_id,
        since: since.toISOString(),
        prs_skipped: row.prs_skipped,
        prs_done: row.prs_done,
      });
    }
    return row;
  });
  if (total.prs_skipped > 0) {
    ctx.log.warn(
      { repo_id, since: since.toISOString(), prs_skipped: total.prs_skipped, prs_done: total.prs_done },
      "github_backfill finished with skipped items",
    );
    if (total.prs_skipped > MAX_SKIPPED_SHARE * (total.prs_skipped + total.prs_done)) {
      return {
        kind: "fail",
        reason: `github_backfill skipped ${String(total.prs_skipped)} of ${String(total.prs_skipped + total.prs_done)} items`,
      };
    }
  }
  ctx.log.info({ repo_id, prs: run.prs, skipped: run.skipped }, "github_backfill done");
  return { kind: "done" };
}

export const handler: JobHandler = {
  kind: "github_backfill",
  timeout_ms: TIMEOUT_MS,
  async run(ctx, payload) {
    let repo_id: Uuid;
    let since: Date;
    try {
      const p = jobs.parsePayload(jobs.githubBackfillPayload, payload);
      repo_id = p.repo_id;
      since = new Date(p.since);
    } catch (e) {
      if (e instanceof AppError) {
        return { kind: "fail", reason: e.message };
      }
      throw e;
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "github_backfill is an org job, this one has no org" };
    }
    try {
      return await backfill(ctx, org, repo_id, since);
    } catch (e) {
      if (e instanceof Pause) {
        return e.outcome;
      }
      if (e instanceof GhError) {
        const now = ctx.stores.clock.now();
        return classify(e) === "rate"
          ? {
              kind: "retry",
              after_ms: Math.max(
                e.retry_at === null ? 0 : e.retry_at.getTime() - now.getTime(),
                MIN_RATE_WAIT_MS,
              ),
              reason: "github rate limit",
              planned: true,
            }
          : e.intoOutcome(now, ctx.attempt);
      }
      if (e instanceof AppError) {
        return { kind: "fail", reason: e.message };
      }
      throw e;
    }
  },
};
