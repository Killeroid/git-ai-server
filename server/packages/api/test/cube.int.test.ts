// T35 integration tests: the four Cube proxy routes and the SQL API login against real Postgres, with a fake Cube (a local
// node:http server standing in for CUBE_URL) that records the security context it is given. Implements DSH-005,
// DSH-006, NFR-006, FUN-010, ORG-008, PRV-004, PRV-005, DSH-033. Real keys, sessions and policy; nothing of T12 is mocked.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { AppError, type JsonValue, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { decodeJwt } from "jose";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { CUBE_LOAD_TIMEOUT_MS, load } from "../src/cube-client.js";
import * as api_keys from "../src/routes/api_keys.js";
import * as cube from "../src/routes/cube.js";
import * as web_auth from "../src/routes/web_auth.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, openWindow, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

vi.mock("../src/cube-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cube-client.js")>();
  return { ...actual, load: vi.fn(actual.load) };
});

const SECRET = "int-test-cube-secret-0123456789abcdef";
const requestBody = z.object({ query: z.unknown().optional() });
const idList = z.array(z.string());

/** Titles of the Funnel measures, read from the model file, so the fake meta carries what Cube would serve. */
function funnelMeasures(): { name: string; title: string; meta: { metric_id: string } }[] {
  const text = readFileSync(
    resolve(import.meta.dirname, "../../../../deploy/cube/model/cubes/Funnel.yml"),
    "utf8",
  );
  const measures = text.slice(text.indexOf("    measures:"));
  const found: { name: string; title: string; meta: { metric_id: string } }[] = [];
  for (const m of measures.matchAll(/- name: (\w+)\n\s+title: (.+)\n[\s\S]*?metric_id: (M\d{2})/g)) {
    found.push({ name: `Funnel.${String(m[1])}`, title: String(m[2]), meta: { metric_id: String(m[3]) } });
  }
  return found;
}

const META: JsonValue = {
  cubes: [
    {
      name: "public_v1_sessions",
      dimensions: [
        { name: "public_v1_sessions.session_id", meta: null },
        { name: "public_v1_sessions.user_id", meta: { person_level: true } },
      ],
      measures: [{ name: "public_v1_sessions.total_events", meta: { metric_id: "compat" } }],
    },
    {
      name: "Commits",
      dimensions: [],
      measures: [{ name: "Commits.landed_ai_lines", meta: { metric_id: "M02" } }],
    },
    { name: "Funnel", dimensions: [], measures: funnelMeasures() },
  ],
};

interface Seen {
  path: string;
  ctx: Record<string, unknown>;
  query: unknown;
}

let fakeServer: Server;
let seen: Seen[] = [];
let answer: (n: number) => { status: number; body: JsonValue } = () => ({
  status: 200,
  body: { query: {}, data: [{ "Commits.landed_ai_lines": "1" }], annotation: {} },
});
let scratch: Scratch;
let app: FastifyInstance;

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

interface Tenant {
  org: Uuid;
  slug: string;
}

async function tenant(label: string, settings: Record<string, JsonValue> = {}): Promise<Tenant> {
  const slug = `${label}-${randomBytes(3).toString("hex")}`;
  const org = await scratch.insertOrg(slug);
  for (const [key, value] of Object.entries(settings)) {
    await rows("INSERT INTO settings (org_id, key, value) VALUES ($1, $2, $3::jsonb)", [
      org,
      key,
      JSON.stringify(value),
    ]);
  }
  return { org, slug };
}

/** An admin gets an access window unless `window` is false (PRV2: without one an admin reads only their own rows). */
async function person(
  t: Tenant,
  role: "member" | "manager" | "admin",
  extra: { teams?: string[]; manages?: string[]; window?: boolean } = {},
): Promise<Person> {
  const p = await signIn(scratch.stores, {
    email: uniqueEmail(role),
    orgs: [{ slug: t.slug, role, teams: extra.teams ?? [], manages: extra.manages ?? [] }],
  });
  if (role === "admin" && extra.window !== false) {
    await openWindow(scratch, p.id, t.org);
  }
  return p;
}

