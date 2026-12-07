// T08 integration tests: the api skeleton (every route stubbed, error shapes, path forms, health, test clock,
// request ids and logs, body limit, raw bodies) against a migrated scratch database. Implements PLT-010, PLT-011,
// PLT-012, IDN-035, CMP-003, NOT-003, ING-018, NFR-020, NFR-021.
import { gzipSync } from "node:zlib";
import { createClient } from "@clickhouse/client";
import { connectStores, createLogger, loadConfig, type Stores } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, createApp } from "../src/app.js";
import { defineRoute, notImplemented } from "../src/route.js";
import { createAppState } from "../src/state.js";
import { createScratch, readEnvTest, type Scratch } from "./support.js";

interface Stub {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
}

/** The route table of the task file (09 section 4.2 and section 10 F1, G33 to G40), param values filled in. */
const TABLE: [Stub["method"], string][] = [
  ["GET", "/auth/login"],
  ["GET", "/auth/callback"],
  ["POST", "/auth/logout"],
  ["POST", "/auth/dev-login"],
  ["GET", "/v1/session"],
  ["POST", "/auth/discover"],
  ["GET", "/auth/oidc/entra-default/login"],
  ["POST", "/auth/email-code/request"],
  ["POST", "/auth/email-code/verify"],
  ["POST", "/worker/oauth/device/code"],
  ["POST", "/worker/oauth/token"],
  ["GET", "/v1/device/ABCD-1234"],
  ["POST", "/v1/device/ABCD-1234/approve"],
  ["POST", "/v1/device/ABCD-1234/deny"],
  ["POST", "/v1/install-nonce"],
  ["GET", "/v1/api-keys"],
  ["POST", "/v1/api-keys"],
  ["DELETE", "/v1/api-keys/1"],
  ["POST", "/worker/notes/upload"],
  ["POST", "/worker/notes/upload/"],
  ["GET", "/worker/notes/"],
  ["GET", "/worker/notes"],
  ["POST", "/worker/metrics/upload"],
  ["POST", "/worker/logs/upload"],
  ["POST", "/v1/admin/raw/replay"],
  ["POST", "/internal/held-batches/b1/release"],
  ["GET", "/v1/sessions/s_abc/transcript"],
  ["POST", "/v1/otel/token"],
  ["GET", "/.well-known/jwks.json"],
  ["GET", "/.well-known/openid-configuration"],
  ["POST", "/v1/otlp/v1/metrics"],
  ["POST", "/v1/otlp/v1/logs"],
  ["POST", "/v1/otlp/v1/traces"],
  ["GET", "/worker/releases"],
  ["GET", "/worker/releases/latest/download/git-ai-linux-x64"],
  ["POST", "/worker/cas/upload"],
  ["GET", "/worker/cas/"],
  ["GET", "/worker/cas"],
  ["POST", "/api/bundles"],
  ["POST", "/hooks/github"],
  ["GET", "/v1/github/link/start"],
  ["GET", "/v1/github/link/callback"],
  ["GET", "/v1/coverage"],
  ["GET", "/v1/clients"],
  ["POST", "/api/cube/load"],
  ["GET", "/api/cube/meta"],
  ["POST", "/v1/cube/load"],
  ["GET", "/v1/cube/meta"],
  ["POST", "/internal/cube/sql-auth"],
  ["GET", "/v1/prs"],
  ["GET", "/v1/prs/1"],
  ["GET", "/v1/prs/1/attribution"],
  ["GET", "/v1/repos"],
  ["GET", "/v1/teams"],
  ["GET", "/v1/me"],
  ["GET", "/v1/export/prs.csv"],
  ["POST", "/v1/deployments"],
  ["GET", "/v1/admin/settings"],
  ["GET", "/v1/admin/settings/min_team_size"],
  ["PUT", "/v1/admin/settings/min_team_size"],
  ["DELETE", "/v1/admin/settings/min_team_size"],
  ["GET", "/v1/admin/agent-identities"],
  ["POST", "/v1/admin/agent-identities"],
  ["DELETE", "/v1/admin/agent-identities/1"],
  ["GET", "/v1/admin/repo-aliases"],
  ["POST", "/v1/admin/repo-aliases"],
  ["DELETE", "/v1/admin/repo-aliases/k"],
  ["GET", "/v1/admin/identity-queue"],
  ["POST", "/v1/admin/identity-queue/resolve"],
  ["GET", "/v1/admin/audit-log"],
  ["GET", "/v1/admin/production-config"],
  ["PUT", "/v1/admin/production-config"],
  ["GET", "/v1/admin/people"],
  ["PUT", "/v1/admin/people/1/role"],
  ["GET", "/v1/admin/teams/1/managers"],
  ["POST", "/v1/admin/teams/1/managers"],
  ["DELETE", "/v1/admin/teams/1/managers/2"],
  ["PUT", "/v1/admin/teams/1/parent"],
  ["POST", "/v1/admin/prompt-exclusion/preview"],
  ["GET", "/v1/admin/budgets"],
  ["PUT", "/v1/admin/budgets"],
  ["DELETE", "/v1/admin/budgets/1"],
  ["GET", "/v1/budgets/status"],
  ["POST", "/v1/admin/invites"],
  ["POST", "/v1/admin/invites/import"],
  ["DELETE", "/v1/admin/memberships/1"],
  ["GET", "/v1/admin/email-domains"],
  ["POST", "/v1/admin/email-domains"],
  ["DELETE", "/v1/admin/email-domains/example.com"],
  ["GET", "/v1/admin/join-requests"],
  ["POST", "/v1/admin/join-requests/1/approve"],
  ["POST", "/v1/admin/join-requests/1/reject"],
  ["POST", "/v1/admin/teams"],
  ["PATCH", "/v1/admin/teams/1"],
  ["DELETE", "/v1/admin/teams/1"],
  ["PUT", "/v1/admin/teams/1/members"],
  ["PATCH", "/v1/admin/org"],
  ["PUT", "/v1/admin/seats/claude"],
  ["POST", "/v1/admin/erasure"],
  ["GET", "/v1/admin/erasure"],
  ["GET", "/v1/admin/erasure/pending"],
  ["GET", "/v1/admin/erasure/1"],
  ["GET", "/v1/platform/orgs"],
  ["POST", "/v1/platform/orgs"],
  ["PATCH", "/v1/platform/orgs/1"],
  ["GET", "/v1/platform/orgs/1/entra-groups/g"],
  ["PUT", "/v1/platform/orgs/1/entra-groups/g"],
  ["DELETE", "/v1/platform/orgs/1/entra-groups/g"],
  ["GET", "/v1/platform/installations"],
  ["PUT", "/v1/platform/installations/1"],
  ["GET", "/v1/platform/settings"],
  ["PUT", "/v1/platform/settings/k"],
  ["GET", "/v1/platform/roles"],
  ["POST", "/v1/platform/roles"],
  ["DELETE", "/v1/platform/roles/1"],
  ["PUT", "/v1/platform/people/1/home-org"],
  ["GET", "/v1/platform/overview"],
  ["GET", "/v1/platform/health"],
  ["GET", "/v1/platform/oidc-providers"],
  ["POST", "/v1/platform/oidc-providers"],
  ["PATCH", "/v1/platform/oidc-providers/1"],
  ["DELETE", "/v1/platform/oidc-providers/1"],
  ["GET", "/v1/platform/agent-identities"],
  ["POST", "/v1/platform/agent-identities"],
  ["DELETE", "/v1/platform/agent-identities/1"],
  ["GET", "/v1/platform/otel-sources"],
  ["POST", "/v1/platform/otel-sources/svc/onboard"],
  ["GET", "/v1/platform/erasure-requests"],
  ["POST", "/v1/platform/erasure-requests/1/approve"],
  ["POST", "/v1/platform/erasure-requests/1/reject"],
  ["POST", "/v1/platform/erasure"],
];
const ROUTES: Stub[] = TABLE.map(([method, url]) => ({ method, url }));

