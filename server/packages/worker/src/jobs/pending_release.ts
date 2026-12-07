// Owned by T48 (09 section 6.2, 10 G35 item 9, G36 item 10; ORG-022, T15 and T19 hand-offs). `pending_release
// {join_request_id}` (dedupe `prel:{join_request_id}`) replays what an approved person uploaded while pending: for each
// batch held for them in the job's org, oldest `received_at` first, it calls the api's in-cluster route
// `POST /internal/held-batches/{id}/release` with the worker's bootstrap key (scope `ingest:replay`). The route replays the
// batch through the normal ingest code and deletes the row and the blob, so a retry resumes where this run stopped.
//   2xx  released.   404  already released by an earlier run: counts as released.
//   anything else (409 person still pending, 4xx, 5xx, no answer)  the batch and every later one stay held: `retry`.
// A held CAS or bundle batch has no replay path in the api (T15), so it is left held; `join_request_expiry` removes it once
// it is past `held_until`. The route's base URL is `GITAI_API_INTERNAL_URL` (default `http://api:8080`, the api Service of
// compose and Helm; `deploy/cube/cube.js` reads the same variable). Idempotent: a second run finds nothing to call. Logs
// carry ids and counts only, never batch content or the key.
import { audit, db, jobs, type Uuid } from "@gitai/core";
import { z } from "zod";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

const CALL_TIMEOUT_MS = 5 * 60_000;
const RETRY_AFTER_MS = 5 * 60_000;
const NO_REPLAY: readonly string[] = ["cas", "bundle"];

const DEFAULT_API_URL = "http://api:8080";
/** At most this many answers of "this batch is bad" (see `isPoison`) are tried per batch; then it is left alone until it expires. */
const MAX_POISON_TRIES = 3;
/** Runs in which every batch answered 404 before the release is given up (the batches stay held until they expire). */
const MAX_ALL_GONE_TRIES = 3;

const apiUrl = z.string().refine((v) => {
  try {
    const u = new URL(v);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.hostname !== "" &&
      u.username === "" &&
      u.password === ""
    );
  } catch {
    return false;
  }
});

/** `GITAI_API_INTERNAL_URL` (default `http://api:8080`), parsed once per run; null when it is not an http(s) URL with a host and no credentials. */
function baseUrl(): string | null {
  const raw = process.env.GITAI_API_INTERNAL_URL;
  const url = raw === undefined || raw === "" ? DEFAULT_API_URL : raw;
  return apiUrl.safeParse(url).success ? url.replace(/\/+$/, "") : null;
}

/**
 * A client error that says something is wrong with this batch (400, 404 aside, 410, 413, 422 ...). 401 and 403 are about the key,
 * 409 means the person is still pending and 429 means "not now": none of those says the batch is bad.
 */
const isPoison = (status: number | null): boolean =>
  status !== null && status >= 400 && status < 500 && ![401, 403, 404, 409, 429].includes(status);

/** The status of the route's answer, or null when there was none (connection refused, timeout, shutdown). */
async function release(ctx: JobCtx, base: string, key: string, batch: Uuid): Promise<number | null> {
  try {
    const res = await fetch(`${base}/internal/held-batches/${batch}/release`, {
      method: "POST",
      redirect: "error", // the key is in a header: never follow a redirect
      headers: { "x-api-key": key },
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
    });
    await res.body?.cancel();
    return res.status;
  } catch {
    return null;
  }
}