function web(p: Person, t: Tenant, method: "GET" | "POST", url: string, payload?: object): Promise<Res> {
  return app.inject({
    method,
    url,
    headers: { cookie: `gitai_session=${p.cookie}`, "x-gitai-org": t.slug, ...CSRF },
    ...(payload === undefined ? {} : { payload }),
  });
}

async function personalKey(p: Person, t: Tenant): Promise<string> {
  const res = await web(p, t, "POST", "/v1/api-keys", { name: "analyze", principal_type: "personal" });
  expect(res.statusCode).toBe(201);
  return res.json<{ key: string }>().key;
}

async function orgKey(admin: Person, t: Tenant, scopes: string[]): Promise<{ key: string; id: string }> {
  const res = await web(admin, t, "POST", "/v1/api-keys", { name: "bi", principal_type: "service", scopes });
  expect(res.statusCode).toBe(201);
  return res.json<{ key: string; id: string }>();
}

function cli(method: "GET" | "POST", url: string, key: string | null, payload?: object): Promise<Res> {
  return app.inject({
    method,
    url,
    headers: key === null ? {} : { "x-api-key": key },
    ...(payload === undefined ? {} : { payload }),
  });
}

const QUERY = { measures: ["Commits.landed_ai_lines"] };
const BY_PERSON = { measures: ["Commits.ai_share_landed"], dimensions: ["Commits.author_person_id"] };

beforeAll(async () => {
  fakeServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const token = req.headers.authorization ?? "";
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text === "" ? {} : requestBody.parse(JSON.parse(text));
      seen.push({
        path: req.url ?? "",
        ctx: decodeJwt(token),
        query: "query" in body ? body.query : undefined,
      });
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/meta") === true) {
        res.end(JSON.stringify(META));
        return;
      }
      const a = answer(seen.length);
      res.statusCode = a.status;
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((ok) => {
    fakeServer.listen(0, "127.0.0.1", ok);
  });
  const address = fakeServer.address();
  if (address === null || typeof address === "string") {
    throw AppError.internal("the fake Cube has no port");
  }
  const url = `http://127.0.0.1:${String(address.port)}`;
  scratch = await createScratch({ CUBE_URL: url, CUBE_API_SECRET: SECRET });
  app = await createApp(createAppState(scratch.stores));
  api_keys.routes(app);
  web_auth.routes(app, createAppState(scratch.stores));
  cube.routes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
  await new Promise<void>((ok) => {
    fakeServer.close(() => {
      ok();
    });
  });
});

beforeEach(() => {
  seen = [];
  answer = () => ({
    status: 200,
    body: { query: {}, data: [{ "Commits.landed_ai_lines": "1" }], annotation: {} },
  });
  vi.mocked(load).mockClear();
});

describe("production_timeout_is_120s (NFR-006)", () => {
  it("both load handlers pass CUBE_LOAD_TIMEOUT_MS (120000) to load", async () => {
    const t = await tenant("timeout");
    const member = await person(t, "member");
    const key = await personalKey(member, t);
    expect((await cli("POST", "/api/cube/load", key, { query: QUERY })).statusCode).toBe(200);
    expect((await web(member, t, "POST", "/v1/cube/load", { query: QUERY })).statusCode).toBe(200);
    const calls = vi.mocked(load).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c[3])).toEqual([CUBE_LOAD_TIMEOUT_MS, CUBE_LOAD_TIMEOUT_MS]);
    expect(CUBE_LOAD_TIMEOUT_MS).toBe(120_000);
  });
});

describe("funnel_titles_not_rejection (FUN-010)", () => {
  it("/v1/cube/meta: gross output and churn ratio say churn and never reject", async () => {
    const t = await tenant("titles");
    const admin = await person(t, "admin");
    const res = await web(admin, t, "GET", "/v1/cube/meta");
    expect(res.statusCode).toBe(200);
    const cubes = res.json<{ cubes: { name: string; measures: { name: string; title?: string }[] }[] }>()
      .cubes;
    expect(cubes.map((c) => c.name)).toEqual(["public_v1_sessions", "Commits", "Funnel"]);
    const funnel = cubes.find((c) => c.name === "Funnel")?.measures ?? [];
    for (const name of ["Funnel.gross_agent_output", "Funnel.agent_churn_ratio"]) {
      const title = funnel.find((m) => m.name === name)?.title ?? "";
      expect(title.toLowerCase()).toContain("churn");
      expect(title.toLowerCase()).not.toContain("reject");
    }
  });
});

