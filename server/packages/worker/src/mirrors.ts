// Owned by T23. Bare mirrors on the worker's volume and repo URL resolution (09 section 10 D7; T23 task file).
// `ensureFresh` is the one way jobs get a mirror (T24, T26, T28, T29, T33, T34, T36).
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import { AppError, db, type Stores, type Uuid } from "@gitai/core";
import { DEFAULT_REFSPECS, GitError, Mirror, type FetchOptions } from "@gitai/gitops";
import { installationForRepo } from "./github/index.js";
import type { JobCtx } from "./jobs/types.js";

/** GitHub's own "no previous commit" value: the `before_sha` of a `landed_scan` with no previous tip (T24 task file). */
export const ZERO_SHA = "0".repeat(40);

interface Freshness {
  need_sha: string | null;
  max_age_ms: number;
}

function orgOf(ctx: JobCtx): Uuid {
  if (ctx.job.org_id === null) {
    throw AppError.internal("a mirror needs an org job, this one is deployment-level");
  }
  return ctx.job.org_id;
}

/** Thrown after a fetch finished when the session lock was lost while git ran (the lock connection broke). */
export class MirrorLockLostError extends Error {
  constructor(repo_id: Uuid) {
    super(`the lock of mirror ${repo_id} was lost during the fetch: retry`);
    this.name = "MirrorLockLostError";
  }
}

/** `connectStores` opens a pool of 20 connections. At most this many of them are ever pinned by mirror locks. */
const MAX_LOCK_CONNECTIONS = 8;

class Semaphore {
  readonly #waiting: (() => void)[] = [];
  #free: number;

  constructor(size: number) {
    this.#free = size;
  }

  async acquire(): Promise<void> {
    if (this.#free > 0) {
      this.#free -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#waiting.push(resolve);
    });
  }

  release(): void {
    const next = this.#waiting.shift();
    if (next === undefined) {
      this.#free += 1;
    } else {
      next(); // the slot passes straight to the next waiter
    }
  }
}

const lockSlots = new Semaphore(MAX_LOCK_CONNECTIONS);
/** One promise chain per repo: at most one pinned lock connection per repo and process. */
const repoChains = new Map<string, Promise<void>>();

async function exclusivePerRepo<T>(repo_id: Uuid, fn: () => Promise<T>): Promise<T> {
  const result = (repoChains.get(repo_id) ?? Promise.resolve()).then(fn);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  repoChains.set(repo_id, tail);
  try {
    return await result;
  } finally {
    if (repoChains.get(repo_id) === tail) {
      repoChains.delete(repo_id);
    }
  }
}

/**
 * Two workers (or pods) never fetch one mirror at once: a Postgres session advisory lock on a dedicated pool
 * connection (09 section 5.1 `Stores.pool`) is held around `fn`; `Mirror.fetch`'s own lock covers one process only (T07
 * hand-off). In one process callers of a repo queue on a promise chain first and the pinned connections are capped
 * (`MAX_LOCK_CONNECTIONS`), so waiting callers hold no connection and the pool keeps room for the queries inside `fn`.
 * If Postgres drops the lock connection while git runs, `fn` still finishes (T07 builds into a temp directory and git's
 * own ref locks protect concurrent fetches, so the mirror stays consistent) and then `MirrorLockLostError` is thrown
 * so the job retries. The lock itself is released with the connection if the process dies.
 */
function withMirrorLock<T>(ctx: JobCtx, repo_id: Uuid, fn: () => Promise<T>): Promise<T> {
  return exclusivePerRepo(repo_id, async () => {
    await lockSlots.acquire();
    try {
      const key = `mirror:${repo_id}`;
      const client = await ctx.stores.pool.connect();
      const state = { lost: false }; // set from event handlers, which narrowing cannot see
      const onError = (error: Error): void => {
        state.lost = true;
        ctx.log.warn({ repo_id, reason: error.message }, "mirror lock connection lost");
      };
      client.on("error", onError); // an unhandled 'error' event would end the whole worker process
      try {
        await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]).catch((error: unknown) => {
          state.lost = true;
          throw error;
        });
        const result = await fn();
        if (state.lost) {
          throw new MirrorLockLostError(repo_id);
        }
        return result;
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]).catch(() => {
          state.lost = true; // the connection may still hold the lock
        });
        client.release(state.lost); // a lost or doubtful connection is destroyed, never returned to the pool
        client.off("error", onError);
      }
    } finally {
      lockSlots.release();
    }
  });
}

/** The token never leaves a message: replaced in message, stderr and args even where a template put it in the path. */
function scrub(error: unknown, token: string): unknown {
  if (!(error instanceof GitError) || token === "") {
    return error;
  }
  const clean = (text: string): string => text.replaceAll(token, "***");
  return new GitError(error.code, clean(error.message), {
    stderr: clean(error.stderr),
    args: error.args.map(clean),
    status: error.status,
  });
}

/**
 * The URL for git without the token when the template carries it as the user or password (the default template does):
 * the token then travels in the git child's environment (`FetchOptions.auth`), not in argv where `ps` shows it. A
 * template that puts the token elsewhere keeps it in the URL; `scrub` still protects messages.
 */
function splitCredentials(url: string, token: string): { url: string; options: FetchOptions } {
  try {
    const parsed = new URL(url);
    if (
      token !== "" &&
      (decodeURIComponent(parsed.password) === token || decodeURIComponent(parsed.username) === token)
    ) {
      parsed.username = "";
      parsed.password = "";
      return { url: parsed.toString(), options: { auth: { token } } };
    }
  } catch {
    // not a URL git could use either: leave it to git to say so
  }
  return { url, options: {} };
}

