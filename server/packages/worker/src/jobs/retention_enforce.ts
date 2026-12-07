// Owned by T41 (09 section 6.2, scheduled daily per org, RET-003, RET-004, RET-002, RET-012, TRN-007, GH-030). `retention_enforce {}`
// deletes data older than each `retention_days.*` setting of the job's org (null keeps it; settings layering decides the value),
// the org's `webhook_deliveries` older than 14 days, and starts automatic leaver processing (`leaver_processing_days`, G31).
//
// - Transcripts: ClickHouse `fact_session_events` by `event_ts` (lightweight delete, waits for the mutation).
// - Review bodies: Postgres `pr_reviews.body` and `pr_review_comments.body` set to NULL in batches of 5 000, the row stays.
// - Raw uploads: the org's `raw_batches` older than the cutoff, not held (held uploads are T48's), in batches of 1 000: Blob object
//   first (a missing object is fine), then the row. The raw archive is the only place that still holds text archived before a
//   prompt exclusion (09 TS26 item 5), so this deletion is what expires it.
// - Quarantine: deployment-level data, so only the default org's run deletes it, by the deployment value of `retention_days.quarantine`.
// Every step is idempotent: a second run finds nothing older than the cutoff. Logs carry counts only, never content.
import {
  AppError,
  audit,
  db,
  jobs,
  newId,
  retention,
  settings,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobCtx, JobHandler } from "./types.js";

const REVIEW_BATCH = 5000;
const RAW_BATCH = 1000;
const WEBHOOK_DAYS = 14;
const retentionDays = z.number().int().min(1).nullable();

const { chTime, cutoffFor } = retention;

export interface RetentionCounts {
  transcripts: number | null;
  review_bodies: number;
  raw_uploads: number;
  quarantine: number | null;
  webhook_deliveries: number;
  auto_leaver_requests: number;
}

async function chCount(stores: Stores, query: string, params: Record<string, unknown>): Promise<number> {
  const rs = await stores.ch.query({ query, query_params: params, format: "JSONEachRow" });
  const [row] = z.array(z.object({ n: z.coerce.number() })).parse(await rs.json());
  return row?.n ?? 0;
}

async function chDelete(stores: Stores, query: string, params: Record<string, unknown>): Promise<void> {
  await stores.ch.command({ query, query_params: params, clickhouse_settings: { mutations_sync: "2" } });
}

async function deleteTranscripts(stores: Stores, org: Uuid, days: number, now: Date): Promise<number> {
  const cutoff = cutoffFor(now, days);
  const n = await retention.countTranscriptsOlderThan(stores, org, cutoff);
  if (n > 0) {
    // ADM1: the audit row (counts only, `events_found` is the count before the delete) is written first, so a deletion is
    // never unrecorded; a retry after a failed delete finds the rest and records it again
    await db.withOrg(stores, org, (tx) =>
      audit.record(tx, org, null, "retention.transcripts_purged", "fact_session_events", {
        retention_days: days,
        cutoff: cutoff.toISOString(),
        events_found: n,
      }),
    );
    await chDelete(stores, `DELETE FROM fact_session_events WHERE ${retention.TRANSCRIPT_WHERE}`, {
      org,
      cutoff: chTime(cutoff),
    });
  }
  return n;
}

/** Deletes the org's `webhook_deliveries` older than the cutoff, 5 000 at a time. */
async function deleteWebhookDeliveries(stores: Stores, org: Uuid, cutoff: Date): Promise<number> {
  let total = 0;
  for (;;) {
    const ids = await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("webhook_deliveries")
        .select("id")
        .where("org_id", "=", org)
        .where("received_at", "<", cutoff)
        .limit(REVIEW_BATCH)
        .execute(),
    );
    if (ids.length > 0) {
      await db.withOrg(stores, org, (tx) =>
        tx
          .deleteFrom("webhook_deliveries")
          .where("org_id", "=", org)
          .where(
            "id",
            "in",
            ids.map((r) => r.id),
          )
          .execute(),
      );
    }
    total += ids.length;
    if (ids.length < REVIEW_BATCH) {
      return total;
    }
  }
}

