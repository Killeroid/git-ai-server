// Owned by T21 (09 section 4.2). `POST /worker/cas/upload`, `GET /worker/cas/` and `POST /api/bundles` (05 sections 6
// and 7), dormant in the pinned client. Keep `routes` and `onStartup` exported.
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  AppError,
  audit,
  db,
  newId,
  pending,
  personId,
  policy,
  principalId,
  requireScope,
  type BlobStore,
  type Principal,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z, type ZodType } from "zod";
import {
  HASH_PATTERN,
  casHash,
  casUploadRequest,
  createBundleRequest,
  jsonValue,
  type CasObject,
  type CasReadResponse,
  type CasReadResult,
  type CasUploadResponse,
  type CasUploadResult,
} from "../cas-types.js";
import { allowPending, cliPrincipal, defineRoute, org, type RequestCtx } from "../route.js";

const gunzipAsync = promisify(gunzip);

/** Request bodies (CAS upload and bundles): above 10 MB is 413 in the CLI error shape. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_OBJECTS = 50;
const MAX_HASHES = 100;
/** Canonical size of one CAS object (TRN-009). */
const MAX_OBJECT_BYTES = 5 * 1024 * 1024;

// ---- the store and read logic (over an index and a blob store, so it runs without a database) ----------

export interface CasRow {
  hash: string;
  uploaded_by: Uuid | null;
  blob_key: string;
}

/** The `cas_objects` rows of one org. */
export interface CasIndex {
  find(hashes: string[]): Promise<CasRow[]>;
  /** `INSERT ... ON CONFLICT DO NOTHING`: the first uploader stays. */
  insert(row: CasRow & { size_bytes: number; metadata: Record<string, string> }): Promise<void>;
}

/** Who may read what (D41): `canRead` is the transcript policy, `audit` records a read of someone else's object. */
export interface ReadAccess {
  self: Uuid | null;
  canRead(owner: Uuid | null): boolean;
  audit(hash: string, owner: Uuid | null): Promise<void>;
}

export const casBlobKey = (org_id: Uuid, hash: string): string => `cas/${org_id}/${hash.slice(0, 2)}/${hash}`;

const ok = (hash: string): CasUploadResult => ({ hash, status: "ok" });
const fail = (hash: string, error: string): CasUploadResult => ({ hash, status: "error", error });

/** TRN-009: verify, store and index each object; a bad or unstorable object is an item error, never a failure of the call. */
export async function storeObjects(
  deps: {
    index: CasIndex;
    blob: BlobStore;
    org_id: Uuid;
    uploaded_by: Uuid | null;
    log: { warn(fields: object, msg: string): void };
  },
  objects: CasObject[],
): Promise<CasUploadResponse> {
  const results: CasUploadResult[] = [];
  for (const object of objects) {
    results.push(await storeOne(deps, object));
  }
  const success_count = results.filter((r) => r.status === "ok").length;
  return { results, success_count, failure_count: results.length - success_count };
}

async function storeOne(
  deps: Parameters<typeof storeObjects>[0],
  object: CasObject,
): Promise<CasUploadResult> {
  const hash = object.hash.toLowerCase();
  if (!HASH_PATTERN.test(hash)) {
    return fail(object.hash, "invalid_hash");
  }
  const { canonical, hash: computed } = casHash(object.content);
  if (computed !== hash) {
    return fail(hash, "hash_mismatch");
  }
  const bytes = Buffer.from(canonical, "utf8");
  if (bytes.length > MAX_OBJECT_BYTES) {
    return fail(hash, "too_large");
  }
  if ((await deps.index.find([hash])).length > 0) {
    return ok(hash); // idempotent: the blob is not rewritten
  }
  const blob_key = casBlobKey(deps.org_id, hash);
  try {
    await deps.blob.put(blob_key, bytes, { content_type: "application/json" });
  } catch (e) {
    deps.log.warn({ org_id: deps.org_id, hash, err: e }, "cas blob write failed");
    return fail(hash, "storage_error");
  }
  await deps.index.insert({
    hash,
    blob_key,
    size_bytes: bytes.length,
    metadata: object.metadata ?? {},
    uploaded_by: deps.uploaded_by,
  });
  return ok(hash);
}

