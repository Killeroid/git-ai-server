// The Postgres job queue (09 section 6.1). Queue functions take an explicit `now` (09 section 10 A2, TS6).
import { sql, Transaction } from "kysely";
import type { ZodType } from "zod";
import { withPlatform, type Db, type Tx } from "./db/index.js";
import { AppError } from "./error.js";
import { newId, type Uuid } from "./ids.js";
import { jsonText, toJsonValue, type JsonValue } from "./json.js";
import type { Stores } from "./stores.js";

export {
  attributionFactPayload,
  commentAttributionPayload,
  deliveryRefPayload,
  emptyPayload,
  githubBackfillPayload,
  identitySyncPayload,
  joinRequestRefPayload,
  landedScanPayload,
  newJob,
  noteArrivedPayload,
  orgRemapPayload,
  otelQuarantineReplayPayload,
  personErasurePayload,
  prAttributionRenderPayload,
  prFinalPayload,
  prSnapshotPayload,
  productionMarkPayload,
  reconcileMergePayload,
  reconcileSyncPayload,
  repoSyncPayload,
} from "./jobs/payloads.js";
export type {
  RepoSyncPayload,
  GithubBackfillPayload,
  DeliveryRef,
  LandedScanPayload,
  AttributionFactPayload,
  NoteArrivedPayload,
  CommentAttributionPayload,
  ProductionMarkPayload,
  IdentitySyncPayload,
  ReconcileSyncPayload,
  ReconcileMergePayload,
  PrSnapshotPayload,
  PrFinalPayload,
  OtelQuarantineReplayPayload,
  PersonErasurePayload,
  PrAttributionRenderPayload,
  OrgRemapPayload,
  JoinRequestRef,
} from "./jobs/payloads.js";

/** Every job kind: 09 section 6.2 plus the two of 09 section 10 G40 item 9 (33; the seeded jobs CHECK lists all 33). */
export const JOB_KINDS = [
  "repo_sync",
  "github_backfill",
  "push_record",
  "landed_scan",
  "attribution_fact",
  "note_arrived",
  "pr_upsert",
  "review_upsert",
  "review_comment_upsert",
  "comment_attribution",
  "check_upsert",
  "deployment_upsert",
  "production_mark",
  "identity_sync",
  "reconcile_sync",
  "reconcile_merge",
  "pr_snapshot",
  "pr_final",
  "facts_sync",
  "sweep",
  "otel_quarantine_replay",
  "otel_source_discovery",
  "person_erasure",
  "retention_enforce",
  "pr_attribution_render",
  "seat_sync",
  "org_remap",
  "platform_rollup",
  "pending_release",
  "pending_purge",
  "join_request_expiry",
  "cost_allocation",
  "budget_check",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export function isJobKind(s: string): s is JobKind {
  return JOB_KINDS.some((k) => k === s);
}

export interface NewJob {
  kind: JobKind;
  payload: JsonValue;
  dedupe_key?: string | null;
  run_after?: Date | null;
  /** Default 0; higher runs first. */
  priority?: number;
}

/** What a handler returns. Defined here because `complete` needs it; `@gitai/worker` re-exports it. */
export type JobOutcome =
  | { kind: "done" }
  /** `planned: true` is a pause the handler chose (rate limit, time slice): it does not count as an attempt. */
  | { kind: "retry"; after_ms: number; reason: string; planned?: boolean }
  | { kind: "park"; waiting_on: string; deadline: Date }
  | { kind: "fail"; reason: string };

export interface ClaimedJob {
  id: Uuid;
  /** Null = deployment-level job (09 section 10 G36 item 5). */
  org_id: Uuid | null;
  kind: JobKind;
  payload: JsonValue;
  attempts: number;
  max_attempts: number;
  deadline_passed: boolean;
  /** `<worker_id>:<uuid>`, unique per claim; stored in `jobs.locked_by`. */
  lock_token: string;
}

/** How long a parked job waits before it is re-run even if nothing woke it (a lost wake-up). */
export const PARK_RECHECK_MS = 900_000;

export function defaultBackoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** attempt, 3_600_000);
}

/** The longest a handler can postpone its own retry. */
const MAX_RETRY_MS = 7 * 86_400_000;

