// Owned by T23 (09 section 6.2). Keeps one repo's bare mirror, metadata and alias URLs current, and starts the first
// landed scan and the backfill (GH-010 to GH-014, GH-043). Idempotent: a second run fetches again and changes no row
// except `last_fetched_at`; follow-up jobs are deduplicated by their keys.
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import {
  AppError,
  audit,
  db,
  jobs,
  settings,
  toSafeInt,
  type JsonValue,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { GitError } from "@gitai/gitops";
import { GhError, installationForRepo } from "../github/index.js";
import { fetchNow, MirrorLockLostError, ZERO_SHA } from "../mirrors.js";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

/** Well below the runtime's 35 minute stale window (T05-R8). */
const TIMEOUT_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
/** Later runs only recover what missed webhooks lost (GH-043). */
const CATCH_UP_DAYS = 2;
const BACKFILL_PRIORITY = -10;
const MAX_FORKS = 2000;
/** A git "repository not found" for a repo GitHub just confirmed is retried this many times before it is deactivated. */
const NOT_FOUND_RETRIES = 2;

interface RepoRow {
  id: Uuid;
  external_id: string;
  full_name: string;
  url_normalized: string;
  url_key: string;
  default_branch: string;
  private: boolean;
  archived: boolean;
  active: boolean;
  /** Null until the first sync enqueued the first landed scan and the backfill (T23-R4). */
  initial_sync_at: Date | null;
  landed_tip_sha: string | null;
}

interface RepoMeta {
  full_name: string;
  default_branch: string;
  private: boolean;
  archived: boolean;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function parseMeta(body: JsonValue): RepoMeta | null {
  if (
    isRecord(body) &&
    typeof body.full_name === "string" &&
    typeof body.default_branch === "string" &&
    typeof body.private === "boolean" &&
    typeof body.archived === "boolean"
  ) {
    return {
      full_name: body.full_name,
      default_branch: body.default_branch,
      private: body.private,
      archived: body.archived,
    };
  }
  return null;
}

function github(full_name: string): string | null {
  return normalizeRepoUrl(`https://github.com/${full_name}`);
}

/** A function, not a property read: the signal can abort at any await, which narrowing cannot see. */
function isAborted(ctx: JobCtx): boolean {
  return ctx.signal.aborted;
}

function retryOutcome(ctx: JobCtx, reason: string): JobOutcome {
  return { kind: "retry", after_ms: jobs.defaultBackoffMs(ctx.attempt), reason };
}

/** GitHub says "repository not found" (git prints `fatal: repository '...' not found`) when the App lost access. */
function isRepositoryNotFound(error: GitError): boolean {
  return /repository\b.*\bnot found/i.test(`${error.message}\n${error.stderr}`);
}

async function deactivate(ctx: JobCtx, org: Uuid, repo_id: Uuid, inaccessible: boolean): Promise<void> {
  await db.withOrg(ctx.stores, org, async (tx) => {
    await tx.updateTable("repos").set({ active: false }).where("id", "=", repo_id).execute();
    if (inaccessible) {
      await audit.record(tx, org, null, "repo_inaccessible", repo_id, { reason: "repository not found" });
    }
  });
  ctx.log.warn({ repo_id, inaccessible }, "repo_sync: repo deactivated");
}

/**
 * Metadata, the redirect alias of an old name and the key of a stale holder, all in one platform transaction because
 * `url_key` is unique across orgs (09 section 10 G36 item 11). A stale row (the repo was deleted and recreated, or a
 * name was reused) gives up its key the way T22's webhook does: `#replaced-<github id>`.
 */
async function applyMetadata(ctx: JobCtx, row: RepoRow, meta: RepoMeta, org: Uuid): Promise<boolean> {
  const url_normalized = github(meta.full_name);
  if (url_normalized === null) {
    return false;
  }
  const url_key = urlKey(url_normalized);
  await db.withPlatform(ctx.stores, async (tx) => {
    if (url_key !== row.url_key) {
      const holders = await tx
        .selectFrom("repos")
        .select(["id", "external_id", "url_key", "url_normalized"])
        .where("url_key", "=", url_key)
        .where("id", "<>", row.id)
        .execute();
      for (const h of holders) {
        await tx
          .updateTable("repos")
          .set({
            url_key: `${h.url_key}#replaced-${h.external_id}`,
            url_normalized: `${h.url_normalized}#replaced-${h.external_id}`,
          })
          .where("id", "=", h.id)
          .execute();
      }
    }
    if (meta.full_name !== row.full_name) {
      await addRedirectAlias(tx, org, row, url_key);
    }
    const changed =
      meta.default_branch !== row.default_branch ||
      meta.private !== row.private ||
      meta.archived !== row.archived ||
      meta.full_name !== row.full_name ||
      url_normalized !== row.url_normalized ||
      url_key !== row.url_key;
    if (changed) {
      await tx
        .updateTable("repos")
        .set({
          default_branch: meta.default_branch,
          private: meta.private,
          archived: meta.archived,
          full_name: meta.full_name,
          url_normalized,
          url_key,
        })
        .where("id", "=", row.id)
        .execute();
    }
  });
  return true;
}

/** The old name keeps resolving (GH-013). Never when another repo holds that URL, never over an existing alias. */
async function addRedirectAlias(tx: Tx, org: Uuid, row: RepoRow, new_key: string): Promise<void> {
  const old = github(row.full_name);
  const old_key = old === null ? null : urlKey(old);
  if (old_key === null || old_key === new_key) {
    return;
  }
  const held = await tx
    .selectFrom("repos")
    .select("id")
    .where("url_key", "=", old_key)
    .where("id", "<>", row.id)
    .executeTakeFirst();
  if (held === undefined) {
    await tx
      .insertInto("repo_aliases")
      .values({ org_id: org, url_key: old_key, repo_id: row.id, source: "redirect" })
      .onConflict((oc) => oc.column("url_key").doNothing())
      .execute();
  }
}

/**
 * Fork URLs resolve to this repo (GH-014, D53). A `manual` alias, an alias of another org and a URL that is itself a
 * repo are never taken over: they are logged as `alias_conflict`.
 */
async function syncForks(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  installation: number,
  full_name: string,
): Promise<void> {
  const items: JsonValue[] = [];
  try {
    let next: string | null = `/repos/${full_name}/forks`;
    while (next !== null && items.length < MAX_FORKS) {
      const page = await ctx.github.getPage(installation, next);
      if (!Array.isArray(page.body)) {
        break;
      }
      items.push(...page.body.slice(0, MAX_FORKS - items.length));
      next = page.next;
    }
    if (next !== null) {
      ctx.log.warn({ repo_id, cap: MAX_FORKS }, "repo_sync: fork list capped");
    }
  } catch (error) {
    if (error instanceof GhError && (error.kind === "not_found" || error.kind === "forbidden")) {
      ctx.log.warn({ repo_id, status: error.status }, "repo_sync: forks are not visible to the installation");
      return;
    }
    throw error;
  }
  await db.withPlatform(ctx.stores, async (tx) => {
    for (const item of items) {
      const fork = isRecord(item) && typeof item.full_name === "string" ? github(item.full_name) : null;
      if (fork === null) {
        continue;
      }
      const url_key = urlKey(fork);
      const repo = await tx
        .selectFrom("repos")
        .select("id")
        .where("url_key", "=", url_key)
        .executeTakeFirst();
      const alias = await tx
        .selectFrom("repo_aliases")
        .select(["org_id", "repo_id", "source"])
        .where("url_key", "=", url_key)
        .executeTakeFirst();
      if (repo !== undefined) {
        if (repo.id !== repo_id) {
          ctx.log.warn({ repo_id, other_repo_id: repo.id }, "alias_conflict: the fork URL is another repo");
        }
      } else if (alias === undefined) {
        await tx
          .insertInto("repo_aliases")
          .values({ org_id: org, url_key, repo_id, source: "fork" })
          .onConflict((oc) => oc.column("url_key").doNothing())
          .execute();
      } else if (alias.repo_id === repo_id) {
        continue;
      } else if (alias.org_id !== org || alias.source === "manual") {
        ctx.log.warn(
          { repo_id, other_repo_id: alias.repo_id },
          "alias_conflict: the fork alias is not ours to change",
        );
      } else {
        await tx
          .updateTable("repo_aliases")
          .set({ repo_id, source: "fork" })
          .where("url_key", "=", url_key)
          .execute();
      }
    }
  });
}

/** The first sync starts a full landed scan and the long backfill; later runs only catch up (GH-012, GH-043). */
async function enqueueFollowUps(ctx: JobCtx, org: Uuid, row: RepoRow, head: string): Promise<void> {
  const now = ctx.stores.clock.now();
  const first_sync = row.initial_sync_at === null;
  await db.withOrg(ctx.stores, org, async (tx) => {
    let days = CATCH_UP_DAYS;
    if (first_sync) {
      const setting = (await settings.get(tx, org, "github_backfill_days")).value;
      if (typeof setting !== "number") {
        throw AppError.internal("setting github_backfill_days is not a number");
      }
      days = setting;
    }
    const before = first_sync ? ZERO_SHA : (row.landed_tip_sha ?? ZERO_SHA);
    if (first_sync || head !== row.landed_tip_sha) {
      await jobs.enqueue(tx, org, jobs.newJob.landedScan(row.id, before, head, null), now);
    }
    const since = new Date(now.getTime() - days * DAY_MS);
    await jobs.enqueue(
      tx,
      org,
      { ...jobs.newJob.githubBackfill(row.id, since), priority: BACKFILL_PRIORITY },
      now,
    );
    if (first_sync) {
      // same transaction as the enqueue: a crash before it leaves the repo a first sync (T23-R4)
      await tx.updateTable("repos").set({ initial_sync_at: now }).where("id", "=", row.id).execute();
    }
  });
}

async function sync(ctx: JobCtx, org: Uuid, repo_id: Uuid): Promise<JobOutcome> {
  const row = await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .selectFrom("repos")
      .select([
        "id",
        "external_id",
        "full_name",
        "url_normalized",
        "url_key",
        "default_branch",
        "private",
        "archived",
        "active",
        "initial_sync_at",
        "landed_tip_sha",
      ])
      .where("id", "=", repo_id)
      .executeTakeFirst(),
  );
  if (row?.active !== true) {
    ctx.log.info({ repo_id, found: row !== undefined }, "repo_sync: nothing to do");
    return { kind: "done" };
  }

  const [installation] = await installationForRepo(ctx.stores, org, repo_id);
  let meta: RepoMeta | null;
  try {
    meta = parseMeta(
      await ctx.github.get(installation, `/repositories/${String(toSafeInt(row.external_id))}`),
    );
  } catch (error) {
    if (error instanceof GhError && error.kind === "not_found") {
      await deactivate(ctx, org, repo_id, false); // transferred out of the org, deleted, or the App lost access
      return { kind: "done" };
    }
    throw error;
  }
  if (meta === null || !(await applyMetadata(ctx, row, meta, org))) {
    return { kind: "fail", reason: "GitHub's repository reply is unusable" };
  }
  await syncForks(ctx, org, repo_id, installation, meta.full_name);
  ctx.signal.throwIfAborted();

  const mirror = await fetchNow(ctx, repo_id);
  const head = await mirror.resolve(`refs/heads/${meta.default_branch}`);
  if (head === null) {
    ctx.log.info({ repo_id }, "repo_sync: empty repository, no landed scan");
    return { kind: "done" };
  }
  await enqueueFollowUps(ctx, org, row, head);
  ctx.log.info({ repo_id, first_sync: row.initial_sync_at === null, head }, "repo_sync done");
  return { kind: "done" };
}

export const handler: JobHandler = {
  kind: "repo_sync",
  timeout_ms: TIMEOUT_MS,
  async run(ctx, payload) {
    let repo_id: Uuid;
    try {
      repo_id = jobs.parsePayload(jobs.repoSyncPayload, payload).repo_id;
    } catch (error) {
      if (error instanceof AppError) {
        return { kind: "fail", reason: error.message };
      }
      throw error;
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "repo_sync is an org job, this one has no org" };
    }
    if (isAborted(ctx)) {
      return retryOutcome(ctx, "aborted");
    }
    try {
      return await sync(ctx, org, repo_id);
    } catch (error) {
      if (isAborted(ctx)) {
        return retryOutcome(ctx, "aborted");
      }
      if (error instanceof GhError) {
        return error.intoOutcome(ctx.stores.clock.now(), ctx.attempt);
      }
      if (error instanceof AppError && error.kind === "not_found") {
        return { kind: "fail", reason: error.message }; // no installation for the repo: retrying cannot help
      }
      if (error instanceof MirrorLockLostError) {
        return retryOutcome(ctx, error.message); // the fetch finished, the lock did not survive it
      }
      if (error instanceof GitError) {
        if (isRepositoryNotFound(error) && ctx.attempt >= NOT_FOUND_RETRIES) {
          await deactivate(ctx, org, repo_id, true);
          return { kind: "done" };
        }
        ctx.log.warn({ repo_id, code: error.code, message: error.message }, "repo_sync: git failed");
        return retryOutcome(ctx, `git ${error.code} error`);
      }
      throw error;
    }
  },
};