/** Sets the body to NULL for rows older than the cutoff, 5 000 at a time; returns the number of bodies removed. */
async function clearBodies(
  stores: Stores,
  org: Uuid,
  table: "pr_reviews" | "pr_review_comments",
  cutoff: Date,
): Promise<number> {
  const [key, at] =
    table === "pr_reviews"
      ? (["github_review_id", "submitted_at"] as const)
      : (["github_comment_id", "github_created_at"] as const);
  let total = 0;
  for (;;) {
    const changed = await db.withOrg(stores, org, async (tx) => {
      const r = await sql`
        UPDATE ${sql.table(table)} SET body = NULL
        WHERE ${sql.ref(key)} IN (
          SELECT ${sql.ref(key)} FROM ${sql.table(table)}
          WHERE org_id = ${org} AND ${sql.ref(at)} < ${cutoff} AND body IS NOT NULL
          LIMIT ${REVIEW_BATCH})`.execute(tx);
      return Number(r.numAffectedRows ?? 0);
    });
    total += changed;
    if (changed < REVIEW_BATCH) {
      return total;
    }
  }
}

async function deleteRawUploads(stores: Stores, org: Uuid, cutoff: Date): Promise<number> {
  const blobs = stores.blobContainer("raw");
  let total = 0;
  for (;;) {
    const batch = await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("raw_batches")
        .select(["id", "blob_key"])
        .where("org_id", "=", org)
        .where("received_at", "<", cutoff)
        .where("held_for_person_id", "is", null)
        .orderBy("received_at")
        .limit(RAW_BATCH)
        .execute(),
    );
    for (const b of batch) {
      await blobs.delete(b.blob_key);
    }
    if (batch.length > 0) {
      await db.withOrg(stores, org, (tx) =>
        tx
          .deleteFrom("raw_batches")
          .where("org_id", "=", org)
          .where(
            "id",
            "in",
            batch.map((b) => b.id),
          )
          .execute(),
      );
    }
    total += batch.length;
    if (batch.length < RAW_BATCH) {
      return total;
    }
  }
}

const quarantineTable = z.object({ table: z.string(), col: z.string() });

