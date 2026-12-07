// T15 integration tests: durable ingest replay from `raw/` (SPECS ING-012, ING-013, ADM-011; also ORG-001 for the
// two-org checks, ORG-022 for the release of a held batch, NFR-007 for idempotency, PRV-019 for logs without content).
// Real stores, real decoder and archive; the only double is session_events.write (T17 owns it, as in T16's tests) and a
// local HTTP server standing in for the OTel collector. Titles are the names in docs/tasks/T15-raw-replay.md.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { resolve } from "node:path";
import {
  AppError,
  createLogger,
  db,
  generateKey,
  newId,
  Secret,
  settings,
  type Stores,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildApp } from "../src/app.js";
import { write } from "../src/ingest/session_events.js";
import { cliMain, replayBatch, run, selectBatches } from "../src/replay.js";
import { onStartup } from "../src/routes/api_keys.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, insertToken, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

// Not a double: the real `write` (T17 owns its body, today it stores nothing) is wrapped only to see what it is handed.
vi.mock("../src/ingest/session_events.js", async (original) => {
  const real = await original<typeof import("../src/ingest/session_events.js")>();
  return { write: vi.fn(real.write) };
});

const METRICS = resolve(import.meta.dirname, "../../../../tests/fixtures/metrics");
const NOTES = resolve(import.meta.dirname, "../../../../tests/fixtures/notes");
const WORKER_KEY = `gai_${"R".repeat(40)}`;
const PROXY_TOKEN = "t15-proxy-token-0123456789abcdef-0123456789abcdef";
const HOUR = 3600 * 1000;

let scratch: Scratch;
let stores: Stores;
let app: FastifyInstance;
let collector: Server;
let collectorStatus = 200;
/** Overrides `collectorStatus` for one request (it sees the request headers). */
let collectorRule: ((headers: IncomingHttpHeaders) => number) | null = null;
let seen: { url: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
const logLines: string[] = [];

/** What both `app.inject` and the `fetch` of the replay route answer (the route sets `timeout_ms`, which needs a real socket). */
interface Res {
  statusCode: number;
  body: string;
  json(): unknown;
}
let base = "";
type Row = Record<string, string | number | null>;

interface Tenant {
  org: Uuid;
  slug: string;
  member: Person;
  token: string;
  admin: Person;
}

async function pgRows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

async function ch(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
  const rs = await stores.ch.query({ query: sql, query_params: params, format: "JSONEachRow" });
  return rs.json<Row>();
}

async function chCount(table: string, org: Uuid): Promise<number> {
  const rows = await ch(`SELECT count() AS n FROM ${table} FINAL WHERE org_id = {org:UUID}`, { org });
  return Number(rows[0]?.n ?? 0);
}

async function tenant(label: string): Promise<Tenant> {
  const slug = `${label}-${randomBytes(3).toString("hex")}`;
  const org = await scratch.insertOrg(slug);
  const member = await signIn(stores, { email: uniqueEmail(label), orgs: [{ slug, role: "member" }] });
  const admin = await signIn(stores, { email: uniqueEmail("admin"), orgs: [{ slug, role: "admin" }] });
  return { org, slug, member, token: await insertToken(scratch, member.id), admin };
}

/** An org key with exactly `scopes`. */
async function orgKey(org: Uuid, scopes: string[]): Promise<{ key: string; id: Uuid }> {
  const { key, prefix, hash } = generateKey();
  const id = newId();
  await pgRows(
    `INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, scopes)
     VALUES ($1, $2, 'test', $3, $4, 'service', $5)`,
    [id, org, hash, prefix, scopes],
  );
  return { key, id };
}

const cookie = (p: Person): Record<string, string> => ({ cookie: `gitai_session=${p.cookie}` });

function post(
  url: string,
  headers: Record<string, string>,
  payload: string | Buffer,
  json = true,
): Promise<Res> {
  return app.inject({
    method: "POST",
    url,
    headers: json ? { "content-type": "application/json", ...headers } : headers,
    payload,
  });
}

function uploadMetrics(t: Tenant, payload: string): Promise<Res> {
  return post("/worker/metrics/upload", { authorization: `Bearer ${t.token}` }, payload);
}

function uploadNotes(
  headers: Record<string, string>,
  entries: { commit_sha: string; content: string }[],
): Promise<Res> {
  return post("/worker/notes/upload", headers, JSON.stringify({ entries }));
}

function window(): { from: string; to: string } {
  const now = stores.clock.now().getTime();
  return { from: new Date(now - HOUR).toISOString(), to: new Date(now + 60_000).toISOString() };
}

/** Over HTTP: light-my-request has no socket for the route's `timeout_ms`. */
async function replayAs(headers: Record<string, string>, kind: string, range = window()): Promise<Res> {
  const res = await fetch(`${base}/v1/admin/raw/replay`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ kind, ...range }),
  });
  const body = await res.text();
  const parsed: unknown = JSON.parse(body);
  return { statusCode: res.status, body, json: () => parsed };
}

