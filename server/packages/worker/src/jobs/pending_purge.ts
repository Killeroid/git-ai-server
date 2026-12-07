// Owned by T48 (09 section 6.2, 10 G35 item 9, G36 item 10; ORG-023). `pending_purge {join_request_id}` (dedupe
// `ppur:{join_request_id}`) deletes what was held for the person of a rejected or expired join request: the blob first, then
// the `raw_batches` rows, and writes one `audit_log` row with the counts and bytes. `join_request_expiry` reuses
// `purgeHeld`. Only batches of the job's org are touched (held data is tied to the request's org). Idempotent: a second run
// finds nothing and writes no audit row. Logs carry ids and counts only.
import { audit, db, jobs, type Stores, type Uuid } from "@gitai/core";
import type { JobHandler } from "./types.js";

export interface Purged {
  batches: number;
  bytes: number;
}

/**
 * Deletes the batches held for `person` in `org` (only those due by `before` when given). The blobs go first, so a crash
 * leaves rows that the next run deletes again, never a blob nobody can find. The audit row is written in the transaction
 * that deletes the rows, and only when something was deleted.
 */
export async function purgeHeld(
  stores: Stores,
  org: Uuid,
  person: Uuid,
  reason: string,
  extra: Record<string, string>,
  /** `before`: only batches due by then; `from` and `to`: only batches received in that window (the request's own). */
  opts: { before?: Date; from?: Date; to?: Date } = {},
): Promise<Purged> {
  const rows = await db.withOrg(stores, org, (tx) => {
    let q = tx
      .selectFrom("raw_batches")
      .select(["id", "blob_key", "size_bytes"])
      .where("org_id", "=", org)
      .where("held_for_person_id", "=", person)
      .orderBy("received_at")
      .orderBy("id");
    if (opts.before !== undefined) {
      q = q.where("held_until", "<=", opts.before);
    }
    if (opts.from !== undefined) {
      q = q.where("received_at", ">=", opts.from);
    }
    if (opts.to !== undefined) {
      q = q.where("received_at", "<=", opts.to);
    }
    return q.execute();
  });
  if (rows.length === 0) {
    return { batches: 0, bytes: 0 };
  }
  const raw = stores.blobContainer("raw");
  for (const r of rows) {
    await raw.delete(r.blob_key); // a missing blob is fine
  }
  const bytes = rows.reduce((sum, r) => sum + r.size_bytes, 0);
  await db.withOrg(stores, org, async (tx) => {
    await tx
      .deleteFrom("raw_batches")
      .where("org_id", "=", org)
      .where(
        "id",
        "in",
        rows.map((r) => r.id),
      )
      .execute();
    await audit.record(tx, org, null, "pending.purge", person, {
      ...extra,
      reason,
      batches: rows.length,
      bytes,
    });
  });
  stores.log.info({ org_id: org, reason, batches: rows.length, bytes }, "held uploads purged");
  return { batches: rows.length, bytes };
}

export const handler: JobHandler = {
  kind: "pending_purge",
  async run(ctx, payload) {
    const parsed = jobs.joinRequestRefPayload.safeParse(payload);
    const org = ctx.job.org_id;
    if (!parsed.success || org === null) {
      return { kind: "fail", reason: "invalid pending_purge payload or no org" };
    }
    const id: Uuid = parsed.data.join_request_id;
    const request = await db.withOrg(ctx.stores, org, (tx) =>
      tx
        .selectFrom("org_join_requests")
        .select(["person_id", "status", "requested_at", "decided_at"])
        .where("id", "=", id)
        .where("org_id", "=", org)
        .executeTakeFirst(),
    );
    if (request === undefined || (request.status !== "rejected" && request.status !== "expired")) {
      ctx.log.info(
        { join_request_id: id },
        "nothing to purge: no such rejected or expired request in this org",
      );
      return { kind: "done" };
    }
    // only what this request's person uploaded while this request was open: a newer request is another matter
    await purgeHeld(
      ctx.stores,
      org,
      request.person_id,
      request.status,
      { join_request_id: id },
      { from: request.requested_at, ...(request.decided_at === null ? {} : { to: request.decided_at }) },
    );
    return { kind: "done" };
  },
};
