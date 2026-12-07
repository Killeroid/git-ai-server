// T16 integration tests: metrics and logs ingest (decode, prompt exclusion, raw archive, typed facts).
// Implements ING-001 to ING-012, ING-014 to ING-019, ORG-004 (metrics routing), ORG-021 (pending uploads are not
// ingested), CMP-014 (logs idempotent), PRV-017 (exclusion mechanism), NFR-009 (archive before acknowledge),
// CMP-002 (response_shape_empty and logs_upload: every required field of the 200 bodies), CMP-003 (auth: error body),
// PRV-019 (no_secrets_or_content_in_logs), NFR-007 (idempotent_resend, replay_mode, logs_idempotent_resend).
// Real stores, real decoder; the only double is session_events.write (T17 owns it, test 30).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodeMetricsBatch } from "@gitai/compat";
import {
  AppError,
  createKey,
  createLogger,
  db,
  ensureBootstrapServiceKey,
  generateKey,
  newId,
  settings,
  type Principal,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ingestMetricsBody, IngestError, type IngestPrincipal } from "../src/ingest/metrics.js";
import { write } from "../src/ingest/session_events.js";
import { routes } from "../src/routes/metrics.js";
import { createApp } from "../src/app.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { insertToken, signIn, uniqueEmail } from "./t12_helpers.js";

vi.mock("../src/ingest/session_events.js", () => ({ write: vi.fn(() => Promise.resolve([])) }));

const REPO = "https://github.com/acme/alpha";
const FIXTURES = resolve(import.meta.dirname, "../../../../tests/fixtures/metrics");

let scratch: Scratch;
let app: FastifyInstance;

interface Tenant {
  org: Uuid;
  slug: string;
  person: Uuid;
  email: string;
  token: string;
}

type Row = Record<string, string | number | null>;

async function ch(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
  const rs = await scratch.stores.ch.query({
    query: sql,
    query_params: params,
    format: "JSONEachRow",
    // UInt64 values come back as strings: the tests check exactness beyond 2^53
    clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
  });
  return rs.json<Row>();
}

async function count(table: string, org: Uuid, where = "1"): Promise<number> {
  const rows = await ch(`SELECT count() AS n FROM ${table} FINAL WHERE org_id = {org:UUID} AND ${where}`, {
    org,
  });
  return Number(rows[0]?.n ?? 0);
}

async function pgRows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

async function rawBatchCount(org: Uuid, kind = "metrics"): Promise<number> {
  const r = await pgRows<{ n: string }>(
    "SELECT count(*)::text AS n FROM raw_batches WHERE org_id = $1 AND kind = $2",
    [org, kind],
  );
  return Number(r[0]?.n ?? 0);
}

async function tenant(label: string): Promise<Tenant> {
  const slug = `${label}-${randomBytes(3).toString("hex")}`;
  const org = await scratch.insertOrg(slug);
  const email = uniqueEmail(label);
  const person = await signIn(scratch.stores, { email, orgs: [{ slug, role: "member" }] });
  const token = await insertToken(scratch, person.id);
  return { org, slug, person: person.id, email, token };
}

async function orgKey(t: Tenant, scopes: string[]): Promise<string> {
  const admin = await signIn(scratch.stores, {
    email: uniqueEmail("admin"),
    orgs: [{ slug: t.slug, role: "admin" }],
  });
  const creator: Principal = {
    kind: "user",
    person_id: admin.id,
    org: { org_id: t.org, via: { kind: "membership", role: "admin" } },
    platform: [],
  };
  const made = await createKey(
    scratch.stores,
    t.org,
    { name: "svc", principal_type: "service", scopes },
    creator,
    scratch.stores.clock.now(),
  );
  return made.key;
}