const adminHeaders = (t: Tenant): Record<string, string> => ({ ...cookie(t.admin), ...CSRF });

const reportShape = z.object({
  batches: z.number(),
  events: z.number(),
  failed_batches: z.array(z.string()),
});

function report(res: Res): z.infer<typeof reportShape> {
  expect(res.statusCode, res.body).toBe(200);
  return reportShape.parse(res.json());
}

/** The report is the last line printed (the stores' logger may have written lines before it). */
function lastLine(written: string[]): unknown {
  return JSON.parse(written.join("").trim().split("\n").at(-1) ?? "");
}

function metricsFixture(name = "all_event_ids"): Promise<string> {
  return readFile(resolve(METRICS, `${name}.json`), "utf8");
}

function noteFixture(name: string): Promise<string> {
  return readFile(resolve(NOTES, name), "utf8");
}

function newSha(): string {
  return randomBytes(20).toString("hex");
}

async function rawBatches(
  org: Uuid,
  kind: string,
): Promise<{ id: string; blob_key: string; replayed_at: Date | null }[]> {
  return pgRows(
    "SELECT id, blob_key, replayed_at FROM raw_batches WHERE org_id = $1 AND kind = $2 ORDER BY received_at, id",
    [org, kind],
  );
}

async function countBatches(org: Uuid): Promise<number> {
  const r = await pgRows<{ n: string }>("SELECT count(*)::text AS n FROM raw_batches WHERE org_id = $1", [
    org,
  ]);
  return Number(r[0]?.n ?? 0);
}

async function eraseNote(sha: string): Promise<void> {
  for (const table of ["note_ranges", "note_sessions", "notes", "note_versions"]) {
    await pgRows(`DELETE FROM ${table} WHERE commit_sha = $1`, [sha]);
  }
}

async function addCommit(org: Uuid, sha: string): Promise<void> {
  const repo = newId();
  const url = `https://github.com/t15/${repo}`;
  await pgRows(
    `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key)
     VALUES ($1, $2, 'github', $3, $4, $5, $5)`,
    [repo, org, repo, `t15/${repo}`, url],
  );
  await pgRows(
    "INSERT INTO repo_commits (org_id, repo_id, commit_sha, created_by_platform) VALUES ($1, $2, $3, false)",
    [org, repo, sha],
  );
}

/** Archives `body` for `org` and marks it held for `person`, as T48's `pending.hold` will. */
async function heldBatch(
  org: Uuid,
  person: Uuid,
  kind: "metrics" | "notes" | "otlp_metrics",
  body: string,
): Promise<{ id: Uuid; key: string }> {
  const id = await db.withOrg(stores, org, (tx) => stores.raw.put(tx, org, kind, person, Buffer.from(body)));
  await pgRows(
    "UPDATE raw_batches SET held_for_person_id = $2, held_until = now() + interval '1 day' WHERE id = $1",
    [id, person],
  );
  const row = await pgRows<{ blob_key: string }>("SELECT blob_key FROM raw_batches WHERE id = $1", [id]);
  return { id, key: row[0]?.blob_key ?? "" };
}

const release = (id: string, headers: Record<string, string>): Promise<Res> =>
  post(`/internal/held-batches/${id}/release`, headers, "{}");

beforeAll(async () => {
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(collectorRule?.(req.headers) ?? collectorStatus, { "content-type": "application/json" });
      res.end('{"partialSuccess":{}}');
    });
  });
  await new Promise<void>((ok) => collector.listen(0, "127.0.0.1", ok));
  const address = collector.address();
  if (address === null || typeof address === "string") {
    throw AppError.internal("the collector double has no port");
  }
  const { port } = address;
  scratch = await createScratch({
    OTEL_PROXY_TOKEN: PROXY_TOKEN,
    OTEL_COLLECTOR_URL: `http://127.0.0.1:${String(port)}`,
    NO_PROXY: "127.0.0.1,localhost",
  });
  const log = createLogger("gitai", "debug", {
    write(chunk: string): void {
      logLines.push(chunk);
    },
  });
  stores = { ...scratch.stores, log };
  // the worker's bootstrap service key: notes:read, notes:write, notes:reconcile and ingest:replay, no org
  await onStartup(
    createAppState({
      ...stores,
      config: { ...stores.config, gitai_service_api_key: new Secret(WORKER_KEY) },
    }),
  );
  app = await buildApp(createAppState(stores));
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(() => {
  seen = [];
  collectorStatus = 200;
  collectorRule = null;
  stores.test_clock?.set(null);
  vi.mocked(write).mockClear();
});

afterAll(async () => {
  await app.close();
  await new Promise<void>((ok) =>
    collector.close(() => {
      ok();
    }),
  );
  await scratch.drop();
});

