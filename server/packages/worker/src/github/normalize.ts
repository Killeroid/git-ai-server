// Owned by T25 (09 section 5.8). The shared normalization functions: GitHub payloads (webhook or REST) to rows. The
// webhook jobs and the backfill (T26) both call these, so both write identical rows (GH-024). Every function takes a
// `tx` from `db.withOrg`, writes only that org's rows, and throws `AppError` for a payload it cannot read.
// Every write is an upsert, so a delivery processed twice, or out of order, converges to the same rows.
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import {
  AppError,
  db,
  jobs,
  newId,
  notes,
  settings,
  toJsonValue,
  toSafeInt,
  type JobOutcome,
  type JsonValue,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobCtx } from "../jobs/types.js";
import { GhError } from "./error.js";

// ---- payload shapes (loose: GitHub adds fields, and webhook and REST payloads differ) ------------------------

export const timestamp = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const githubId = z.number().int();
/** Members stored in an `integer` column: anything outside the range would make Postgres throw. */
export const int4 = z.number().int().min(0).max(2_147_483_647);
const user = z.looseObject({ id: githubId });

/** `push.repository.pushed_at` is epoch seconds in push events and an ISO string elsewhere. */
const pushedAt = z.union([timestamp, githubId.transform((s) => new Date(s * 1000))]);

const repositoryShape = z.looseObject({
  id: githubId,
  full_name: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "expected owner/name"),
  private: z.boolean().nullish(),
  archived: z.boolean().nullish(),
  default_branch: z.string().nullish(),
  pushed_at: pushedAt.nullish(),
});

const branchRef = z.looseObject({
  ref: z.string(),
  sha: z.string(),
  repo: z.looseObject({ full_name: z.string() }).nullish(),
});

const pullRequestShape = z.looseObject({
  id: githubId,
  number: int4,
  title: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean().nullish(),
  merged_at: timestamp.nullish(),
  closed_at: timestamp.nullish(),
  created_at: timestamp,
  updated_at: timestamp,
  merge_commit_sha: z.string().nullish(),
  draft: z.boolean().nullish(),
  user: user.nullish(),
  additions: int4.nullish(),
  deletions: int4.nullish(),
  changed_files: int4.nullish(),
  labels: z.array(z.looseObject({ name: z.string() })).nullish(),
  head: branchRef,
  base: branchRef,
});

const gitActor = z.looseObject({ email: z.string().nullish(), date: timestamp.nullish() }).nullish();
const prCommitShape = z.looseObject({
  sha: z.string().min(1),
  commit: z.looseObject({ message: z.string(), author: gitActor, committer: gitActor }),
  parents: z.array(z.looseObject({ sha: z.string() })).nullish(),
});

const reviewShape = z.looseObject({
  id: githubId,
  user: user.nullish(),
  state: z.string(),
  commit_id: z.string().nullish(),
  body: z.string().nullish(),
  submitted_at: timestamp.nullish(),
});

const commentShape = z.looseObject({
  id: githubId,
  pull_request_review_id: githubId.nullish(),
  user: user.nullish(),
  path: z.string(),
  commit_id: z.string(),
  original_commit_id: z.string().nullish(),
  line: int4.nullish(),
  original_line: int4.nullish(),
  side: z.string().nullish(),
  in_reply_to_id: githubId.nullish(),
  body: z.string().nullish(),
  created_at: timestamp,
  updated_at: timestamp.nullish(),
});

const threadShape = z.looseObject({
  node_id: z.string().min(1),
  comments: z
    .array(
      z.looseObject({
        id: githubId,
        path: z.string().nullish(),
        line: int4.nullish(),
        side: z.string().nullish(),
      }),
    )
    .nullish(),
  // the resolution, when the caller builds the thread object itself (GraphQL backfill)
  resolved: z.boolean().nullish(),
  resolved_by_github_user_id: githubId.nullish(),
  resolved_at: timestamp.nullish(),
  gh_updated_at: timestamp.nullish(),
});

const checkRunShape = z.looseObject({
  id: githubId,
  head_sha: z.string(),
  name: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  started_at: timestamp.nullish(),
  completed_at: timestamp.nullish(),
  app: z.looseObject({ slug: z.string().nullish() }).nullish(),
  check_suite: z.looseObject({ id: githubId }).nullish(),
});

const workflowRunShape = z.looseObject({
  id: githubId,
  run_attempt: int4.nullish(),
  check_suite_id: githubId.nullish(),
});

const deploymentShape = z.looseObject({
  id: githubId,
  sha: z.string(),
  ref: z.string().nullish(),
  environment: z.string(),
  creator: user.nullish(),
  created_at: timestamp,
});

const deploymentStatusShape = z.looseObject({ id: githubId, state: z.string(), created_at: timestamp });

const pushCommitShape = z.looseObject({
  id: z.string().min(1),
  distinct: z.boolean().nullish(),
  message: z.string().nullish(),
  timestamp: timestamp.nullish(),
  author: z.looseObject({ email: z.string().nullish() }).nullish(),
  committer: z.looseObject({ email: z.string().nullish() }).nullish(),
});

const pushShape = z.looseObject({
  ref: z.string(),
  before: z.string(),
  after: z.string(),
  forced: z.boolean().nullish(),
  deleted: z.boolean().nullish(),
  sender: user.nullish(),
  repository: z.looseObject({ pushed_at: pushedAt.nullish() }).nullish(),
  commits: z.array(pushCommitShape).nullish(),
});