function bearer(t: Tenant): Record<string, string> {
  return { authorization: `Bearer ${t.token}` };
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function post(
  url: string,
  headers: Record<string, string>,
  payload: string | Buffer,
  target: FastifyInstance = app,
): Promise<Res> {
  return target.inject({
    method: "POST",
    url,
    headers: { "content-type": "application/json", ...headers },
    payload,
  });
}

function upload(t: Tenant, payload: string | Buffer, headers: Record<string, string> = {}): Promise<Res> {
  return post("/worker/metrics/upload", { ...bearer(t), ...headers }, payload);
}

function ev(e: number, v: Record<string, unknown>, a: Record<string, unknown> = {}, t = 1730000000): object {
  return { t, e, v, a: { "0": "1.7.7", "1": REPO, ...a } };
}

function batch(events: object[]): string {
  return JSON.stringify({ v: 1, events });
}

function committed(sha: string, a: Record<string, unknown> = {}, v: Record<string, unknown> = {}): object {
  return ev(1, { "0": 4, "1": 1, "2": 9, "3": ["all"], "5": [0], "6": [0], ...v }, { "3": sha, ...a });
}

function token(
  session: string,
  seq: number,
  total: number,
  extra: { speed?: number; bucket?: number; model?: string } = {},
): object {
  return ev(
    9,
    { "0": extra.bucket ?? 1729998000, "5": total, "10": seq, "11": extra.speed ?? 0 },
    { "20": "claude", "21": extra.model ?? "m1", "24": session },
  );
}

async function fixture(name: string): Promise<string> {
  return readFile(resolve(FIXTURES, `${name}.json`), "utf8");
}

function sessionEvent(repo: string | null, text: string, uuid: string): object {
  const a: Record<string, unknown> = { "0": "1.7.7", "20": "claude", "24": "s_sess1", "23": "ext-1" };
  if (repo !== null) {
    a["1"] = repo;
  }
  return { t: 1730000004, e: 5, v: { "0": { type: "user", text }, "1": uuid }, a };
}

function principalOf(t: Tenant): IngestPrincipal {
  return { principal_id: t.person, person_id: t.person, is_service: false, org_id: t.org };
}

function errorIndexes(res: Res): number[] {
  return z
    .object({ errors: z.array(z.object({ index: z.number() })) })
    .parse(res.json())
    .errors.map((e) => e.index);
}

function body(res: Res): Record<string, unknown> {
  return res.json<Record<string, unknown>>();
}

/** An active membership of `t`'s person in `org` (the person's home org stays the first one). */
async function joinOrg(t: Tenant, org: Uuid): Promise<void> {
  await scratch.owner.query(
    "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'member', 'manual', false, 'manual')",
    [org, t.person],
  );
}

function otelEvent(repo: string | null, text: string, id: string): object {
  const a: Record<string, unknown> = { "0": "1.7.7", "20": "claude", "24": "s_otel" };
  if (repo !== null) {
    a["1"] = repo;
  }
  return { t: 1730000005, e: 6, v: { "0": { name: "span", text }, "1": id }, a };
}

async function addPatterns(t: Tenant, patterns: string[]): Promise<void> {
  await db.withOrg(scratch.stores, t.org, (tx) =>
    settings.set(tx, t.org, "prompt_exclusion_patterns", { add: patterns, remove: [] }, t.person),
  );
}

async function addRepo(org: Uuid, full_name: string, extraAliases: string[] = []): Promise<Uuid> {
  const id = newId();
  const url = `https://github.com/${full_name}`;
  await scratch.owner.query(
    `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key)
     VALUES ($1, $2, 'github', $3, $4, $5, $6)`,
    [id, org, `ext-${id}`, full_name, url, url.toLowerCase()],
  );
  for (const alias of extraAliases) {
    await scratch.owner.query(
      "INSERT INTO repo_aliases (org_id, url_key, repo_id, source) VALUES ($1, $2, $3, 'fork')",
      [org, alias.toLowerCase(), id],
    );
  }
  return id;
}

function handedOver(): { index: number; excluded: boolean }[] {
  const calls = vi.mocked(write).mock.calls;
  return calls.flatMap((c) => c[2].map((i) => ({ index: i.index, excluded: i.excluded })));
}

beforeAll(async () => {
  scratch = await createScratch();
  app = await createApp(createAppState(scratch.stores));
  routes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

beforeEach(() => {
  vi.mocked(write).mockClear();
});

describe("metrics upload: shape and decoding", () => {
  // ING-002
  it("response_shape_empty", async () => {
    const t = await tenant("empty");
    const res = await upload(t, '{"v":1,"events":[]}');
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ errors: [] });
  });

  // ING-001 AC2
  it("batch_of_1000_accepted", async () => {
    const t = await tenant("big");
    const events = Array.from({ length: 1000 }, (_, i) =>
      ev(2, {}, { "24": `s_${String(i)}`, "20": "claude", "21": "m1" }, 1730000000 + i),
    );
    const res = await upload(t, batch(events));
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ errors: [] });
    const [row] = await pgRows<{ id: string }>("SELECT id FROM raw_batches WHERE org_id = $1", [t.org]);
    expect(await count("gitai_events_raw", t.org, `batch_id = '${row?.id ?? ""}'`)).toBe(1000);
  });

  // ING-005 AC1
  it("all_ids_routed", async () => {
    const t = await tenant("all");
    const res = await upload(t, await fixture("all_event_ids"));
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ errors: [] });
    expect(await count("gitai_events_raw", t.org)).toBe(9);
    expect(await count("fact_committed", t.org)).toBe(1);
    expect(await count("fact_agent_usage", t.org)).toBe(1);
    expect(await count("fact_checkpoint", t.org)).toBe(1);
    expect(await count("fact_rewrite_committed", t.org)).toBe(2);
    expect(await count("fact_token_usage", t.org)).toBe(1);
    // e=5 goes to session_events.write; e=3, 6 and 8 only to the raw table
    expect(handedOver()).toEqual([{ index: 4, excluded: false }]);
    const ids = await ch(
      "SELECT event_id FROM gitai_events_raw FINAL WHERE org_id = {org:UUID} ORDER BY event_id",
      { org: t.org },
    );
    expect(ids.map((r) => Number(r.event_id))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  // ING-006 AC1
  it("committed_rows", async () => {
    const t = await tenant("committed");
    const e = ev(
      1,
      {
        "0": 4,
        "1": 2,
        "2": 60,
        "3": ["all", "claude::opus", "cursor::gpt"],
        "5": [30, 20, 10],
        "6": [25, 15, 8],
        "10": 1729999990,
        "11": "subject line",
        "12": "body text",
        "15": 1730000000,
        "16": 1730000001,
        "17": "patch1",
      },
      { "2": "Dev One <dev1@acme.test>", "3": "c0ffee", "4": "base1", "5": "main" },
    );
    expect((await upload(t, batch([e]))).statusCode).toBe(200);
    const rows = await ch(
      `SELECT tool, model, human_additions, git_diff_added_lines, git_diff_deleted_lines, ai_additions, ai_accepted,
              toUnixTimestamp(first_checkpoint_ts) AS fc, commit_subject, patch_id, author, branch, base_commit_sha, repo_url,
              toString(commit_ts) AS cts
       FROM fact_committed FINAL WHERE org_id = {org:UUID} AND commit_sha = 'c0ffee' ORDER BY tool, model`,
      { org: t.org },
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      tool: "all",
      model: "",
      human_additions: 4,
      git_diff_added_lines: 60,
      git_diff_deleted_lines: 2,
      ai_additions: 30,
      ai_accepted: 25,
      fc: 1729999990,
      commit_subject: "subject line",
      patch_id: "patch1",
      author: "Dev One <dev1@acme.test>",
      branch: "main",
      base_commit_sha: "base1",
      repo_url: REPO,
      cts: "2024-10-27 03:33:21.000",
    });
    expect(rows[1]).toMatchObject({
      tool: "claude",
      model: "opus",
      human_additions: 0,
      ai_additions: 20,
      ai_accepted: 15,
    });
    expect(rows[2]).toMatchObject({
      tool: "cursor",
      model: "gpt",
      git_diff_added_lines: 0,
      ai_additions: 10,
    });
  });

  // ING-006 AC2
  it("committed_human_only", async () => {
    const t = await tenant("human");
    expect((await upload(t, await fixture("committed_human_only"))).statusCode).toBe(200);
    const rows = await ch(
      "SELECT tool, model, ai_additions, human_additions FROM fact_committed FINAL WHERE org_id = {org:UUID}",
      { org: t.org },
    );
    expect(rows).toEqual([{ tool: "all", model: "", ai_additions: 0, human_additions: 5 }]);
  });

  // ING-007 AC1
  it("checkpoint_rows", async () => {
    const t = await tenant("ckpt");
    const kinds = ["human", "ai_agent", "ai_tab", "known_human", "ai_agent"];
    const events = kinds.map((kind, i) =>
      ev(
        4,
        {
          "0": 1730000100 + i,
          "1": kind,
          "2": `src/f${String(i)}.ts`,
          "3": kind === "ai_agent" && i === 1 ? 12 : i,
          "4": 1,
          "5": 2,
          "6": 3,
          "7": "tu1",
          "8": "file_edit",
          "9": "recovered_bash",
        },
        {
          "2": "Dev <d@x.test>",
          "5": "main",
          "4": "base",
          "20": "claude",
          "21": "m1",
          "23": "ext",
          "24": "s_c1",
          "25": `t_${String(i)}`,
        },
        1730000100 + i,
      ),
    );
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    expect(await count("fact_checkpoint", t.org)).toBe(5);
    const row = (
      await ch(
        `SELECT kind, lines_added, lines_deleted, lines_added_sloc, lines_deleted_sloc, session_id, external_session_id, trace_id,
                tool, model, edit_kind, checkpoint_type, external_tool_use_id, branch, base_commit_sha, repo_url
         FROM fact_checkpoint FINAL WHERE org_id = {org:UUID} AND file_path = 'src/f1.ts'`,
        { org: t.org },
      )
    )[0];
    expect(row).toMatchObject({
      kind: "ai_agent",
      lines_added: 12,
      lines_deleted: 1,
      lines_added_sloc: 2,
      lines_deleted_sloc: 3,
      session_id: "s_c1",
      external_session_id: "ext",
      trace_id: "t_1",
      tool: "claude",
      model: "m1",
      edit_kind: "file_edit",
      checkpoint_type: "recovered_bash",
      external_tool_use_id: "tu1",
      branch: "main",
      base_commit_sha: "base",
      repo_url: REPO,
    });
  });

  // ING-008 AC1
  it("rewrite_dispatch", async () => {
    const t = await tenant("rewrite");
    const e = ev(
      7,
      {
        "0": 1,
        "2": 7,
        "3": ["all", "claude::m1"],
        "5": [3, 3],
        "6": [3, 3],
        "15": "rebase",
        "16": ["a".repeat(40), "b".repeat(40)],
      },
      { "3": "newsha" },
    );
    expect((await upload(t, batch([e]))).statusCode).toBe(200);
    const rows = await ch(
      "SELECT tool, operation_kind, original_commit_shas FROM fact_rewrite_committed FINAL WHERE org_id = {org:UUID} ORDER BY tool",
      { org: t.org },
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ tool: "all", operation_kind: "rebase" });
    expect(rows[0]?.original_commit_shas).toEqual(["a".repeat(40), "b".repeat(40)]);
    // the same fixture the encoder wrote
    const t2 = await tenant("rewrite2");
    expect((await upload(t2, await fixture("rewrite_committed"))).statusCode).toBe(200);
    const fx = await ch(
      "SELECT operation_kind, length(original_commit_shas) AS n FROM fact_rewrite_committed FINAL WHERE org_id = {org:UUID} AND tool = 'all'",
      { org: t2.org },
    );
    expect(fx).toEqual([{ operation_kind: "squash_merge", n: "3" }]);
  });
});