export const handler: JobHandler = {
  kind: "pending_release",
  timeout_ms: 30 * 60_000,
  async run(ctx, payload): Promise<JobOutcome> {
    const parsed = jobs.joinRequestRefPayload.safeParse(payload);
    const org = ctx.job.org_id;
    if (!parsed.success || org === null) {
      return { kind: "fail", reason: "invalid pending_release payload or no org" };
    }
    const id: Uuid = parsed.data.join_request_id;
    const { stores } = ctx;
    const key = stores.config.gitai_service_api_key?.reveal();
    if (key === undefined || key === "") {
      return { kind: "fail", reason: "GITAI_SERVICE_API_KEY is not set: held uploads cannot be released" };
    }
    const base = baseUrl();
    if (base === null) {
      return {
        kind: "fail",
        reason: "GITAI_API_INTERNAL_URL must be an http or https URL with a host and no credentials",
      };
    }
    const batches = await db.withOrg(stores, org, async (tx) => {
      const request = await tx
        .selectFrom("org_join_requests")
        .select(["person_id", "status"])
        .where("id", "=", id)
        .where("org_id", "=", org)
        .executeTakeFirst();
      if (request?.status !== "approved") {
        return null;
      }
      return tx
        .selectFrom("raw_batches")
        .select(["id", "kind"])
        .where("org_id", "=", org)
        .where("held_for_person_id", "=", request.person_id)
        .orderBy("received_at")
        .orderBy("id")
        .execute();
    });
    if (batches === null) {
      ctx.log.info({ join_request_id: id }, "nothing to release: no such approved request in this org");
      return { kind: "done" };
    }
    let released = 0;
    let already = 0;
    let left = 0;
    let skipped = 0;
    let stopped: string | null = null;
    let called = 0;
    // an earlier run gave up on a release whose batches all answered 404: nothing more to do until they expire
    const earlier = await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("audit_log")
        .select("action")
        .where("org_id", "=", org)
        .where("target", "=", id)
        .where("action", "in", ["pending.release_all_gone", "pending.release_gave_up"])
        .execute(),
    );
    if (earlier.some((e) => e.action === "pending.release_gave_up")) {
      return { kind: "done" };
    }
    // how often each batch was already skipped as bad (one audit row per try)
    const tried = new Map<string, number>();
    for (const t of await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("audit_log")
        .select("target")
        .where("org_id", "=", org)
        .where("action", "=", "pending.release_skipped")
        .where("target", "in", batches.length === 0 ? [id] : batches.map((b) => b.id))
        .execute(),
    )) {
      tried.set(t.target, (tried.get(t.target) ?? 0) + 1);
    }
    for (const b of batches) {
      if (stopped !== null || NO_REPLAY.includes(b.kind)) {
        left += 1;
        continue;
      }
      if ((tried.get(b.id) ?? 0) >= MAX_POISON_TRIES) {
        left += 1; // refused every time: left held until it expires
        continue;
      }
      called += 1;
      const status = await release(ctx, base, key, b.id);
      if (status !== null && status >= 200 && status < 300) {
        released += 1;
      } else if (status === 404) {
        already += 1;
      } else if (isPoison(status)) {
        skipped += 1;
        left += 1;
        ctx.log.warn(
          { join_request_id: id, batch_id: b.id, status },
          "held batch refused by the api: skipped",
        );
        await db.withOrg(stores, org, (tx) =>
          audit.record(tx, org, null, "pending.release_skipped", b.id, { join_request_id: id, status }),
        );
      } else {
        stopped = `batch ${b.id} answered ${status === null ? "nothing" : String(status)}`;
        left += 1;
      }
    }
    if (released > 0) {
      await db.withOrg(stores, org, (tx) =>
        audit.record(tx, org, null, "pending.release", id, {
          join_request_id: id,
          released,
          already_released: already,
          left_held: left,
          skipped,
        }),
      );
    }
    ctx.log.info(
      { join_request_id: id, released, already_released: already, left_held: left, skipped },
      "held uploads released",
    );
    if (stopped === null && called > 0 && released === 0 && skipped === 0 && already === called) {
      // every batch is still listed here yet the api says none exists: the route and this list disagree. Retry, but only so often
      const tries = earlier.length + 1;
      ctx.log.warn({ join_request_id: id, batches: called, tries }, "every held batch answered 404");
      const giveUp = tries >= MAX_ALL_GONE_TRIES;
      await db.withOrg(stores, org, async (tx) => {
        await audit.record(tx, org, null, "pending.release_all_gone", id, {
          join_request_id: id,
          batches: called,
        });
        if (giveUp) {
          await audit.record(tx, org, null, "pending.release_gave_up", id, {
            join_request_id: id,
            batches: called,
          });
        }
      });
      return giveUp
        ? { kind: "done" }
        : { kind: "retry", after_ms: RETRY_AFTER_MS, reason: "every held batch answered 404" };
    }
    return stopped === null ? { kind: "done" } : { kind: "retry", after_ms: RETRY_AFTER_MS, reason: stopped };
  },
};