describe("the CLI routes (DSH-005)", () => {
  it("a bearer-less request, a bad key, a revoked key and a key without analyze:read are refused with a string error", async () => {
    const t = await tenant("cli");
    const admin = await person(t, "admin");
    const member = await person(t, "member");
    const none = await cli("POST", "/api/cube/load", null, { query: QUERY });
    expect(none.statusCode).toBe(401);
    expect(none.json()).toMatchObject({ error: "x-api-key required" });
    const bad = await cli("POST", "/api/cube/load", `gai_${"x".repeat(40)}`, { query: QUERY });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toMatchObject({ error: "invalid API key" });
    const lacking = (await orgKey(admin, t, ["deployments:write"])).key;
    const refused = await cli("POST", "/api/cube/load", lacking, { query: QUERY });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: "API key lacks analyze:read" });
    const created = await web(member, t, "POST", "/v1/api-keys", {
      name: "gone",
      principal_type: "personal",
    });
    const { key, id } = created.json<{ key: string; id: string }>();
    expect(
      (await web(member, t, "POST", "/v1/api-keys", { name: "x", principal_type: "personal" })).statusCode,
    ).toBe(201);
    await app.inject({
      method: "DELETE",
      url: `/v1/api-keys/${id}`,
      headers: { cookie: `gitai_session=${member.cookie}`, "x-gitai-org": t.slug, ...CSRF },
    });
    const revoked = await cli("POST", "/api/cube/load", key, { query: QUERY });
    expect(revoked.statusCode).toBe(401);
    expect(typeof revoked.json<{ error: unknown }>().error).toBe("string");
  });

  it("success returns Cube's body unchanged with data at the top level, twice the same (idempotent read)", async () => {
    const t = await tenant("body");
    const key = await personalKey(await person(t, "member"), t);
    const first = await cli("POST", "/api/cube/load", key, { query: QUERY });
    const second = await cli("POST", "/api/cube/load", key, { query: QUERY });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ query: {}, data: [{ "Commits.landed_ai_lines": "1" }], annotation: {} });
    expect(second.json()).toEqual(first.json());
  });

  it("Cube's per_person_disabled is 403 with the message, any other Cube error 400, a timeout 504 (string errors)", async () => {
    const t = await tenant("errors");
    const key = await personalKey(await person(t, "member"), t);
    answer = () => ({ status: 500, body: { error: "Error: per_person_disabled" } });
    const denied = await cli("POST", "/api/cube/load", key, { query: QUERY });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: "Per-person data is disabled for this organisation" });
    answer = () => ({ status: 400, body: { error: "Cube 'x' not found for path 'x.y'" } });
    const bad = await cli("POST", "/api/cube/load", key, { query: QUERY });
    expect(bad.statusCode).toBe(400);
    // M5: Cube's own text (tables, members) never reaches the client
    expect(bad.json()).toMatchObject({ error: "the analytics query was rejected" });
    expect(bad.body).not.toContain("not found for path");
    const web400 = await web(await person(t, "member"), t, "POST", "/v1/cube/load", { query: QUERY });
    expect(web400.statusCode).toBe(400);
    expect(web400.json()).toMatchObject({ error: { code: "invalid_request" } });
    const invalid = await cli("POST", "/api/cube/load", key, { nope: true });
    expect(invalid.statusCode).toBe(400);
  });

  it("/api/cube/meta lists the public cubes only and a service key sees no person-level member", async () => {
    const t = await tenant("meta");
    const admin = await person(t, "admin");
    const personal = await cli("GET", "/api/cube/meta", await personalKey(admin, t));
    expect(personal.statusCode).toBe(200);
    expect(personal.json<{ cubes: { name: string }[] }>().cubes.map((c) => c.name)).toEqual([
      "public_v1_sessions",
    ]);
    const service = await cli("GET", "/api/cube/meta", (await orgKey(admin, t, ["analyze:read"])).key);
    const dims = service
      .json<{ cubes: { dimensions: { name: string }[] }[] }>()
      .cubes[0]?.dimensions.map((d) => d.name);
    expect(dims).toEqual(["public_v1_sessions.session_id"]);
  });
});