describe("metrics upload: idempotency", () => {
  const TABLES = [
    "gitai_events_raw",
    "fact_committed",
    "fact_agent_usage",
    "fact_checkpoint",
    "fact_rewrite_committed",
    "fact_token_usage",
  ];

  async function counts(org: Uuid): Promise<number[]> {
    return Promise.all(TABLES.map((tbl) => count(tbl, org)));
  }

  // ING-010 AC1
  it("idempotent_resend", async () => {
    const t = await tenant("idem");
    const text = await fixture("all_event_ids");
    expect((await upload(t, text)).statusCode).toBe(200);
    const once = await counts(t.org);
    expect(once[0]).toBe(9);
    expect((await upload(t, text)).statusCode).toBe(200);
    expect(await counts(t.org)).toEqual(once);
    // the same events split into two batches
    const events = z
      .object({ events: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(text)).events;
    expect((await upload(t, batch(events.slice(0, 4)))).statusCode).toBe(200);
    expect((await upload(t, batch(events.slice(4)))).statusCode).toBe(200);
    expect(await counts(t.org)).toEqual(once);
  });

  // ING-009 AC1
  it("token_usage_highest_seq", async () => {
    const t = await tenant("tok");
    expect((await upload(t, batch([token("s_t1", 5, 100)]))).statusCode).toBe(200);
    expect((await upload(t, batch([token("s_t1", 7, 80)]))).statusCode).toBe(200);
    expect((await upload(t, batch([token("s_t1", 6, 555)]))).statusCode).toBe(200);
    let rows = await ch(
      "SELECT total_tokens, emitted_seq FROM fact_token_usage FINAL WHERE org_id = {org:UUID} AND session_id = 's_t1'",
      { org: t.org },
    );
    expect(rows).toEqual([{ total_tokens: "80", emitted_seq: "7" }]);
    // three emissions in one request, seq 1, 3, 2 with totals 100, 50, 999
    const events = [token("s_t2", 1, 100), token("s_t2", 3, 50), token("s_t2", 2, 999)];
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    rows = await ch(
      "SELECT total_tokens FROM fact_token_usage FINAL WHERE org_id = {org:UUID} AND session_id = 's_t2'",
      { org: t.org },
    );
    expect(rows).toEqual([{ total_tokens: "50" }]);
  });

  // ING-009 AC2
  it("token_usage_speed_is_key", async () => {
    const t = await tenant("speed");
    const events = [token("s_sp", 1, 10, { speed: 0 }), token("s_sp", 1, 20, { speed: 1 })];
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    expect(await count("fact_token_usage", t.org, "session_id = 's_sp'")).toBe(2);
  });

  // ING-009 (a token event cannot be keyed without a session id or bucket)
  it("token_usage_without_session_is_a_per_event_error", async () => {
    const t = await tenant("toknosess");
    const bad = ev(9, { "0": 1729998000, "5": 1, "10": 1 }, { "21": "m1" });
    const res = await upload(t, batch([token("s_ok", 1, 1), bad]));
    expect(body(res)).toEqual({
      errors: [{ index: 1, error: "token usage without session_id or bucket_ts" }],
    });
    expect(await count("fact_token_usage", t.org)).toBe(1);
    expect(await count("gitai_events_raw", t.org)).toBe(2);
  });

  // TS5, 09 section 5.0
  it("u64_values_stay_exact", async () => {
    const t = await tenant("u64");
    const max = "18446744073709551615";
    const text = `{"v":1,"events":[{"t":1730000000,"e":9,"v":{"0":1729998000,"1":${max},"5":${max},"10":1,"11":0},"a":{"0":"1.7.7","20":"claude","21":"m1","24":"s_u64"}}]}`;
    const decoded = await decodeMetricsBatch(new TextEncoder().encode(text));
    expect((await upload(t, text)).statusCode).toBe(200);
    const row = (
      await ch("SELECT input_tokens, total_tokens FROM fact_token_usage FINAL WHERE org_id = {org:UUID}", {
        org: t.org,
      })
    )[0];
    expect(row).toEqual({ input_tokens: max, total_tokens: max });
    const raw = await ch("SELECT event_hash FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(raw[0]?.event_hash).toBe(decoded.events[0]?.event_hash);
  });
});

describe("metrics upload: tolerant parsing", () => {
  // ING-003 AC3
  it("unknown_event_id_stored_raw", async () => {
    const t = await tenant("unk");
    const res = await upload(t, batch([ev(42, { "0": 1 })]));
    expect(body(res)).toEqual({ errors: [] });
    expect(await count("gitai_events_raw", t.org, "event_id = 42")).toBe(1);
    for (const tbl of [
      "fact_committed",
      "fact_agent_usage",
      "fact_checkpoint",
      "fact_rewrite_committed",
      "fact_token_usage",
    ]) {
      expect(await count(tbl, t.org)).toBe(0);
    }
  });

  // ING-003 AC1, AC2
  it("unknown_position_and_wrong_type", async () => {
    const t = await tenant("wrong");
    const e = ev(
      4,
      { "0": 1730000010, "1": "ai_agent", "2": "a.ts", "3": "not a number", "99": 5 },
      { "24": "s_w" },
    );
    const res = await upload(t, batch([e]));
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ errors: [] });
    const rows = await ch("SELECT lines_added, kind FROM fact_checkpoint FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(rows).toEqual([{ lines_added: 0, kind: "ai_agent" }]);
  });

  // ING-002 AC2, ING-003
  it("bad_event_index_error", async () => {
    const t = await tenant("bad");
    const good = (i: number): object => ev(2, {}, { "24": `s_${String(i)}` }, 1730000000 + i);
    const res = await upload(
      t,
      `{"v":1,"events":[${JSON.stringify(good(0))},${JSON.stringify(good(1))},{"e":2,"v":{}},${JSON.stringify(good(3))}]}`,
    );
    expect(res.statusCode).toBe(200);
    expect(body(res)).toMatchObject({ errors: [{ index: 2 }] });
    expect(errorIndexes(res)).toEqual([2]);
    expect(await count("gitai_events_raw", t.org)).toBe(3);
    // the encoder-style bad batch: three structurally broken events and one unknown id
    const t2 = await tenant("bad2");
    const res2 = await upload(t2, await fixture("bad_events"));
    expect(errorIndexes(res2)).toEqual([1, 2, 3]);
    expect(await count("gitai_events_raw", t2.org)).toBe(2);
  });

  // ING-004 AC1
  it("malformed_body_400", async () => {
    const t = await tenant("malformed");
    for (const text of ["not json", '{"v":2,"events":[]}', '{"v":1}', '{"v":1,"events":{}}']) {
      const res = await upload(t, text);
      expect(res.statusCode, text).toBe(400);
      expect(typeof body(res).error).toBe("string");
    }
    expect(await rawBatchCount(t.org)).toBe(0);
  });

  // ING-018 AC1 (the CLI does not trim a doubled slash)
  it("doubled_slash_path", async () => {
    const t = await tenant("slash");
    const res = await post("//worker/metrics/upload", bearer(t), '{"v":1,"events":[]}');
    expect(res.statusCode).toBe(200);
  });

  // ING-019
  it("body_limit_64mb", { timeout: 120_000 }, async () => {
    const t = await tenant("limit");
    const pad = "x".repeat(60_000);
    const events = Array.from({ length: 1000 }, (_, i) =>
      ev(3, { "0": "claude", "1": "installed", "2": pad }, {}, 1730000000 + i),
    );
    const big = batch(events);
    expect(big.length).toBeGreaterThan(60_000_000);
    const ok = await upload(t, big);
    expect(ok.statusCode).toBe(200);
    expect(body(ok)).toEqual({ errors: [] });
    const before = await rawBatchCount(t.org);
    const tooBig = await upload(t, Buffer.alloc(65 * 1024 * 1024, 0x61));
    expect(tooBig.statusCode).toBe(413);
    expect(typeof body(tooBig).error).toBe("string");
    expect(await rawBatchCount(t.org)).toBe(before);
  });
});

describe("metrics upload: auth, person and repo", () => {
  // ING-004 AC2, NFR-009 (auth), B2 scopes
  it("auth", async () => {
    const t = await tenant("auth");
    const none = await post("/worker/metrics/upload", {}, '{"v":1,"events":[]}');
    expect(none.statusCode).toBe(401);
    expect(await rawBatchCount(t.org)).toBe(0);
    // CMP-003: a bad API key is 401 with a JSON body whose `error` is a string
    const bad = await post(
      "/worker/metrics/upload",
      { "x-api-key": `gai_${"z".repeat(40)}` },
      '{"v":1,"events":[]}',
    );
    expect(bad.statusCode).toBe(401);
    expect(typeof body(bad).error).toBe("string");
    // a personal key holds analyze:read only
    const personalCreator: Principal = {
      kind: "user",
      person_id: t.person,
      org: { org_id: t.org, via: { kind: "membership", role: "member" } },
      platform: [],
    };
    const personal = await createKey(
      scratch.stores,
      t.org,
      { name: "p", principal_type: "personal" },
      personalCreator,
      scratch.stores.clock.now(),
    );
    const forbidden = await post(
      "/worker/metrics/upload",
      { "x-api-key": personal.key },
      '{"v":1,"events":[]}',
    );
    expect(forbidden.statusCode).toBe(403);
    // the worker's built-in service key has no metrics:write
    const bootstrap = generateKey().key;
    await ensureBootstrapServiceKey(scratch.stores, bootstrap);
    expect(
      (await post("/worker/metrics/upload", { "x-api-key": bootstrap }, '{"v":1,"events":[]}')).statusCode,
    ).toBe(403);
    const notesOnly = await orgKey(t, ["notes:read"]);
    expect(
      (await post("/worker/metrics/upload", { "x-api-key": notesOnly }, '{"v":1,"events":[]}')).statusCode,
    ).toBe(403);
    // a service key with metrics:write
    const service = await orgKey(t, ["metrics:write"]);
    const ok = await post("/worker/metrics/upload", { "x-api-key": service }, '{"v":1,"events":[]}');
    expect(ok.statusCode).toBe(200);
    expect(await rawBatchCount(t.org)).toBe(1);
  });

  // ING-018 AC (both headers, percent-encoded identity)
  it("both_headers_and_author_identity", async () => {
    const t = await tenant("both");
    const service = await orgKey(t, ["metrics:write"]);
    const res = await upload(t, '{"v":1,"events":[]}', {
      "x-api-key": service,
      "x-author-identity": "Ada%20Lovelace%20%3Cada%40x.test%3E",
    });
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ errors: [] });
  });

  // ING-016 AC1
  it("person_from_user_principal", async () => {
    const t = await tenant("person");
    expect((await upload(t, batch([committed("p1"), ev(2, {}, { "24": "s_p" })]))).statusCode).toBe(200);
    const rows = await ch("SELECT person_id FROM fact_committed FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(rows).toEqual([{ person_id: t.person }]);
    const raw = await ch("SELECT DISTINCT person_id FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(raw).toEqual([{ person_id: t.person }]);
  });

  // ING-016 AC2, IDN-003 (links git-ai event emails)
  it("person_from_author_for_service", async () => {
    const t = await tenant("author");
    const service = await orgKey(t, ["metrics:write"]);
    const ada = await signIn(scratch.stores, {
      email: uniqueEmail("ada"),
      orgs: [{ slug: t.slug, role: "member" }],
    });
    const adaEmail = `ada-${randomBytes(3).toString("hex")}@x.test`;
    const zedEmail = `zed-${randomBytes(3).toString("hex")}@x.test`;
    await scratch.owner.query(
      "INSERT INTO person_emails (email, person_id, source) VALUES ($1, $2, 'manual')",
      [adaEmail, ada.id],
    );
    const events = [
      committed("a1", { "2": `Ada <${adaEmail.toUpperCase()}>` }),
      committed("z1", { "2": `Zed <${zedEmail}>` }),
      committed("n1", {}),
    ];
    const res = await post("/worker/metrics/upload", { "x-api-key": service }, batch(events));
    expect(res.statusCode).toBe(200);
    const rows = await ch(
      "SELECT commit_sha, person_id FROM fact_committed FINAL WHERE org_id = {org:UUID} ORDER BY commit_sha",
      { org: t.org },
    );
    expect(rows).toEqual([
      { commit_sha: "a1", person_id: ada.id },
      { commit_sha: "n1", person_id: null },
      { commit_sha: "z1", person_id: null },
    ]);
    const zed = await pgRows<{ person_id: string | null; source: string }>(
      "SELECT person_id, source FROM person_emails WHERE email = $1",
      [zedEmail],
    );
    expect(zed).toEqual([{ person_id: null, source: "git" }]);
  });

  // ING-017
  it("repo_resolution", async () => {
    const t = await tenant("repo");
    const repoId = await addRepo(t.org, "acme/res-alpha", ["https://github.com/alice/res-alpha-fork"]);
    const events = [
      committed("r1", { "1": "https://github.com/Acme/Res-Alpha" }),
      committed("r2", { "1": "https://github.com/alice/res-alpha-fork" }),
      committed("r3", { "1": "https://github.com/nobody/unknown" }),
    ];
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    const rows = await ch(
      "SELECT commit_sha, repo_id, repo_url FROM fact_committed FINAL WHERE org_id = {org:UUID} ORDER BY commit_sha",
      { org: t.org },
    );
    expect(rows).toEqual([
      { commit_sha: "r1", repo_id: repoId, repo_url: "https://github.com/Acme/Res-Alpha" },
      { commit_sha: "r2", repo_id: repoId, repo_url: "https://github.com/alice/res-alpha-fork" },
      { commit_sha: "r3", repo_id: null, repo_url: "https://github.com/nobody/unknown" },
    ]);
  });

  // ORG-004, 09 section 10 G34 item 6, G39 item 7: two orgs
  it("events_routed_by_repo", async () => {
    const a = await tenant("routeA");
    const b = await tenant("routeB");
    const repoB = await addRepo(b.org, "globex/routed");
    await joinOrg(a, b.org); // R3: only a member of the repo's org routes there (TS25)
    const url = "https://github.com/globex/routed";
    const events = [
      committed("rt1", { "1": url }),
      ev(4, { "0": 1730000100, "1": "ai_agent", "2": "f.ts", "3": 1 }, { "1": url, "24": "s_rt" }),
      ev(7, { "0": 1, "3": ["all"], "5": [0], "15": "amend", "16": [] }, { "1": url, "3": "rt2" }),
      ev(2, {}, { "1": url, "24": "s_rt" }),
      // R4: the token event names the other org's repo, so the "never named" check below is real
      ev(
        9,
        { "0": 1729998000, "5": 5, "10": 1, "11": 0 },
        { "1": url, "20": "claude", "21": "m1", "24": "s_rt" },
      ),
    ];
    const res = await upload(a, batch(events));
    expect(res.statusCode).toBe(200);
    // commit-tied events follow the repo to org B; everything else stays with the uploader
    expect(await count("fact_committed", b.org)).toBe(1);
    expect(await count("fact_checkpoint", b.org)).toBe(1);
    expect(await count("fact_rewrite_committed", b.org)).toBe(1);
    expect(await count("fact_committed", a.org)).toBe(0);
    expect(await count("fact_agent_usage", a.org)).toBe(1);
    expect(await count("fact_agent_usage", b.org)).toBe(0);
    expect(await count("fact_token_usage", a.org)).toBe(1);
    expect(await count("gitai_events_raw", a.org)).toBe(2); // agent usage and token usage
    expect(await count("gitai_events_raw", b.org)).toBe(3); // the raw rows follow the same routing
    const tok = await ch("SELECT repo_id FROM fact_token_usage FINAL WHERE org_id = {org:UUID}", {
      org: a.org,
    });
    expect(tok).toEqual([{ repo_id: null }]); // a repo of another org is never named in this org's rows
    const fc = await ch("SELECT repo_id FROM fact_committed FINAL WHERE org_id = {org:UUID}", { org: b.org });
    expect(fc).toEqual([{ repo_id: repoB }]);
    // the batch is archived under the uploader's org
    expect(await rawBatchCount(a.org)).toBe(1);
    expect(await rawBatchCount(b.org)).toBe(0);
  });
});

describe("metrics upload: archive and exclusion", () => {
  // ING-012 AC2
  it("raw_archive_first", async () => {
    const t = await tenant("blobfail");
    const failing = {
      ...scratch.stores,
      raw: {
        put: () => Promise.reject(AppError.internal("blob down")),
        get: scratch.stores.raw.get.bind(scratch.stores.raw),
      },
    };
    const broken = await createApp(createAppState(failing));
    routes(broken);
    await broken.ready();
    const res = await post("/worker/metrics/upload", bearer(t), batch([committed("bf1")]), broken);
    await broken.close();
    expect(res.statusCode).toBe(500);
    expect(await count("fact_committed", t.org)).toBe(0);
    expect(await count("gitai_events_raw", t.org)).toBe(0);
  });

  // ING-012 AC1, NFR-009
  it("archive_row_on_200", async () => {
    const t = await tenant("archive");
    const text = batch([committed("ar1")]);
    expect((await upload(t, text)).statusCode).toBe(200);
    const rows = await pgRows<{
      id: string;
      blob_key: string;
      size_bytes: number;
      principal_id: string;
      received_at: Date;
    }>(
      "SELECT id, blob_key, size_bytes, principal_id, received_at FROM raw_batches WHERE org_id = $1 AND kind = 'metrics'",
      [t.org],
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.blob_key).toMatch(
      new RegExp(`^raw/${t.org}/metrics/\\d{4}/\\d{2}/\\d{2}/${row?.id ?? ""}\\.json\\.gz$`),
    );
    expect(row?.size_bytes).toBe(Buffer.byteLength(text));
    expect(row?.principal_id).toBe(t.person);
    const stored = await scratch.stores.raw.get(row?.blob_key ?? "");
    expect(Buffer.from(stored).toString("utf8")).toBe(text); // no exclusion: the bytes as received
  });

  // ING-011 AC2, C1
  it("exclusion_before_archive", async () => {
    const t = await tenant("excl");
    await addPatterns(t, ["https://github.com/acme/secret-*"]);
    const events = [
      sessionEvent("https://github.com/acme/secret-app", "SECRET-MARKER-16", "u1"),
      sessionEvent(REPO, "KEEP-MARKER-16", "u2"),
    ];
    const res = await upload(t, batch(events));
    expect(res.statusCode).toBe(200);
    const [row] = await pgRows<{ blob_key: string }>("SELECT blob_key FROM raw_batches WHERE org_id = $1", [
      t.org,
    ]);
    const archived = Buffer.from(await scratch.stores.raw.get(row?.blob_key ?? "")).toString("utf8");
    expect(archived).not.toContain("SECRET-MARKER-16");
    expect(archived).toContain("KEEP-MARKER-16");
    expect(archived).toContain("secret-app"); // metadata is kept
    expect(handedOver()).toEqual([
      { index: 0, excluded: true },
      { index: 1, excluded: false },
    ]);
    const raw = await ch("SELECT values FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(JSON.stringify(raw)).not.toContain("SECRET-MARKER-16");
    expect(JSON.stringify(raw)).not.toContain("KEEP-MARKER-16"); // ING-005: transcript text is never in the raw table
  });

  // ING-011 AC3, AC4, 09 section 10 G26
  it("exclusion_via_alias", async () => {
    const t = await tenant("alias");
    await addPatterns(t, ["*/acme/secret*"]);
    await addRepo(t.org, "acme/secret", ["https://github.com/alice/secret"]);
    const events = [
      sessionEvent("https://github.com/alice/secret", "SECRET-MARKER-16", "u1"),
      sessionEvent(null, "NO-REPO-MARKER", "u2"),
      sessionEvent("https://github.com/alice/other", "OTHER-MARKER", "u3"),
    ];
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    const [row] = await pgRows<{ blob_key: string }>("SELECT blob_key FROM raw_batches WHERE org_id = $1", [
      t.org,
    ]);
    const archived = Buffer.from(await scratch.stores.raw.get(row?.blob_key ?? "")).toString("utf8");
    expect(archived).not.toContain("SECRET-MARKER-16");
    expect(archived).toContain("NO-REPO-MARKER");
    expect(archived).toContain("OTHER-MARKER");
    expect(handedOver()).toEqual([
      { index: 0, excluded: true },
      { index: 1, excluded: false },
      { index: 2, excluded: false },
    ]);
  });

  // ING-011, 09 section 10 G37 item 7
  it("exclusion_uses_the_repo_org_list_only", async () => {
    const a = await tenant("exA");
    const b = await tenant("exB");
    await joinOrg(a, b.org);
    await addRepo(b.org, "globex/hidden");
    await addRepo(b.org, "globex/visible");
    await addPatterns(a, ["*/visible"]); // the uploader's list does not apply to a known repo of another org
    await addPatterns(b, ["*/hidden"]);
    const events = [
      sessionEvent("https://github.com/globex/hidden", "HIDDEN-MARKER", "u1"),
      sessionEvent("https://github.com/globex/visible", "VISIBLE-MARKER", "u2"),
      sessionEvent("https://github.com/unknown/visible", "UNKNOWN-REPO-MARKER", "u3"),
    ];
    expect((await upload(a, batch(events))).statusCode).toBe(200);
    expect(handedOver()).toEqual([
      { index: 0, excluded: true },
      { index: 1, excluded: false },
      { index: 2, excluded: true }, // no known repo: the uploader's list
    ]);
  });

  // ING-010, C1: replay re-ingests the archived (already filtered) bytes
  it("replay_mode", async () => {
    const t = await tenant("replay");
    expect((await upload(t, await fixture("all_event_ids"))).statusCode).toBe(200);
    const [row] = await pgRows<{ id: string; blob_key: string }>(
      "SELECT id, blob_key FROM raw_batches WHERE org_id = $1",
      [t.org],
    );
    const archived = await scratch.stores.raw.get(row?.blob_key ?? "");
    const before = await ch(
      "SELECT event_hash, batch_id FROM gitai_events_raw FINAL WHERE org_id = {org:UUID} ORDER BY event_hash",
      { org: t.org },
    );
    const outcome = await ingestMetricsBody(
      scratch.stores,
      principalOf(t),
      null,
      archived,
      false,
      row?.id ?? "",
    );
    expect(outcome.batch_id).toBe(row?.id);
    expect(outcome.stored).toBe(9);
    expect(await rawBatchCount(t.org)).toBe(1);
    const after = await ch(
      "SELECT event_hash, batch_id FROM gitai_events_raw FINAL WHERE org_id = {org:UUID} ORDER BY event_hash",
      { org: t.org },
    );
    expect(after).toEqual(before);
    expect(after.every((r) => r.batch_id === row?.id)).toBe(true);
    await expect(
      ingestMetricsBody(scratch.stores, principalOf(t), null, archived, false, null),
    ).rejects.toMatchObject({ kind: "bad_request" });
    await expect(
      ingestMetricsBody(
        scratch.stores,
        principalOf(t),
        null,
        new TextEncoder().encode("nope"),
        false,
        row?.id ?? "",
      ),
    ).rejects.toBeInstanceOf(IngestError);
  });

  // ING-005
  it("raw_session_event_has_no_text", async () => {
    const t = await tenant("rawtext");
    expect((await upload(t, batch([sessionEvent(REPO, "TRANSCRIPT-TEXT-16", "u1")]))).statusCode).toBe(200);
    const rows = await ch(
      "SELECT values FROM gitai_events_raw FINAL WHERE org_id = {org:UUID} AND event_id = 5",
      { org: t.org },
    );
    expect(rows).toHaveLength(1);
    const values = z.record(z.string(), z.unknown()).parse(JSON.parse(String(rows[0]?.values)));
    expect(values["0"]).toBeNull();
    expect(values["1"]).toBe("u1");
  });

  // ING-005, ING-011 (T17 gets the inputs)
  it("session_events_handed_over", async () => {
    const t = await tenant("handover");
    const events = [
      committed("h1"),
      ev(2, {}, { "24": "s_h" }),
      sessionEvent(REPO, "one", "u1"),
      ev(2, {}, { "24": "s_h2" }),
      sessionEvent(REPO, "two", "u2"),
    ];
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    const calls = vi.mocked(write).mock.calls;
    expect(calls).toHaveLength(1);
    const [stores, p, inputs] = calls[0] ?? [];
    expect(stores).toBeDefined();
    expect(p).toMatchObject({ person_id: t.person, org_id: t.org, is_service: false });
    expect(inputs?.map((i) => i.index)).toEqual([2, 4]);
    expect(inputs?.[0]).toMatchObject({
      repo_url: REPO,
      person_id: t.person,
      excluded: false,
      attrs: { session_id: "s_sess1", tool: "claude" },
    });
    expect(inputs?.[0]?.event_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(inputs?.[0]?.event_ts.toISOString()).toBe("2024-10-27T03:33:24.000Z");
  });

  // ORG-021 (a pending person's upload is never ingested; T48 replaces the hold)
  it("pending_upload_is_not_ingested", async () => {
    const t = await tenant("pending");
    const slug = t.slug;
    const email = uniqueEmail("pend");
    const person = await signIn(scratch.stores, { email, pending_org: slug });
    const token = await insertToken(scratch, person.id);
    const res = await post(
      "/worker/metrics/upload",
      { authorization: `Bearer ${token}` },
      batch([committed("pe1")]),
    );
    expect([200, 403]).toContain(res.statusCode);
    expect(await count("fact_committed", t.org)).toBe(0);
    expect(await count("gitai_events_raw", t.org)).toBe(0);
    const live = await pgRows<{ n: string }>(
      "SELECT count(*)::text AS n FROM raw_batches WHERE org_id = $1 AND kind = 'metrics' AND held_for_person_id IS NULL",
      [t.org],
    );
    expect(live[0]?.n).toBe("0");
  });
});

describe("org routing, transcripts and logs (review notes R2 to R6)", () => {
  // R3 (TS25): an uploader never writes into an org they do not belong to
  it("non_member_cannot_write_into_another_org", async () => {
    const a = await tenant("nmA");
    const b = await tenant("nmB");
    await addRepo(b.org, "globex/private-routed");
    const url = "https://github.com/globex/private-routed";
    const events = [
      committed("nm1", { "1": url }),
      ev(4, { "0": 1730000100, "1": "ai_agent", "2": "f.ts", "3": 1 }, { "1": url, "24": "s_nm" }),
      ev(7, { "0": 1, "3": ["all"], "5": [0], "15": "amend", "16": [] }, { "1": url, "3": "nm2" }),
    ];
    expect((await upload(a, batch(events))).statusCode).toBe(200);
    for (const tbl of ["fact_committed", "fact_checkpoint", "fact_rewrite_committed", "gitai_events_raw"]) {
      expect(await count(tbl, b.org), tbl).toBe(0);
    }
    expect(await count("fact_committed", a.org)).toBe(1);
    expect(await count("fact_checkpoint", a.org)).toBe(1);
    expect(await count("fact_rewrite_committed", a.org)).toBe(1);
    expect(await count("gitai_events_raw", a.org)).toBe(3);
    const rows = await ch("SELECT repo_id, repo_url FROM fact_committed FINAL WHERE org_id = {org:UUID}", {
      org: a.org,
    });
    expect(rows).toEqual([{ repo_id: null, repo_url: url }]);
  });

  // R3: a person-less service key keeps the earlier behaviour (the repo's org)
  it("service_key_routes_to_the_repo_org", async () => {
    const a = await tenant("svcA");
    const b = await tenant("svcB");
    await addRepo(b.org, "globex/svc-routed");
    const key = await orgKey(a, ["metrics:write"]);
    const res = await post(
      "/worker/metrics/upload",
      { "x-api-key": key },
      batch([committed("sv1", { "1": "https://github.com/globex/svc-routed" })]),
    );
    expect(res.statusCode).toBe(200);
    expect(await count("fact_committed", b.org)).toBe(1);
    expect(await count("fact_committed", a.org)).toBe(0);
  });

  // R3, ING-011: a non-member's event stays in its own org, but the repo org's list still protects the repo
  it("exclusion_non_member_uses_both_lists", async () => {
    const a = await tenant("nmxA");
    const b = await tenant("nmxB");
    await addRepo(b.org, "globex/nmx-hidden");
    await addPatterns(b, ["*/nmx-hidden"]);
    const events = [sessionEvent("https://github.com/globex/nmx-hidden", "HIDDEN-NMX", "u1")];
    expect((await upload(a, batch(events))).statusCode).toBe(200);
    expect(handedOver()).toEqual([{ index: 0, excluded: true }]);
  });

  // R2 (TS25): OtelTrace position 0 is never in the raw table
  it("otel_trace_raw_has_no_text", async () => {
    const t = await tenant("otelraw");
    expect((await upload(t, batch([otelEvent(REPO, "OTEL-TEXT-16", "o1")]))).statusCode).toBe(200);
    const rows = await ch(
      "SELECT values FROM gitai_events_raw FINAL WHERE org_id = {org:UUID} AND event_id = 6",
      {
        org: t.org,
      },
    );
    expect(rows).toHaveLength(1);
    const values = z.record(z.string(), z.unknown()).parse(JSON.parse(String(rows[0]?.values)));
    expect(values["0"]).toBeNull();
    expect(values["1"]).toBe("o1");
  });

  // R2, R4, ING-011: an excluded repo's OtelTrace is redacted before the archive too
  it("otel_trace_exclusion", async () => {
    const t = await tenant("otelex");
    await addPatterns(t, ["https://github.com/acme/secret-*"]);
    const events = [
      otelEvent("https://github.com/acme/secret-app", "OTEL-SECRET-16", "o1"),
      otelEvent(REPO, "OTEL-KEEP-16", "o2"),
    ];
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    const [row] = await pgRows<{ blob_key: string }>("SELECT blob_key FROM raw_batches WHERE org_id = $1", [
      t.org,
    ]);
    const archived = Buffer.from(await scratch.stores.raw.get(row?.blob_key ?? "")).toString("utf8");
    expect(archived).not.toContain("OTEL-SECRET-16");
    expect(archived).toContain("OTEL-KEEP-16");
    const raw = await ch("SELECT values FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(JSON.stringify(raw)).not.toContain("OTEL-SECRET-16");
    expect(JSON.stringify(raw)).not.toContain("OTEL-KEEP-16");
  });

  // R1, ING-011: the client's URL forms are normalised before the glob is tried; an over-long URL fails closed
  it("exclusion_url_forms", async () => {
    const t = await tenant("forms");
    await addPatterns(t, ["https://github.com/acme/secret-*"]);
    const urls = [
      "git@github.com:acme/secret-one.git",
      "https://user:pw@github.com:443/Acme/Secret-Two/",
      "ssh://git@github.com/acme/secret-three.git",
      `https://github.com/acme/${"x".repeat(3000)}`,
      "https://github.com/acme/open",
    ];
    const events = urls.map((u, i) => sessionEvent(u, `FORM-${String(i)}`, `u${String(i)}`));
    expect((await upload(t, batch(events))).statusCode).toBe(200);
    expect(handedOver().map((h) => h.excluded)).toEqual([true, true, true, true, false]);
  });

  // PRV-019 AC1, AC2: neither credentials nor transcript text reach the logs
  it("no_secrets_or_content_in_logs", async () => {
    const t = await tenant("logsafe");
    const lines: string[] = [];
    const log = createLogger("gitai", "debug", {
      write(chunk: string): void {
        lines.push(chunk);
      },
    });
    const logged = await createApp(createAppState({ ...scratch.stores, log }));
    routes(logged);
    await logged.ready();
    const events = [
      sessionEvent(REPO, "LOG-MARKER-TRANSCRIPT", "u1"),
      committed("lg1", { "2": "Marker Name <m@x.test>" }),
    ];
    const res = await post("/worker/metrics/upload", bearer(t), batch(events), logged);
    const logs = await post(
      "/worker/logs/upload",
      bearer(t),
      JSON.stringify({
        version: 1,
        events: [
          { kind: "log", timestamp: "2026-12-03T10:00:00Z", level: "info", message: "LOG-MARKER-MESSAGE" },
        ],
      }),
      logged,
    );
    await logged.close();
    expect([res.statusCode, logs.statusCode]).toEqual([200, 200]);
    const all = lines.join("\n");
    expect(all).toContain("metrics ingest");
    for (const secret of [
      t.token,
      "LOG-MARKER-TRANSCRIPT",
      "LOG-MARKER-MESSAGE",
      "Marker Name",
      "commit_subject",
    ]) {
      expect(all).not.toContain(secret);
    }
  });

  // R6: client-supplied strings are capped before storage
  it("client_strings_are_capped", async () => {
    const t = await tenant("caps");
    const long = "d".repeat(129);
    await upload(t, batch([committed("cp1")]), {
      "x-distinct-id": long,
      "user-agent": `git-ai/${"9".repeat(200)}`,
    });
    const none = await pgRows<{ n: string }>(
      "SELECT count(*)::text AS n FROM client_installs WHERE org_id = $1",
      [t.org],
    );
    expect(none[0]?.n).toBe("0");
    const id = "d".repeat(128);
    await upload(t, batch([committed("cp2")]), {
      "x-distinct-id": id,
      "user-agent": `git-ai/${"9".repeat(200)}`,
    });
    const rows = await pgRows<{ install_id: string; git_ai_version: string }>(
      "SELECT install_id, git_ai_version FROM client_installs WHERE org_id = $1",
      [t.org],
    );
    expect(rows).toEqual([{ install_id: id, git_ai_version: "1.7.7" }]); // the long version is dropped, attribute 0 is used
    const raw = await ch(
      "SELECT DISTINCT length(install_id) AS n FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}",
      { org: t.org },
    );
    expect(raw.map((r) => Number(r.n)).sort()).toEqual([0, 128]);
  });

  it("log_message_and_fields_are_capped", async () => {
    const t = await tenant("logcaps");
    const events = [
      {
        kind: "log",
        timestamp: "2026-12-03T10:00:00Z",
        level: "info",
        message: "m".repeat(20_000),
        fields: { k: "v".repeat(20_000) },
      },
      { kind: "log", timestamp: "2026-12-03T10:00:01Z", level: "info", message: "short", fields: { k: "v" } },
    ];
    const res = await post(
      "/worker/logs/upload",
      bearer(t),
      JSON.stringify({ version: 1, install_id: "i".repeat(200), events }),
    );
    expect(res.statusCode).toBe(200);
    const rows = await ch(
      "SELECT length(message) AS m, length(fields) AS f, install_id, fields FROM cli_logs FINAL WHERE org_id = {org:UUID} ORDER BY event_ts",
      { org: t.org },
    );
    expect(Number(rows[0]?.m)).toBe(8192);
    expect(Number(rows[0]?.f)).toBeLessThanOrEqual(8192);
    expect(rows[0]?.fields).toBe('{"truncated":true}');
    expect(rows[1]).toMatchObject({ m: "5", fields: '{"k":"v"}' });
    expect(rows[0]?.install_id).toBe(""); // an over-long install id in the body is dropped
  });
});

describe("client installs and logs", () => {
  // ING-015 AC1
  it("client_install_upsert", async () => {
    const t = await tenant("install");
    const id = `D-${randomBytes(4).toString("hex")}`;
    const res = await upload(t, batch([committed("ci1")]), {
      "x-distinct-id": id,
      "user-agent": "git-ai/1.7.6",
    });
    expect(res.statusCode).toBe(200);
    const rows = await pgRows<{
      git_ai_version: string;
      person_id: string;
      last_metrics_at: Date | null;
      last_seen_at: Date | null;
    }>(
      "SELECT git_ai_version, person_id, last_metrics_at, last_seen_at FROM client_installs WHERE org_id = $1 AND install_id = $2",
      [t.org, id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ git_ai_version: "1.7.6", person_id: t.person });
    expect(rows[0]?.last_metrics_at).not.toBeNull();
    expect(rows[0]?.last_seen_at).not.toBeNull();
    // gitai_events_raw carries the install id
    const raw = await ch("SELECT DISTINCT install_id FROM gitai_events_raw FINAL WHERE org_id = {org:UUID}", {
      org: t.org,
    });
    expect(raw).toEqual([{ install_id: id }]);
    // no usable User-Agent: the first event's attribute 0 is used
    const id2 = `D-${randomBytes(4).toString("hex")}`;
    await upload(t, batch([committed("ci2")]), { "x-distinct-id": id2, "user-agent": "curl/8" });
    const second = await pgRows<{ git_ai_version: string }>(
      "SELECT git_ai_version FROM client_installs WHERE org_id = $1 AND install_id = $2",
      [t.org, id2],
    );
    expect(second).toEqual([{ git_ai_version: "1.7.7" }]);
  });

  function logsBody(install: string): string {
    return JSON.stringify({
      version: 1,
      git_ai_version: "1.7.6",
      daemon_id: "daemon-1",
      install_id: install,
      events: [
        {
          id: "e1",
          kind: "heartbeat",
          timestamp: "2026-12-03T10:00:00Z",
          level: "info",
          target: "git_ai::daemon",
          message: "alive",
          fields: { uptime_seconds: 5, os: "macos", arch: "arm64" },
        },
        {
          id: "e2",
          kind: "log",
          timestamp: "2026-12-03T10:00:01.250Z",
          level: "warn",
          message: "something",
          fields: { k: "v" },
        },
        { id: "e3", kind: "log", timestamp: "2026-12-03T10:00:02Z", level: "loud", message: "bad level" },
      ],
    });
  }

  // ING-014, CMP-014
  it("logs_upload", async () => {
    const t = await tenant("logs");
    const install = `L-${randomBytes(4).toString("hex")}`;
    const res = await post("/worker/logs/upload", bearer(t), logsBody(install));
    expect(res.statusCode).toBe(200);
    expect(body(res)).toEqual({ accepted: 2, dropped: 1, enqueued: true });
    const rows = await ch(
      "SELECT kind, level, message, target, install_id, daemon_id, git_ai_version, toString(event_ts) AS ts, fields FROM cli_logs FINAL WHERE org_id = {org:UUID} ORDER BY event_ts",
      { org: t.org },
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: "heartbeat",
      level: "info",
      target: "git_ai::daemon",
      install_id: install,
      daemon_id: "daemon-1",
      git_ai_version: "1.7.6",
      ts: "2026-12-03 10:00:00.000",
    });
    expect(rows[1]).toMatchObject({
      kind: "log",
      level: "warn",
      ts: "2026-12-03 10:00:01.250",
      fields: '{"k":"v"}',
    });
    const inst = await pgRows<{ os: string; git_ai_version: string }>(
      "SELECT os, git_ai_version FROM client_installs WHERE org_id = $1 AND install_id = $2",
      [t.org, install],
    );
    expect(inst).toEqual([{ os: "macos", git_ai_version: "1.7.6" }]);
    expect(await rawBatchCount(t.org, "logs")).toBe(1);
    // the archive holds the batch as received
    const [row] = await pgRows<{ blob_key: string }>(
      "SELECT blob_key FROM raw_batches WHERE org_id = $1 AND kind = 'logs'",
      [t.org],
    );
    expect(Buffer.from(await scratch.stores.raw.get(row?.blob_key ?? "")).toString("utf8")).toBe(
      logsBody(install),
    );
  });

  // CMP-014
  it("logs_idempotent_resend", async () => {
    const t = await tenant("logsidem");
    const install = `L-${randomBytes(4).toString("hex")}`;
    expect((await post("/worker/logs/upload", bearer(t), logsBody(install))).statusCode).toBe(200);
    expect((await post("/worker/logs/upload", bearer(t), logsBody(install))).statusCode).toBe(200);
    expect(await count("cli_logs", t.org)).toBe(2);
  });

  // ING-004 (logs)
  it("logs_malformed_and_auth", async () => {
    const t = await tenant("logsbad");
    expect((await post("/worker/logs/upload", bearer(t), "nope")).statusCode).toBe(400);
    expect((await post("/worker/logs/upload", bearer(t), '{"version":1}')).statusCode).toBe(400);
    expect((await post("/worker/logs/upload", {}, '{"version":1,"events":[]}')).statusCode).toBe(401);
    const noScope = await orgKey(t, ["metrics:write"]);
    expect(
      (await post("/worker/logs/upload", { "x-api-key": noScope }, '{"version":1,"events":[]}')).statusCode,
    ).toBe(403);
    expect(await rawBatchCount(t.org, "logs")).toBe(0);
    const empty = await post("/worker/logs/upload", bearer(t), '{"version":1,"events":[]}');
    expect(body(empty)).toEqual({ accepted: 0, dropped: 0, enqueued: true });
  });
});

describe("speed", () => {
  // Skipped on purpose (task file, Rules and edge cases): a wall-clock budget is not stable on a shared machine.
  it.skip("benchmark: a 1000-event batch is processed in under 300 ms on the dev stack", async () => {
    const t = await tenant("bench");
    const events = Array.from({ length: 1000 }, (_, i) => committed(`bench${String(i)}`));
    const started = performance.now();
    const res = await upload(t, batch(events));
    expect(res.statusCode).toBe(200);
    expect(performance.now() - started).toBeLessThan(300);
  });
});
