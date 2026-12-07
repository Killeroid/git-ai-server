import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBlobService, createBlobStore, type BlobStore } from "../src/blob.js";
import { TestClock } from "../src/clock.js";
import { withOrg } from "../src/db/index.js";
import { AppError } from "../src/error.js";
import { createRawArchive } from "../src/raw.js";
import { testConfig } from "./fixtures.js";
import { createTestSchema, newOrg, type TestSchema } from "./support.js";

let t: TestSchema;
const org = newOrg();
const store: BlobStore = createBlobStore(createBlobService(testConfig()).getContainerClient("raw"));

beforeAll(async () => {
  t = await createTestSchema();
});
afterAll(async () => {
  await t.drop();
});

describe("raw archive", () => {
  // ING-012, PLT-021
  it("raw_archive_roundtrip", async () => {
    const archive = createRawArchive(store, new TestClock());
    const body = new TextEncoder().encode('{"v":1}');
    const id = await withOrg(t, org, (tx) => archive.put(tx, org, "metrics", null, body));
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.blob_key).toMatch(
      new RegExp(`^raw/${org}/metrics/\\d{4}/\\d{2}/\\d{2}/[0-9a-f-]{36}\\.json\\.gz$`),
    );
    expect(row.size_bytes).toBe(7);
    expect(row.kind).toBe("metrics");
    expect(row.org_id).toBe(org);
    expect(await archive.get(row.blob_key)).toEqual(body);
  });

  it("raw_archive_uses_test_clock", async () => {
    const clock = new TestClock();
    clock.set(new Date("2026-01-02T03:04:05.000Z"));
    const archive = createRawArchive(store, clock);
    const principal = "01920000-0000-7000-8000-0000000000aa";
    const id = await withOrg(t, org, (tx) => archive.put(tx, org, "notes", principal, new Uint8Array([1])));
    const row = await t.ownerDb
      .selectFrom("raw_batches")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.blob_key.startsWith(`raw/${org}/notes/2026/01/02/`)).toBe(true);
    expect(row.received_at.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(row.principal_id).toBe(principal);
  });

  // NFR-009: a failed blob write leaves no row, so the caller can answer 5xx and the client retries.
  it("raw_archive_blob_failure_writes_no_row", async () => {
    const failing: BlobStore = {
      ...store,
      put: () => Promise.reject(AppError.internal("blob down")),
    };
    const failOrg = newOrg();
    const archive = createRawArchive(failing, new TestClock());
    const error = await withOrg(t, failOrg, (tx) =>
      archive.put(tx, failOrg, "logs", null, new Uint8Array([1])),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError && error.kind).toBe("internal");
    const rows = await t.ownerDb
      .selectFrom("raw_batches")
      .selectAll()
      .where("org_id", "=", failOrg)
      .execute();
    expect(rows).toHaveLength(0);
  });

  it("raw_archive_row_failure_rejects", async () => {
    const archive = createRawArchive(store, new TestClock());
    const error = await withOrg(t, org, async (tx) => {
      await sql`select 1/0`.execute(tx).catch(() => null); // aborts the transaction: the row insert must fail
      return archive.put(tx, org, "cas", null, new Uint8Array([1]));
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError && error.kind).toBe("internal");
  });

  it("raw_archive_rejects_a_bad_org_before_any_blob_write", async () => {
    let writes = 0;
    const counting: BlobStore = {
      ...store,
      put: () => {
        writes += 1;
        return Promise.resolve();
      },
    };
    const archive = createRawArchive(counting, new TestClock());
    const error = await withOrg(t, org, (tx) =>
      archive.put(tx, "../evil", "notes", null, new Uint8Array([1])),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error instanceof AppError && error.kind).toBe("invalid_request");
    expect(writes).toBe(0);
  });

  it("raw_archive_each_put_is_a_new_batch", async () => {
    const archive = createRawArchive(store, new TestClock());
    const [a, b] = await withOrg(t, org, async (tx) => [
      await archive.put(tx, org, "bundle", null, new Uint8Array([9])),
      await archive.put(tx, org, "bundle", null, new Uint8Array([9])),
    ]);
    expect(a).not.toBe(b);
  });
});