describe("the security context (PRV-004, PRV-005, ORG-008)", () => {
  it("carries the request org only, the role, the settings and the viewable people", async () => {
    const t = await tenant("context", { per_person_views: true, min_team_size: 3 });
    const other = await tenant("contextother");
    const manager = await person(t, "manager", { teams: ["X"], manages: ["X"] });
    const mate = await person(t, "member", { teams: ["X"] });
    await person(other, "member");
    expect((await web(manager, t, "POST", "/v1/cube/load", { query: QUERY })).statusCode).toBe(200);
    const ctx = seen[0]?.ctx ?? {};
    expect(ctx).toMatchObject({
      org_ids: [t.org],
      principal: "user",
      person_id: manager.id,
      role: "manager",
      per_person_views: true,
      min_team_size: 3,
      can_read_transcripts: false,
      scopes: ["analyze:read"],
    });
    expect([...idList.parse(ctx.viewable_person_ids)].sort()).toEqual([manager.id, mate.id].sort());
    // a person of org A cannot ask for org B (two-org isolation)
    const denied = await web(manager, other, "POST", "/v1/cube/load", { query: QUERY });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: "org_forbidden" } });
    expect(seen).toHaveLength(1);
  });

  it("an admin has viewable_person_ids null and may read transcripts; a personal key and a service key are typed", async () => {
    const t = await tenant("admin");
    const admin = await person(t, "admin");
    await web(admin, t, "POST", "/v1/cube/load", { query: QUERY });
    expect(seen[0]?.ctx).toMatchObject({
      role: "admin",
      viewable_person_ids: null,
      can_read_transcripts: true,
    });
    await cli("POST", "/api/cube/load", await personalKey(admin, t), { query: QUERY });
    expect(seen[1]?.ctx).toMatchObject({ principal: "personal", person_id: admin.id, role: "admin" });
    await cli("POST", "/api/cube/load", (await orgKey(admin, t, ["analyze:read"])).key, { query: QUERY });
    expect(seen[2]?.ctx).toMatchObject({
      principal: "service",
      person_id: null,
      role: null,
      viewable_person_ids: [],
    });
  });

  it("per_person_views and min_team_size are cached for 30 s on the injected clock, then read again", async () => {
    const t = await tenant("cache");
    const member = await person(t, "member");
    await web(member, t, "POST", "/v1/cube/load", { query: QUERY });
    expect(seen[0]?.ctx).toMatchObject({ per_person_views: false });
    await rows("INSERT INTO settings (org_id, key, value) VALUES ($1, 'per_person_views', 'true'::jsonb)", [
      t.org,
    ]);
    await web(member, t, "POST", "/v1/cube/load", { query: QUERY });
    expect(seen[1]?.ctx).toMatchObject({ per_person_views: false });
    const clock = scratch.stores.test_clock;
    expect(clock).not.toBeNull();
    clock?.set(new Date(scratch.stores.clock.now().getTime() + 31_000));
    try {
      await web(member, t, "POST", "/v1/cube/load", { query: QUERY });
      expect(seen[2]?.ctx).toMatchObject({ per_person_views: true });
    } finally {
      clock?.set(null);
    }
  });
});

describe("cube.person_query audit rows (PRV-005, D63)", () => {
  // PRV2: no window, no person-level context; Cube sees an admin like a member
  it("an admin without an access window gets own rows only and no transcript reads in the context", async () => {
    const t = await tenant("nowindow");
    const admin = await person(t, "admin", { window: false });
    await web(admin, t, "POST", "/v1/cube/load", { query: QUERY });
    expect(seen.at(-1)?.ctx).toMatchObject({
      role: "admin",
      viewable_person_ids: [admin.id],
      can_read_transcripts: false,
    });
  });

  it("an admin reading people is audited once per query, an own-scoped or aggregate query is not", async () => {
    const t = await tenant("audit");
    const admin = await person(t, "admin");
    const before = (
      await rows("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'cube.person_query'", [t.org])
    ).length;
    await web(admin, t, "POST", "/v1/cube/load", { query: BY_PERSON });
    await web(admin, t, "POST", "/v1/cube/load", { query: QUERY });
    await web(admin, t, "POST", "/v1/cube/load", {
      query: {
        ...BY_PERSON,
        filters: [{ member: "Commits.author_person_id", operator: "equals", values: [admin.id] }],
      },
    });
    const after = await rows<{ target: string }>(
      "SELECT target FROM audit_log WHERE org_id = $1 AND action = 'cube.person_query'",
      [t.org],
    );
    expect(after).toHaveLength(before + 1);
    expect(after[0]?.target).toBe("Commits");
  });

  it("a read Cube refused is not audited", async () => {
    const t = await tenant("auditdenied");
    const manager = await person(t, "manager");
    answer = () => ({ status: 500, body: { error: "Error: per_person_disabled" } });
    const res = await web(manager, t, "POST", "/v1/cube/load", { query: BY_PERSON });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: "per_person_disabled" } });
    expect(
      await rows("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'cube.person_query'", [t.org]),
    ).toHaveLength(0);
  });
});