const isCli = (url: string): boolean => url.startsWith("/worker/") || url.startsWith("/api/");

let scratch: Scratch;
let app: FastifyInstance;

beforeAll(async () => {
  scratch = await createScratch();
  app = await buildApp(createAppState(scratch.stores));
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app.close();
  await scratch.drop();
}, 60_000);

// The router's own 404 for an unknown path, in either error shape. A registered route (a stub or a real handler) never
// answers it, so the tests below keep working when a route owner replaces a stub (09 section 10.8 TS19).
function isRouterNotFound(body: unknown): boolean {
  const json = JSON.stringify(body);
  return (
    json === JSON.stringify({ error: "route not found", details: "not_found" }) ||
    json === JSON.stringify({ error: { code: "not_found", message: "route not found" } })
  );
}

describe("routes", () => {
  // A route owner replaces a stub with a real handler, so a route passes when it is registered: either it still answers
  // the 501 stub shape, or it answers anything except the router's own "route not found" 404 (09 section 10.8 TS19).
  it("every_route_is_registered (PLT-012, IDN-035, CMP-003)", async () => {
    expect(ROUTES.length).toBeGreaterThan(100);
    for (const { method, url } of ROUTES) {
      const res = await app.inject({ method, url });
      // a redirect (302) has no JSON body: only a JSON answer can be the router's own not-found
      const body: unknown = res.body === "" ? null : res.json<unknown>();
      const notFound = isCli(url)
        ? { error: "route not found", details: "not_found" }
        : { error: { code: "not_found", message: "route not found" } };
      expect(body, `${method} ${url} is not registered`).not.toEqual(notFound);
      if (res.statusCode === 501) {
        if (isCli(url)) {
          expect(body, `${method} ${url}`).toEqual({ error: "not implemented", details: "not_implemented" });
        } else {
          expect(body, `${method} ${url}`).toEqual({
            error: { code: "not_implemented", message: "not implemented" },
          });
        }
      }
    }
  });

  it("f1_routes_present (PLT-012)", async () => {
    for (const url of [
      "/.well-known/openid-configuration",
      "/v1/admin/people?q=a",
      "/v1/admin/erasure",
      "/worker/cas",
    ]) {
      expect(isRouterNotFound((await app.inject({ method: "GET", url })).json()), url).toBe(false);
    }
  });

  it("unknown_route_404 (PLT-012)", async () => {
    const api = await app.inject({ method: "GET", url: "/nope" });
    expect(api.statusCode).toBe(404);
    expect(api.json()).toEqual({ error: { code: "not_found", message: "route not found" } });
    const cli = await app.inject({ method: "GET", url: "/worker/nope" });
    expect(cli.statusCode).toBe(404);
    expect(cli.json()).toEqual({ error: "route not found", details: "not_found" });
    expect((await app.inject({ method: "GET", url: "/api/nope" })).json()).toEqual({
      error: "route not found",
      details: "not_found",
    });
  });

  it("notes_trailing_slash (NOT-003)", async () => {
    for (const url of ["/worker/notes/?commits=abc", "/worker/notes?commits=abc"]) {
      expect(isRouterNotFound((await app.inject({ method: "GET", url })).json()), url).toBe(false);
    }
  });

  it("stub_post_without_body (PLT-012)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/api-keys",
      headers: { "content-type": "application/json" },
      payload: "",
    });
    expect(isRouterNotFound(res.json())).toBe(false);
  });

  it("double_slash_collapsed (NOT-003, ING-018)", async () => {
    // an injected URL starting with // can be mis-parsed as protocol-relative, so listen and use fetch
    const listening = await buildApp(createAppState(scratch.stores));
    try {
      const base = await listening.listen({ port: 0, host: "127.0.0.1" });
      for (const path of ["/worker/oauth/token", "/worker/metrics/upload"]) {
        const res = await fetch(`${base}/${path}`, { method: "POST" });
        expect(isRouterNotFound(await res.json()), path).toBe(false);
      }
      const withQuery = await fetch(`${base}//worker/notes/?commits=a//b`);
      expect(isRouterNotFound(await withQuery.json())).toBe(false);
      const mid = await fetch(`${base}/worker//notes`);
      expect(isRouterNotFound(await mid.json())).toBe(false);
    } finally {
      await listening.close();
    }
  });
});

