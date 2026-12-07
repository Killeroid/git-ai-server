import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { z } from "zod";
import type { BlobStore } from "./blob.js";
import type { Clock } from "./clock.js";
import type { Tx } from "./db/index.js";
import { AppError } from "./error.js";
import { newId, type Uuid } from "./ids.js";

const orgSchema = z.guid();
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** The kinds of upload kept in `raw/` (09 section 10 G36 item 10). */
export type RawKind =
  "metrics" | "notes" | "logs" | "otlp_metrics" | "otlp_logs" | "otlp_traces" | "cas" | "bundle";

/** The durable copy of every CLI upload (D52); ClickHouse can be rebuilt by replaying it. */
export interface RawArchive {
  /**
   * gzip and store `body` under `raw/{org_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz`, then insert the
   * `raw_batches` row in `tx`. Must complete before the api acks. Blob write first, row second.
   */
  put(tx: Tx, org: Uuid, kind: RawKind, principal_id: Uuid | null, body: Uint8Array): Promise<Uuid>;
  /** The decompressed bytes. */
  get(blob_key: string): Promise<Uint8Array>;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

export function createRawArchive(store: BlobStore, clock: Clock): RawArchive {
  return {
    async put(tx, org, kind, principal_id, body) {
      if (!orgSchema.safeParse(org).success) {
        throw AppError.invalidRequest("invalid org id"); // before any blob write: the id is part of the key
      }
      const batch_id = newId();
      const now = clock.now();
      const key = `raw/${org}/${kind}/${pad(now.getUTCFullYear(), 4)}/${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())}/${batch_id}.json.gz`;
      try {
        const bytes = await gzipAsync(body);
        await store.put(key, bytes, { content_type: "application/json", content_encoding: "gzip" });
        await tx
          .insertInto("raw_batches")
          .values({
            id: batch_id,
            org_id: org,
            kind,
            blob_key: key,
            size_bytes: body.length,
            principal_id,
            received_at: now,
          })
          .execute();
      } catch (e) {
        throw AppError.internal(e);
      }
      return batch_id;
    },

    async get(blob_key) {
      try {
        return Uint8Array.from(await gunzipAsync(await store.get(blob_key)));
      } catch (e) {
        throw AppError.from(e);
      }
    },
  };
}