describe("replay of metrics and logs", () => {
  // ING-013 AC1, ADM-011 AC1: rows deleted from ClickHouse come back exactly once
  it("replay_after_clickhouse_loss", async () => {
    const t = await tenant("loss");
    expect((await uploadMetrics(t, await metricsFixture())).statusCode).toBe(200);
    const before = {
      raw: await chCount("gitai_events_raw", t.org),
      committed: await chCount("fact_committed", t.org),
    };
    expect(before.raw).toBeGreaterThan(0);
    expect(before.committed).toBeGreaterThan(0);
    await stores.ch.command({ query: "TRUNCATE TABLE gitai_events_raw" });
    await stores.ch.command({ query: "TRUNCATE TABLE fact_committed" });
    expect(await chCount("gitai_events_raw", t.org)).toBe(0);
    const out = report(await replayAs(adminHeaders(t), "metrics"));
    expect(out).toEqual({ batches: 1, events: 9, failed_batches: [] });
    expect({
      raw: await chCount("gitai_events_raw", t.org),
      committed: await chCount("fact_committed", t.org),
    }).toEqual(before);
  });

  // ING-013 AC2, ADM-011 AC1, NFR-007: a second run changes nothing
  it("replay_is_idempotent", async () => {
    const t = await tenant("twice");
    await uploadMetrics(t, await metricsFixture());
    const logs = JSON.stringify({
      version: 1,
      install_id: "i-twice",
      events: [{ id: "e1", kind: "log", timestamp: "2026-12-03T10:00:01Z", level: "warn", message: "m" }],
    });
    await post("/worker/logs/upload", { authorization: `Bearer ${t.token}` }, logs);
    const tables = ["gitai_events_raw", "fact_committed", "cli_logs"];
    const counts = async (): Promise<number[]> => Promise.all(tables.map((tbl) => chCount(tbl, t.org)));
    const before = await counts();
    const archived = await countBatches(t.org);
    for (const kind of ["metrics", "logs"]) {
      const first = report(await replayAs(adminHeaders(t), kind));
      const second = report(await replayAs(adminHeaders(t), kind));
      expect(second).toEqual(first);
      expect(first.batches).toBe(1);
      expect(first.failed_batches).toEqual([]);
      for (const b of await rawBatches(t.org, kind)) {
        expect(b.replayed_at).not.toBeNull();
      }
    }
    expect(await counts()).toEqual(before);
    expect(await countBatches(t.org)).toBe(archived);
  });

  // ING-012: replay never writes to raw/
  it("replay_does_not_rearchive", async () => {
    const t = await tenant("noarch");
    await uploadMetrics(t, await metricsFixture());
    const before = await rawBatches(t.org, "metrics");
    const blobs = async (): Promise<string[]> => {
      const keys: string[] = [];
      for await (const b of stores.blobContainer("raw").list(`raw/${t.org}/`)) {
        keys.push(b.key);
      }
      return keys;
    };
    const blobsBefore = await blobs();
    report(await replayAs(adminHeaders(t), "metrics"));
    report(await replayAs(adminHeaders(t), "metrics"));
    expect((await rawBatches(t.org, "metrics")).map((b) => b.id)).toEqual(before.map((b) => b.id));
    expect(await countBatches(t.org)).toBe(1);
    expect(await blobs()).toEqual(blobsBefore);
  });

  // ING-013: a missing blob is a failed batch, the others are replayed, no 500
  it("missing_blob_counts_failed", async () => {
    const t = await tenant("gone");
    await uploadMetrics(t, await metricsFixture());
    await uploadMetrics(t, await metricsFixture("committed_basic"));
    const [first, second] = await rawBatches(t.org, "metrics");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    await stores.blobContainer("raw").delete(first?.blob_key ?? "");
    const out = report(await replayAs(adminHeaders(t), "metrics"));
    expect(out.failed_batches).toEqual([first?.id]);
    expect(out.batches).toBe(1);
    const after = await rawBatches(t.org, "metrics");
    expect(after.find((b) => b.id === first?.id)?.replayed_at).toBeNull();
    expect(after.find((b) => b.id === second?.id)?.replayed_at).not.toBeNull();
  });

  // ING-013: a corrupt blob (not gzip) is a failed batch too
  it("corrupt_blob_counts_failed", async () => {
    const t = await tenant("corrupt");
    await uploadMetrics(t, await metricsFixture());
    const [batch] = await rawBatches(t.org, "metrics");
    await stores.blobContainer("raw").put(batch?.blob_key ?? "", Buffer.from("not gzip at all"));
    expect(report(await replayAs(adminHeaders(t), "metrics")).failed_batches).toEqual([batch?.id]);
  });

  // ING-013: replay re-ingests what is archived: a log batch restored after loss
  it("replay_logs_after_loss", async () => {
    const t = await tenant("logloss");
    const payload = JSON.stringify({
      version: 1,
      install_id: "i-loss",
      events: [
        { id: "e1", kind: "log", timestamp: "2026-12-03T10:00:01Z", level: "warn", message: "one" },
        { id: "e2", kind: "log", timestamp: "2026-12-03T10:00:02Z", level: "info", message: "two" },
      ],
    });
    await post("/worker/logs/upload", { authorization: `Bearer ${t.token}` }, payload);
    expect(await chCount("cli_logs", t.org)).toBe(2);
    await stores.ch.command({
      query: "ALTER TABLE cli_logs DELETE WHERE org_id = {org:UUID}",
      query_params: { org: t.org },
      clickhouse_settings: { mutations_sync: "2" },
    });
    expect(await chCount("cli_logs", t.org)).toBe(0);
    expect(report(await replayAs(adminHeaders(t), "logs"))).toEqual({
      batches: 1,
      events: 2,
      failed_batches: [],
    });
    expect(await chCount("cli_logs", t.org)).toBe(2);
  });
});