describe("health", () => {
  it("healthz_ok (NFR-021)", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("readyz_ready (NFR-021)", async () => {
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ready" });
  });

  it("readyz_not_ready (NFR-021)", async () => {
    const down = createClient({ url: "http://127.0.0.1:1", request_timeout: 3000 });
    const broken: Stores = { ...scratch.stores, ch: down };
    const unready = await buildApp(createAppState(broken));
    try {
      const res = await unready.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "not_ready", failed: ["clickhouse"] });
      // liveness does not look at the stores
      expect((await unready.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    } finally {
      await unready.close();
      await down.close();
    }
  });
});

describe("test clock", () => {
  it("test_clock_roundtrip (PLT-010)", async () => {
    const set = await app.inject({
      method: "POST",
      url: "/v1/test/clock",
      payload: { now: "2026-01-01T00:00:00Z" },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({ now: "2026-01-01T00:00:00.000Z" });
    const got = await app.inject({ method: "GET", url: "/v1/test/clock" });
    expect(got.json()).toEqual({ now: "2026-01-01T00:00:00.000Z" });
    const row = await scratch.owner.query<{ value: unknown }>(
      "SELECT value FROM deployment_settings WHERE key = 'test.clock_now'",
    );
    expect(row.rows).toEqual([{ value: "2026-01-01T00:00:00Z" }]);

    const cleared = await app.inject({ method: "POST", url: "/v1/test/clock", payload: { now: null } });
    expect(cleared.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/v1/test/clock" });
    // back on the system clock: no longer 2026-01-01
    expect(Date.parse(after.json<{ now: string }>().now)).toBeGreaterThan(Date.parse("2026-06-01T00:00:00Z"));
    const row2 = await scratch.owner.query<{ value: unknown }>(
      "SELECT value FROM deployment_settings WHERE key = 'test.clock_now'",
    );
    expect(row2.rows).toEqual([{ value: null }]);
  });

  it("test_clock_bad_body (PLT-010)", async () => {
    for (const payload of [{ now: "yesterday" }, { now: 5 }, {}, { now: "2026-01-01T00:00:00" }]) {
      const res = await app.inject({ method: "POST", url: "/v1/test/clock", payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe("invalid_request");
    }
  });

  it("test_clock_absent_outside_test (PLT-010)", async () => {
    const base = await readEnvTest();
    const prodEnv: Record<string, string | undefined> = {
      ...base,
      ...scratch.env,
      APP_ENV: "prod",
      SECRETS_ENCRYPTION_KEY_PREVIOUS: undefined,
      // prod rejects the dev ClickHouse user passwords of .env.test (CHU1); on Azure none is set
      CLICKHOUSE_COLLECTOR_PASSWORD: undefined,
      CLICKHOUSE_WORKER_PASSWORD: undefined,
      CLICKHOUSE_API_PASSWORD: undefined,
      DEV_AUTH: "0",
      PUBLIC_BASE_URL: "https://gitai.example.com",
    };
    for (const appEnv of ["dev", "prod"]) {
      const config = loadConfig(appEnv === "dev" ? { ...scratch.env, APP_ENV: "dev" } : prodEnv);
      const stores = await connectStores(config);
      const other = await buildApp(createAppState(stores));
      try {
        expect(stores.test_clock, appEnv).toBeNull();
        for (const method of ["GET", "POST"] as const) {
          const res = await other.inject({ method, url: "/v1/test/clock", payload: { now: null } });
          expect(res.statusCode, `${appEnv} ${method}`).toBe(404);
        }
      } finally {
        await other.close();
        await stores.close();
      }
    }
  }, 60_000);
});

describe("request ids and logs", () => {
  it("request_id_echoed (NFR-020)", async () => {
    const echoed = await app.inject({ method: "GET", url: "/healthz", headers: { "x-request-id": "abc" } });
    expect(echoed.headers["x-request-id"]).toBe("abc");
    const generated = await app.inject({ method: "GET", url: "/healthz" });
    expect(generated.headers["x-request-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    // an id that is not a plain token is replaced, not echoed into logs and headers
    const odd = await app.inject({ method: "GET", url: "/healthz", headers: { "x-request-id": 'a b"c' } });
    expect(odd.headers["x-request-id"]).not.toBe('a b"c');
  });

  it("request_log_fields (NFR-020)", async () => {
    const lines: string[] = [];
    const log = createLogger("gitai", "info", {
      write(chunk: string): void {
        lines.push(chunk);
      },
    });
    // a route of this test only: no task replaces it, so the 501 this test logs cannot disappear
    const logged = await createApp(createAppState({ ...scratch.stores, log }));
    defineRoute(logged, { method: "POST", url: "/t/always-501", errorShape: "api", handler: notImplemented });
    try {
      await logged.inject({
        method: "POST",
        url: "/t/always-501?secret=q",
        headers: {
          authorization: "Bearer super-secret-token",
          "x-api-key": "gai_secret",
          cookie: "session=cookie-secret",
          "x-request-id": "log-test-1",
          "content-type": "application/json",
        },
        payload: { note: "body-secret" },
      });
    } finally {
      await logged.close();
    }
    const parsed = lines.map((l) => z.record(z.string(), z.unknown()).parse(JSON.parse(l)));
    const line = parsed.find((l) => l.request_id === "log-test-1" && l.status === 501);
    expect(line).toBeDefined();
    expect(line).toMatchObject({
      request_id: "log-test-1",
      method: "POST",
      path: "/t/always-501",
      status: 501,
      org_id: null,
    });
    expect(typeof line?.duration_ms).toBe("number");
    const all = lines.join("");
    for (const secret of ["super-secret-token", "gai_secret", "cookie-secret", "body-secret", "secret=q"]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("bodies", () => {
  it("body_limit (PLT-011)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/worker/oauth/token",
      headers: { "content-type": "application/json" },
      payload: Buffer.alloc(2 * 1024 * 1024, 0x20),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ error: "request body too large", details: "invalid_request" });
    const api = await app.inject({
      method: "POST",
      url: "/v1/api-keys",
      headers: { "content-type": "application/json" },
      payload: Buffer.alloc(2 * 1024 * 1024, 0x20),
    });
    expect(api.statusCode).toBe(413);
    expect(api.json()).toEqual({ error: { code: "invalid_request", message: "request body too large" } });
  }, 60_000);

  describe("test-only routes", () => {
    let seen: unknown;
    let local: FastifyInstance;

    beforeAll(async () => {
      local = await createApp(createAppState(scratch.stores));
      defineRoute(local, {
        method: "POST",
        url: "/t/raw",
        errorShape: "api",
        rawBody: true,
        handler: (_ctx, { body }) => {
          seen = body;
          return Promise.resolve({ bytes: body.length });
        },
      });
      defineRoute(local, {
        method: "POST",
        url: "/t/json",
        errorShape: "api",
        handler: (_ctx, { body }) => {
          seen = body;
          return Promise.resolve({ ok: true });
        },
      });
      defineRoute(local, {
        method: "POST",
        url: "/t/typed/:id",
        errorShape: "api",
        schema: {
          body: z.object({ n: z.number() }),
          query: z.object({ q: z.string().default("none") }),
          params: z.object({ id: z.string() }),
          response: z.object({ n: z.number(), q: z.string(), id: z.string() }),
        },
        handler: (_ctx, { body, query, params }) =>
          Promise.resolve({
            status: 201,
            headers: { "x-test": "1" },
            body: { n: body.n, q: query.q, id: params.id },
          }),
      });
      defineRoute(local, {
        method: "GET",
        url: "/t/buffer",
        errorShape: "cli",
        handler: () =>
          Promise.resolve({
            status: 200,
            headers: { "content-type": "text/plain" },
            body: Buffer.from("raw bytes"),
          }),
      });
      defineRoute(local, {
        method: "GET",
        url: "/worker/t/boom",
        errorShape: "cli",
        handler: () => Promise.reject(new Error("boom with internals")),
      });
      await local.ready();
    });

    afterAll(async () => {
      await local.close();
    });

    it("define_route_parses_and_replies (PLT-011)", async () => {
      const ok = await local.inject({ method: "POST", url: "/t/typed/abc?q=hi", payload: { n: 3 } });
      expect(ok.statusCode).toBe(201);
      expect(ok.headers["x-test"]).toBe("1");
      expect(ok.json()).toEqual({ n: 3, q: "hi", id: "abc" });
      const defaulted = await local.inject({ method: "POST", url: "/t/typed/abc", payload: { n: 3 } });
      expect(defaulted.json()).toEqual({ n: 3, q: "none", id: "abc" });

      const bad = await local.inject({ method: "POST", url: "/t/typed/abc", payload: { n: "three" } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json<{ error: { code: string; message: string } }>().error.code).toBe("invalid_request");
      expect(bad.json<{ error: { message: string } }>().error.message).toContain("n");

      const buffer = await local.inject({ method: "GET", url: "/t/buffer" });
      expect(buffer.statusCode).toBe(200);
      expect(buffer.headers["content-type"]).toBe("text/plain");
      expect(buffer.body).toBe("raw bytes");
    });

    it("define_route_timeout_ms_sets_the_socket_timeout (PLT-011)", async () => {
      // light-my-request has no socket, so this one listens
      const timed = await createApp(createAppState(scratch.stores));
      let timeout: number | undefined;
      defineRoute(timed, {
        method: "GET",
        url: "/t/timeout",
        errorShape: "api",
        timeout_ms: 900_000,
        handler: (ctx) => {
          timeout = ctx.req.raw.socket.timeout;
          return Promise.resolve({ ok: true });
        },
      });
      try {
        const base = await timed.listen({ port: 0, host: "127.0.0.1" });
        expect((await fetch(`${base}/t/timeout`)).status).toBe(200);
        expect(timeout).toBe(900_000);
      } finally {
        await timed.close();
      }
    });

    it("unexpected_errors_are_500_internal_without_detail (IDN-035, CMP-003)", async () => {
      const res = await local.inject({ method: "GET", url: "/worker/t/boom" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "internal error", details: "internal" });
      expect(res.body).not.toContain("boom");
    });

    it("raw_body_exact_bytes (PLT-011)", async () => {
      const odd = Buffer.from('{ "b":1,\n  "a" : [ 1 ,2 ],"big":12345678901234567890 }  ', "utf8");
      const cases: { payload: Buffer; headers: Record<string, string> }[] = [
        { payload: odd, headers: { "content-type": "application/json" } },
        {
          payload: gzipSync(Buffer.from("anything at all")),
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
        },
        { payload: Buffer.from([0, 255, 1, 254, 2]), headers: { "content-encoding": "gzip" } },
        { payload: odd, headers: {} },
      ];
      for (const c of cases) {
        seen = undefined;
        const res = await local.inject({
          method: "POST",
          url: "/t/raw",
          headers: c.headers,
          payload: c.payload,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ bytes: c.payload.length });
        expect(Buffer.isBuffer(seen)).toBe(true);
        expect(seen).toEqual(c.payload);
      }
      // an empty body is an empty Buffer
      seen = undefined;
      const empty = await local.inject({ method: "POST", url: "/t/raw" });
      expect(empty.statusCode).toBe(200);
      expect(seen).toEqual(Buffer.alloc(0));
    });

    it("non_raw_routes_parse_json_and_never_415 (PLT-011)", async () => {
      const ok = await local.inject({ method: "POST", url: "/t/json", payload: { a: 1 } });
      expect(ok.statusCode).toBe(200);
      expect(seen).toEqual({ a: 1 });
      const bad = await local.inject({
        method: "POST",
        url: "/t/json",
        headers: { "content-type": "application/json" },
        payload: "{not json",
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json<{ error: { code: string } }>().error.code).toBe("invalid_request");
      const text = await local.inject({
        method: "POST",
        url: "/t/json",
        headers: { "content-type": "application/x-unknown" },
        payload: "hello",
      });
      expect(text.statusCode).toBe(200);
      expect(seen).toEqual(Buffer.from("hello"));
    });
  });
});
