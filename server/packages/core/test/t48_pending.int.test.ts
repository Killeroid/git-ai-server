// T48 integration tests of `pending.hold` (09 section 10 G35 item 8, G36 item 10): the archive under raw/pending/, the
// raw_batches row, the quota and the hold-days switch. Needs Postgres and Azurite.
// Implements ORG-021 (the hold and the quota), ORG-019 and ORG-020 only through the routes (their own tests).
import { gunzipSync, gzipSync } from "node:zlib";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBlobService, createBlobStore, type BlobStore } from "../src/blob.js";
import { TestClock } from "../src/clock.js";
import { withOrg } from "../src/db/index.js";
import { AppError } from "../src/error.js";
import { newId } from "../src/ids.js";
import * as pending from "../src/pending.js";
import { testConfig } from "./fixtures.js";
import { createTestSchema, newOrg, type TestSchema } from "./support.js";

let t: TestSchema;
const config = testConfig();
const container = createBlobService(config).getContainerClient("raw");
const store: BlobStore = createBlobStore(container);
const clock = new TestClock();
const NOW = new Date("2026-12-02T10:00:00.000Z");

beforeAll(async () => {
  t = await createTestSchema();
  clock.set(NOW);
  pending.configure({ blobContainer: () => store, clock });
});
afterAll(async () => {
  await t.drop();
});

async function setSetting(org: string, key: string, value: unknown): Promise<void> {
  await sql`INSERT INTO settings (org_id, key, value) VALUES (${org}, ${key}, ${JSON.stringify(value)}::jsonb)
    ON CONFLICT (org_id, key) DO UPDATE SET value = excluded.value`.execute(t.ownerDb);
}

const bytes = (n: number): Uint8Array => new Uint8Array(n).fill(0x61);