/** TRN-010: `found` is how many requested hashes have a row (the route answers 404 when it is 0). */
export async function readObjects(
  deps: { index: CasIndex; blob: BlobStore; access: ReadAccess },
  hashes: string[],
): Promise<{ found: number; response: CasReadResponse }> {
  const wanted = new Map<string, string>(); // lowercase hash -> as requested, each once, in order
  for (const h of hashes) {
    if (!wanted.has(h.toLowerCase())) {
      wanted.set(h.toLowerCase(), h);
    }
  }
  const valid = [...wanted.keys()].filter((h) => HASH_PATTERN.test(h));
  const rows = new Map((valid.length === 0 ? [] : await deps.index.find(valid)).map((r) => [r.hash, r]));
  const results: CasReadResult[] = [];
  for (const [lower, given] of wanted) {
    const row = rows.get(lower);
    if (!HASH_PATTERN.test(lower)) {
      results.push({ hash: given, status: "error", error: "invalid_hash" });
    } else if (row === undefined) {
      results.push({ hash: lower, status: "error", error: "not_found" });
    } else if (!deps.access.canRead(row.uploaded_by)) {
      results.push({ hash: lower, status: "error", error: "forbidden" }); // no content, no hint of it
    } else {
      results.push(await readOne(deps, row));
    }
  }
  const success_count = results.filter((r) => r.status === "ok").length;
  return {
    found: rows.size,
    response: { results, success_count, failure_count: results.length - success_count },
  };
}

async function readOne(deps: { blob: BlobStore; access: ReadAccess }, row: CasRow): Promise<CasReadResult> {
  let bytes: Uint8Array;
  try {
    bytes = await deps.blob.get(row.blob_key);
  } catch (e) {
    if (e instanceof AppError && e.kind === "not_found") {
      return { hash: row.hash, status: "error", error: "not_found" };
    }
    throw e;
  }
  if (row.uploaded_by !== deps.access.self) {
    await deps.access.audit(row.hash, row.uploaded_by);
  }
  const content = jsonValue.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
  return { hash: row.hash, status: "ok", content };
}

// ---- the routes ---------------------------------------------------------------------------------------

function pgIndex(tx: Tx, org_id: Uuid): CasIndex {
  return {
    async find(hashes) {
      return tx
        .selectFrom("cas_objects")
        .select(["hash", "uploaded_by", "blob_key"])
        .where("org_id", "=", org_id)
        .where("hash", "in", hashes)
        .execute();
    },
    async insert(row) {
      await tx
        .insertInto("cas_objects")
        .values({
          org_id,
          hash: row.hash,
          size_bytes: row.size_bytes,
          blob_key: row.blob_key,
          metadata: row.metadata,
          uploaded_by: row.uploaded_by,
        })
        .onConflict((oc) => oc.columns(["org_id", "hash"]).doNothing())
        .execute();
    },
  };
}

type Uploader = Exclude<Principal, { kind: "pending" }>;

/** The uploader recorded on a row: the person, or the key for a key that belongs to no person. */
const uploaderOf = (p: Uploader): Uuid => personId(p) ?? principalId(p);

/** The body as JSON text: a gzip body is decompressed first (T08 hand-off, the CLI may compress). 400 or 413 on a bad body. */
async function decodeBody(body: Buffer): Promise<{ bytes: Buffer; json: unknown }> {
  let bytes = body;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = await gunzipAsync(bytes, { maxOutputLength: MAX_BODY_BYTES });
    } catch (e) {
      throw e instanceof RangeError
        ? AppError.coded(413, "invalid_request", "request body too large")
        : AppError.invalidRequest("invalid request body: bad gzip data");
    }
  }
  try {
    return { bytes, json: JSON.parse(bytes.toString("utf8")) as unknown };
  } catch {
    throw AppError.invalidRequest("invalid request body: not valid JSON");
  }
}

function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw AppError.invalidRequest(
      r.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; "),
    );
  }
  return r.data;
}

const hashesQuery = z.object({ hashes: z.string() });