describe("replay of notes", () => {
  // ING-013: the stored batch is already there: no new versions
  it("replay_notes_no_new_versions", async () => {
    const t = await tenant("nov");
    const sha = newSha();
    const content = await noteFixture("ai_session.txt");
    expect(
      (await uploadNotes({ authorization: `Bearer ${t.token}` }, [{ commit_sha: sha, content }])).statusCode,
    ).toBe(200);
    const before = await pgRows(
      "SELECT version, content FROM note_versions WHERE commit_sha = $1 ORDER BY version",
      [sha],
    );
    const archived = await countBatches(t.org);
    report(await replayAs(adminHeaders(t), "notes"));
    report(await replayAs(adminHeaders(t), "notes"));
    expect(
      await pgRows("SELECT version, content FROM note_versions WHERE commit_sha = $1 ORDER BY version", [
        sha,
      ]),
    ).toEqual(before);
    expect(before).toHaveLength(1);
    expect(await countBatches(t.org)).toBe(archived); // ING-012: nothing archived again
  });

  // ING-013: deleted rows come back, with the source of the original uploader
  it("replay_notes_restores_deleted", async () => {
    const t = await tenant("restore");
    const { key } = await orgKey(t.org, ["notes:write", "notes:reconcile"]);
    const sha = newSha();
    const mine = newSha();
    const content = await noteFixture("ai_session.txt");
    await uploadNotes({ "x-api-key": key }, [{ commit_sha: sha, content }]);
    await uploadNotes({ authorization: `Bearer ${t.token}` }, [{ commit_sha: mine, content }]);
    const ranges = await pgRows(
      "SELECT file_path, session_key, start_line, end_line FROM note_ranges WHERE commit_sha = $1 ORDER BY 1, 3",
      [sha],
    );
    expect(ranges.length).toBeGreaterThan(0);
    await eraseNote(sha);
    await eraseNote(mine);
    expect(await pgRows("SELECT 1 FROM notes WHERE commit_sha = ANY($1)", [[sha, mine]])).toHaveLength(0);
    report(await replayAs(adminHeaders(t), "notes"));
    expect(await pgRows("SELECT content FROM notes WHERE commit_sha = $1", [sha])).toEqual([{ content }]);
    expect(
      await pgRows(
        "SELECT file_path, session_key, start_line, end_line FROM note_ranges WHERE commit_sha = $1 ORDER BY 1, 3",
        [sha],
      ),
    ).toEqual(ranges);
    expect(
      await pgRows("SELECT source, principal_type FROM note_versions WHERE commit_sha = $1", [sha]),
    ).toEqual([{ source: "server_reconcile", principal_type: "service" }]);
    expect(
      await pgRows("SELECT source, principal_type FROM note_versions WHERE commit_sha = $1", [mine]),
    ).toEqual([{ source: "client", principal_type: "user" }]);
  });

  // ING-013, T14 R8: a bootstrap-key batch is archived under one org but its entries belong to several
  it("bootstrap_batch_replays_per_entry", async () => {
    const a = await tenant("bsa");
    const b = await tenant("bsb");
    const shaA = newSha();
    const shaB = newSha();
    await addCommit(a.org, shaA);
    await addCommit(b.org, shaB);
    const content = await noteFixture("ai_session.txt");
    const up = await uploadNotes({ "x-api-key": WORKER_KEY }, [
      { commit_sha: shaA, content },
      { commit_sha: shaB, content },
    ]);
    expect(up.statusCode, up.body).toBe(200);
    expect(await rawBatches(a.org, "notes")).toHaveLength(1); // archived under the first known commit's org
    await eraseNote(shaA);
    await eraseNote(shaB);
    report(await replayAs(adminHeaders(a), "notes"));
    expect(await pgRows("SELECT org_id FROM notes WHERE commit_sha = $1", [shaA])).toEqual([
      { org_id: a.org },
    ]);
    expect(await pgRows("SELECT org_id, source FROM note_versions WHERE commit_sha = $1", [shaB])).toEqual([
      { org_id: b.org, source: "server_reconcile" },
    ]);
  });
});

