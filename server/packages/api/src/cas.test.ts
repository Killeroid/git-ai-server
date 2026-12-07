// Unit tests of the CAS wire types, the hash and the store and read logic (T21: TRN-009, TRN-010, TRN-012, CMP-002).
// No network and no database: the logic runs over an in-memory index and blob store. The HTTP behaviour on a running
// stack (auth, scopes, two orgs, audit rows) is tests/e2e/test_T21_cas_bundles.py.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AppError, newId, type BlobStore, type JsonValue, type Uuid } from "@gitai/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  canonicalJson,
  casHash,
  casReadResponse,
  casUploadRequest,
  casUploadResponse,
  createBundleRequest,
  createBundleResponse,
  jsonValue,
} from "./cas-types.js";
import { readObjects, storeObjects, type CasIndex, type CasRow, type ReadAccess } from "./routes/cas.js";

const FIXTURES = fileURLToPath(new URL("../../../../tests/fixtures/cas/", import.meta.url));
const fixture = (name: string): unknown => JSON.parse(readFileSync(`${FIXTURES}${name}`, "utf8"));
const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

class MemoryBlob implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  puts = 0;
  failPuts = false;

  put(key: string, body: Uint8Array): Promise<void> {
    if (this.failPuts) {
      return Promise.reject(AppError.internal("blob store down"));
    }
    this.puts += 1;
    this.blobs.set(key, body);
    return Promise.resolve();
  }
  get(key: string): Promise<Uint8Array> {
    const b = this.blobs.get(key);
    return b === undefined ? Promise.reject(AppError.notFound("no blob")) : Promise.resolve(b);
  }
  exists(key: string): Promise<boolean> {
    return Promise.resolve(this.blobs.has(key));
  }
  delete(key: string): Promise<void> {
    this.blobs.delete(key);
    return Promise.resolve();
  }
  // eslint-disable-next-line require-yield
  async *list(): AsyncIterable<{ key: string; size: number; last_modified: Date }> {
    await Promise.resolve();
  }
}

class MemoryIndex implements CasIndex {
  readonly rows = new Map<string, CasRow & { size_bytes: number; metadata: Record<string, string> }>();
  find(hashes: string[]): Promise<CasRow[]> {
    return Promise.resolve(hashes.flatMap((h) => this.rows.get(h) ?? []));
  }
  insert(row: CasRow & { size_bytes: number; metadata: Record<string, string> }): Promise<void> {
    if (!this.rows.has(row.hash)) {
      this.rows.set(row.hash, row); // ON CONFLICT DO NOTHING
    }
    return Promise.resolve();
  }
}

const ORG: Uuid = newId();
const ALICE: Uuid = newId();
const BOB: Uuid = newId();

function obj(content: JsonValue, metadata?: Record<string, string>) {
  const { hash } = casHash(content);
  return { hash, content, ...(metadata === undefined ? {} : { metadata }) };
}

function setup() {
  const index = new MemoryIndex();
  const blob = new MemoryBlob();
  const upload = (objects: ReturnType<typeof obj>[], uploaded_by: Uuid | null = ALICE) =>
    storeObjects({ index, blob, org_id: ORG, uploaded_by, log: { warn: () => undefined } }, objects);
  return { index, blob, upload };
}

describe("wire types (CMP-002, TRN-009, TRN-010, TRN-012)", () => {
  it("types_match_upstream: the golden JSON of upstream's types round-trips unchanged, optional fields omitted", () => {
    for (const [name, schema] of [
      ["upload_request.json", casUploadRequest],
      ["upload_response.json", casUploadResponse],
      ["read_response.json", casReadResponse],
      ["bundle_request.json", createBundleRequest],
      ["bundle_response.json", createBundleResponse],
    ] as const) {
      const golden = fixture(name);
      const parsed = schema.parse(golden);
      expect(JSON.parse(JSON.stringify(parsed)), name).toEqual(golden);
    }
    // an empty metadata map is omitted on upstream's side; a response never carries null for an optional field
    expect(
      casUploadResponse.safeParse({
        results: [{ hash: "h", status: "ok", error: null }],
        success_count: 1,
        failure_count: 0,
      }).success,
    ).toBe(false);
    expect(
      casReadResponse.safeParse({
        results: [{ hash: "h", status: "ok", content: null, error: "x" }],
        success_count: 1,
        failure_count: 0,
      }).success,
    ).toBe(true);
    expect(
      casReadResponse.safeParse({
        results: [{ hash: "h", status: "ok", extra: 1 }],
        success_count: 1,
        failure_count: 0,
      }).success,
    ).toBe(false);
  });

  it("a bundle needs a title, prompts, and all three fields of a file record", () => {
    const good = fixture("bundle_request.json");
    const bundleBase = z.record(z.string(), z.unknown()).parse(good);
    expect(createBundleRequest.safeParse(good).success).toBe(true);
    expect(createBundleRequest.safeParse({ ...bundleBase, title: "" }).success).toBe(false);
    expect(createBundleRequest.safeParse({ title: "t", data: {} }).success).toBe(false);
    expect(createBundleRequest.safeParse({ title: "t", data: { prompts: {} } }).success).toBe(true);
    expect(
      createBundleRequest.safeParse({ title: "t", data: { prompts: {}, files: { "a.rs": { diff: "" } } } })
        .success,
    ).toBe(false);
  });
});