async function upload(ctx: RequestCtx, body: Buffer): Promise<CasUploadResponse> {
  const p = await allowPending(cliPrincipal)(ctx);
  requireScope(p, "cas:write");
  const o = await org(ctx);
  const decoded = await decodeBody(body);
  const { objects } = parseWith(casUploadRequest, decoded.json);
  if (objects.length > MAX_OBJECTS) {
    throw AppError.invalidRequest(`too many objects (max ${String(MAX_OBJECTS)})`);
  }
  return db.withOrg(ctx.stores, o.org_id, async (tx) => {
    if (p.kind === "pending") {
      // held, never stored (ORG-021, 09 section 10 G35 item 8); the answer is the normal success
      await pending.hold(tx, p.person_id, p.org_id, "cas", decoded.bytes, "application/json", null);
      return { results: objects.map((x) => ok(x.hash)), success_count: objects.length, failure_count: 0 };
    }
    await ctx.stores.raw.put(tx, o.org_id, "cas", principalId(p), decoded.bytes); // archive before acknowledging (D52)
    const result = await storeObjects(
      {
        index: pgIndex(tx, o.org_id),
        blob: ctx.stores.blob,
        org_id: o.org_id,
        uploaded_by: uploaderOf(p),
        log: ctx.log,
      },
      objects,
    );
    ctx.log.info(
      {
        org_id: o.org_id,
        objects: objects.length,
        success_count: result.success_count,
        failure_count: result.failure_count,
      },
      "cas upload",
    );
    return result;
  });
}

async function read(
  ctx: RequestCtx,
  hashes: string,
): Promise<CasReadResponse | { status: 404; body: CasReadResponse }> {
  const p = await allowPending(cliPrincipal)(ctx);
  const o = await org(ctx);
  const requested = hashes
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
  if (requested.length > MAX_HASHES) {
    throw AppError.invalidRequest(`too many hashes (max ${String(MAX_HASHES)})`);
  }
  const missing = { results: [], success_count: 0, failure_count: requested.length };
  if (p.kind === "pending") {
    return { status: 404, body: missing }; // a person awaiting approval reads nothing (G35 item 7)
  }
  const { found, response } = await db.withOrg(ctx.stores, o.org_id, (tx) =>
    readObjects(
      {
        index: pgIndex(tx, o.org_id),
        blob: ctx.stores.blob,
        access: {
          self: personId(p),
          canRead: (owner) => policy.canReadTranscript(p, owner),
          audit: (hash, owner) => audit.record(tx, o.org_id, personId(p), "cas.read", hash, { owner }),
        },
      },
      requested,
    ),
  );
  ctx.log.info({ org_id: o.org_id, hashes: requested.length, found }, "cas read");
  return found === 0 ? { status: 404, body: { ...response, results: [] } } : response;
}

async function createBundle(ctx: RequestCtx, body: Buffer, url_base: string) {
  const p = await allowPending(cliPrincipal)(ctx);
  requireScope(p, "cas:write");
  const o = await org(ctx);
  const decoded = await decodeBody(body);
  parseWith(createBundleRequest, decoded.json);
  const received = parseWith(z.record(z.string(), z.unknown()), decoded.json);
  const id = newId();
  const reply = { success: true, id, url: `${url_base}/bundles/${id}` };
  await db.withOrg(ctx.stores, o.org_id, async (tx) => {
    if (p.kind === "pending") {
      await pending.hold(tx, p.person_id, p.org_id, "bundle", decoded.bytes, "application/json", null);
      return;
    }
    await ctx.stores.raw.put(tx, o.org_id, "bundle", principalId(p), decoded.bytes); // archive before acknowledging (D52)
    const stored = {
      ...received,
      created_by: uploaderOf(p),
      created_at: ctx.stores.clock.now().toISOString(),
    };
    await ctx.stores.blob.put(`bundles/${o.org_id}/${id}`, Buffer.from(JSON.stringify(stored), "utf8"), {
      content_type: "application/json",
    });
    ctx.log.info({ org_id: o.org_id, bundle_id: id, bytes: decoded.bytes.length }, "bundle created");
  });
  return reply;
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/worker/cas/upload",
    errorShape: "cli",
    rawBody: true,
    bodyLimit: MAX_BODY_BYTES,
    handler: (ctx, { body }) => upload(ctx, body),
  });
  for (const url of ["/worker/cas/", "/worker/cas"]) {
    defineRoute(app, {
      method: "GET",
      url,
      errorShape: "cli",
      schema: { query: hashesQuery },
      handler: (ctx, { query }) => read(ctx, query.hashes),
    });
  }
  defineRoute(app, {
    method: "POST",
    url: "/api/bundles",
    errorShape: "cli",
    rawBody: true,
    bodyLimit: MAX_BODY_BYTES,
    handler: (ctx, { body }) =>
      createBundle(ctx, body, ctx.stores.config.public_base_url.replace(/\/+$/, "")),
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