/** What every webhook payload carries (09 section 6.3); each job extends it with its event's own members. */
export const hookShape = z.looseObject({
  action: z.string().nullish(),
  repository: repositoryShape,
  installation: z.looseObject({ id: githubId }).nullish(),
  sender: user.nullish(),
});

/** `payload[key]` as JSON, for the functions below that take the raw GitHub object. */
export function field(payload: JsonValue, key: string): JsonValue {
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    const v = payload[key];
    if (v !== undefined && v !== null) {
      return v;
    }
  }
  throw AppError.invalidRequest(`payload has no ${key}`);
}

/** Parses `value` with `schema`; the error names the path and the problem, never the value. */
export function parseWith<T>(schema: z.ZodType<T>, value: JsonValue, what: string): T {
  const r = schema.safeParse(value);
  if (r.success) {
    return r.data;
  }
  throw AppError.invalidRequest(
    `${what}: ${r.error.issues.map((i) => `${i.path.map(String).join(".") || "value"}: ${i.message}`).join("; ")}`,
  );
}

/** A pull request counts as merged when GitHub says so or has a merge time. */
export function isMerged(pr: {
  merged?: boolean | null | undefined;
  merged_at?: Date | null | undefined;
}): boolean {
  return pr.merged === true || (pr.merged_at ?? null) !== null;
}

// ---- review states ----------------------------------------------------------------------------------------

export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

/** Webhooks send lowercase, REST uppercase. `pending` (and anything unknown) is null: such reviews are not stored. */
export function normalizeReviewState(s: string): ReviewState | null {
  switch (s.toLowerCase()) {
    case "approved":
      return "approved";
    case "changes_requested":
      return "changes_requested";
    case "commented":
      return "commented";
    case "dismissed":
      return "dismissed";
    default:
      return null;
  }
}

// ---- the delivery and the job scaffold --------------------------------------------------------------------

export interface Delivery {
  delivery_id: string;
  event: string;
  action: string | null;
  payload: JsonValue;
  received_at: Date;
  /** The org the delivery was stored under (the job's org): the installation's org. */
  org: Uuid;
}

/**
 * Runs `fn` with the stored delivery named by the job payload (T22 stores the whole payload). A bad job payload, a
 * delivery of another event, or a payload the shapes cannot read is `fail`; a delivery already deleted by retention
 * is `done`; a GitHub error becomes its outcome (a rate limit is a retry, 09 section 10 G3).
 */
export async function withDelivery(
  ctx: JobCtx,
  payload: JsonValue,
  events: readonly string[],
  fn: (d: Delivery) => Promise<JobOutcome>,
): Promise<JobOutcome> {
  const org = ctx.job.org_id;
  if (org === null) {
    return { kind: "fail", reason: "a GitHub event job needs an org" };
  }
  try {
    const { delivery_id } = jobs.parsePayload(jobs.deliveryRefPayload, payload);
    const row = await db.withOrg(ctx.stores, org, (tx) =>
      tx
        .selectFrom("webhook_deliveries")
        .select(["event", "action", "payload", "received_at"])
        .where("org_id", "=", org)
        .where("delivery_id", "=", delivery_id)
        .executeTakeFirst(),
    );
    if (row === undefined) {
      ctx.log.warn({ delivery_id }, "webhook delivery is gone (retention); nothing to do");
      return { kind: "done" };
    }
    if (!events.includes(row.event)) {
      return { kind: "fail", reason: `unexpected event ${row.event} for ${ctx.job.kind}` };
    }
    const outcome = await fn({
      delivery_id,
      event: row.event,
      action: row.action,
      payload: toJsonValue(row.payload),
      received_at: row.received_at,
      org,
    });
    ctx.log.debug(
      { delivery_id, event: row.event, action: row.action, outcome: outcome.kind },
      "delivery done",
    );
    return outcome;
  } catch (e) {
    if (e instanceof GhError) {
      return e.intoOutcome(ctx.stores.clock.now(), ctx.attempt);
    }
    if (e instanceof AppError && e.kind === "invalid_request") {
      return { kind: "fail", reason: e.message };
    }
    throw e;
  }
}

// ---- repos ------------------------------------------------------------------------------------------------

function repoUrl(full_name: string): { url_normalized: string; url_key: string } {
  const url_normalized = normalizeRepoUrl(`https://github.com/${full_name}`);
  if (url_normalized === null) {
    throw AppError.invalidRequest("repository has no valid URL");
  }
  return { url_normalized, url_key: urlKey(url_normalized) };
}

/**
 * The org whose rows this delivery belongs to: the org of the repo when we know it (repos never change org, 09
 * section 10 G36 item 11), else `fallback` (the installation's org). Before the transaction, because it reads across
 * orgs (`withPlatform`). A repo that holds the URL key of another GitHub repo is stale (deleted and recreated under
 * the same name): it gives the key up in its own org by suffixing `#replaced-<github id>`, the rule of T22's webhook.
 */