describe("hash (TRN-009)", () => {
  it('hash_matches_upstream_algorithm: {b:1,a:[1,2]} hashes as the SHA-256 of {"a":[1,2],"b":1}', () => {
    const { canonical, hash } = casHash({ b: 1, a: [1, 2] });
    expect(canonical).toBe('{"a":[1,2],"b":1}');
    expect(hash).toBe(sha('{"a":[1,2],"b":1}'));
  });

  it("follows the RFC 8785 examples: number and string forms, UTF-16 key order", () => {
    const sample = jsonValue.parse(
      JSON.parse(
        '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"/","literals":[null,true,false]}',
      ),
    );
    expect(canonicalJson(sample)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
    const keys = jsonValue.parse(
      JSON.parse(
        '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}',
      ),
    );
    expect(Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(canonicalJson(keys))))).toEqual([
      "1",
      "\r",
      "\u0080",
      "ö",
      "€",
      "😀",
      "דּ",
    ]);
    expect(canonicalJson(keys).startsWith('{"\\r":"Carriage Return","1":"One"')).toBe(true);
  });
});

describe("storeObjects (TRN-009)", () => {
  it("stores valid objects under cas/{org}/{hash[0:2]}/{hash} with a row each, as canonical JSON", async () => {
    const { index, blob, upload } = setup();
    const a = obj({ messages: [{ role: "user", text: "hi" }] }, { k: "v" });
    const b = obj({ z: 1, y: 2 });
    const r = await upload([a, b]);
    expect(r).toEqual({
      results: [
        { hash: a.hash, status: "ok" },
        { hash: b.hash, status: "ok" },
      ],
      success_count: 2,
      failure_count: 0,
    });
    const key = `cas/${ORG}/${b.hash.slice(0, 2)}/${b.hash}`;
    expect(Buffer.from(blob.blobs.get(key) ?? []).toString("utf8")).toBe('{"y":2,"z":1}');
    expect(index.rows.get(a.hash)).toMatchObject({
      uploaded_by: ALICE,
      metadata: { k: "v" },
      blob_key: `cas/${ORG}/${a.hash.slice(0, 2)}/${a.hash}`,
    });
    expect(index.rows.get(b.hash)?.metadata).toEqual({});
  });

  it("is idempotent: the same upload twice leaves one row and one blob write each (also for another uploader)", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ n: 1 });
    expect((await upload([o])).success_count).toBe(1);
    expect((await upload([o])).success_count).toBe(1);
    expect((await upload([o], BOB)).success_count).toBe(1);
    expect(index.rows.size).toBe(1);
    expect(blob.puts).toBe(1);
    expect(index.rows.get(o.hash)?.uploaded_by).toBe(ALICE); // the first uploader stays
  });

  it("the same object twice in one request is stored once", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ n: 2 });
    const r = await upload([o, o]);
    expect(r.success_count).toBe(2);
    expect(index.rows.size).toBe(1);
    expect(blob.puts).toBe(1);
  });

  it("hash_mismatch: a wrong hash is an item error, the others are stored", async () => {
    const { index, upload } = setup();
    const good = obj({ n: 3 });
    const bad = { hash: "0".repeat(64), content: { n: 4 } as JsonValue };
    const r = await upload([good, bad]);
    expect(r.results).toEqual([
      { hash: good.hash, status: "ok" },
      { hash: bad.hash, status: "error", error: "hash_mismatch" },
    ]);
    expect([r.success_count, r.failure_count]).toEqual([1, 1]);
    expect(index.rows.has(bad.hash)).toBe(false);
  });

  it("normalises a mixed-case hash to lowercase for the compare and the storage", async () => {
    const { index, upload } = setup();
    const o = obj({ n: 5 });
    const r = await upload([{ ...o, hash: o.hash.toUpperCase() }]);
    expect(r.results).toEqual([{ hash: o.hash, status: "ok" }]);
    expect(index.rows.has(o.hash)).toBe(true);
  });

  it("invalid_hash: a hash that is not 64 hex characters", async () => {
    const { upload } = setup();
    const r = await upload([
      { hash: "abc123", content: {} },
      { hash: "g".repeat(64), content: {} },
    ]);
    expect(r.results.map((x) => x.error)).toEqual(["invalid_hash", "invalid_hash"]);
    expect(r.failure_count).toBe(2);
  });

  it("too_large: canonical content above 5 MB is an item error", async () => {
    const { blob, upload } = setup();
    const big = obj({ text: "x".repeat(5 * 1024 * 1024 + 1) });
    const r = await upload([big]);
    expect(r.results).toEqual([{ hash: big.hash, status: "error", error: "too_large" }]);
    expect(blob.puts).toBe(0);
  });

  it("storage_error: a blob failure is an item error, not a thrown error, and leaves no row", async () => {
    const { index, blob, upload } = setup();
    blob.failPuts = true;
    const o = obj({ n: 6 });
    const r = await upload([o]);
    expect(r.results).toEqual([{ hash: o.hash, status: "error", error: "storage_error" }]);
    expect(index.rows.size).toBe(0);
  });

  it("an empty list is a 200 with zero counts", async () => {
    const { upload } = setup();
    expect(await upload([])).toEqual({ results: [], success_count: 0, failure_count: 0 });
  });

  it("an integer above 2^53 in content is a clean hash_mismatch, never a crash (ACCEPTED LIMIT, 09 section 5.4)", async () => {
    const { upload } = setup();
    // the client hashed the exact integer; JSON.parse rounds it before the server can
    const clientCanonical = '{"n":9007199254740993}';
    const parsed = jsonValue.parse(JSON.parse(clientCanonical));
    const r = await upload([{ hash: sha(clientCanonical), content: parsed }]);
    expect(r.results[0]?.status).toBe("error");
    expect(r.results[0]?.error).toBe("hash_mismatch");
  });
});

