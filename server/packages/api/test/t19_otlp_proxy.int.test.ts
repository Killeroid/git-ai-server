// T19 integration tests: the OTel token route, discovery document, JWKS, the OTLP ingest proxy against a fake collector,
// and the `mint-otel-token` command, on a migrated scratch database with the real routes (no mocks of T12 code).
// Implements ORG-021 (pending OTLP is not sent to the collector), ORG-014 (home org stamp), OTL-002 (expired token),
// OTL-003 (email claim), OTL-004 (lifetime, kid), OTL-005 (JWKS), OTL-006 (the proxy's subject), OTL-020 (identity comes from
// the token), OTL-021 (api side), PRV-019 (no token in the logs).
import { spawn } from "node:child_process";
import { createHmac, createPublicKey } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { AppError, createLogger, newId, type Stores, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { buildClaims, loadOtelKey, otelKey, OTEL_AUDIENCE } from "../src/otel-jwt.js";
import { otlpProxy } from "../src/routes/otlp_proxy.js";
import { onStartup as otelTokenStartup } from "../src/routes/otel_token.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, asJson, insertToken, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

const FIXTURES = resolve(import.meta.dirname, "../../../../tests/fixtures/otel-jwt");
const KEY = resolve(FIXTURES, "test-key.pem");
const OTHER_KEY = resolve(FIXTURES, "other-key.pem");
const PROXY_TOKEN = "test-otel-proxy-token-000000000000000";
const BASE = "https://gitai.localtest.me";
const T0 = new Date("2030-01-01T00:00:00.000Z");
const HOUR = 3600 * 1000;

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

let scratch: Scratch;
let stores: Stores;
let app: FastifyInstance;
let collector: Server;
let seen: Seen[] = [];
let collectorStatus = 200;
let orgA: Uuid;
let orgB: Uuid;
let slugA = "";
const slugB = "globex-t19";
const logLines: string[] = [];
const secrets: string[] = [];

function collectorUrl(): string {
  return `http://127.0.0.1:${String(portOf(collector))}`;
}

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw AppError.internal("the server is not listening on a TCP port");
  }
  return address.port;
}

function setClock(at: Date | null): void {
  stores.test_clock?.set(at);
}

async function person(slug: string, extra: object = {}): Promise<Person> {
  return signIn(stores, { email: uniqueEmail("p"), orgs: [{ slug, role: "member" }], ...extra });
}

async function tokenFor(p: Person): Promise<string> {
  const access = await insertToken(scratch, p.id, { expires_in_ms: 10 * 365 * 24 * HOUR });
  secrets.push(access);
  const res = await app.inject({
    method: "POST",
    url: "/v1/otel/token",
    headers: { authorization: `Bearer ${access}` },
  });
  expect(res.statusCode, res.body).toBe(200);
  const token = String(asJson(res).token);
  secrets.push(token);
  return token;
}

async function signed(
  claims: Parameters<typeof buildClaims>[1],
  now: Date,
  ttl: number,
  pem = KEY,
): Promise<string> {
  const key = await loadOtelKey(pem);
  const token = await key.sign(buildClaims(stores.config, claims, now, ttl));
  secrets.push(token);
  return token;
}

/** A token the server must refuse: `alg: none` (no signature) or HS256 keyed with the public key (algorithm confusion). */
function forged(
  alg: "none" | "HS256",
  key: Awaited<ReturnType<typeof otelKey>>,
  sub: string,
  org: Uuid,
): string {
  const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString("base64url");
  const claims = buildClaims(
    stores.config,
    { sub, email: "alice@example.com", org_id: org },
    stores.clock.now(),
    600,
  );
  const signingInput = `${b64({ alg, typ: "JWT", kid: key.kid })}.${b64(claims)}`;
  if (alg === "none") {
    return `${signingInput}.`;
  }
  const publicPem = createPublicKey({ key: key.jwk, format: "jwk" }).export({ type: "spki", format: "pem" });
  return `${signingInput}.${createHmac("sha256", publicPem).update(signingInput).digest("base64url")}`;
}