describe("the request", () => {
  // ING-013: bad ranges and kinds are 400
  it("range_limits", async () => {
    const t = await tenant("range");
    const now = stores.clock.now().getTime();
    const iso = (ms: number): string => new Date(ms).toISOString();
    const eight = await replayAs(adminHeaders(t), "metrics", {
      from: iso(now - 8 * 24 * HOUR),
      to: iso(now),
    });
    expect(eight.statusCode).toBe(400);
    expect(
      z.object({ error: z.object({ code: z.string(), message: z.string() }) }).parse(eight.json()).error,
    ).toEqual({
      code: "invalid_request",
      message: "Replay at most 7 days per call",
    });
    const seven = await replayAs(adminHeaders(t), "metrics", {
      from: iso(now - 7 * 24 * HOUR),
      to: iso(now),
    });
    expect(seven.statusCode).toBe(200);
    expect((await replayAs(adminHeaders(t), "metrics", { from: iso(now), to: iso(now) })).statusCode).toBe(
      400,
    );
    expect(
      (await replayAs(adminHeaders(t), "metrics", { from: iso(now), to: iso(now - HOUR) })).statusCode,
    ).toBe(400);
    expect((await replayAs(adminHeaders(t), "cas")).statusCode).toBe(400);
    expect((await replayAs(adminHeaders(t), "nonsense")).statusCode).toBe(400);
    expect((await replayAs(adminHeaders(t), "metrics", { from: "yesterday", to: iso(now) })).statusCode).toBe(
      400,
    );
  });

  // ING-013 AC3, ADM-011, IDN-033: who may replay
  it("admin_only", async () => {
    const t = await tenant("auth");
    expect((await replayAs({ ...cookie(t.member), ...CSRF }, "metrics")).statusCode).toBe(403);
    expect((await replayAs(cookie(t.admin), "metrics")).statusCode).toBe(403); // no CSRF header
    expect((await replayAs(CSRF, "metrics")).statusCode).toBe(401); // no session
    expect((await replayAs({}, "metrics")).statusCode).toBe(403); // no CSRF header either
    expect((await replayAs(adminHeaders(t), "metrics")).statusCode).toBe(200);
    const plain = await orgKey(t.org, ["notes:write", "metrics:write"]);
    expect((await replayAs({ "x-api-key": plain.key }, "metrics")).statusCode).toBe(403);
    expect((await replayAs({ "x-api-key": `gai_${"z".repeat(40)}` }, "metrics")).statusCode).toBe(401);
    const allowed = await orgKey(t.org, ["admin:replay"]);
    expect((await replayAs({ "x-api-key": allowed.key }, "metrics")).statusCode).toBe(200);
    // a key never reaches the bootstrap path: it has no org
    expect((await replayAs({ "x-api-key": WORKER_KEY }, "metrics")).statusCode).toBe(403);
  });

  // ORG-001: a replay touches only the request's org
  it("replay_stays_in_the_request_org", async () => {
    const a = await tenant("isoa");
    const b = await tenant("isob");
    await uploadMetrics(a, await metricsFixture());
    await uploadMetrics(b, await metricsFixture());
    const key = await orgKey(a.org, ["admin:replay"]);
    expect(report(await replayAs({ "x-api-key": key.key }, "metrics")).batches).toBe(1);
    expect((await rawBatches(a.org, "metrics"))[0]?.replayed_at).not.toBeNull();
    expect((await rawBatches(b.org, "metrics"))[0]?.replayed_at).toBeNull();
    // the other org's admin session does not reach org A
    expect(report(await replayAs(adminHeaders(b), "metrics")).batches).toBe(1);
    expect((await rawBatches(b.org, "metrics"))[0]?.replayed_at).not.toBeNull();
  });

  // ING-013: replay audits the request and the report, never content
  it("audit_and_logs_have_no_content", async () => {
    const t = await tenant("audit");
    const marker = `secret-note-${randomBytes(4).toString("hex")}`;
    await uploadNotes({ authorization: `Bearer ${t.token}` }, [{ commit_sha: newSha(), content: marker }]);
    logLines.length = 0;
    const out = report(await replayAs(adminHeaders(t), "notes"));
    const audit = await pgRows<{ details: Record<string, unknown>; actor_person_id: string }>(
      "SELECT details, actor_person_id FROM audit_log WHERE org_id = $1 AND action = 'raw.replay'",
      [t.org],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_person_id).toBe(t.admin.id);
    expect(audit[0]?.details).toMatchObject({
      kind: "notes",
      batches: out.batches,
      events: out.events,
      failed_batches: [],
    });
    expect(JSON.stringify(audit)).not.toContain(marker);
    expect(logLines.join("")).not.toContain(marker);
    expect(logLines.join("")).toContain("replay batch");
  });
});