export async function locateRepo(stores: Stores, fallback: Uuid, repository: JsonValue): Promise<Uuid> {
  const repo = parseWith(repositoryShape, repository, "repository");
  const { url_key } = repoUrl(repo.full_name);
  const found = await db.withPlatform(stores, async (tx) => ({
    own: await tx
      .selectFrom("repos")
      .select("org_id")
      .where("provider", "=", "github")
      .where("external_id", "=", String(repo.id))
      .executeTakeFirst(),
    holders: await tx
      .selectFrom("repos")
      .select(["id", "org_id", "external_id", "url_key", "url_normalized"])
      .where("url_key", "=", url_key)
      .where("external_id", "<>", String(repo.id))
      .execute(),
  }));
  for (const h of found.holders) {
    await db.withOrg(stores, h.org_id, async (tx) => {
      await tx
        .updateTable("repos")
        .set({
          url_key: `${h.url_key}#replaced-${h.external_id}`,
          url_normalized: `${h.url_normalized}#replaced-${h.external_id}`,
        })
        .where("id", "=", h.id)
        .execute();
    });
    stores.log.info(
      { org_id: h.org_id, github_repo_id: h.external_id },
      "stale repo gave up its URL key to a recreated repo",
    );
  }
  return found.own?.org_id ?? fallback;
}

async function installationRow(
  tx: Tx,
  org: Uuid,
  external_id: number,
  account_login: string,
): Promise<Uuid | null> {
  const find = () =>
    tx
      .selectFrom("git_installations")
      .select("id")
      .where("provider", "=", "github")
      .where("external_id", "=", String(external_id))
      .executeTakeFirst();
  const found = await find();
  if (found !== undefined) {
    return found.id;
  }
  await tx
    .insertInto("git_installations")
    .values({ id: newId(), org_id: org, provider: "github", external_id: String(external_id), account_login })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return (await find())?.id ?? null;
}

/**
 * `repos.id` of the repo in `org`, created from the payload (and its installation, if we never saw it) when missing,
 * with a `repo_sync` job. An existing repo is refreshed from the payload (name, default branch, visibility) and
 * keeps its org; an installation owned by another org is left alone. Call `locateRepo` first (it frees a URL key
 * held by a stale repo and needs `Stores`, which this function does not have).
 */
export async function ensureRepo(
  tx: Tx,
  org: Uuid,
  installation_external_id: number | null,
  repo: JsonValue,
  now: Date,
): Promise<Uuid> {
  const r = parseWith(repositoryShape, repo, "repository");
  const find = () =>
    tx
      .selectFrom("repos")
      .select(["id", "full_name", "default_branch", "private", "archived"])
      .where("provider", "=", "github")
      .where("external_id", "=", String(r.id))
      .executeTakeFirst();
  const { url_normalized, url_key } = repoUrl(r.full_name);
  const existing = await find();
  if (existing !== undefined) {
    // a rename, default-branch change or visibility change whose own event we missed (`org_id` never changes)
    const next = {
      full_name: r.full_name,
      default_branch: r.default_branch ?? existing.default_branch,
      private: r.private ?? existing.private,
      archived: r.archived ?? existing.archived,
    };
    if (
      next.full_name !== existing.full_name ||
      next.default_branch !== existing.default_branch ||
      next.private !== existing.private ||
      next.archived !== existing.archived
    ) {
      await tx
        .updateTable("repos")
        .set({ ...next, url_normalized, url_key })
        .where("id", "=", existing.id)
        .execute();
    }
    return existing.id;
  }
  const installation_id =
    installation_external_id === null
      ? null
      : await installationRow(tx, org, installation_external_id, r.full_name.split("/")[0] ?? r.full_name);
  const inserted = await tx
    .insertInto("repos")
    .values({
      id: newId(),
      org_id: org,
      installation_id,
      provider: "github",
      external_id: String(r.id),
      full_name: r.full_name,
      url_normalized,
      url_key,
      default_branch: r.default_branch ?? "main",
      private: r.private ?? true,
      archived: r.archived ?? false,
      active: true,
    })
    .onConflict((oc) => oc.doNothing())
    .returning("id")
    .executeTakeFirst();
  if (inserted === undefined) {
    // another job inserted it between our read and write
    const raced = await find();
    if (raced === undefined) {
      throw AppError.internal("repo could not be created");
    }
    return raced.id;
  }
  await jobs.enqueue(tx, org, jobs.newJob.repoSync(inserted.id), now);
  return inserted.id;
}

// ---- pull requests ----------------------------------------------------------------------------------------

export async function findPr(tx: Tx, _org: Uuid, repo_id: Uuid, number: number): Promise<Uuid | null> {
  const row = await tx
    .selectFrom("pull_requests")
    .select("id")
    .where("repo_id", "=", repo_id)
    .where("number", "=", number)
    .executeTakeFirst();
  return row?.id ?? null;
}

/**
 * Upserts the PR (same shape in webhooks and `GET /repos/{o}/{r}/pulls/{n}`). A payload older than the stored
 * `gh_updated_at` changes nothing, so PRs only move forward. `merge_method` is T33's and never written here.
 */