function post(
  signal: string,
  token: string | null,
  payload: Buffer | string,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: "POST",
    url: `/v1/otlp/v1/${signal}`,
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    payload,
  });
}

beforeAll(async () => {
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(collectorStatus, { "content-type": "application/json" });
      res.end('{"partialSuccess":{}}');
    });
  });
  await new Promise<void>((ok) => collector.listen(0, "127.0.0.1", ok));
  scratch = await createScratch({
    OTEL_JWT_PRIVATE_KEY_PATH: KEY,
    OTEL_PROXY_TOKEN: PROXY_TOKEN,
    OTEL_COLLECTOR_URL: collectorUrl(),
    NO_PROXY: "127.0.0.1,localhost",
  });
  orgA = scratch.config.default_org_id;
  orgB = await scratch.insertOrg(slugB);
  const row = await scratch.owner.query<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA]);
  slugA = row.rows[0]?.slug ?? "";
  const log = createLogger("gitai", "debug", {
    write(chunk: string): void {
      logLines.push(chunk);
    },
  });
  stores = { ...scratch.stores, log };
  app = await buildApp(createAppState(stores));
  await app.ready();
});

afterEach(() => {
  setClock(null);
  seen = [];
  collectorStatus = 200;
});

afterAll(async () => {
  await app.close();
  await new Promise((ok) => collector.close(ok));
  await scratch.drop();
});