/** A NaN or infinite `after_ms` falls back to the default backoff, a negative one to 0, a huge one to 7 days. */
function retryDelayMs(after_ms: number, attempts: number): number {
  return Number.isFinite(after_ms)
    ? Math.min(Math.max(after_ms, 0), MAX_RETRY_MS)
    : defaultBackoffMs(attempts);
}

export function parsePayload<T>(schema: ZodType<T>, payload: JsonValue): T {
  const r = schema.safeParse(payload);
  if (r.success) {
    return r.data;
  }
  throw AppError.invalidRequest(
    r.error.issues.map((i) => `${i.path.map(String).join(".") || "payload"}: ${i.message}`).join("; "),
  );
}

/** Runs `fn` on one connection: inside `db` when it is already a transaction, else in a transaction of its own. */
function inTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return isTx(db) ? fn(db) : db.transaction().execute(fn);
}

function isTx(db: Db): db is Tx {
  return db instanceof Transaction;
}

const rowsChanged = (r: { numAffectedRows?: bigint | undefined }): number => Number(r.numAffectedRows ?? 0n);

/** Wakes idle workers; delivered when the surrounding transaction commits. */
async function notify(tx: Tx, kind: string): Promise<void> {
  await sql`SELECT pg_notify('gitai_jobs', ${kind})`.execute(tx);
}

/**
 * Inserts `job` unless a queued, running or parked job with the same `(org_id, dedupe_key)` exists; returns the new id,
 * or null for a duplicate (PLT-001). A duplicate of a job that is `running` sets its `rerun_requested`, so the new
 * information is not lost: the job is queued once more when it finishes (NFR-007). `db` is a `Tx` from `withOrg`
 * or `withPlatform` (row-level security); given a plain connection the statements share one transaction.
 */
export function enqueue(db: Db, org: Uuid | null, job: NewJob, now: Date): Promise<Uuid | null> {
  const dedupe_key = job.dedupe_key ?? null;
  return inTransaction(db, async (tx) => {
    // The running job may finish between the two statements, so the insert is tried again (3 rounds at most).
    for (let round = 0; round < 3; round++) {
      const id = newId();
      const inserted = await sql<{ id: Uuid }>`
        INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, priority, run_after, created_at)
        VALUES (${id}, ${org}, ${job.kind}, ${dedupe_key}, ${jsonText(job.payload)}::jsonb, 'queued',
                ${job.priority ?? 0}, ${job.run_after ?? now}, ${now})
        ON CONFLICT (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running', 'parked')
        DO NOTHING RETURNING id`.execute(tx);
      if (inserted.rows.length > 0) {
        await notify(tx, job.kind);
        return id;
      }
      if (dedupe_key === null) {
        return null;
      }
      const rerun = await sql`
        UPDATE jobs SET rerun_requested = true
        WHERE org_id IS NOT DISTINCT FROM ${org}::uuid AND dedupe_key = ${dedupe_key} AND status = 'running'`.execute(
        tx,
      );
      if (rowsChanged(rerun) > 0) {
        return null;
      }
      // The share lock keeps `claim` (FOR UPDATE SKIP LOCKED) and `wake` away from the existing job until the
      // caller's transaction commits: the information this duplicate carries must reach a run that starts after it.
      const waiting = await sql`
        SELECT id FROM jobs
        WHERE org_id IS NOT DISTINCT FROM ${org}::uuid AND dedupe_key = ${dedupe_key} AND status IN ('queued', 'parked')
        FOR SHARE`.execute(tx);
      if (waiting.rows.length > 0) {
        return null;
      }
    }
    return null;
  });
}

/** Parked -> queued for the jobs of `org` waiting on `waiting_on` (PLT-005); returns how many woke. */
export function wake(db: Db, org: Uuid | null, waiting_on: string, now: Date): Promise<number> {
  return inTransaction(db, async (tx) => {
    const r = await sql`
      UPDATE jobs SET status = 'queued', run_after = ${now}, waiting_on = NULL
      WHERE org_id IS NOT DISTINCT FROM ${org}::uuid AND status = 'parked' AND waiting_on = ${waiting_on}`.execute(
      tx,
    );
    const woken = rowsChanged(r);
    if (woken > 0) {
      await notify(tx, "wake");
    }
    return woken;
  });
}