export async function upsertPullRequest(tx: Tx, org: Uuid, repo_id: Uuid, pr: JsonValue): Promise<Uuid> {
  const p = parseWith(pullRequestShape, pr, "pull_request");
  const merged = isMerged(p);
  const headRepo = p.head.repo?.full_name ?? null;
  const fork = headRepo !== null && headRepo !== (p.base.repo?.full_name ?? null) ? headRepo : null;
  const author = p.user?.id ?? null;
  const person =
    author === null
      ? undefined
      : await tx
          .selectFrom("github_accounts")
          .select("person_id")
          .where("github_user_id", "=", String(author))
          .executeTakeFirst();
  const draft = p.draft ?? false;
  const opened_at = p.created_at;
  const row = await tx
    .insertInto("pull_requests")
    .values({
      id: newId(),
      org_id: org,
      repo_id,
      number: p.number,
      external_id: String(p.id),
      author_person_id: person?.person_id ?? null,
      author_github_user_id: author,
      title: p.title ?? "",
      base_ref: p.base.ref,
      head_ref: p.head.ref,
      base_sha: p.base.sha,
      head_sha: p.head.sha,
      state: merged ? "merged" : p.state,
      merge_commit_sha: merged ? (p.merge_commit_sha ?? null) : null,
      draft,
      additions: p.additions ?? null,
      deletions: p.deletions ?? null,
      changed_files: p.changed_files ?? null,
      labels: (p.labels ?? []).map((l) => l.name),
      head_repo_full_name: fork,
      opened_at,
      closed_at: p.closed_at ?? null,
      merged_at: p.merged_at ?? null,
      gh_updated_at: p.updated_at,
    })
    .onConflict((oc) =>
      oc
        .columns(["repo_id", "number"])
        .doUpdateSet((eb) => ({
          title: eb.ref("excluded.title"),
          base_ref: eb.ref("excluded.base_ref"),
          head_ref: eb.ref("excluded.head_ref"),
          base_sha: eb.ref("excluded.base_sha"),
          head_sha: eb.ref("excluded.head_sha"),
          state: eb.ref("excluded.state"),
          merge_commit_sha: eb.ref("excluded.merge_commit_sha"),
          draft: eb.ref("excluded.draft"),
          author_github_user_id: eb.ref("excluded.author_github_user_id"),
          author_person_id: eb.fn.coalesce("excluded.author_person_id", "pull_requests.author_person_id"),
          additions: eb.fn.coalesce("excluded.additions", "pull_requests.additions"),
          deletions: eb.fn.coalesce("excluded.deletions", "pull_requests.deletions"),
          changed_files: eb.fn.coalesce("excluded.changed_files", "pull_requests.changed_files"),
          labels: eb.ref("excluded.labels"),
          head_repo_full_name: eb.ref("excluded.head_repo_full_name"),
          closed_at: eb.ref("excluded.closed_at"),
          merged_at: eb.ref("excluded.merged_at"),
          gh_updated_at: eb.ref("excluded.gh_updated_at"),
        }))
        // newer wins; at the same second (GitHub's resolution) the later state of the lifecycle wins
        .where(
          sql<boolean>`(pull_requests.gh_updated_at IS NULL OR excluded.gh_updated_at > pull_requests.gh_updated_at
            OR (excluded.gh_updated_at = pull_requests.gh_updated_at AND
              (CASE excluded.state WHEN 'merged' THEN 2 WHEN 'closed' THEN 1 ELSE 0 END) >=
              (CASE pull_requests.state WHEN 'merged' THEN 2 WHEN 'closed' THEN 1 ELSE 0 END)))`,
        ),
    )
    .returning("id")
    .executeTakeFirst();
  if (row !== undefined) {
    return row.id;
  }
  const id = await findPr(tx, org, repo_id, p.number);
  if (id === null) {
    throw AppError.internal("pull request vanished during upsert");
  }
  return id;
}

/**
 * Sets `ready_for_review_at` (GH-017), whatever order the events arrive in. `opened` (a PR opened as non-draft) sets it
 * only when nothing is known yet; `ready` (a `ready_for_review` event) replaces an unset value or the opening time and
 * otherwise keeps the earliest ready time. A PR first seen through any other event has no ready time until then.
 */
export async function markReadyForReview(
  tx: Tx,
  pr_id: Uuid,
  at: Date,
  kind: "opened" | "ready",
): Promise<void> {
  if (kind === "opened") {
    await sql`UPDATE pull_requests SET ready_for_review_at = COALESCE(ready_for_review_at, ${at}) WHERE id = ${pr_id}`.execute(
      tx,
    );
    return;
  }
  await sql`UPDATE pull_requests SET ready_for_review_at = CASE
      WHEN ready_for_review_at IS NULL OR ready_for_review_at = opened_at THEN ${at}
      ELSE LEAST(ready_for_review_at, ${at}) END WHERE id = ${pr_id}`.execute(tx);
}

function eventSubset(action: string, payload: JsonValue): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return out;
  }
  for (const key of ["before", "after"]) {
    const v = payload[key];
    if (typeof v === "string") {
      out[key] = v;
    }
  }
  const named = (member: string, prop: string): string | undefined => {
    const m = payload[member];
    if (typeof m === "object" && m !== null && !Array.isArray(m)) {
      const v = m[prop];
      return typeof v === "string" ? v : undefined;
    }
    return undefined;
  };
  const label = named("label", "name");
  const reviewer = named("requested_reviewer", "login");
  const team = named("requested_team", "slug");
  if (label !== undefined) {
    out.label = label;
  }
  if (reviewer !== undefined) {
    out.requested_reviewer = reviewer;
  }
  if (team !== undefined) {
    out.requested_team = team;
  }
  if (action === "closed") {
    const pr = payload.pull_request;
    const merged = typeof pr === "object" && pr !== null && !Array.isArray(pr) ? pr.merged : payload.merged;
    if (typeof merged === "boolean") {
      out.merged = merged;
    }
  }
  return out;
}

/**
 * Appends one `pr_events` row per (PR, action, time) (GH-017). `payload` is the webhook payload (or a timeline
 * event); only `before`, `after`, the label name, the requested reviewer or team and `merged` are kept. Two events
 * of one action in the same second are one row.
 */
export async function recordPrEvent(
  tx: Tx,
  org: Uuid,
  pr_id: Uuid,
  action: string,
  actor: number | null,
  payload: JsonValue,
  at: Date,
): Promise<void> {
  await tx
    .insertInto("pr_events")
    .values({
      id: newId(),
      org_id: org,
      pr_id,
      action,
      actor_github_user_id: actor,
      payload_subset: eventSubset(action, payload),
      occurred_at: at,
    })
    .onConflict((oc) => oc.columns(["pr_id", "action", "occurred_at"]).doNothing())
    .execute();
}