/** The mirror when it exists, was fetched inside the window and has `need_sha`; otherwise null. */
async function freshMirror(ctx: JobCtx, org: Uuid, repo_id: Uuid, want: Freshness): Promise<Mirror | null> {
  const row = await db.withOrg(ctx.stores, org, (tx) =>
    tx.selectFrom("repos").select("last_fetched_at").where("id", "=", repo_id).executeTakeFirst(),
  );
  if (row === undefined) {
    throw AppError.notFound("repo not found");
  }
  const mirror = Mirror.open(ctx.mirrors_root, repo_id);
  const oldest = ctx.stores.clock.now().getTime() - want.max_age_ms;
  if (mirror === null || row.last_fetched_at === null || row.last_fetched_at.getTime() <= oldest) {
    return null;
  }
  return want.need_sha === null || (await mirror.hasCommit(want.need_sha)) ? mirror : null;
}

/** Clone or fetch under the lock. With `recheck`, a caller that waited for the lock reuses the winner's fetch. */
function fetchLocked(ctx: JobCtx, org: Uuid, repo_id: Uuid, recheck: Freshness | null): Promise<Mirror> {
  return withMirrorLock(ctx, repo_id, async () => {
    if (recheck !== null) {
      const fresh = await freshMirror(ctx, org, repo_id, recheck);
      if (fresh !== null) {
        return fresh;
      }
    }
    const [installation, full_name] = await installationForRepo(ctx.stores, org, repo_id);
    const token = await ctx.github.installationToken(installation);
    // The token goes to git through the child's environment, never into argv, a mirror's config or a log.
    const { url, options } = splitCredentials(ctx.github.cloneUrl(full_name, token), token);
    const opts: FetchOptions = { ...options, signal: ctx.signal };
    let mirror: Mirror;
    try {
      mirror = await Mirror.openOrClone(ctx.mirrors_root, repo_id, url, opts);
      // keep the objects of force-pushed-away commits for T24's un-landing; set on every fetch so a crashed first clone is repaired
      await mirror.git(["config", "gc.auto", "0"]);
      await mirror.git(["config", "fetch.prune", "true"]);
      await mirror.fetch(url, DEFAULT_REFSPECS, opts);
    } catch (error) {
      throw scrub(error, token);
    }
    const now = ctx.stores.clock.now();
    await db.withOrg(ctx.stores, org, (tx) =>
      tx
        .updateTable("repos")
        .set({ mirror_path: mirror.path, last_fetched_at: now })
        .where("id", "=", repo_id)
        .execute(),
    );
    return mirror;
  });
}

/**
 * Open (cloning if needed) the repo's mirror with `need_sha` present, fetching when it is missing or the last fetch is
 * older than `max_age_ms`. Throws `AppError.notFound` when the commit is still missing after a fetch (callers turn
 * that into `retry`), and when the repo is not visible to the job's org.
 */
export async function ensureFresh(
  ctx: JobCtx,
  repo_id: Uuid,
  need_sha: string | null,
  max_age_ms: number,
): Promise<Mirror> {
  const org = orgOf(ctx);
  const want = { need_sha, max_age_ms };
  const mirror = (await freshMirror(ctx, org, repo_id, want)) ?? (await fetchLocked(ctx, org, repo_id, want));
  if (need_sha !== null && !(await mirror.hasCommit(need_sha))) {
    throw AppError.notFound(`commit ${need_sha} not in mirror`);
  }
  return mirror;
}

/** Same as `ensureFresh` but always fetches. */
export function fetchNow(ctx: JobCtx, repo_id: Uuid): Promise<Mirror> {
  return fetchLocked(ctx, orgOf(ctx), repo_id, null);
}

function keyOf(url: string): string | null {
  const normalized = normalizeRepoUrl(url);
  return normalized === null ? null : urlKey(normalized);
}

/**
 * Resolve a repo URL (from git-ai events, OTel, notes) to a repo id of `org`: `repos.url_key` first, then
 * `repo_aliases`. Null when unknown or when the URL cannot be normalized. The api package runs the same SQL itself
 * (it cannot import this package; T16, T17, T18).
 */
export async function resolveRepoUrl(
  stores: Pick<Stores, "pg">,
  org: Uuid,
  url: string,
): Promise<Uuid | null> {
  const key = keyOf(url);
  if (key === null) {
    return null;
  }
  return db.withOrg(stores, org, async (tx) => {
    const repo = await tx
      .selectFrom("repos")
      .select("id")
      .where("org_id", "=", org)
      .where("url_key", "=", key)
      .executeTakeFirst();
    if (repo !== undefined) {
      return repo.id;
    }
    const alias = await tx
      .selectFrom("repo_aliases")
      .select("repo_id")
      .where("org_id", "=", org)
      .where("url_key", "=", key)
      .executeTakeFirst();
    return alias?.repo_id ?? null;
  });
}

/** The same lookup across every org (09 section 10 G36 item 11): the repo and the org that owns it. Ingest routing uses it. */
export async function resolveRepoUrlAny(
  stores: Pick<Stores, "pg">,
  url: string,
): Promise<{ repo_id: Uuid; org_id: Uuid } | null> {
  const key = keyOf(url);
  if (key === null) {
    return null;
  }
  return db.withPlatform(stores, async (tx) => {
    const repo = await tx
      .selectFrom("repos")
      .select(["id", "org_id"])
      .where("url_key", "=", key)
      .executeTakeFirst();
    if (repo !== undefined) {
      return { repo_id: repo.id, org_id: repo.org_id };
    }
    const alias = await tx
      .selectFrom("repo_aliases")
      .select(["repo_id", "org_id"])
      .where("url_key", "=", key)
      .executeTakeFirst();
    return alias === undefined ? null : { repo_id: alias.repo_id, org_id: alias.org_id };
  });
}