/**
 * Marks a row whose `kind` this build does not know as failed (the seeded CHECK keeps such rows out in practice).
 */
export function failUnknownKind(
  stores: Pick<Stores, "pg">,
  id: Uuid,
  kind: string,
  now: Date,
): Promise<void> {
  return withPlatform(stores, async (tx) => {
    await sql`UPDATE jobs SET status = 'failed', last_error = ${`unknown kind: ${kind}`}, finished_at = ${now}
      WHERE id = ${id}`.execute(tx);
  });
}

/**
 * Claims the next due job of any org (`FOR UPDATE SKIP LOCKED`, highest priority first, then oldest `run_after`), or
 * null (PLT-002). The claim's unique `lock_token` goes to `jobs.locked_by`. `locked_at` is wall-clock time on purpose:
 * it only measures whether the worker is alive, and a test clock jumping 25 hours must not make jobs look stale.
 */
export async function claim(
  stores: Pick<Stores, "pg">,
  worker_id: string,
  now: Date,
): Promise<ClaimedJob | null> {
  for (;;) {
    const lock_token = `${worker_id}:${newId()}`;
    const row = await withPlatform(stores, async (tx) => {
      const r = await sql<{
        id: Uuid;
        org_id: Uuid | null;
        kind: string;
        payload: unknown;
        attempts: number;
        max_attempts: number;
        deadline_passed: boolean;
      }>`
        UPDATE jobs SET status = 'running', locked_at = clock_timestamp(), locked_by = ${lock_token}
        WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= ${now}
                    ORDER BY priority DESC, run_after, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, org_id, kind, payload, attempts, max_attempts, deadline_passed`.execute(tx);
      return r.rows[0];
    });
    if (row === undefined) {
      return null;
    }
    if (isJobKind(row.kind)) {
      return {
        id: row.id,
        org_id: row.org_id,
        kind: row.kind,
        payload: toJsonValue(row.payload),
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        deadline_passed: row.deadline_passed,
        lock_token,
      };
    }
    await failUnknownKind(stores, row.id, row.kind, now);
  }
}

/**
 * Records a claimed job's outcome (PLT-003, PLT-005). Every statement requires the claim's lock token, so a late
 * finish from a claim that was reclaimed and claimed again changes nothing; returns the rows changed (0 = stale claim).
 * A job whose input changed while it ran (`rerun_requested`) is queued once more instead of finishing or parking.
 */