describe("discovery document and JWKS", () => {
  // OTL-005, 09 section 10 F1
  it("discovery_document", async () => {
    const res = await app.inject({ method: "GET", url: "/.well-known/openid-configuration" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      issuer: BASE,
      jwks_uri: `${BASE}/.well-known/jwks.json`,
      token_endpoint: `${BASE}/v1/otel/token`,
      authorization_endpoint: `${BASE}/device`,
      response_types_supported: ["token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
    });
  });

  it("jwks_lists_live_keys_only (OTL-005)", async () => {
    const key = await otelKey(stores);
    const old = await loadOtelKey(OTHER_KEY);
    const insert = async (kid: string, retired: Date | null): Promise<void> => {
      await scratch.owner.query(
        "INSERT INTO signing_keys (kid, alg, public_jwk, retired_at) VALUES ($1, 'RS256', $2, $3) ON CONFLICT (kid) DO UPDATE SET retired_at = $3",
        [kid, JSON.stringify(old.jwk), retired],
      );
    };
    setClock(T0);
    await insert("old-recent", new Date(T0.getTime() - HOUR)); // retired 1 h ago: still listed
    await insert("old-stale", new Date(T0.getTime() - 3 * HOUR)); // retired 3 h ago: gone
    const res = await app.inject({ method: "GET", url: "/.well-known/jwks.json" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    const body = res.json<JSONWebKeySet>();
    const kids = body.keys.map((k) => k.kid);
    expect(kids).toContain(key.kid);
    expect(kids).toContain("old-recent");
    expect(kids).not.toContain("old-stale");
    expect(body.keys.find((k) => k.kid === key.kid)).toMatchObject({
      kty: "RSA",
      use: "sig",
      alg: "RS256",
      e: "AQAB",
    });
    await scratch.owner.query("DELETE FROM signing_keys WHERE kid IN ('old-recent', 'old-stale')");
  });
});

describe("POST /v1/otel/token", () => {
  // OTL-003, OTL-004, ORG-014
  it("token_for_signed_in_person (OTL-003, OTL-004)", async () => {
    const alice = await person(slugA);
    const token = await tokenFor(alice);
    const jwks = (await app.inject({ method: "GET", url: "/.well-known/jwks.json" })).json<JSONWebKeySet>();
    const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: BASE,
      audience: OTEL_AUDIENCE,
    });
    expect(payload.email).toBe(alice.email.toLowerCase());
    expect(payload.sub).toBe(alice.id);
    expect(payload.org_id).toBe(orgA);
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(3600);
    expect(protectedHeader.alg).toBe("RS256");
    expect(jwks.keys.map((k) => k.kid)).toContain(protectedHeader.kid);
    const res = await app.inject({
      method: "POST",
      url: "/v1/otel/token",
      headers: { authorization: `Bearer ${await insertToken(scratch, alice.id)}` },
    });
    const body = asJson(res);
    expect(Date.parse(String(body.expires_at))).toBe((decodeJwt(String(body.token)).exp ?? 0) * 1000);
  });

  it("token_carries_the_home_org_of_each_person (ORG-014, two orgs)", async () => {
    const erin = await person(slugB);
    expect(decodeJwt(await tokenFor(erin)).org_id).toBe(orgB);
    const alice = await person(slugA);
    expect(decodeJwt(await tokenFor(alice)).org_id).toBe(orgA);
  });

  it("rejects_missing_credentials_keys_and_inactive_people", async () => {
    let res = await app.inject({ method: "POST", url: "/v1/otel/token" });
    expect(res.statusCode).toBe(401);
    expect(asJson(res)).toEqual({ error: { code: "unauthenticated", message: "unauthenticated" } });
    // a personal API key is not a user principal
    const alice = await person(slugA);
    const created = await app.inject({
      method: "POST",
      url: "/v1/api-keys",
      headers: { cookie: `gitai_session=${alice.cookie}`, ...CSRF },
      payload: { name: "laptop", principal_type: "personal" },
    });
    expect(created.statusCode, created.body).toBe(201);
    res = await app.inject({
      method: "POST",
      url: "/v1/otel/token",
      headers: { "x-api-key": String(asJson(created).key) },
    });
    expect(res.statusCode).toBe(403);
    expect(asJson(res)).toMatchObject({ error: { code: "forbidden" } });
    // an inactive person: the bearer lookup already rejects them (401), never a token
    const bob = await person(slugA);
    const access = await insertToken(scratch, bob.id);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [bob.id]);
    res = await app.inject({
      method: "POST",
      url: "/v1/otel/token",
      headers: { authorization: `Bearer ${access}` },
    });
    expect([401, 403]).toContain(res.statusCode);
  });

  it("pending_person_gets_a_pending_token (ORG-021)", async () => {
    const pending = await signIn(stores, { email: uniqueEmail("pend"), orgs: [], pending_org: slugB });
    const claims = decodeJwt(await tokenFor(pending));
    expect(claims.pending).toBe(true);
    expect(claims.org_id).toBe(orgB);
    expect(claims.sub).toBe(pending.id);
  });

  it("minting_twice_keeps_one_signing_key_row (idempotency)", async () => {
    const alice = await person(slugA);
    await tokenFor(alice);
    await tokenFor(alice);
    await otelKey(stores);
    const key = await loadOtelKey(KEY);
    const rows = await scratch.owner.query("SELECT kid FROM signing_keys WHERE kid = $1", [key.kid]);
    expect(rows.rowCount).toBe(1);
    // a second api start (a new Stores object) upserts the same row again
    await otelTokenStartup(createAppState({ ...stores }));
    expect(
      (await scratch.owner.query("SELECT kid FROM signing_keys WHERE kid = $1", [key.kid])).rowCount,
    ).toBe(1);
  });

  it("rate_limit_120_per_person_per_hour", async () => {
    const carol = await person(slugA);
    const dave = await person(slugA);
    const carolAccess = await insertToken(scratch, carol.id, { expires_in_ms: 10 * 365 * 24 * HOUR });
    const daveAccess = await insertToken(scratch, dave.id, { expires_in_ms: 10 * 365 * 24 * HOUR });
    setClock(T0);
    const call = (access: string) =>
      app.inject({ method: "POST", url: "/v1/otel/token", headers: { authorization: `Bearer ${access}` } });
    for (let i = 0; i < 120; i += 1) {
      expect((await call(carolAccess)).statusCode).toBe(200);
    }
    const limited = await call(carolAccess);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(asJson(limited)).toMatchObject({ error: { code: "rate_limited" } });
    // another person is not affected, and the window moves on
    expect((await call(daveAccess)).statusCode).toBe(200);
    setClock(new Date(T0.getTime() + HOUR + 1000));
    expect((await call(carolAccess)).statusCode).toBe(200);
  });

  it("startup_fails_without_the_key_file (names the variable)", async () => {
    const bare = {
      ...stores,
      config: { ...stores.config, otel_jwt_private_key_path: "/nonexistent/key.pem" },
    };
    await expect(otelTokenStartup(createAppState(bare))).rejects.toThrow(/OTEL_JWT_PRIVATE_KEY_PATH/);
    const unset = { ...stores, config: { ...stores.config, otel_jwt_private_key_path: null } };
    await expect(otelTokenStartup(createAppState(unset))).rejects.toThrow(/OTEL_JWT_PRIVATE_KEY_PATH/);
  });
});