/** Whether a note exists for `sha`: T14's `notes.hasNote` (across orgs); this org's `notes` rows until T14 is merged. */
async function hasNote(tx: Tx, org: Uuid, sha: string): Promise<boolean> {
  try {
    return await notes.hasNote(tx, org, sha);
  } catch (e) {
    if (!(e instanceof AppError && e.kind === "not_implemented")) {
      throw e;
    }
    const row = await tx
      .selectFrom("notes")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("commit_sha", "=", sha)
      .executeTakeFirst();
    return row !== undefined;
  }
}

const firstLine = (message: string): string => message.split("\n", 1)[0] ?? "";
const lower = (s: string | null | undefined): string | null =>
  s === null || s === undefined ? null : s.toLowerCase();

/** Tracking state of a commit first seen now: `tracked` when its note is already here, else `pending` (D10). */
async function newCommitTracking(
  tx: Tx,
  org: Uuid,
  sha: string,
  now: Date,
): Promise<{ tracking: "tracked" | "pending"; pending_since: Date | null }> {
  return (await hasNote(tx, org, sha))
    ? { tracking: "tracked", pending_since: null }
    : { tracking: "pending", pending_since: now };
}

/**
 * Replaces the PR's commit list (`GET /repos/{o}/{r}/pulls/{n}/commits` items, at most 250), drops commits a
 * force-push removed, records new commits in `repo_commits` as not landed (ATT-024), and sets `first_commit_at`.
 * Never touches `landed` or `landed_at`. `now` stamps `pending_since` of commits without a note.
 */