/** Every `otel_quarantine` table with its timestamp column (`TimeUnix` for metrics, `Timestamp` for logs and spans). */
async function quarantineTables(stores: Stores): Promise<{ table: string; col: string }[]> {
  const rs = await stores.ch.query({
    query: `SELECT c.table AS table, c.name AS col FROM system.columns AS c
            INNER JOIN system.tables AS t ON t.database = c.database AND t.name = c.table
            WHERE c.database = 'otel_quarantine' AND c.name IN ('TimeUnix', 'Timestamp') AND t.engine LIKE '%MergeTree'
            ORDER BY c.table`,
    format: "JSONEachRow",
  });
  return z.array(quarantineTable).parse(await rs.json());
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function deleteQuarantine(stores: Stores, cutoff: Date): Promise<number> {
  let total = 0;
  for (const { table, col } of await quarantineTables(stores)) {
    if (!IDENT.test(table) || !IDENT.test(col)) {
      continue;
    }
    const where = `\`${col}\` < {cutoff:DateTime64(9)}`;
    const params = { cutoff: chTime(cutoff) };
    const n = await chCount(
      stores,
      `SELECT count() AS n FROM otel_quarantine.\`${table}\` WHERE ${where}`,
      params,
    );
    if (n > 0) {
      await chDelete(stores, `DELETE FROM otel_quarantine.\`${table}\` WHERE ${where}`, params);
    }
    total += n;
  }
  return total;
}

/** The deployment value of a setting (the `deployment_settings` row, else the built-in default), ignoring org rows. */
async function deploymentValue<T>(tx: Tx, key: string, schema: z.ZodType<T>): Promise<T> {
  const row = await tx
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  return schema.parse(row === undefined ? settings.defaultFor(key) : row.value);
}

/**
 * People of this org to process automatically (G31): inactive, deactivated before the cutoff and with no erasure request.
 * The home org of a deactivated person is the org of their home membership, else the org of the `person.deactivated`
 * audit row the directory sync wrote (the sync deletes the memberships of an Entra org when it deactivates the person).
 */
async function dueLeavers(stores: Stores, org: Uuid, cutoff: Date): Promise<Uuid[]> {
  const rows = await db.withPlatform(stores, async (tx) => {
    const r = await sql<{ id: string }>`
      SELECT p.id FROM people p
      WHERE p.active = false AND p.deactivated_at IS NOT NULL AND p.deactivated_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM erasure_requests e WHERE e.person_id = p.id)
        AND ${org}::uuid = COALESCE(
          (SELECT m.org_id FROM org_memberships m WHERE m.person_id = p.id AND m.is_home),
          (SELECT a.org_id FROM audit_log a WHERE a.action = 'person.deactivated' AND a.target = p.id::text
             ORDER BY a.at DESC LIMIT 1))
      ORDER BY p.deactivated_at, p.id`.execute(tx);
    return r.rows;
  });
  return rows.map((r) => r.id);
}

async function startAutoLeavers(ctx: JobCtx, org: Uuid, now: Date): Promise<number> {
  const days = await db.withOrg(ctx.stores, org, (tx) =>
    settings.value(tx, org, "leaver_processing_days", z.number().int().min(1).max(60).nullable()),
  );
  if (days === null) {
    return 0;
  }
  const due = await dueLeavers(ctx.stores, org, cutoffFor(now, days));
  for (const person_id of due) {
    await db.withOrg(ctx.stores, org, async (tx) => {
      const id = newId();
      // the unique pending check above ran outside this transaction: re-check so two runs never create two requests
      const exists = await tx
        .selectFrom("erasure_requests")
        .select("id")
        .where("person_id", "=", person_id)
        .executeTakeFirst();
      if (exists !== undefined) {
        return;
      }
      await tx
        .insertInto("erasure_requests")
        .values({
          id,
          org_id: org,
          person_id,
          mode: "leaver",
          scope: "org",
          status: "queued",
          trigger: "auto",
          requested_by: null,
        })
        .execute();
      await jobs.enqueue(tx, org, jobs.newJob.personErasure(id), now);
      await audit.record(tx, org, null, "erasure.auto_request", id, { person_id, mode: "leaver" });
    });
  }
  return due.length;
}

export const handler: JobHandler = {
  kind: "retention_enforce",
  timeout_ms: 30 * 60_000 - 1,
  async run(ctx, payload) {
    if (!jobs.emptyPayload.safeParse(payload).success) {
      return { kind: "fail", reason: "invalid retention_enforce payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "retention_enforce needs an org" };
    }
    const { stores } = ctx;
    const now = stores.clock.now();
    const counts: RetentionCounts = {
      transcripts: null,
      review_bodies: 0,
      raw_uploads: 0,
      quarantine: null,
      webhook_deliveries: 0,
      auto_leaver_requests: 0,
    };
    const { transcripts, review_bodies, raw_uploads, quarantine, is_default } = await db.withOrg(
      stores,
      org,
      async (tx) => ({
        transcripts: await settings.value(tx, org, "retention_days.transcripts", retentionDays),
        review_bodies: await settings.value(tx, org, "retention_days.review_bodies", retentionDays),
        raw_uploads: await settings.value(tx, org, "retention_days.raw_uploads", retentionDays),
        quarantine: await deploymentValue(tx, "retention_days.quarantine", retentionDays),
        is_default:
          (await tx
            .selectFrom("orgs")
            .select("id")
            .where("id", "=", org)
            .where("is_default", "=", true)
            .executeTakeFirst()) !== undefined,
      }),
    );

    // every step on its own: one failing store (quarantine, say) must not stop the others, least of all the leaver requests
    const failed: string[] = [];
    const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        failed.push(name);
        ctx.log.error(
          { org_id: org, step: name, err: e instanceof Error ? e.message : "unknown error" },
          "retention step failed",
        );
      }
    };
    await step("transcripts", async () => {
      if (transcripts !== null) {
        counts.transcripts = await deleteTranscripts(stores, org, transcripts, now);
      }
    });
    await step("review_bodies", async () => {
      if (review_bodies !== null) {
        const cutoff = cutoffFor(now, review_bodies);
        counts.review_bodies =
          (await clearBodies(stores, org, "pr_reviews", cutoff)) +
          (await clearBodies(stores, org, "pr_review_comments", cutoff));
      }
    });
    await step("raw_uploads", async () => {
      if (raw_uploads !== null) {
        counts.raw_uploads = await deleteRawUploads(stores, org, cutoffFor(now, raw_uploads));
      }
    });
    await step("quarantine", async () => {
      if (is_default && quarantine !== null) {
        counts.quarantine = await deleteQuarantine(stores, cutoffFor(now, quarantine));
      }
    });
    await step("webhook_deliveries", async () => {
      counts.webhook_deliveries = await deleteWebhookDeliveries(stores, org, cutoffFor(now, WEBHOOK_DAYS));
    });
    await step("auto_leavers", async () => {
      counts.auto_leaver_requests = await startAutoLeavers(ctx, org, now);
    });
    ctx.log.info({ org_id: org, ...counts, failed }, "retention_enforce");
    if (failed.length > 0) {
      // the runtime retries after 60 s (09 section 6.1); the steps that worked are idempotent
      throw AppError.internal(`retention_enforce steps failed: ${failed.join(", ")}`);
    }
    return { kind: "done" };
  },
};