describe("run and cliMain", () => {
  // ING-013: the range replay across orgs (CLI), without held batches
  it("run_all_orgs_skips_held_batches", async () => {
    const a = await tenant("alla");
    const b = await tenant("allb");
    await uploadMetrics(a, await metricsFixture());
    await uploadMetrics(b, await metricsFixture());
    const held = await heldBatch(a.org, a.member.id, "metrics", await metricsFixture("committed_basic"));
    const now = stores.clock.now().getTime();
    const req = {
      kind: "metrics" as const,
      from: new Date(now - HOUR),
      to: new Date(now + 60_000),
      org: null,
    };
    const out = await run(stores, req);
    // earlier tests of this file left a deleted and a corrupt blob in the same scratch database
    for (const t of [a, b]) {
      for (const batch of await rawBatches(t.org, "metrics")) {
        expect(out.failed_batches).not.toContain(batch.id);
      }
    }
    expect(out.batches).toBeGreaterThanOrEqual(2);
    const row = await pgRows<{ replayed_at: Date | null }>(
      "SELECT replayed_at FROM raw_batches WHERE id = $1",
      [held.id],
    );
    expect(row[0]?.replayed_at).toBeNull();
    for (const t of [a, b]) {
      expect(
        (await rawBatches(t.org, "metrics")).every((r) => r.id === held.id || r.replayed_at !== null),
      ).toBe(true);
    }
    // a single org
    const only = await run(stores, { ...req, org: a.org });
    expect(only.batches).toBe(1);
  });

  // ING-013: `replay-raw` prints the report and exits 0, or 1 when a batch failed
  it("cli_main_reports_and_exit_code", async () => {
    const t = await tenant("cli");
    await uploadMetrics(t, await metricsFixture());
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const now = stores.clock.now().getTime();
    const range = [
      "--from",
      new Date(now - HOUR).toISOString(),
      "--to",
      new Date(now + 60_000).toISOString(),
    ];
    try {
      expect(await cliMain(["--kind", "metrics", ...range, "--org", t.slug], scratch.config)).toBe(0);
      expect(lastLine(written)).toEqual({ batches: 1, events: 9, failed_batches: [] });
      const [batch] = await rawBatches(t.org, "metrics");
      await stores.blobContainer("raw").delete(batch?.blob_key ?? "");
      written.length = 0;
      expect(await cliMain(["--kind", "metrics", ...range, "--org", t.org], scratch.config)).toBe(1);
      expect(lastLine(written)).toMatchObject({ failed_batches: [batch?.id] });
    } finally {
      spy.mockRestore();
    }
    // a missing option, an unknown kind and an unknown org are exit code 1
    const quiet = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await cliMain(["--kind", "metrics"], scratch.config)).toBe(1);
      expect(await cliMain(["--kind", "cas", ...range], scratch.config)).toBe(1);
      expect(await cliMain(["--kind", "metrics", ...range, "--org", "no-such-org"], scratch.config)).toBe(1);
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("release of a held batch", () => {
  const worker = { "x-api-key": WORKER_KEY };

  // ORG-022, NFR-007: replayed into the batch's org, then gone; a retry finds nothing
  it("release_metrics_once", async () => {
    const t = await tenant("rel");
    const held = await heldBatch(t.org, t.member.id, "metrics", await metricsFixture());
    expect(await chCount("gitai_events_raw", t.org)).toBe(0);
    const out = await release(held.id, worker);
    expect(out.statusCode, out.body).toBe(200);
    expect(out.json()).toEqual({ events: 9 });
    const stored = await chCount("gitai_events_raw", t.org);
    expect(stored).toBeGreaterThan(0);
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(0);
    expect(await stores.blobContainer("raw").exists(held.key)).toBe(false);
    expect((await release(held.id, worker)).statusCode).toBe(404);
    expect(await chCount("gitai_events_raw", t.org)).toBe(stored);
  });

  // ORG-022: held notes become the person's notes
  it("release_notes", async () => {
    const t = await tenant("relnotes");
    const sha = newSha();
    const held = await heldBatch(
      t.org,
      t.member.id,
      "notes",
      JSON.stringify({ entries: [{ commit_sha: sha, content: "held note" }] }),
    );
    expect((await release(held.id, worker)).json()).toEqual({ events: 1 });
    expect(await pgRows("SELECT org_id, content FROM notes WHERE commit_sha = $1", [sha])).toEqual([
      { org_id: t.org, content: "held note" },
    ]);
    expect(
      await pgRows("SELECT principal_type, uploaded_by_principal FROM note_versions WHERE commit_sha = $1", [
        sha,
      ]),
    ).toEqual([{ principal_type: "user", uploaded_by_principal: t.member.id }]);
  });

  // ORG-022, G36 item 10: OTLP goes through the proxy's forwarder as the held person
  it("release_otlp_forwards_as_the_person", async () => {
    const t = await tenant("relotlp");
    const body = '{"resourceMetrics":[]}';
    collectorStatus = 503;
    const held = await heldBatch(t.org, t.member.id, "otlp_metrics", body);
    const refused = await release(held.id, worker);
    expect(refused.statusCode).toBeGreaterThanOrEqual(500);
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(1); // kept for the retry
    collectorStatus = 200;
    seen = [];
    expect((await release(held.id, worker)).statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("/v1/metrics");
    expect(seen[0]?.headers["x-gitai-subject"]).toBe(t.member.email);
    expect(seen[0]?.headers["x-gitai-org-id"]).toBe(t.org);
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.body.toString()).toBe(body);
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(0);
  });

  // ORG-022: only the worker's key, only held batches
  it("release_is_for_the_worker_key_and_held_batches", async () => {
    const t = await tenant("relauth");
    const held = await heldBatch(t.org, t.member.id, "metrics", await metricsFixture());
    expect((await release(held.id, {})).statusCode).toBe(401);
    expect((await release(held.id, { authorization: `Bearer ${t.token}` })).statusCode).toBe(403);
    expect((await release(held.id, { ...cookie(t.admin), ...CSRF })).statusCode).toBe(401);
    const admin = await orgKey(t.org, ["admin:replay", "notes:write"]);
    expect((await release(held.id, { "x-api-key": admin.key })).statusCode).toBe(403);
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(1);
    // a batch that is not held is not released
    await uploadMetrics(t, await metricsFixture("committed_basic"));
    const live = (await rawBatches(t.org, "metrics")).find((b) => b.id !== held.id);
    expect((await release(live?.id ?? "", worker)).statusCode).toBe(404);
    expect((await release("not-a-uuid", worker)).statusCode).toBe(400);
    expect((await release(newId(), worker)).statusCode).toBe(404);
  });

  // ING-013: replayBatch refuses kinds it cannot replay
  it("replay_batch_refuses_cas", async () => {
    const t = await tenant("relcas");
    const id = await db.withOrg(stores, t.org, (tx) =>
      stores.raw.put(tx, t.org, "cas", null, Buffer.from("x")),
    );
    const [row] = await pgRows<{ blob_key: string }>("SELECT blob_key FROM raw_batches WHERE id = $1", [id]);
    await expect(
      replayBatch(
        stores,
        {
          id,
          org_id: t.org,
          kind: "cas",
          blob_key: row?.blob_key ?? "",
          principal_id: null,
          held_for_person_id: null,
        },
        t.org,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});

/** Review round: exclusion on replay (R1), one release at a time (R2), the content type retry (R3), pending people (R4), the org filter (R5). */
const SECRET_REPO = "https://github.com/acme/secret-app";

function sessionEvent(repo: string, text: string, uuid: string): object {
  return {
    t: 1730000004,
    e: 5,
    v: { "0": { type: "user", text }, "1": uuid },
    a: { "0": "1.7.7", "1": repo, "20": "claude", "24": "s_sess1", "23": "ext-1" },
  };
}

function sessionBatch(text: string): string {
  return JSON.stringify({ v: 1, events: [sessionEvent(SECRET_REPO, text, "u1")] });
}

/** What the session-event writer was handed: whether position 0 was emptied and whether any text is left. */
function handedOver(): { excluded: boolean; has_text: boolean }[] {
  return vi
    .mocked(write)
    .mock.calls.flatMap((c) =>
      c[2].map((i) => ({ excluded: i.excluded, has_text: i.values.raw_json !== null })),
    );
}

async function excludeSecretRepo(t: Tenant): Promise<void> {
  await db.withOrg(stores, t.org, (tx) =>
    settings.set(
      tx,
      t.org,
      "prompt_exclusion_patterns",
      { add: ["*/acme/secret-*"], remove: [] },
      t.admin.id,
    ),
  );
  // the list of an org is cached for 60 s on the clock
  stores.test_clock?.set(new Date(stores.clock.now().getTime() + 61_000));
}

describe("replay re-applies the current prompt exclusion list (R1)", () => {
  // PRV-017, ING-011: a batch archived before its repo was excluded is redacted when it is replayed, and not archived again
  it("replay_after_exclusion_is_redacted", async () => {
    const t = await tenant("rx");
    expect((await uploadMetrics(t, sessionBatch("SECRET-MARKER-15"))).statusCode).toBe(200);
    expect(handedOver()).toEqual([{ excluded: false, has_text: true }]);
    await excludeSecretRepo(t);
    vi.mocked(write).mockClear();
    const archived = await countBatches(t.org);
    report(await replayAs(adminHeaders(t), "metrics"));
    expect(handedOver()).toEqual([{ excluded: true, has_text: false }]);
    expect(await countBatches(t.org)).toBe(archived);
    const raw = await ch("SELECT values FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(JSON.stringify(raw)).not.toContain("SECRET-MARKER-15");
  });

  // ORG-022, PRV-017: a held batch released after the exclusion is redacted
  it("release_after_exclusion_is_redacted", async () => {
    const t = await tenant("rxrel");
    const held = await heldBatch(t.org, t.member.id, "metrics", sessionBatch("SECRET-MARKER-15"));
    await excludeSecretRepo(t);
    expect((await release(held.id, { "x-api-key": WORKER_KEY })).statusCode).toBe(200);
    expect(handedOver()).toEqual([{ excluded: true, has_text: false }]);
  });

  // ING-013: with no exclusion a replay is unchanged and still archives nothing
  it("replay_without_exclusion_is_unchanged", async () => {
    const t = await tenant("rxnone");
    expect((await uploadMetrics(t, sessionBatch("KEEP-MARKER-15"))).statusCode).toBe(200);
    vi.mocked(write).mockClear();
    const archived = await countBatches(t.org);
    report(await replayAs(adminHeaders(t), "metrics"));
    expect(handedOver()).toEqual([{ excluded: false, has_text: true }]);
    expect(await countBatches(t.org)).toBe(archived);
  });
});

describe("release of a held batch, review round", () => {
  const worker = { "x-api-key": WORKER_KEY };

  // ORG-022, NFR-007: two releases at once claim the batch once; the other answers 404
  it("parallel_release_of_held_metrics_runs_once", async () => {
    const t = await tenant("par");
    const held = await heldBatch(t.org, t.member.id, "metrics", await metricsFixture());
    const answers = await Promise.all([release(held.id, worker), release(held.id, worker)]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 404]);
  });

  it("parallel_release_of_held_otlp_forwards_once", async () => {
    const t = await tenant("parotlp");
    const held = await heldBatch(t.org, t.member.id, "otlp_metrics", '{"resourceMetrics":[]}');
    const answers = await Promise.all([release(held.id, worker), release(held.id, worker)]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 404]);
    expect(seen).toHaveLength(1);
  });

  // G36 item 10: a wrong content type guess is tried once more with the other type
  it("otlp_release_retries_the_other_content_type", async () => {
    const t = await tenant("ct");
    // protobuf that happens to start with "{" is guessed as JSON
    const held = await heldBatch(t.org, t.member.id, "otlp_metrics", "{\u0008\u0001\u0012\u0002");
    collectorRule = (h) => (h["content-type"] === "application/json" ? 400 : 200);
    expect((await release(held.id, worker)).statusCode).toBe(200);
    expect(seen.map((r) => r.headers["content-type"])).toEqual([
      "application/json",
      "application/x-protobuf",
    ]);
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(0);
  });

  it("otlp_release_keeps_the_batch_when_both_types_are_refused", async () => {
    const t = await tenant("ct2");
    const held = await heldBatch(t.org, t.member.id, "otlp_metrics", "{}");
    collectorStatus = 400;
    expect((await release(held.id, worker)).statusCode).toBeGreaterThanOrEqual(400);
    expect(seen).toHaveLength(2);
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(1);
  });

  // ORG-022: a person who is still pending is not released (409, batch kept); a person who no longer exists is a service principal
  it("release_for_a_pending_person_is_409", async () => {
    const t = await tenant("pend");
    const pending = await signIn(stores, { email: uniqueEmail("pend"), orgs: [], pending_org: t.slug });
    const held = await heldBatch(t.org, pending.id, "metrics", await metricsFixture());
    const answer = await release(held.id, worker);
    expect(answer.statusCode).toBe(409);
    expect(z.object({ error: z.object({ code: z.string() }) }).parse(answer.json()).error.code).toBe(
      "conflict",
    );
    expect(await pgRows("SELECT 1 FROM raw_batches WHERE id = $1", [held.id])).toHaveLength(1);
    expect(await chCount("gitai_events_raw", t.org)).toBe(0);
  });

  it("release_for_a_missing_person_is_a_service_principal", async () => {
    const t = await tenant("nobody");
    const held = await heldBatch(t.org, newId(), "metrics", await metricsFixture());
    expect((await release(held.id, worker)).statusCode).toBe(200);
  });
});

describe("selectBatches", () => {
  // ING-013, ORG-001: the explicit org filter holds even without row-level security (platform scope)
  it("select_batches_filters_by_org_itself", async () => {
    const a = await tenant("sela");
    const b = await tenant("selb");
    await uploadMetrics(a, await metricsFixture());
    await uploadMetrics(b, await metricsFixture());
    const range = window();
    const req = { kind: "metrics" as const, from: new Date(range.from), to: new Date(range.to) };
    const only = await db.withPlatform(stores, (tx) => selectBatches(tx, { ...req, org: a.org }));
    expect(only.length).toBeGreaterThan(0);
    expect(only.every((r) => r.org_id === a.org)).toBe(true);
    const all = await db.withPlatform(stores, (tx) => selectBatches(tx, { ...req, org: null }));
    expect(all.map((r) => r.org_id)).toContain(b.org);
  });
});