export async function complete(
  stores: Pick<Stores, "pg" | "log">,
  job: ClaimedJob,
  outcome: JobOutcome,
  now: Date,
): Promise<number> {
  const mine = sql`id = ${job.id} AND status = 'running' AND locked_by = ${job.lock_token}`;
  const changed = await withPlatform(stores, async (tx) => {
    switch (outcome.kind) {
      case "done":
        return rowsChanged(
          await sql`UPDATE jobs SET
              status = CASE WHEN rerun_requested THEN 'queued' ELSE 'done' END,
              run_after = CASE WHEN rerun_requested THEN ${now}::timestamptz ELSE run_after END,
              finished_at = CASE WHEN rerun_requested THEN finished_at ELSE ${now}::timestamptz END,
              locked_at = CASE WHEN rerun_requested THEN NULL ELSE locked_at END,
              locked_by = CASE WHEN rerun_requested THEN NULL ELSE locked_by END,
              rerun_requested = false
            WHERE ${mine}`.execute(tx),
        );
      case "retry": {
        const used = outcome.planned === true ? 0 : 1; // a planned pause never moves the job towards max_attempts
        return rowsChanged(
          await sql`UPDATE jobs SET
              attempts = attempts + ${used},
              status = CASE WHEN attempts + ${used} >= max_attempts THEN 'failed' ELSE 'queued' END,
              finished_at = CASE WHEN attempts + ${used} >= max_attempts THEN ${now}::timestamptz ELSE finished_at END,
              run_after = CASE WHEN attempts + ${used} >= max_attempts THEN run_after ELSE ${new Date(now.getTime() + retryDelayMs(outcome.after_ms, job.attempts))}::timestamptz END,
              last_error = ${outcome.reason}, locked_at = NULL, locked_by = NULL
            WHERE ${mine}`.execute(tx),
        );
      }
      case "park":
        return rowsChanged(
          await sql`UPDATE jobs SET
              status = CASE WHEN rerun_requested THEN 'queued' ELSE 'parked' END,
              run_after = CASE WHEN rerun_requested THEN ${now}::timestamptz
                               ELSE ${new Date(now.getTime() + PARK_RECHECK_MS)}::timestamptz END,
              waiting_on = CASE WHEN rerun_requested THEN waiting_on ELSE ${outcome.waiting_on} END,
              deadline = CASE WHEN rerun_requested THEN deadline ELSE ${outcome.deadline}::timestamptz END,
              deadline_passed = CASE WHEN rerun_requested THEN deadline_passed ELSE false END,
              rerun_requested = false, locked_at = NULL, locked_by = NULL
            WHERE ${mine}`.execute(tx),
        );
      case "fail":
        return rowsChanged(
          await sql`UPDATE jobs SET
              status = CASE WHEN rerun_requested THEN 'queued' ELSE 'failed' END,
              run_after = CASE WHEN rerun_requested THEN ${now}::timestamptz ELSE run_after END,
              finished_at = CASE WHEN rerun_requested THEN finished_at ELSE ${now}::timestamptz END,
              last_error = ${outcome.reason},
              locked_at = CASE WHEN rerun_requested THEN NULL ELSE locked_at END,
              locked_by = CASE WHEN rerun_requested THEN NULL ELSE locked_by END,
              rerun_requested = false
            WHERE ${mine}`.execute(tx),
        );
    }
  });
  if (changed === 0) {
    stores.log.warn(
      { org_id: job.org_id ?? "platform", job_id: job.id, kind: job.kind },
      "stale claim: outcome ignored",
    );
  }
  return changed;
}

/** Shutdown only: back to `queued` without counting an attempt. Returns the rows changed. */
export function release(stores: Pick<Stores, "pg">, job: ClaimedJob): Promise<number> {
  return withPlatform(stores, async (tx) =>
    rowsChanged(
      await sql`UPDATE jobs SET status = 'queued', locked_at = NULL, locked_by = NULL
        WHERE id = ${job.id} AND status = 'running' AND locked_by = ${job.lock_token}`.execute(tx),
    ),
  );
}

/**
 * Re-queues parked jobs of `org` whose deadline passed (with `deadline_passed = true`, PLT-006) and, as a safety net
 * for a lost wake-up, those parked for at least `PARK_RECHECK_MS` (the handler checks again and parks again if it
 * must). Called by T24's sweep inside `withOrg(org)`; returns how many were re-queued.
 */
export function requeueExpiredParked(db: Db, org: Uuid, now: Date): Promise<number> {
  return inTransaction(db, async (tx) => {
    const r = await sql`
      UPDATE jobs SET status = 'queued', deadline_passed = (deadline <= ${now}), waiting_on = NULL, run_after = ${now}
      WHERE org_id = ${org} AND status = 'parked' AND (deadline <= ${now} OR run_after <= ${now})`.execute(
      tx,
    );
    return rowsChanged(r);
  });
}

/**
 * Gives `running` jobs whose worker went silent back to the queue (all orgs, including deployment-level jobs).
 * Staleness is measured on the wall clock, never the test clock (PLT-009); `now` only stamps `finished_at`. A job that
 * kills its worker every time stops after `max_attempts`.
 */
export function reclaimStaleRunning(
  stores: Pick<Stores, "pg">,
  stale_after_ms: number,
  now: Date,
): Promise<number> {
  return withPlatform(stores, async (tx) =>
    rowsChanged(
      await sql`UPDATE jobs SET
          status = CASE WHEN attempts + 1 >= max_attempts THEN 'failed' ELSE 'queued' END,
          finished_at = CASE WHEN attempts + 1 >= max_attempts THEN ${now}::timestamptz ELSE NULL END,
          attempts = attempts + 1, last_error = 'worker lost', locked_at = NULL, locked_by = NULL
        WHERE status = 'running'
          AND locked_at < clock_timestamp() - make_interval(secs => ${stale_after_ms / 1000}::double precision)`.execute(
        tx,
      ),
    ),
  );
}
