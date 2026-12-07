// Owned by T38 (09 section 10 D6 and G9). The push-driven production providers `release_tag` and `branch` (PRD-004,
// PRD-005, PRD-006): `push_record` (T25) calls `onPush` for every recorded push; when the repo's effective provider
// treats the push as "this SHA is in production" a `deployments` row is inserted and `production_mark` (T29) is queued.
// `POST /v1/deployments` (provider `api`) lives in the api package.
import { AppError, db, jobs, newId, type JsonValue, type Stores, type Uuid } from "@gitai/core";
import { z } from "zod";
import { createGithubClient } from "./github/index.js";
import type { JobCtx } from "./jobs/types.js";
import { effectiveProvider } from "./jobs/production_mark.js";
import { ZERO_SHA, ensureFresh } from "./mirrors.js";

const MIRROR_MAX_AGE_MS = 600_000;
/** Peeling an annotated tag fetches the mirror: the same bound as a job timeout is plenty. */
const PEEL_TIMEOUT_MS = 300_000;

/** The part of a `pushes` row that decides whether the push is a production signal. */
export interface PushRef {
  ref_name: string;
  before_sha: string;
  after_sha: string;
}

/** What a matching push becomes: the deployment's key (`external_id`) and full ref. */
export interface Signal {
  provider: "release_tag" | "branch";
  external_id: string;
  ref: string;
}

const tagParams = z.object({ tag_pattern: z.string().min(1) });
const branchParams = z.object({ branch: z.string().min(1) });

/**
 * Glob with `*` (any characters, `/` included) and `?` (one character) only; every other character is literal,
 * the match is anchored and case-sensitive (T38 step 3.2). Iterative with one backtrack point (the last `*`), so the
 * work is at most pattern length times name length: no regular expression, no catastrophic backtracking on a
 * pattern like `*a*a*a*b` against a long tag name chosen by a pusher.
 */
export function globMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1; // index in `pattern` of the last `*` seen
  let resume = 0; // where in `name` that `*` currently ends
  while (n < name.length) {
    const c = pattern[p];
    if (c === "*") {
      star = p;
      resume = n;
      p += 1;
    } else if (c !== undefined && (c === "?" || c === name[n])) {
      p += 1;
      n += 1;
    } else if (star >= 0) {
      resume += 1;
      n = resume;
      p = star + 1;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

/** The deployment a push creates under the repo's provider, or null when it is not a production signal. */
export function signalOf(provider: string, params: JsonValue, push: PushRef, push_id: Uuid): Signal | null {
  if (push.after_sha === ZERO_SHA) {
    return null; // a deleted ref
  }
  if (provider === "release_tag") {
    const parsed = tagParams.safeParse(params);
    const tag = push.ref_name.startsWith("refs/tags/") ? push.ref_name.slice("refs/tags/".length) : null;
    if (!parsed.success || tag === null || push.before_sha !== ZERO_SHA) {
      return null; // only a newly created tag is a release
    }
    return globMatches(parsed.data.tag_pattern, tag)
      ? { provider, external_id: tag, ref: push.ref_name }
      : null;
  }
  if (provider === "branch") {
    const parsed = branchParams.safeParse(params);
    return parsed.success && push.ref_name === `refs/heads/${parsed.data.branch}`
      ? { provider, external_id: push_id, ref: push.ref_name }
      : null;
  }
  return null;
}

/** A job context for the mirror helpers: `onPush` runs inside `push_record`, which hands over only the stores. */
function mirrorCtx(stores: Stores, org: Uuid): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind: "push_record" },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(stores.config, stores.clock),
    mirrors_root: stores.config.mirror_root,
    log: stores.log,
    signal: AbortSignal.timeout(PEEL_TIMEOUT_MS),
  };
}

/** The commit a tag points at: lightweight and annotated tags both peel to a commit SHA. */
async function peel(stores: Stores, org: Uuid, repo_id: Uuid, object_sha: string): Promise<string> {
  const mirror = await ensureFresh(mirrorCtx(stores, org), repo_id, object_sha, MIRROR_MAX_AGE_MS);
  const commit = await mirror.resolve(object_sha);
  if (commit === null) {
    throw AppError.notFound(`tag object ${object_sha} does not name a commit`);
  }
  return commit;
}

/**
 * Loads the `pushes` row `push_id`; creates a release_tag or branch deployment if the repo's config matches,
 * enqueues production_mark, returns the deployment id. Resolves null when the push is not a production signal.
 * Throws AppError. Repeating the call returns the same id and changes nothing (UNIQUE (org_id, provider,
 * external_id) and the job's dedupe key).
 */
export async function onPush(stores: Stores, org: Uuid, repo_id: Uuid, push_id: Uuid): Promise<Uuid | null> {
  const decided = await db.withOrg(stores, org, async (tx) => {
    const push = await tx
      .selectFrom("pushes")
      .select(["ref as ref_name", "before_sha", "after_sha", "pushed_at"])
      .where("org_id", "=", org)
      .where("id", "=", push_id)
      .executeTakeFirst();
    if (push === undefined) {
      return null;
    }
    const { provider, params } = await effectiveProvider(tx, org, repo_id);
    const signal = signalOf(provider, params, push, push_id);
    return signal === null ? null : { signal, push };
  });
  if (decided === null) {
    return null;
  }
  const { signal, push } = decided;
  // the git call runs outside any transaction: it may fetch the mirror
  const sha =
    signal.provider === "release_tag" ? await peel(stores, org, repo_id, push.after_sha) : push.after_sha;
  const now = stores.clock.now();
  return db.withOrg(stores, org, async (tx) => {
    const inserted = await tx
      .insertInto("deployments")
      .values({
        id: newId(),
        org_id: org,
        repo_id,
        provider: signal.provider,
        external_id: signal.external_id,
        sha,
        ref: signal.ref,
        environment: "production",
        is_production: true,
        status: "success",
        created_at: push.pushed_at,
        succeeded_at: push.pushed_at,
      })
      .onConflict((oc) => oc.columns(["org_id", "provider", "external_id"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    const deployment_id =
      inserted?.id ??
      (
        await tx
          .selectFrom("deployments")
          .select("id")
          .where("org_id", "=", org)
          .where("provider", "=", signal.provider)
          .where("external_id", "=", signal.external_id)
          .executeTakeFirstOrThrow()
      ).id;
    // T29 checks the provider again; the queue's dedupe key makes a repeat a no-op
    await jobs.enqueue(tx, org, jobs.newJob.productionMark(repo_id, deployment_id), now);
    return deployment_id;
  });
}
