// Owned by T48 (09 section 10 G35 item 8, G36 item 10; ORG-021). Holding the uploads of a person who awaits approval:
// each upload is gzip-archived under `raw/pending/{person_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz` and recorded in
// `raw_batches` with `held_for_person_id` and `held_until`; nothing is ingested. `pending_release`, `pending_purge` and
// `join_request_expiry` (worker) are the only things that remove held data (G39 item 16).
//
// `hold` takes only a transaction (09 section 10 G36 item 10), so the blob container and the clock come from `configure`,
// which `connectStores` calls once (a startup hook, 09 section 10 A4). The blob keeps the upload's `Content-Type`
// (T15-q1); a gzip upload is stored as it came, anything else is gzipped, so reading a held batch back always gives the plain
// payload and the `Content-Encoding` of the upload need not be remembered.
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { sql } from "kysely";
import { z } from "zod";
import type { BlobStore } from "./blob.js";
import type { Clock } from "./clock.js";
import type { Tx } from "./db/index.js";
import { AppError } from "./error.js";
import { newId, type Uuid } from "./ids.js";
import type { RawKind } from "./raw.js";
import * as settings from "./settings.js";
import type { Stores } from "./stores.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** A held upload may inflate to at most this much (a gzip bomb is refused with 413). */
export const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const guid = z.guid();
const integer = z.number().int();
const MIB = 1024 * 1024;
const DAY_MS = 86_400_000;

let wiring: { raw: BlobStore; clock: Clock } | null = null;

/** Gives `hold` its blob container and clock; the last call wins (tests build several `Stores`). */
export function configure(stores: Pick<Stores, "blobContainer" | "clock">): void {
  wiring = { raw: stores.blobContainer("raw"), clock: stores.clock };
}

const isGzip = (b: Uint8Array): boolean => b[0] === 0x1f && b[1] === 0x8b;

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/**
 * Holds an upload from a person awaiting approval and resolves the held batch id. Throws 403 `pending_approval` when
 * `pending_upload_hold_days` is 0 (holding is off) and 429 `too_many_requests` when the person's held bytes would pass
 * `pending_upload_quota_mb` (the client keeps the data and retries later). Call it inside `withOrg(org)`.
 */
export async function hold(
  tx: Tx,
  person: Uuid,
  org: Uuid,
  kind: RawKind,
  bytes: Uint8Array,
  content_type: string,
  content_encoding: string | null,
): Promise<Uuid> {
  if (wiring === null) {
    throw AppError.internal("pending.hold is not configured");
  }
  if (!guid.safeParse(person).success || !guid.safeParse(org).success) {
    throw AppError.invalidRequest("invalid id"); // both are part of the blob key
  }
  const { raw, clock } = wiring;
  const days = await settings.value(tx, org, "pending_upload_hold_days", integer);
  if (days <= 0) {
    throw AppError.coded(403, "pending_approval", "your access is waiting for approval");
  }
  // a body that says gzip must be gzip, and what it inflates to is bounded and is what the quota counts (the larger of the two)
  const claimsGzip = content_encoding?.toLowerCase() === "gzip";
  let size = bytes.length;
  if (claimsGzip) {
    if (!isGzip(bytes)) {
      throw AppError.invalidRequest("the body is not gzip data");
    }
    try {
      const inflated = await gunzipAsync(bytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
      size = Math.max(size, inflated.length);
    } catch (e) {
      if (e instanceof RangeError) {
        throw AppError.coded(413, "invalid_request", "the upload is too large when decompressed");
      }
      throw AppError.invalidRequest("the body is not valid gzip data");
    }
  }
  const quota_bytes = (await settings.value(tx, org, "pending_upload_quota_mb", integer)) * MIB;
  // two uploads of one person at once must not both pass the quota
  await sql`select pg_advisory_xact_lock(hashtextextended(${person}, 48))`.execute(tx);
  const used = await tx
    .selectFrom("raw_batches")
    .select(sql<string>`coalesce(sum(size_bytes), 0)`.as("bytes"))
    .where("org_id", "=", org)
    .where("held_for_person_id", "=", person)
    .executeTakeFirstOrThrow();
  if (Number(used.bytes) + size > quota_bytes) {
    throw AppError.coded(429, "too_many_requests", "too many held uploads, try again later");
  }
  const id = newId();
  const now = clock.now();
  const key = `raw/pending/${person}/${kind}/${pad(now.getUTCFullYear(), 4)}/${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())}/${id}.json.gz`;
  try {
    // an upload that is gzip already is the blob as it came: `RawArchive.get` then returns the plain payload (no second layer)
    const stored = claimsGzip ? bytes : await gzipAsync(bytes);
    await raw.put(key, stored, { content_type, content_encoding: "gzip" });
  } catch (e) {
    throw AppError.from(e);
  }
  try {
    await tx
      .insertInto("raw_batches")
      .values({
        id,
        org_id: org,
        kind,
        blob_key: key,
        size_bytes: size,
        principal_id: person,
        received_at: now,
        held_for_person_id: person,
        held_until: new Date(now.getTime() + days * DAY_MS),
      })
      .execute();
  } catch (e) {
    // the row is not written: do not leave the blob behind (a failure after `hold` returns, in the caller's transaction, can still orphan it)
    await raw.delete(key).catch(() => undefined);
    throw AppError.from(e);
  }
  return id;
}