describe("readObjects (TRN-010, TRN-009 audit)", () => {
  const access = (self: Uuid | null, admin: boolean, audits: [string, Uuid | null][] = []): ReadAccess => ({
    self,
    canRead: (owner) => admin || (owner !== null && owner === self),
    audit: (hash, owner) => {
      audits.push([hash, owner]);
      return Promise.resolve();
    },
  });

  it("returns content to the uploader and reports unknown hashes as not_found; found counts only stored hashes", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ messages: [] });
    await upload([o]);
    const unknown = "1".repeat(64);
    const r = await readObjects({ index, blob, access: access(ALICE, false) }, [o.hash, unknown]);
    expect(r.found).toBe(1);
    expect(r.response).toEqual({
      results: [
        { hash: o.hash, status: "ok", content: { messages: [] } },
        { hash: unknown, status: "error", error: "not_found" },
      ],
      success_count: 1,
      failure_count: 1,
    });
  });

  it("another member gets forbidden and no content; an admin gets content and one audit entry", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ secret: "text" });
    await upload([o]);
    const bob = await readObjects({ index, blob, access: access(BOB, false) }, [o.hash]);
    expect(bob.response.results).toEqual([{ hash: o.hash, status: "error", error: "forbidden" }]);
    expect(bob.found).toBe(1);
    const audits: [string, Uuid | null][] = [];
    const admin = await readObjects({ index, blob, access: access(BOB, true, audits) }, [o.hash]);
    expect(admin.response.results).toEqual([{ hash: o.hash, status: "ok", content: { secret: "text" } }]);
    expect(audits).toEqual([[o.hash, ALICE]]);
    const own = await readObjects({ index, blob, access: access(ALICE, true, audits) }, [o.hash]);
    expect(own.response.success_count).toBe(1);
    expect(audits).toHaveLength(1); // reading one's own object is not an admin read
  });

  it("normalises case, reports invalid_hash, and reads each hash once", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ n: 7 });
    await upload([o]);
    const r = await readObjects({ index, blob, access: access(ALICE, false) }, [
      o.hash.toUpperCase(),
      o.hash,
      "zz",
    ]);
    expect(r.response.results.map((x) => [x.hash, x.status, x.error])).toEqual([
      [o.hash, "ok", undefined],
      ["zz", "error", "invalid_hash"],
    ]);
  });

  it("a row whose blob is missing is a not_found item", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ n: 8 });
    await upload([o]);
    blob.blobs.clear();
    const r = await readObjects({ index, blob, access: access(ALICE, false) }, [o.hash]);
    expect(r.response.results).toEqual([{ hash: o.hash, status: "error", error: "not_found" }]);
  });

  it("is repeatable: reading twice gives the same answer and writes nothing", async () => {
    const { index, blob, upload } = setup();
    const o = obj({ n: 9 });
    await upload([o]);
    const a = await readObjects({ index, blob, access: access(ALICE, false) }, [o.hash]);
    const b = await readObjects({ index, blob, access: access(ALICE, false) }, [o.hash]);
    expect(b).toEqual(a);
    expect(blob.puts).toBe(1);
  });
});