export async function upsertPrCommits(
  tx: Tx,
  org: Uuid,
  pr_id: Uuid,
  commits: JsonValue[],
  now: Date,
): Promise<void> {
  const parsed = commits.map((c) => parseWith(prCommitShape, c, "pull request commit"));
  const pr = await tx
    .selectFrom("pull_requests")
    .select("repo_id")
    .where("id", "=", pr_id)
    .executeTakeFirst();
  if (pr === undefined) {
    throw AppError.notFound("pull request not found");
  }
  const shas = parsed.map((c) => c.sha);
  if (parsed.length > 0) {
    await tx
      .insertInto("pr_commits")
      .values(parsed.map((c, position) => ({ org_id: org, pr_id, commit_sha: c.sha, position })))
      .onConflict((oc) =>
        oc.columns(["pr_id", "commit_sha"]).doUpdateSet((eb) => ({ position: eb.ref("excluded.position") })),
      )
      .execute();
    await tx
      .deleteFrom("pr_commits")
      .where("pr_id", "=", pr_id)
      .where("commit_sha", "not in", shas)
      .execute();
    const known = new Set(
      (
        await tx
          .selectFrom("repo_commits")
          .select("commit_sha")
          .where("repo_id", "=", pr.repo_id)
          .where("commit_sha", "in", shas)
          .execute()
      ).map((r) => r.commit_sha),
    );
    for (const c of parsed.filter((x) => !known.has(x.sha))) {
      await tx
        .insertInto("repo_commits")
        .values({
          org_id: org,
          repo_id: pr.repo_id,
          commit_sha: c.sha,
          author_email: lower(c.commit.author?.email),
          committer_email: lower(c.commit.committer?.email),
          authored_at: c.commit.author?.date ?? null,
          committed_at: c.commit.committer?.date ?? null,
          parent_count: (c.parents ?? []).length,
          subject: firstLine(c.commit.message),
          landed: false,
          created_by_platform: false,
          ...(await newCommitTracking(tx, org, c.sha, now)),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  }
  await sql`UPDATE pull_requests SET first_commit_at = (
      SELECT min(rc.authored_at) FROM repo_commits rc JOIN pr_commits pc ON pc.commit_sha = rc.commit_sha
      WHERE pc.pr_id = ${pr_id} AND rc.repo_id = ${pr.repo_id} AND rc.org_id = ${org}) WHERE id = ${pr_id}`.execute(
    tx,
  );
}

// ---- reviews, comments, threads ---------------------------------------------------------------------------

/**
 * Upserts a review keyed by its GitHub id; `pending` reviews are skipped. A dismissed review stays dismissed even if
 * its `submitted` event arrives later. `dismissed_at` is when GitHub dismissed it (the `dismissed` webhook's
 * `pull_request.updated_at`); REST reviews carry no such time.
 */
export async function upsertReview(
  tx: Tx,
  org: Uuid,
  pr_id: Uuid,
  review: JsonValue,
  dismissed_at: Date | null = null,
): Promise<void> {
  const r = parseWith(reviewShape, review, "review");
  const state = normalizeReviewState(r.state);
  if (state === null) {
    return;
  }
  await tx
    .insertInto("pr_reviews")
    .values({
      org_id: org,
      github_review_id: r.id,
      pr_id,
      reviewer_github_user_id: r.user?.id ?? null,
      state,
      commit_id: r.commit_id ?? null,
      body: r.body ?? null,
      submitted_at: r.submitted_at ?? null,
      dismissed_at: state === "dismissed" ? dismissed_at : null,
    })
    .onConflict((oc) =>
      oc.column("github_review_id").doUpdateSet((eb) => ({
        state: eb
          .case()
          .when("pr_reviews.state", "=", "dismissed")
          .then("dismissed")
          .else(eb.ref("excluded.state"))
          .end(),
        body: eb.fn.coalesce("excluded.body", "pr_reviews.body"),
        commit_id: eb.fn.coalesce("excluded.commit_id", "pr_reviews.commit_id"),
        submitted_at: eb.fn.coalesce("excluded.submitted_at", "pr_reviews.submitted_at"),
        dismissed_at: eb.fn.coalesce("excluded.dismissed_at", "pr_reviews.dismissed_at"),
      })),
    )
    .execute();
}

/**
 * `first_review_at` (the earliest review by someone other than the PR author, not dismissed) and `approved_at` (the
 * earliest approval), from the incoming review's own state and `submitted_at`, so event order does not matter.
 */
export async function updateReviewTimestamps(tx: Tx, pr_id: Uuid, review: JsonValue): Promise<void> {
  const r = parseWith(reviewShape, review, "review");
  const state = normalizeReviewState(r.state);
  const t = r.submitted_at ?? null;
  if (state === null || t === null) {
    return;
  }
  const pr = await tx
    .selectFrom("pull_requests")
    .select("author_github_user_id")
    .where("id", "=", pr_id)
    .executeTakeFirst();
  const author = pr?.author_github_user_id ?? null;
  const reviewer = r.user?.id ?? null;
  const own = reviewer !== null && author !== null && toSafeInt(author) === reviewer;
  if (state !== "dismissed" && !own) {
    await sql`UPDATE pull_requests SET first_review_at = LEAST(COALESCE(first_review_at, ${t}), ${t}) WHERE id = ${pr_id}`.execute(
      tx,
    );
  }
  if (state === "approved") {
    await sql`UPDATE pull_requests SET approved_at = LEAST(COALESCE(approved_at, ${t}), ${t}) WHERE id = ${pr_id}`.execute(
      tx,
    );
  }
}

/**
 * Upserts a review comment keyed by its GitHub id and returns that id (09 section 10 D4; the `comment_attribution`
 * payload). An older edit than the stored one is ignored.
 */
export async function upsertReviewComment(
  tx: Tx,
  org: Uuid,
  pr_id: Uuid,
  comment: JsonValue,
): Promise<number> {
  const c = parseWith(commentShape, comment, "review comment");
  await tx
    .insertInto("pr_review_comments")
    .values({
      org_id: org,
      github_comment_id: c.id,
      pr_id,
      review_id: c.pull_request_review_id ?? null,
      author_github_user_id: c.user?.id ?? null,
      path: c.path,
      commit_id: c.commit_id,
      original_commit_id: c.original_commit_id ?? null,
      line: c.line ?? null,
      original_line: c.original_line ?? null,
      side: c.side ?? null,
      in_reply_to: c.in_reply_to_id ?? null,
      body: c.body ?? null,
      github_created_at: c.created_at,
      github_updated_at: c.updated_at ?? null,
    })
    .onConflict((oc) =>
      oc
        .column("github_comment_id")
        .doUpdateSet((eb) => ({
          body: eb.ref("excluded.body"),
          line: eb.ref("excluded.line"),
          side: eb.ref("excluded.side"),
          github_updated_at: eb.ref("excluded.github_updated_at"),
        }))
        .where((eb) =>
          eb.or([
            eb("pr_review_comments.github_updated_at", "is", null),
            eb("excluded.github_updated_at", ">=", eb.ref("pr_review_comments.github_updated_at")),
          ]),
        ),
    )
    .execute();
  if (c.in_reply_to_id !== null && c.in_reply_to_id !== undefined) {
    // a reply belongs to its parent's thread, even when the thread event came first
    await sql`UPDATE pr_review_comments c SET thread_id = p.thread_id FROM pr_review_comments p
      WHERE c.github_comment_id = ${c.id} AND p.github_comment_id = ${c.in_reply_to_id}
        AND c.thread_id IS NULL AND p.thread_id IS NOT NULL`.execute(tx);
  }
  return c.id;
}

/** Deletes the comment and touches the PR (`updated_at`) so `facts_sync` sees the change (09 section 10 G15). */
export async function deleteReviewComment(tx: Tx, pr_id: Uuid, comment_id: number, now: Date): Promise<void> {
  await tx.deleteFrom("pr_review_comments").where("github_comment_id", "=", String(comment_id)).execute();
  await tx.updateTable("pull_requests").set({ updated_at: now }).where("id", "=", pr_id).execute();
}

export interface ThreadResolution {
  resolved: boolean;
  resolved_by_github_user_id: number | null;
  resolved_at: Date | null;
  /** When the resolve or unresolve happened (the webhook's `pull_request.updated_at`): an older event never wins. */
  event_at: Date | null;
}

/**
 * Upserts a thread (`thread.node_id` is its key; `path`, `line` and `side` come from its first comment) and links the
 * comments it lists that we already hold. The resolution is the 5th argument (a webhook's action, sender and
 * `pull_request.updated_at`); without it the `thread` object's own `resolved`, `resolved_by_github_user_id`,
 * `resolved_at` and `gh_updated_at` are used (a thread object built from GraphQL `isResolved` and `resolvedBy`).
 */
export async function upsertReviewThread(
  tx: Tx,
  org: Uuid,
  pr_id: Uuid,
  thread: JsonValue,
  resolution?: ThreadResolution,
): Promise<void> {
  const t = parseWith(threadShape, thread, "review thread");
  const res: ThreadResolution = resolution ?? {
    resolved: t.resolved ?? false,
    resolved_by_github_user_id: t.resolved_by_github_user_id ?? null,
    resolved_at: t.resolved_at ?? null,
    event_at: t.gh_updated_at ?? null,
  };
  const comments = t.comments ?? [];
  const first = comments[0];
  await tx
    .insertInto("pr_review_threads")
    .values({
      org_id: org,
      github_thread_id: t.node_id,
      pr_id,
      path: first?.path ?? null,
      line: first?.line ?? null,
      side: first?.side ?? null,
      resolved: res.resolved,
      resolved_by_github_user_id: res.resolved ? res.resolved_by_github_user_id : null,
      resolved_at: res.resolved ? res.resolved_at : null,
      gh_updated_at: res.event_at,
    })
    .onConflict((oc) =>
      oc
        .column("github_thread_id")
        .doUpdateSet((eb) => ({
          path: eb.fn.coalesce("excluded.path", "pr_review_threads.path"),
          line: eb.fn.coalesce("excluded.line", "pr_review_threads.line"),
          side: eb.fn.coalesce("excluded.side", "pr_review_threads.side"),
          resolved: eb.ref("excluded.resolved"),
          resolved_by_github_user_id: eb.ref("excluded.resolved_by_github_user_id"),
          // a resolved thread without a time (GraphQL has none) keeps the time a webhook set; unresolving clears it
          resolved_at: sql<Date | null>`CASE WHEN excluded.resolved THEN COALESCE(excluded.resolved_at, pr_review_threads.resolved_at) END`,
          gh_updated_at: eb.fn.coalesce("excluded.gh_updated_at", "pr_review_threads.gh_updated_at"),
        }))
        .where((eb) =>
          eb.or([
            eb("pr_review_threads.gh_updated_at", "is", null),
            eb("excluded.gh_updated_at", "is", null),
            eb("excluded.gh_updated_at", ">=", eb.ref("pr_review_threads.gh_updated_at")),
          ]),
        ),
    )
    .execute();
  if (comments.length > 0) {
    await tx
      .updateTable("pr_review_comments")
      .set({ thread_id: t.node_id })
      .where("pr_id", "=", pr_id)
      .where(
        "github_comment_id",
        "in",
        comments.map((c) => String(c.id)),
      )
      .execute();
  }
}

// ---- checks -----------------------------------------------------------------------------------------------

/**
 * Upserts a check run keyed by its GitHub id; keeps `workflow_run_id` and `run_attempt`. A completed run is never
 * replaced by an event that is not completed (an `in_progress` delivered late), and no field is overwritten with NULL.
 */
export async function upsertCheckRun(tx: Tx, org: Uuid, repo_id: Uuid, run: JsonValue): Promise<void> {
  const c = parseWith(checkRunShape, run, "check run");
  await tx
    .insertInto("check_runs")
    .values({
      org_id: org,
      github_check_run_id: c.id,
      repo_id,
      head_sha: c.head_sha,
      name: c.name,
      app_slug: c.app?.slug ?? null,
      status: c.status ?? null,
      conclusion: c.conclusion ?? null,
      started_at: c.started_at ?? null,
      completed_at: c.completed_at ?? null,
      check_suite_id: c.check_suite?.id ?? null,
    })
    .onConflict((oc) =>
      oc
        .column("github_check_run_id")
        .doUpdateSet((eb) => ({
          head_sha: eb.ref("excluded.head_sha"),
          name: eb.ref("excluded.name"),
          app_slug: eb.fn.coalesce("excluded.app_slug", "check_runs.app_slug"),
          status: eb.fn.coalesce("excluded.status", "check_runs.status"),
          conclusion: eb.fn.coalesce("excluded.conclusion", "check_runs.conclusion"),
          started_at: eb.fn.coalesce("excluded.started_at", "check_runs.started_at"),
          completed_at: eb.fn.coalesce("excluded.completed_at", "check_runs.completed_at"),
          check_suite_id: eb.fn.coalesce("excluded.check_suite_id", "check_runs.check_suite_id"),
        }))
        .where(
          sql<boolean>`(check_runs.status IS DISTINCT FROM 'completed' OR excluded.status = 'completed')`,
        ),
    )
    .execute();
}

/**
 * Sets `workflow_run_id` and `run_attempt` (which only rises) on the check runs of the workflow run's check suite, so
 * reruns can be counted (GH-022). A workflow run without `check_suite_id` changes nothing.
 */
export async function applyWorkflowRun(tx: Tx, org: Uuid, repo_id: Uuid, run: JsonValue): Promise<void> {
  const w = parseWith(workflowRunShape, run, "workflow run");
  if (w.check_suite_id === null || w.check_suite_id === undefined) {
    return;
  }
  await tx
    .updateTable("check_runs")
    .set({
      workflow_run_id: w.id,
      run_attempt: sql<number | null>`GREATEST(run_attempt, ${w.run_attempt ?? null}::int)`,
    })
    .where("org_id", "=", org)
    .where("repo_id", "=", repo_id)
    .where("check_suite_id", "=", String(w.check_suite_id))
    .execute();
}

// ---- deployments ------------------------------------------------------------------------------------------

/** Upserts a deployment (`provider = github_deployments`); `is_production` follows the `production_environments` setting. */
export async function upsertDeployment(
  tx: Tx,
  org: Uuid,
  repo_id: Uuid,
  deployment: JsonValue,
): Promise<Uuid> {
  const d = parseWith(deploymentShape, deployment, "deployment");
  const production = (await settings.value(tx, org, "production_environments", z.array(z.string()))).map(
    (e) => e.toLowerCase(),
  );
  const row = await tx
    .insertInto("deployments")
    .values({
      id: newId(),
      org_id: org,
      repo_id,
      provider: "github_deployments",
      external_id: String(d.id),
      sha: d.sha,
      ref: d.ref ?? null,
      environment: d.environment,
      is_production: production.includes(d.environment.toLowerCase()),
      actor_github_user_id: d.creator?.id ?? null,
      created_at: d.created_at,
    })
    .onConflict((oc) =>
      oc.columns(["org_id", "provider", "external_id"]).doUpdateSet((eb) => ({
        sha: eb.ref("excluded.sha"),
        ref: eb.ref("excluded.ref"),
        environment: eb.ref("excluded.environment"),
        is_production: eb.ref("excluded.is_production"),
        actor_github_user_id: eb.fn.coalesce(
          "excluded.actor_github_user_id",
          "deployments.actor_github_user_id",
        ),
      })),
    )
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

/**
 * Upserts a deployment status. The deployment's `status` is that of its newest status, and `succeeded_at` the time of
 * its first `success` (GH-023), whatever order the events arrive in.
 */
export async function upsertDeploymentStatus(
  tx: Tx,
  org: Uuid,
  deployment_id: Uuid,
  status: JsonValue,
): Promise<void> {
  const s = parseWith(deploymentStatusShape, status, "deployment status");
  await tx
    .insertInto("deployment_statuses")
    .values({
      org_id: org,
      github_status_id: s.id,
      deployment_id,
      state: s.state,
      created_at: s.created_at,
    })
    .onConflict((oc) =>
      oc.column("github_status_id").doUpdateSet((eb) => ({ state: eb.ref("excluded.state") })),
    )
    .execute();
  await sql`UPDATE deployments SET status = (
      SELECT ds.state FROM deployment_statuses ds WHERE ds.deployment_id = ${deployment_id}
      ORDER BY ds.created_at DESC, ds.github_status_id DESC LIMIT 1) WHERE id = ${deployment_id}`.execute(tx);
  if (s.state === "success") {
    await sql`UPDATE deployments SET succeeded_at = LEAST(COALESCE(succeeded_at, ${s.created_at}), ${s.created_at})
      WHERE id = ${deployment_id}`.execute(tx);
  }
}

// ---- pushes -----------------------------------------------------------------------------------------------

function pushedAtOf(p: z.output<typeof pushShape>, received_at: Date | null): Date {
  const at = p.repository?.pushed_at ?? received_at;
  if (at === null) {
    throw AppError.invalidRequest("push has no timestamp");
  }
  return at;
}

/**
 * Stores the push once per delivery (`before_sha` and `after_sha` are kept for T33 and T34, 09 section 10 D5) with
 * one `push_commits` row per pushed commit, and returns the push id. `pushed_at` is `repository.pushed_at`, else
 * `received_at` (the delivery's time).
 */
export async function recordPush(
  tx: Tx,
  org: Uuid,
  repo_id: Uuid,
  delivery_id: string,
  push: JsonValue,
  received_at: Date | null = null,
): Promise<Uuid> {
  const p = parseWith(pushShape, push, "push");
  const commits = p.commits ?? [];
  const inserted = await tx
    .insertInto("pushes")
    .values({
      id: newId(),
      org_id: org,
      repo_id,
      delivery_id,
      ref: p.ref,
      before_sha: p.before,
      after_sha: p.after,
      forced: p.forced ?? false,
      pusher_github_user_id: p.sender?.id ?? null,
      commit_count: commits.length,
      distinct_commit_count: commits.filter((c) => c.distinct === true).length,
      pushed_at: pushedAtOf(p, received_at),
    })
    .onConflict((oc) => oc.column("delivery_id").doNothing())
    .returning("id")
    .executeTakeFirst();
  const push_id =
    inserted?.id ??
    (
      await tx
        .selectFrom("pushes")
        .select("id")
        .where("delivery_id", "=", delivery_id)
        .executeTakeFirstOrThrow()
    ).id;
  if (commits.length > 0) {
    await tx
      .insertInto("push_commits")
      .values(commits.map((c) => ({ org_id: org, push_id, commit_sha: c.id })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  return push_id;
}

/**
 * Records the commits of a push to a branch other than the default as not-landed `repo_commits` (ATT-024): the first
 * push time is kept, `landed` is never touched, and a commit already known keeps its tracking state.
 */
export async function recordBranchCommits(
  tx: Tx,
  org: Uuid,
  repo_id: Uuid,
  push: JsonValue,
  received_at: Date | null,
  now: Date,
): Promise<void> {
  const p = parseWith(pushShape, push, "push");
  const pushed_at = pushedAtOf(p, received_at);
  for (const c of p.commits ?? []) {
    await tx
      .insertInto("repo_commits")
      .values({
        org_id: org,
        repo_id,
        commit_sha: c.id,
        author_email: lower(c.author?.email),
        committer_email: lower(c.committer?.email),
        authored_at: c.timestamp ?? null,
        subject: firstLine(c.message ?? ""),
        landed: false,
        created_by_platform: false,
        first_pushed_at: pushed_at,
        ...(await newCommitTracking(tx, org, c.id, now)),
      })
      .onConflict((oc) =>
        oc.columns(["org_id", "repo_id", "commit_sha"]).doUpdateSet({
          first_pushed_at: sql`LEAST(repo_commits.first_pushed_at, excluded.first_pushed_at)`,
        }),
      )
      .execute();
  }
}