describe("pending.hold", () => {
  // ORG-021
  it("hold_archives_under_raw_pending_and_records_the_batch", async () => {
    const org = newOrg();
    const person = newId();
    const body = new TextEncoder().encode('{"v":1,"events":[]}');
    const id = await withOrg(t, org, (tx) =>
      pending.hold(tx, person, org, "metrics", body, "application/json", null),
    );
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.org_id).toBe(org);
    expect(row.kind).toBe("metrics");
    expect(row.held_for_person_id).toBe(person);
    expect(row.size_bytes).toBe(body.length);
    expect(row.received_at.toISOString()).toBe(NOW.toISOString());
    // default pending_upload_hold_days = 7
    expect(row.held_until?.toISOString()).toBe(new Date(NOW.getTime() + 7 * 86_400_000).toISOString());
    expect(row.blob_key).toMatch(new RegExp(`^raw/pending/${person}/metrics/2026/12/02/${id}\\.json\\.gz$`));
    expect(Buffer.from(gunzipSync(await store.get(row.blob_key)))).toEqual(Buffer.from(body));
  });

  // ORG-021, T15-q1: the content type travels with the blob
  it("hold_keeps_the_content_type_of_an_otlp_batch", async () => {
    const org = newOrg();
    const person = newId();
    const id = await withOrg(t, org, (tx) =>
      pending.hold(tx, person, org, "otlp_logs", gzipSync(bytes(10)), "application/x-protobuf", "gzip"),
    );
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .select("blob_key")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.blob_key).toContain(`/otlp_logs/`);
    const props = await container.getBlobClient(row.blob_key).getProperties();
    expect(props.contentType).toBe("application/x-protobuf");
  });

  // ORG-021: a gzip upload (OTLP clients send gzip) is stored as it came and reads back as the plain payload
  it("hold_stores_a_gzip_upload_once", async () => {
    const org = newOrg();
    const person = newId();
    const plain = new TextEncoder().encode("a protobuf payload would be here");
    const id = await withOrg(t, org, (tx) =>
      pending.hold(tx, person, org, "otlp_metrics", gzipSync(plain), "application/x-protobuf", "gzip"),
    );
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .select(["blob_key", "size_bytes"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(Buffer.from(gunzipSync(await store.get(row.blob_key)))).toEqual(Buffer.from(plain));
  });

  // ORG-021: a second call is a second batch (the route is replayed by the client, never deduplicated here)
  it("hold_twice_makes_two_batches", async () => {
    const org = newOrg();
    const person = newId();
    await withOrg(t, org, (tx) => pending.hold(tx, person, org, "notes", bytes(5), "application/json", null));
    await withOrg(t, org, (tx) => pending.hold(tx, person, org, "notes", bytes(5), "application/json", null));
    const rows = await t.ownerDb
      .selectFrom("raw_batches")
      .select("id")
      .where("held_for_person_id", "=", person)
      .execute();
    expect(rows).toHaveLength(2);
  });

  // ORG-021: hold_quota
  it("hold_quota", async () => {
    const org = newOrg();
    const person = newId();
    await setSetting(org, "pending_upload_quota_mb", 1);
    const MB = 1024 * 1024;
    await withOrg(t, org, (tx) =>
      pending.hold(tx, person, org, "logs", bytes(MB - 10), "application/json", null),
    );
    await expect(
      withOrg(t, org, (tx) => pending.hold(tx, person, org, "logs", bytes(20), "application/json", null)),
    ).rejects.toMatchObject({ status: 429 });
    // the refused upload left no row and no blob behind
    const rows = await t.ownerDb
      .selectFrom("raw_batches")
      .select("id")
      .where("held_for_person_id", "=", person)
      .execute();
    expect(rows).toHaveLength(1);
    // another person in the same org has a quota of their own
    await withOrg(t, org, (tx) =>
      pending.hold(tx, newId(), org, "logs", bytes(100), "application/json", null),
    );
  });

  // ORG-021
  it("hold_off_is_403_pending_approval", async () => {
    const org = newOrg();
    await setSetting(org, "pending_upload_hold_days", 0);
    const err = await withOrg(t, org, (tx) =>
      pending.hold(tx, newId(), org, "metrics", bytes(5), "application/json", null),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ status: 403, code: "pending_approval" });
    const rows = await t.ownerDb.selectFrom("raw_batches").select("id").where("org_id", "=", org).execute();
    expect(rows).toHaveLength(0);
  });

  // ORG-021, G34: per-org settings and quota are isolated; held rows of another org never count
  it("two_orgs_do_not_share_quota_or_hold_days", async () => {
    const a = newOrg();
    const b = newOrg();
    const person = newId();
    await setSetting(a, "pending_upload_quota_mb", 1);
    await setSetting(b, "pending_upload_hold_days", 30);
    const MB = 1024 * 1024;
    await withOrg(t, a, (tx) => pending.hold(tx, person, a, "logs", bytes(MB - 1), "application/json", null));
    const id = await withOrg(t, b, (tx) =>
      pending.hold(tx, person, b, "logs", bytes(1000), "application/json", null),
    );
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .select(["org_id", "held_until"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.org_id).toBe(b);
    expect(row.held_until?.toISOString()).toBe(new Date(NOW.getTime() + 30 * 86_400_000).toISOString());
  });
  // F11: a body that says gzip must be gzip
  it("hold_refuses_a_gzip_claim_that_is_not_gzip", async () => {
    const org = newOrg();
    const person = newId();
    await expect(
      withOrg(t, org, (tx) =>
        pending.hold(tx, person, org, "otlp_logs", bytes(50), "application/x-protobuf", "gzip"),
      ),
    ).rejects.toMatchObject({ status: 400 });
    const truncated = gzipSync(new Uint8Array(5000).fill(1)).subarray(0, 20);
    await expect(
      withOrg(t, org, (tx) =>
        pending.hold(tx, person, org, "otlp_logs", truncated, "application/x-protobuf", "gzip"),
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      await t.ownerDb
        .selectFrom("raw_batches")
        .select("id")
        .where("held_for_person_id", "=", person)
        .execute(),
    ).toHaveLength(0);
  });

  // F11: the decompressed size is bounded (413) and counts toward the quota at the larger size
  it("hold_bounds_and_counts_the_decompressed_size", async () => {
    const org = newOrg();
    const person = newId();
    const bomb = gzipSync(new Uint8Array(pending.MAX_UNCOMPRESSED_BYTES + 1));
    await expect(
      withOrg(t, org, (tx) =>
        pending.hold(tx, person, org, "otlp_metrics", bomb, "application/x-protobuf", "gzip"),
      ),
    ).rejects.toMatchObject({ status: 413 });
    await setSetting(org, "pending_upload_quota_mb", 1);
    const small = gzipSync(new Uint8Array(2 * 1024 * 1024)); // a few KB compressed, 2 MiB inflated
    expect(small.length).toBeLessThan(100_000);
    await expect(
      withOrg(t, org, (tx) =>
        pending.hold(tx, person, org, "otlp_metrics", small, "application/x-protobuf", "gzip"),
      ),
    ).rejects.toMatchObject({ status: 429 });
    const ok = gzipSync(new Uint8Array(300 * 1024));
    const id = await withOrg(t, org, (tx) =>
      pending.hold(tx, person, org, "otlp_metrics", ok, "application/x-protobuf", "gzip"),
    );
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .select("size_bytes")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.size_bytes).toBe(300 * 1024);
  });

  // F11: when the row cannot be written the blob that was just stored is removed again
  it("hold_deletes_the_blob_when_the_row_fails", async () => {
    const puts: string[] = [];
    const deletes: string[] = [];
    const spy: BlobStore = {
      put: async (key, body, opts) => {
        puts.push(key);
        await store.put(key, body, opts);
      },
      get: (key) => store.get(key),
      exists: (key) => store.exists(key),
      delete: async (key) => {
        deletes.push(key);
        await store.delete(key);
      },
      list: (prefix) => store.list(prefix),
    };
    pending.configure({ blobContainer: () => spy, clock });
    try {
      const a = newOrg();
      const b = newOrg();
      // the transaction is scoped to org `a`, so inserting a row of org `b` violates row-level security
      await expect(
        withOrg(t, a, (tx) => pending.hold(tx, newId(), b, "metrics", bytes(10), "application/json", null)),
      ).rejects.toBeDefined();
      expect(puts).toHaveLength(1);
      expect(deletes).toEqual(puts);
      expect(await store.exists(puts[0] ?? "")).toBe(false);
    } finally {
      pending.configure({ blobContainer: () => store, clock });
    }
  });
  // R10: with holding off nothing is inflated or inspected: 403 whatever the body
  it("hold_off_is_decided_before_the_body_is_read", async () => {
    const org = newOrg();
    await setSetting(org, "pending_upload_hold_days", 0);
    for (const body of [bytes(40), gzipSync(new Uint8Array(pending.MAX_UNCOMPRESSED_BYTES + 1))]) {
      await expect(
        withOrg(t, org, (tx) =>
          pending.hold(tx, newId(), org, "otlp_logs", body, "application/x-protobuf", "gzip"),
        ),
      ).rejects.toMatchObject({ status: 403, code: "pending_approval" });
    }
  });
});