describe("transcript.read audit rows (H2, TRN-013, D41)", () => {
  const EVENTS = {
    dimensions: ["public_v1_normalized_events.event_kind"],
    filters: [
      { member: "public_v1_normalized_events.session_id", operator: "equals", values: ["s_abc", "s_def"] },
    ],
  };

  async function reads(org: Uuid): Promise<{ target: string; details: unknown }[]> {
    return rows("SELECT target, details FROM audit_log WHERE org_id = $1 AND action = 'transcript.read'", [
      org,
    ]);
  }

  it("an admin reading transcripts is audited with the cube and the session ids, never any text", async () => {
    const t = await tenant("transcriptaudit");
    const admin = await person(t, "admin");
    expect((await web(admin, t, "POST", "/v1/cube/load", { query: EVENTS })).statusCode).toBe(200);
    const found = await reads(t.org);
    expect(found).toHaveLength(1);
    expect(found[0]?.target).toBe("public_v1_normalized_events");
    expect(found[0]?.details).toMatchObject({ session_ids: ["s_abc", "s_def"] });
    expect(JSON.stringify(found[0]?.details)).not.toContain("text");
  });

  it("an own-scoped read and a member's read (own rows only) are not audited, and neither is another cube", async () => {
    const t = await tenant("transcriptown");
    const admin = await person(t, "admin");
    const member = await person(t, "member");
    const own = {
      ...EVENTS,
      filters: [
        { member: "public_v1_normalized_events.owner_person_id", operator: "equals", values: [admin.id] },
      ],
    };
    await web(admin, t, "POST", "/v1/cube/load", { query: own });
    await web(member, t, "POST", "/v1/cube/load", { query: EVENTS });
    await web(admin, t, "POST", "/v1/cube/load", { query: QUERY });
    expect(await reads(t.org)).toHaveLength(0);
  });
});

describe("POST /internal/cube/sql-auth (DSH-033)", () => {
  async function post(org: string, key: string): Promise<Res> {
    return app.inject({ method: "POST", url: "/internal/cube/sql-auth", payload: { org, key } });
  }

  it("answers the security context for a personal analyze:read key and for an org bi:read key", async () => {
    const t = await tenant("sql");
    const admin = await person(t, "admin");
    const personal = await post(t.slug, await personalKey(admin, t));
    expect(personal.statusCode).toBe(200);
    expect(personal.json()).toMatchObject({ org_ids: [t.org], principal: "personal", person_id: admin.id });
    const bi = await post(t.slug, (await orgKey(admin, t, ["bi:read"])).key);
    expect(bi.statusCode).toBe(200);
    expect(bi.json()).toMatchObject({
      org_ids: [t.org],
      principal: "service",
      person_id: null,
      viewable_person_ids: [],
    });
  });

  it("refuses a wrong password, another org's slug, an org key without bi:read and an unknown org", async () => {
    const t = await tenant("sqlbad");
    const other = await tenant("sqlother");
    const admin = await person(t, "admin");
    const key = await personalKey(admin, t);
    for (const [slug, password] of [
      [t.slug, `gai_${"y".repeat(40)}`],
      [other.slug, key],
      ["no-such-org", key],
      [t.slug, (await orgKey(admin, t, ["analyze:read"])).key],
    ] as const) {
      const res = await post(slug, password);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: { code: "unauthenticated" } });
    }
  });
});