describe("OTLP proxy", () => {
  const body = '{"resourceMetrics":[]}';

  it("forwards_with_identity_from_the_token (OTL-020, OTL-006)", async () => {
    const alice = await person(slugA);
    const token = await tokenFor(alice);
    const res = await post("metrics", token, body, {
      "x-gitai-subject": "bob@example.com", // a client-sent identity header is dropped
      "x-gitai-org-id": orgB,
      "x-gitai-other": "x",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toBe('{"partialSuccess":{}}');
    expect(res.headers["content-type"]).toContain("application/json");
    expect(seen).toHaveLength(1);
    const one = seen[0];
    expect(one?.url).toBe("/v1/metrics");
    expect(one?.body.toString()).toBe(body);
    expect(one?.headers.authorization).toBe(`Bearer ${PROXY_TOKEN}`);
    expect(one?.headers["x-gitai-subject"]).toBe(alice.email.toLowerCase());
    expect(one?.headers["x-gitai-org-id"]).toBe(orgA);
    expect(one?.headers["x-gitai-other"]).toBeUndefined();
  });

  it("stamps_the_home_org_of_a_second_org_person (ORG-014)", async () => {
    const erin = await person(slugB);
    const res = await post("logs", await tokenFor(erin), body, { "x-gitai-org-id": orgA });
    expect(res.statusCode).toBe(200);
    expect(seen[0]?.url).toBe("/v1/logs");
    expect(seen[0]?.headers["x-gitai-org-id"]).toBe(orgB);
    expect(seen[0]?.headers["x-gitai-subject"]).toBe(erin.email.toLowerCase());
  });

  it("forwards_the_exact_bytes_content_type_and_encoding (TS5)", async () => {
    const token = await tokenFor(await person(slugA));
    const gz = gzipSync(Buffer.from(body));
    const res = await post("traces", token, gz, {
      "content-type": "application/x-protobuf",
      "content-encoding": "gzip",
    });
    expect(res.statusCode).toBe(200);
    expect(seen[0]?.url).toBe("/v1/traces");
    expect(seen[0]?.body.equals(gz)).toBe(true);
    expect(seen[0]?.headers["content-type"]).toBe("application/x-protobuf");
    expect(seen[0]?.headers["content-encoding"]).toBe("gzip");
  });

  it("returns_the_collectors_status_and_body (OTL-020)", async () => {
    collectorStatus = 400;
    const res = await post("metrics", await tokenFor(await person(slugA)), body);
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe('{"partialSuccess":{}}');
    expect(res.headers["content-length"]).toBe(String(Buffer.byteLength(res.body)));
  });

  it("rejects_bad_tokens (OTL-002, OTL-020)", async () => {
    const alice = await person(slugA);
    const now = stores.clock.now();
    await otelKey(stores);
    const cases: [string, string | null][] = [
      ["no token", null],
      ["garbage", "not-a-jwt"],
      ["expired", await signed({ sub: alice.id, email: alice.email, org_id: orgA }, now, -120)],
      [
        "wrong issuer",
        await (async () => {
          const key = await loadOtelKey(KEY);
          const claims = buildClaims(
            stores.config,
            { sub: alice.id, email: alice.email, org_id: orgA },
            now,
            60,
          );
          return key.sign({ ...claims, iss: "https://evil.example.test" });
        })(),
      ],
      [
        "wrong audience",
        await (async () => {
          const key = await loadOtelKey(KEY);
          const claims = buildClaims(
            stores.config,
            { sub: alice.id, email: alice.email, org_id: orgA },
            now,
            60,
          );
          return key.sign({ ...claims, aud: "other" });
        })(),
      ],
      [
        "signed by an unknown key",
        await signed({ sub: alice.id, email: alice.email, org_id: orgA }, now, 60, OTHER_KEY),
      ],
      ["git-ai access token", await insertToken(scratch, alice.id)],
      ["alg none", forged("none", await otelKey(stores), alice.id, orgA)],
      ["HS256 with the public key as secret", forged("HS256", await otelKey(stores), alice.id, orgA)],
    ];
    for (const [label, token] of cases) {
      const res = await post("metrics", token, body);
      expect(res.statusCode, label).toBe(401);
      expect(asJson(res), label).toEqual({ error: { code: "unauthenticated", message: "unauthenticated" } });
    }
    expect(seen).toHaveLength(0);
    // an API key is not an OTel token either
    const res = await post("metrics", null, body, { "x-api-key": `gai_${"a".repeat(40)}` });
    expect(res.statusCode).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("a_token_expires_by_the_clock (OTL-002)", async () => {
    setClock(T0);
    const token = await signed({ sub: newId(), email: "x@example.com", org_id: orgA }, T0, 3600);
    await otelKey(stores);
    expect((await post("metrics", token, body)).statusCode).toBe(200);
    setClock(new Date(T0.getTime() + 3601 * 1000));
    expect((await post("metrics", token, body)).statusCode).toBe(401);
  });

  it("retired_keys_work_for_two_hours (T19 step 1)", async () => {
    const key = await otelKey(stores);
    setClock(T0);
    const token = await signed({ sub: newId(), email: "x@example.com", org_id: orgA }, T0, 6 * 3600);
    await scratch.owner.query("UPDATE signing_keys SET retired_at = $2 WHERE kid = $1", [key.kid, T0]);
    try {
      setClock(new Date(T0.getTime() + 61_000)); // past the 60 s row cache
      expect((await post("metrics", token, body)).statusCode).toBe(200);
      setClock(new Date(T0.getTime() + 2 * HOUR + 120_000));
      expect((await post("metrics", token, body)).statusCode).toBe(401);
    } finally {
      await scratch.owner.query("UPDATE signing_keys SET retired_at = NULL WHERE kid = $1", [key.kid]);
    }
  });

  it("restart_with_a_retired_kid_is_refused_and_normal_rotation_works (R5)", async () => {
    const old = await otelKey(stores);
    const fresh = { ...stores, config: { ...stores.config, otel_jwt_private_key_path: OTHER_KEY } };
    const next = await otelKey(fresh); // the new PEM adds a new kid
    expect(next.kid).not.toBe(old.kid);
    setClock(T0);
    const oldToken = await signed({ sub: newId(), email: "x@example.com", org_id: orgA }, T0, 6 * 3600);
    const newToken = await signed(
      { sub: newId(), email: "y@example.com", org_id: orgA },
      T0,
      6 * 3600,
      OTHER_KEY,
    );
    try {
      expect((await post("metrics", oldToken, body)).statusCode).toBe(200);
      expect((await post("metrics", newToken, body)).statusCode).toBe(200);
      // rotation: the old kid is retired by SQL; both keep verifying for 2 h
      await scratch.owner.query("UPDATE signing_keys SET retired_at = $2 WHERE kid = $1", [old.kid, T0]);
      setClock(new Date(T0.getTime() + 61_000));
      expect((await post("metrics", oldToken, body)).statusCode).toBe(200);
      expect((await post("metrics", newToken, body)).statusCode).toBe(200);
      // a pod restarted with the retired PEM must not start, and must not print key material
      const err = await otelTokenStartup(createAppState({ ...stores })).then(
        () => "",
        (e: unknown) => String(e),
      );
      expect(err).toMatch(/retired/);
      expect(err).not.toMatch(/BEGIN|-----/);
      const after = await scratch.owner.query<{ retired_at: Date | null }>(
        "SELECT retired_at FROM signing_keys WHERE kid = $1",
        [old.kid],
      );
      expect(after.rows[0]?.retired_at).not.toBeNull(); // never un-retired
      // after the window only the new key works
      setClock(new Date(T0.getTime() + 3 * HOUR));
      expect((await post("metrics", oldToken, body)).statusCode).toBe(401);
    } finally {
      await scratch.owner.query("UPDATE signing_keys SET retired_at = NULL WHERE kid = $1", [old.kid]);
      await scratch.owner.query("DELETE FROM signing_keys WHERE kid = $1", [next.kid]);
    }
  });

  it("shared_token_has_no_subject_and_uses_the_default_org (ORG-014, G39 item 8)", async () => {
    const shared = await signed({ sub: "shared", email: "shared" }, stores.clock.now(), 86400);
    await otelKey(stores);
    // two orgs exist in this database: refused
    const refused = await post("metrics", shared, body);
    expect(refused.statusCode).toBe(401);
    expect(asJson(refused)).toMatchObject({ error: { code: "shared_token_single_org" } });
    expect(seen).toHaveLength(0);
    // a deployment with one org: accepted, no subject, the default org
    const single = await createScratch({
      OTEL_JWT_PRIVATE_KEY_PATH: KEY,
      OTEL_PROXY_TOKEN: PROXY_TOKEN,
      OTEL_COLLECTOR_URL: collectorUrl(),
      NO_PROXY: "127.0.0.1,localhost",
    });
    const oneOrg = await buildApp(createAppState(single.stores));
    try {
      await otelKey(single.stores);
      const res = await oneOrg.inject({
        method: "POST",
        url: "/v1/otlp/v1/metrics",
        headers: {
          authorization: `Bearer ${shared}`,
          "content-type": "application/json",
          "x-gitai-subject": "bob@example.com",
        },
        payload: body,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(seen[0]?.headers["x-gitai-subject"]).toBeUndefined();
      expect(seen[0]?.headers["x-gitai-org-id"]).toBe(single.config.default_org_id);
    } finally {
      await oneOrg.close();
      await single.drop();
    }
  });

  it("pending_person_is_never_sent_to_the_collector (ORG-021)", async () => {
    const pending = await signIn(stores, { email: uniqueEmail("pend"), orgs: [], pending_org: slugB });
    const res = await post("metrics", await tokenFor(pending), body);
    // T48's `pending.hold` stores it (2xx); until then the placeholder answers 403 pending_approval. Never 5xx, never forwarded.
    expect(res.statusCode).toBeLessThan(500);
    expect(seen).toHaveLength(0);
  });

  it("collector_down_is_503_with_retry_after (OTL-020, test 20)", async () => {
    const token = await tokenFor(await person(slugA));
    const closed = createServer();
    await new Promise<void>((ok) => closed.listen(0, "127.0.0.1", ok));
    const port = portOf(closed);
    await new Promise((ok) => closed.close(ok));
    const down = await buildApp(
      createAppState({
        ...stores,
        config: { ...stores.config, otel_collector_url: `http://127.0.0.1:${String(port)}` },
      }),
    );
    try {
      const res = await down.inject({
        method: "POST",
        url: "/v1/otlp/v1/metrics",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: body,
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers["retry-after"]).toBe("5");
    } finally {
      await down.close();
    }
  });

  it("body_over_16_mb_is_413", async () => {
    const token = await tokenFor(await person(slugA));
    const res = await post("metrics", token, Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
    expect(res.statusCode).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it("forward_is_idempotent_and_stateless (run twice)", async () => {
    const send = () =>
      otlpProxy.forward(
        stores,
        "alice@example.com",
        orgA,
        "otlp_logs",
        Buffer.from(body),
        "application/json",
        null,
      );
    const first = await send();
    const second = await send();
    expect(second.status).toBe(first.status);
    expect(second.body.equals(first.body)).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.headers).toMatchObject({
      "x-gitai-subject": "alice@example.com",
      "x-gitai-org-id": orgA,
    });
    // the shared identity (null) sends no subject
    await otlpProxy.forward(stores, null, orgA, "otlp_traces", Buffer.from(body), "application/json", null);
    expect(seen[2]?.url).toBe("/v1/traces");
    expect(seen[2]?.headers["x-gitai-subject"]).toBeUndefined();
  });

  it("counts_requests_by_status_and_never_logs_tokens (PRV-019)", async () => {
    const before = otlpProxy.statusCounts().get(200) ?? 0;
    await post("metrics", await tokenFor(await person(slugA)), body);
    expect(otlpProxy.statusCounts().get(200)).toBe(before + 1);
    const log = logLines.join("");
    expect(log).toContain("otlp proxy");
    for (const secret of secrets) {
      expect(log.includes(secret)).toBe(false);
    }
    expect(log.includes(PROXY_TOKEN)).toBe(false);
  });
});

describe("OTLP proxy modes", () => {
  it("routes_answer_404_unless_the_authenticator_is_proxy (G33 item 1)", async () => {
    const oidc = await buildApp(
      createAppState({ ...stores, config: { ...stores.config, otel_authenticator: "oidc" } }),
    );
    try {
      const res = await oidc.inject({
        method: "POST",
        url: "/v1/otlp/v1/metrics",
        headers: { "content-type": "application/json" },
        payload: "{}",
      });
      expect(res.statusCode).toBe(404);
      expect(seen).toHaveLength(0);
    } finally {
      await oidc.close();
    }
  });
});

describe("mint-otel-token", () => {
  const SCRIPT = resolve(import.meta.dirname, "../src/bin/mint-otel-token.ts");

  function run(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((ok) => {
      const child = spawn(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
        cwd: resolve(import.meta.dirname, ".."),
        env: { PATH: process.env.PATH ?? "", ...scratch.env },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString()));
      child.stderr.on("data", (c: Buffer) => (err += c.toString()));
      child.on("close", (code) => {
        ok({ code, out, err });
      });
    });
  }

  it("shared_token_has_shared_subject_and_email (OTL-003)", async () => {
    const r = await run(["--shared", "--days", "120"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out.endsWith("\n")).toBe(true);
    const c = decodeJwt(r.out.trim());
    expect(c.sub).toBe("shared");
    expect(c.email).toBe("shared");
    expect(c.iss).toBe(BASE);
    expect(c.aud).toBe(OTEL_AUDIENCE);
    expect((c.exp ?? 0) - (c.iat ?? 0)).toBe(120 * 86400);
  });

  it("personal_token_expired_and_org_override (OTL-002)", async () => {
    const alice = await person(slugA);
    const r = await run(["--email", alice.email, "--expires-in-seconds", "-120"]);
    expect(r.code, r.err).toBe(0);
    const c = decodeJwt(r.out.trim());
    expect(c.sub).toBe(alice.id);
    expect(c.org_id).toBe(orgA);
    expect((c.exp ?? 0) - (c.iat ?? 0)).toBe(-120);
    const other = await run(["--email", alice.email, "--minutes", "60", "--org", slugB]);
    expect(other.code, other.err).toBe(0);
    expect(decodeJwt(other.out.trim()).org_id).toBe(orgB);
    const unknown = await run(["--email", "nobody@example.com"]);
    expect(unknown.code).not.toBe(0);
    expect(unknown.out).toBe("");
  });
});
