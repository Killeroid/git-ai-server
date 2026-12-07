// T11 integration tests: the OAuth device flow, token refresh, install nonce and the bearer lookup, against a migrated
// scratch database with the real routes, the real directory sessions and the test clock.
// Implements IDN-013 to IDN-022, IDN-037 (the claims `whoami` reads), ORG-020 (a pending person approves a device).
import { createHash } from "node:crypto";
import { AppError, createLogger, oauth, resolveCli, type Stores, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { jwtVerify } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import * as oauth_routes from "../src/routes/oauth.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, asJson, buildT12App, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

const SECRET = "test-oauth-signing-secret-0000000000000000";
const T0 = new Date("2030-01-01T00:00:00.000Z");
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DAY_MS = 24 * 3600 * 1000;

let scratch: Scratch;
let stores: Stores;
let app: FastifyInstance;
let orgA: Uuid;
let orgB: Uuid;
let slugA = "";
const slugB = "globex-t11";
const logLines: string[] = [];
/** Every secret the tests saw (device codes, tokens, nonces): none may reach the log. */
const seenSecrets: string[] = [];

const tokenResponse = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  refresh_token: z.string(),
  refresh_expires_in: z.number(),
});
type Tokens = z.infer<typeof tokenResponse>;

const claimsSchema = z.object({
  iss: z.string(),
  sub: z.string(),
  email: z.string(),
  name: z.string(),
  personal_org_id: z.string().optional(),
  orgs: z.array(
    z.object({ org_id: z.string(), org_name: z.string(), org_slug: z.string(), role: z.string() }),
  ),
  iat: z.number(),
  exp: z.number(),
  jti: z.string(),
});

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function setClock(at: Date | null): void {
  if (stores.test_clock === null) {
    throw AppError.internal("the test clock is not enabled");
  }
  stores.test_clock.set(at);
}

function advance(ms: number): void {
  setClock(new Date(stores.clock.now().getTime() + ms));
}

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

function cookieOf(p: Person): Record<string, string> {
  return { cookie: `gitai_session=${p.cookie}` };
}

function postJson(url: string, payload: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return app.inject({
    method: "POST",
    url,
    payload: JSON.stringify(payload),
    headers: { "content-type": "application/json", ...headers },
  });
}

function postRaw(url: string, payload: string, headers: Record<string, string> = {}): Promise<Res> {
  return app.inject({
    method: "POST",
    url,
    payload,
    headers: { "content-type": "application/json", ...headers },
  });
}

function tokenReq(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Res> {
  return postJson("/worker/oauth/token", { client_id: "git-ai-cli", ...body }, headers);
}

function pollReq(device_code: string, client_id = "git-ai-cli"): Promise<Res> {
  return postJson("/worker/oauth/token", { grant_type: DEVICE_GRANT, device_code, client_id });
}

async function startDevice(): Promise<{ device_code: string; user_code: string }> {
  const res = await postJson("/worker/oauth/device/code", {});
  expect(res.statusCode, res.body).toBe(200);
  const j = asJson(res);
  const device_code = String(j.device_code);
  seenSecrets.push(device_code);
  return { device_code, user_code: String(j.user_code) };
}

function web(method: "GET" | "POST", url: string, p: Person | null, csrf = true): Promise<Res> {
  return app.inject({
    method,
    url,
    headers: { ...(p === null ? {} : cookieOf(p)), ...(csrf && method === "POST" ? CSRF : {}) },
  });
}

function expectOauthError(res: Res, error: string): void {
  expect(res.statusCode, res.body).toBe(400);
  expect(res.headers["content-type"]).toContain("application/json");
  expect(res.json()).toEqual({ error });
}

function readTokens(res: Res): Tokens {
  expect(res.statusCode, res.body).toBe(200);
  const t = tokenResponse.parse(res.json());
  seenSecrets.push(t.access_token, t.refresh_token);
  return t;
}

function claims(access_token: string): z.infer<typeof claimsSchema> {
  const segments = access_token.split(".");
  expect(segments).toHaveLength(3);
  return claimsSchema.parse(JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8")));
}

/** A person with a session, a member of org A (home). */
function member(label = "dev"): Promise<Person> {
  return signIn(stores, {
    email: uniqueEmail(label),
    name: `Dev ${label}`,
    orgs: [{ slug: slugA, role: "member" }],
  });
}

/** Device code approved by `p`; returns the device code. */
async function approvedDevice(p: Person): Promise<string> {
  const d = await startDevice();
  const res = await web("POST", `/v1/device/${d.user_code}/approve`, p);
  expect(res.statusCode, res.body).toBe(204);
  return d.device_code;
}

async function loginTokens(p: Person, headers: Record<string, string> = {}): Promise<Tokens> {
  const device_code = await approvedDevice(p);
  const res = await postJson(
    "/worker/oauth/token",
    { grant_type: DEVICE_GRANT, device_code, client_id: "git-ai-cli" },
    headers,
  );
  return readTokens(res);
}

async function newNonce(p: Person): Promise<string> {
  const res = await web("POST", "/v1/install-nonce", p);
  expect(res.statusCode, res.body).toBe(201);
  const nonce = String(asJson(res).nonce);
  seenSecrets.push(nonce);
  return nonce;
}

beforeAll(async () => {
  scratch = await createScratch({ OAUTH_TOKEN_SIGNING_SECRET: SECRET });
  orgA = scratch.config.default_org_id;
  orgB = await scratch.insertOrg(slugB);
  slugA = (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA]))[0]?.slug ?? "";
  const log = createLogger("gitai", "debug", {
    write(chunk: string): void {
      logLines.push(chunk);
    },
  });
  stores = { ...scratch.stores, log };
  setClock(T0);
  const app_ = await createApp(createAppState(stores));
  oauth_routes.routes(app_);
  await app_.ready();
  app = app_;
});

afterEach(() => {
  setClock(T0);
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

describe("device code issuance", () => {
  // IDN-013
  it("device_code_shape", async () => {
    const res = await postJson("/worker/oauth/device/code", {});
    expect(res.statusCode, res.body).toBe(200);
    const j = asJson(res);
    seenSecrets.push(String(j.device_code));
    expect(Object.keys(j).sort()).toEqual([
      "device_code",
      "expires_in",
      "interval",
      "user_code",
      "verification_uri",
      "verification_uri_complete",
    ]);
    expect(typeof j.device_code).toBe("string");
    expect(String(j.device_code)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(String(j.user_code)).toMatch(USER_CODE);
    expect(j.verification_uri).toBe("https://gitai.localtest.me/device");
    expect(j.verification_uri_complete).toBe(
      `https://gitai.localtest.me/device?user_code=${String(j.user_code)}`,
    );
    expect(j.expires_in).toBe(900);
    expect(j.interval).toBe(5);
    // stored hashed, pending, expiry from the injected clock (IDN-013 AC3)
    const stored = await rows<{
      status: string;
      expires_at: Date;
      interval_s: number;
      person_id: string | null;
    }>(
      "SELECT status, expires_at, interval_s, person_id FROM oauth_device_codes WHERE device_code_hash = $1",
      [sha256(String(j.device_code))],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: "pending", interval_s: 5, person_id: null });
    expect(stored[0]?.expires_at.getTime()).toBe(T0.getTime() + 900_000);
    const plain = await rows<{ n: string }>(
      "SELECT count(*) AS n FROM oauth_device_codes d WHERE d::text LIKE '%' || $1 || '%'",
      [String(j.device_code)],
    );
    expect(plain[0]?.n).toBe("0");
  });

  // IDN-013, ING-018: the CLI does not trim the base URL, so a trailing slash gives `//worker/...`
  it("double_slash_path", async () => {
    const res = await postJson("//worker/oauth/device/code", {});
    expect(res.statusCode, res.body).toBe(200);
    seenSecrets.push(String(asJson(res).device_code));
    const tok = await postJson("//worker/oauth/token", { grant_type: "password", client_id: "git-ai-cli" });
    expectOauthError(tok, "unsupported_grant_type");
  });

  // IDN-013 AC1: the body is not read at all, whatever it holds
  it("device_code_accepts_empty_and_any_body", async () => {
    for (const payload of ["", "{}", '{"client_id":"x","scope":"y"}', "not json"]) {
      const res = await postRaw("/worker/oauth/device/code", payload);
      expect(res.statusCode, `${payload}: ${res.body}`).toBe(200);
      seenSecrets.push(String(asJson(res).device_code));
    }
    const noType = await app.inject({ method: "POST", url: "/worker/oauth/device/code" });
    expect(noType.statusCode).toBe(200);
  });

  // IDN-013: user codes are unique across many issues
  it("user_codes_are_distinct", async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 30; i += 1) {
      codes.add((await startDevice()).user_code);
    }
    expect(codes.size).toBe(30);
  });
});

describe("device polling", () => {
  // IDN-015
  it("poll_pending_then_slow_down", async () => {
    const d = await startDevice();
    expectOauthError(await pollReq(d.device_code), "authorization_pending");
    expectOauthError(await pollReq(d.device_code), "slow_down");
    advance(4999);
    expectOauthError(await pollReq(d.device_code), "slow_down");
    // a slow_down answer does not restart the interval: 5 s after the last accepted poll it is allowed again
    advance(1);
    expectOauthError(await pollReq(d.device_code), "authorization_pending");
    advance(6000);
    expectOauthError(await pollReq(d.device_code), "authorization_pending");
  });

  // IDN-014, IDN-015, IDN-016, IDN-019, IDN-037
  it("approve_then_token", async () => {
    const alice = await signIn(stores, {
      email: uniqueEmail("alice"),
      name: "Alice Anders",
      orgs: [{ slug: slugA, role: "admin" }],
    });
    const d = await startDevice();
    const info = await web("GET", `/v1/device/${d.user_code}`, alice);
    expect(info.statusCode, info.body).toBe(200);
    expect(asJson(info)).toEqual({
      user_code: d.user_code,
      status: "pending",
      expires_at: new Date(T0.getTime() + 900_000).toISOString(),
    });
    const approve = await web("POST", `/v1/device/${d.user_code}/approve`, alice);
    expect(approve.statusCode, approve.body).toBe(204);
    expect(approve.body).toBe("");
    const stored = await rows<{ person_id: string; status: string; approved_at: Date }>(
      "SELECT person_id, status, approved_at FROM oauth_device_codes WHERE user_code = $1",
      [d.user_code],
    );
    expect(stored[0]).toMatchObject({ person_id: alice.id, status: "approved" });
    expect(stored[0]?.approved_at.getTime()).toBe(T0.getTime());

    const res = await pollReq(d.device_code);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(asJson(res)).sort()).toEqual([
      "access_token",
      "expires_in",
      "refresh_expires_in",
      "refresh_token",
      "token_type",
    ]);
    const t = readTokens(res);
    expect(t.token_type).toBe("Bearer");
    expect(t.expires_in).toBe(3600);
    expect(t.refresh_expires_in).toBe(7_776_000);
    expect(t.refresh_token).toMatch(/^grt_[0-9A-Za-z]{40}$/);
    const header: unknown = JSON.parse(
      Buffer.from(t.access_token.split(".")[0] ?? "", "base64url").toString("utf8"),
    );
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    const c = claims(t.access_token);
    expect(c.sub).toBe(alice.id);
    expect(c.email).toBe(alice.email);
    expect(c.name).toBe("Alice Anders");
    expect(c.iss).toBe("https://gitai.localtest.me");
    expect(c.iat).toBe(T0.getTime() / 1000);
    expect(c.exp).toBe(T0.getTime() / 1000 + 3600);
    expect(c.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.personal_org_id).toBe(orgA);
    expect(c.orgs[0]).toEqual({ org_id: orgA, org_name: "Acme (test)", org_slug: slugA, role: "admin" });
    // the signature is real: signed with OAUTH_TOKEN_SIGNING_SECRET
    const verified = await jwtVerify(t.access_token, new TextEncoder().encode(SECRET), {
      algorithms: ["HS256"],
      currentDate: T0,
    });
    expect(verified.payload.sub).toBe(alice.id);
    // the access token authenticates as that person (IDN-017)
    expect(await oauth.personForAccessToken(stores, t.access_token, T0)).toBe(alice.id);
    const principal = await resolveCli(stores, { authorization: `Bearer ${t.access_token}` });
    expect(principal).toMatchObject({ kind: "user", person_id: alice.id });
  });

  // IDN-015 AC3: a device code is single use
  it("device_code_single_use", async () => {
    const alice = await member();
    const device_code = await approvedDevice(alice);
    readTokens(await pollReq(device_code));
    expectOauthError(await pollReq(device_code), "expired_token");
    const issued = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      alice.id,
    ]);
    expect(issued[0]?.n).toBe("1");
  });

  // IDN-014, IDN-015
  it("deny", async () => {
    const alice = await member();
    const d = await startDevice();
    expect((await web("POST", `/v1/device/${d.user_code}/deny`, alice)).statusCode).toBe(204);
    expect(asJson(await web("GET", `/v1/device/${d.user_code}`, alice)).status).toBe("denied");
    expectOauthError(await pollReq(d.device_code), "access_denied");
    // a denied code cannot be approved afterwards
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, alice)).statusCode).toBe(409);
    expectOauthError(await pollReq(d.device_code), "access_denied");
  });

  // IDN-014, IDN-015
  it("expired", async () => {
    const alice = await member();
    const d = await startDevice();
    const e = await startDevice();
    expect((await web("POST", `/v1/device/${e.user_code}/approve`, alice)).statusCode).toBe(204);
    advance(900_001);
    expectOauthError(await pollReq(d.device_code), "expired_token");
    // an approved code that was not collected in time is expired too
    expectOauthError(await pollReq(e.device_code), "expired_token");
    const res = await web("GET", `/v1/device/${d.user_code}`, alice);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "not_found" } });
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, alice)).statusCode).toBe(404);
    expect((await web("POST", `/v1/device/${d.user_code}/deny`, alice)).statusCode).toBe(404);
  });

  // IDN-015 AC3: a code that is used is not a code a person can still approve or look up
  it("used_code_is_gone_for_the_web", async () => {
    const alice = await member();
    const d = await startDevice();
    await web("POST", `/v1/device/${d.user_code}/approve`, alice);
    readTokens(await pollReq(d.device_code));
    expect((await web("GET", `/v1/device/${d.user_code}`, alice)).statusCode).toBe(404);
  });

  // IDN-015: wrong device codes
  it("unknown_device_code_is_invalid_grant", async () => {
    expectOauthError(await pollReq("A".repeat(43)), "invalid_grant");
    expectOauthError(await pollReq(""), "invalid_grant");
  });

  // IDN-015
  it("unsupported_grant", async () => {
    expectOauthError(await tokenReq({ grant_type: "password" }), "unsupported_grant_type");
    expectOauthError(await tokenReq({}), "unsupported_grant_type");
    expectOauthError(await tokenReq({ grant_type: 7 }), "unsupported_grant_type");
  });

  // IDN-015: malformed requests
  it("malformed_token_requests", async () => {
    expectOauthError(await postRaw("/worker/oauth/token", "{nope"), "invalid_request");
    expectOauthError(await postRaw("/worker/oauth/token", ""), "invalid_request");
    expectOauthError(await postRaw("/worker/oauth/token", "[]"), "invalid_request");
    expectOauthError(await postRaw("/worker/oauth/token", "null"), "invalid_request");
    expectOauthError(await tokenReq({ grant_type: DEVICE_GRANT }), "invalid_request");
    expectOauthError(await tokenReq({ grant_type: "refresh_token" }), "invalid_request");
    expectOauthError(await tokenReq({ grant_type: "install_nonce", install_nonce: 5 }), "invalid_request");
  });
});

describe("client ids", () => {
  // IDN-020
  it("client_id_checked", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    for (const bad of [{ client_id: "other" }, { client_id: "" }, { client_id: 3 }, {}]) {
      const res = await postJson("/worker/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: t.refresh_token,
        ...bad,
      });
      expectOauthError(res, "invalid_client");
    }
    // the check comes before the grant type
    expectOauthError(
      await postJson("/worker/oauth/token", { grant_type: "password", client_id: "other" }),
      "invalid_client",
    );
    const ok = await postJson("/worker/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: t.refresh_token,
      client_id: "gitai-otel-helper",
    });
    readTokens(ok);
  });
});

describe("refresh", () => {
  // IDN-018, IDN-019 AC2
  it("refresh_non_rotating", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    advance(DAY_MS);
    const res = await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    const r1 = readTokens(res);
    expect(r1.refresh_token).toBe(t.refresh_token);
    expect(r1.access_token).not.toBe(t.access_token);
    expect(r1.token_type).toBe("Bearer");
    expect(r1.expires_in).toBe(3600);
    expect(r1.refresh_expires_in).toBe(7_776_000 - 86_400);
    expect(claims(r1.access_token).sub).toBe(alice.id);
    // the first access token expired with its hour; the refreshed one works
    const now = stores.clock.now();
    expect(await oauth.personForAccessToken(stores, t.access_token, now)).toBeNull();
    expect(await oauth.personForAccessToken(stores, r1.access_token, now)).toBe(alice.id);
    // replaying the same refresh token is allowed (not rotated, 09 10 B1) and yields yet another access token
    advance(1000);
    const r2 = readTokens(await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }));
    expect(r2.refresh_token).toBe(t.refresh_token);
    expect(r2.access_token).not.toBe(r1.access_token);
    expect(r2.refresh_expires_in).toBe(7_776_000 - 86_400 - 1);
    // an earlier access token keeps working until its own expiry
    const later = stores.clock.now();
    expect(await oauth.personForAccessToken(stores, r1.access_token, later)).toBe(alice.id);
    expect(await oauth.personForAccessToken(stores, r2.access_token, later)).toBe(alice.id);
    // only hashes in the database, the refresh hash and access hash of the row are unchanged by a refresh
    const row = await rows<{ access_hash: string; refresh_hash: string; access_expires_at: Date }>(
      "SELECT access_hash, refresh_hash, access_expires_at FROM oauth_tokens WHERE person_id = $1",
      [alice.id],
    );
    expect(row).toHaveLength(1);
    expect(row[0]?.access_hash).toBe(sha256(t.access_token));
    expect(row[0]?.refresh_hash).toBe(sha256(t.refresh_token));
    expect(row[0]?.access_expires_at.getTime()).toBe(later.getTime() + 3_600_000);
  });

  // IDN-018 AC1
  it("refresh_concurrent", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    advance(3_000_000);
    const [a, b] = await Promise.all([
      tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
      tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
    ]);
    const ta = readTokens(a);
    const tb = readTokens(b);
    expect(ta.access_token).not.toBe(tb.access_token);
    const now = stores.clock.now();
    expect(await oauth.personForAccessToken(stores, ta.access_token, now)).toBe(alice.id);
    expect(await oauth.personForAccessToken(stores, tb.access_token, now)).toBe(alice.id);
    const n = await rows<{ n: string }>(
      "SELECT count(*) AS n FROM oauth_access_tokens a JOIN oauth_tokens t ON t.id = a.token_id WHERE t.person_id = $1",
      [alice.id],
    );
    expect(n[0]?.n).toBe("3");
  });

  // IDN-018 AC3
  it("refresh_invalid", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    expectOauthError(
      await tokenReq({ grant_type: "refresh_token", refresh_token: `grt_${"x".repeat(40)}` }),
      "invalid_grant",
    );
    expectOauthError(
      await tokenReq({ grant_type: "refresh_token", refresh_token: t.access_token }),
      "invalid_grant",
    );
    // an access token is not a refresh token, a refresh token is not a bearer
    expect(await oauth.personForAccessToken(stores, t.refresh_token, T0)).toBeNull();
    // expired refresh token
    advance(7_776_000_000 + 1000);
    expectOauthError(
      await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
      "invalid_grant",
    );
  });

  // IDN-018, IDN-017: a deactivated person
  it("refresh_deactivated_person", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [alice.id]);
    expectOauthError(
      await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
      "invalid_grant",
    );
    expect(await oauth.personForAccessToken(stores, t.access_token, T0)).toBeNull();
    await expect(resolveCli(stores, { authorization: `Bearer ${t.access_token}` })).rejects.toMatchObject({
      status: 401,
    });
  });

  // IDN-018: a revoked row cannot refresh
  it("refresh_revoked", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    await scratch.owner.query("UPDATE oauth_tokens SET revoked_at = now() WHERE person_id = $1", [alice.id]);
    expectOauthError(
      await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
      "invalid_grant",
    );
  });
});

describe("token storage and validation", () => {
  // IDN-017 AC1, AC2
  it("revoked_token_rejected", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    advance(1000);
    const r = readTokens(await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }));
    const now = stores.clock.now();
    expect(await oauth.personForAccessToken(stores, t.access_token, now)).toBe(alice.id);
    await scratch.owner.query("UPDATE oauth_tokens SET revoked_at = now() WHERE person_id = $1", [alice.id]);
    expect(await oauth.personForAccessToken(stores, t.access_token, now)).toBeNull();
    expect(await oauth.personForAccessToken(stores, r.access_token, now)).toBeNull();
    await expect(resolveCli(stores, { authorization: `Bearer ${r.access_token}` })).rejects.toMatchObject({
      status: 401,
    });
    // a JWT signed with the right secret and a valid exp that was never issued
    const { SignJWT } = await import("jose");
    const forged = await new SignJWT({ email: alice.email })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(alice.id)
      .setIssuedAt(Math.floor(T0.getTime() / 1000))
      .setExpirationTime(Math.floor(T0.getTime() / 1000) + 3600)
      .sign(new TextEncoder().encode(SECRET));
    expect(await oauth.personForAccessToken(stores, forged, now)).toBeNull();
    await expect(resolveCli(stores, { authorization: `Bearer ${forged}` })).rejects.toMatchObject({
      status: 401,
    });
  });

  // IDN-017
  it("token_stored_hashed", async () => {
    const alice = await member();
    const nonce = await newNonce(alice);
    const device = await startDevice();
    await web("POST", `/v1/device/${device.user_code}/approve`, alice);
    const t = readTokens(await pollReq(device.device_code));
    const n = readTokens(await tokenReq({ grant_type: "install_nonce", install_nonce: nonce }));
    const hex64 = /^[0-9a-f]{64}$/;
    const tokenRows = await rows<{ id: string; access_hash: string; refresh_hash: string }>(
      "SELECT id, access_hash, refresh_hash FROM oauth_tokens WHERE person_id = $1",
      [alice.id],
    );
    expect(tokenRows).toHaveLength(2);
    for (const r of tokenRows) {
      expect(r.access_hash).toMatch(hex64);
      expect(r.refresh_hash).toMatch(hex64);
    }
    expect(tokenRows.map((r) => r.refresh_hash).sort()).toEqual(
      [sha256(t.refresh_token), sha256(n.refresh_token)].sort(),
    );
    const access = await rows<{ access_hash: string }>(
      "SELECT a.access_hash FROM oauth_access_tokens a JOIN oauth_tokens t ON t.id = a.token_id WHERE t.person_id = $1",
      [alice.id],
    );
    expect(access.map((r) => r.access_hash).sort()).toEqual(
      [sha256(t.access_token), sha256(n.access_token)].sort(),
    );
    // no table that holds credentials contains any of the secrets as text
    for (const table of ["oauth_tokens", "oauth_access_tokens", "oauth_device_codes", "install_nonces"]) {
      for (const secret of [
        t.access_token,
        t.refresh_token,
        n.access_token,
        n.refresh_token,
        device.device_code,
        nonce,
      ]) {
        const hit = await rows<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} x WHERE x::text LIKE '%' || $1 || '%'`,
          [secret],
        );
        expect(hit[0]?.n, `${table} holds a secret`).toBe("0");
      }
    }
    // client info is recorded without secrets
    const info = await rows<{ client_info: Record<string, unknown> }>(
      "SELECT client_info FROM oauth_tokens WHERE person_id = $1 ORDER BY created_at",
      [alice.id],
    );
    expect(info[0]?.client_info).toMatchObject({ client_id: "git-ai-cli" });
  });

  // IDN-017: the access token lifetime is the token's own
  it("access_token_expires", async () => {
    const alice = await member();
    const t = await loginTokens(alice);
    expect(await oauth.personForAccessToken(stores, t.access_token, new Date(T0.getTime() + 3_599_999))).toBe(
      alice.id,
    );
    expect(
      await oauth.personForAccessToken(stores, t.access_token, new Date(T0.getTime() + 3_600_000)),
    ).toBeNull();
    expect(await oauth.personForAccessToken(stores, "garbage", T0)).toBeNull();
    expect(await oauth.personForAccessToken(stores, "", T0)).toBeNull();
  });

  // IDN-016 (client info headers)
  it("client_info_from_headers", async () => {
    const alice = await member();
    await loginTokens(alice, { "user-agent": "git-ai/1.7.6", "x-distinct-id": "d-123" });
    const info = await rows<{ client_info: Record<string, unknown> }>(
      "SELECT client_info FROM oauth_tokens WHERE person_id = $1",
      [alice.id],
    );
    expect(info[0]?.client_info).toEqual({
      user_agent: "git-ai/1.7.6",
      distinct_id: "d-123",
      client_id: "git-ai-cli",
    });
  });
});

describe("approval", () => {
  // IDN-014: approval needs a session and the CSRF header
  it("approve_requires_session_and_csrf", async () => {
    const alice = await member();
    const d = await startDevice();
    const none = await web("POST", `/v1/device/${d.user_code}/approve`, null);
    expect(none.statusCode).toBe(401);
    const noSession = await app.inject({
      method: "POST",
      url: `/v1/device/${d.user_code}/approve`,
      headers: CSRF,
    });
    expect(noSession.statusCode).toBe(401);
    const noCsrf = await web("POST", `/v1/device/${d.user_code}/approve`, alice, false);
    expect(noCsrf.statusCode).toBe(403);
    expect((await web("POST", `/v1/device/${d.user_code}/deny`, alice, false)).statusCode).toBe(403);
    expect((await web("GET", `/v1/device/${d.user_code}`, null)).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/device/${d.user_code}/approve`,
          headers: { ...CSRF, cookie: `gitai_session=${"A".repeat(43)}` },
        })
      ).statusCode,
    ).toBe(401);
    const row = await rows<{ status: string }>("SELECT status FROM oauth_device_codes WHERE user_code = $1", [
      d.user_code,
    ]);
    expect(row[0]?.status).toBe("pending");
    expectOauthError(await pollReq(d.device_code), "authorization_pending");
  });

  // IDN-014: a deactivated person's session is dead
  it("approve_by_deactivated_person_refused", async () => {
    const alice = await member();
    const d = await startDevice();
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [alice.id]);
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, alice)).statusCode).toBe(401);
    // approved earlier, deactivated before the CLI collected: no tokens
    const bob = await member("bob");
    const e = await startDevice();
    await web("POST", `/v1/device/${e.user_code}/approve`, bob);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [bob.id]);
    expectOauthError(await pollReq(e.device_code), "invalid_grant");
    const issued = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      bob.id,
    ]);
    expect(issued[0]?.n).toBe("0");
  });

  // IDN-014, IDN-015: tolerant user code input, codes of another shape are not found
  it("user_code_normalised", async () => {
    const alice = await member();
    const d = await startDevice();
    const lower = d.user_code.toLowerCase().replace("-", "");
    const res = await web("GET", `/v1/device/${lower}`, alice);
    expect(res.statusCode, res.body).toBe(200);
    expect(asJson(res).user_code).toBe(d.user_code);
    expect((await web("GET", "/v1/device/AAAA-AAAA", alice)).statusCode).toBe(404);
    expect((await web("GET", "/v1/device/x", alice)).statusCode).toBe(404);
    expect((await web("GET", `/v1/device/${"A".repeat(90)}`, alice)).statusCode).toBe(404);
    expect((await web("POST", `/v1/device/${lower}/approve`, alice)).statusCode).toBe(204);
  });

  // ORG-020, G35 item 7
  it("pending_person_can_approve_device", async () => {
    const pending = await signIn(stores, { email: uniqueEmail("pend"), orgs: [], pending_org: slugA });
    const d = await startDevice();
    expect((await web("GET", `/v1/device/${d.user_code}`, pending)).statusCode).toBe(200);
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, pending)).statusCode).toBe(204);
    const t = readTokens(await pollReq(d.device_code));
    const c = claims(t.access_token);
    expect(c.sub).toBe(pending.id);
    expect(c.orgs).toEqual([]);
    expect(c.personal_org_id).toBeUndefined();
    // but a pending person gets nothing else of T11's: no install nonce
    const nonce = await web("POST", "/v1/install-nonce", pending);
    expect(nonce.statusCode).toBe(403);
    expect(nonce.json()).toMatchObject({ error: { code: "pending_approval" } });
  });

  // IDN-014: approve and deny are idempotent in effect, and audit-logged
  it("approve_twice_changes_nothing", async () => {
    const alice = await member();
    const bob = await member("bob");
    const d = await startDevice();
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, alice)).statusCode).toBe(204);
    const before = await rows<{ person_id: string; approved_at: Date; updated_at: Date }>(
      "SELECT person_id, approved_at, updated_at FROM oauth_device_codes WHERE user_code = $1",
      [d.user_code],
    );
    advance(1000);
    // the second approval, by anyone, is refused and does not rebind the code
    const again = await web("POST", `/v1/device/${d.user_code}/approve`, bob);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: { code: "conflict" } });
    expect((await web("POST", `/v1/device/${d.user_code}/deny`, bob)).statusCode).toBe(409);
    const after = await rows<{ person_id: string; approved_at: Date; updated_at: Date }>(
      "SELECT person_id, approved_at, updated_at FROM oauth_device_codes WHERE user_code = $1",
      [d.user_code],
    );
    expect(after).toEqual(before);
    expect(after[0]?.person_id).toBe(alice.id);
    const audit = await rows<{ actor_person_id: string; org_id: string; action: string }>(
      "SELECT actor_person_id, org_id, action FROM audit_log WHERE target = $1 ORDER BY at",
      [d.user_code],
    );
    expect(audit).toEqual([{ actor_person_id: alice.id, org_id: orgA, action: "device.approve" }]);
  });

  // IDN-014: deny is audit-logged
  it("deny_is_audited", async () => {
    const alice = await member();
    const d = await startDevice();
    await web("POST", `/v1/device/${d.user_code}/deny`, alice);
    const audit = await rows<{ action: string }>("SELECT action FROM audit_log WHERE target = $1", [
      d.user_code,
    ]);
    expect(audit).toEqual([{ action: "device.deny" }]);
  });
});

describe("install nonce", () => {
  // IDN-021, IDN-022
  it("install_nonce_once", async () => {
    const alice = await member();
    const res = await web("POST", "/v1/install-nonce", alice);
    expect(res.statusCode, res.body).toBe(201);
    const j = asJson(res);
    expect(Object.keys(j).sort()).toEqual(["expires_at", "nonce"]);
    const nonce = String(j.nonce);
    seenSecrets.push(nonce);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(j.expires_at).toBe(new Date(T0.getTime() + 3_600_000).toISOString());
    const stored = await rows<{ nonce_hash: string; person_id: string; used_at: Date | null }>(
      "SELECT nonce_hash, person_id, used_at FROM install_nonces WHERE nonce_hash = $1",
      [sha256(nonce)],
    );
    expect(stored).toEqual([{ nonce_hash: sha256(nonce), person_id: alice.id, used_at: null }]);

    advance(60_000);
    const t = readTokens(await tokenReq({ grant_type: "install_nonce", install_nonce: nonce }));
    expect(t.expires_in).toBe(3600);
    expect(t.refresh_expires_in).toBe(7_776_000);
    // bound to the session person
    expect(claims(t.access_token).sub).toBe(alice.id);
    expect(await oauth.personForAccessToken(stores, t.access_token, stores.clock.now())).toBe(alice.id);
    const used = await rows<{ used_at: Date }>("SELECT used_at FROM install_nonces WHERE nonce_hash = $1", [
      sha256(nonce),
    ]);
    expect(used[0]?.used_at.getTime()).toBe(T0.getTime() + 60_000);

    // replay: refused, nothing new issued, used_at unchanged (idempotent)
    advance(1000);
    expectOauthError(await tokenReq({ grant_type: "install_nonce", install_nonce: nonce }), "invalid_grant");
    const issued = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      alice.id,
    ]);
    expect(issued[0]?.n).toBe("1");
    const again = await rows<{ used_at: Date }>("SELECT used_at FROM install_nonces WHERE nonce_hash = $1", [
      sha256(nonce),
    ]);
    expect(again).toEqual(used);
    const audit = await rows<{ action: string; actor_person_id: string }>(
      "SELECT action, actor_person_id FROM audit_log WHERE action = 'install_nonce.create' AND actor_person_id = $1",
      [alice.id],
    );
    expect(audit).toHaveLength(1);
  });

  // IDN-021 AC3, IDN-022
  it("install_nonce_expires", async () => {
    const alice = await member();
    const nonce = await newNonce(alice);
    advance(3_600_000);
    expectOauthError(await tokenReq({ grant_type: "install_nonce", install_nonce: nonce }), "invalid_grant");
    expectOauthError(
      await tokenReq({ grant_type: "install_nonce", install_nonce: "A".repeat(43) }),
      "invalid_grant",
    );
    const fresh = await newNonce(alice);
    advance(3_599_999);
    readTokens(await tokenReq({ grant_type: "install_nonce", install_nonce: fresh }));
  });

  // IDN-021: concurrent exchanges of one nonce: exactly one wins
  it("install_nonce_race", async () => {
    const alice = await member();
    const nonce = await newNonce(alice);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => tokenReq({ grant_type: "install_nonce", install_nonce: nonce })),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 200)) {
      expectOauthError(r, "invalid_grant");
    }
    for (const r of results.filter((x) => x.statusCode === 200)) {
      readTokens(r);
    }
    const issued = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      alice.id,
    ]);
    expect(issued[0]?.n).toBe("1");
  });

  // IDN-021: concurrent polls of one approved device code: exactly one wins
  it("device_code_race", async () => {
    const alice = await member();
    const device_code = await approvedDevice(alice);
    const results = await Promise.all([1, 2, 3, 4].map(() => pollReq(device_code)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode === 200)) {
      readTokens(r);
    }
    const issued = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      alice.id,
    ]);
    expect(issued[0]?.n).toBe("1");
  });

  // IDN-021: a session and the CSRF header are required, a deactivated person's nonce does not work
  it("install_nonce_requires_session", async () => {
    const alice = await member();
    expect((await web("POST", "/v1/install-nonce", null)).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/install-nonce", headers: CSRF })).statusCode).toBe(
      401,
    );
    expect((await web("POST", "/v1/install-nonce", alice, false)).statusCode).toBe(403);
    const nonce = await newNonce(alice);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [alice.id]);
    expectOauthError(await tokenReq({ grant_type: "install_nonce", install_nonce: nonce }), "invalid_grant");
    // the failed exchange did not consume the nonce row's person binding or issue a token
    const issued = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      alice.id,
    ]);
    expect(issued[0]?.n).toBe("0");
  });
});

describe("token claims", () => {
  // IDN-016 AC1, ORG-020
  it("token_claims_list_orgs", async () => {
    const p = await signIn(stores, {
      email: uniqueEmail("multi"),
      name: "Multi Org",
      orgs: [
        { slug: slugA, role: "member" },
        { slug: slugB, role: "manager" },
      ],
      home: slugB,
    });
    const c = claims((await loginTokens(p)).access_token);
    expect(c.personal_org_id).toBe(orgB);
    expect(c.orgs).toEqual([
      { org_id: orgB, org_name: slugB, org_slug: slugB, role: "manager" },
      { org_id: orgA, org_name: "Acme (test)", org_slug: slugA, role: "member" },
    ]);
    // the other org's people are not in the claims of someone who is only in one org
    const solo = await member("solo");
    const sc = claims((await loginTokens(solo)).access_token);
    expect(sc.orgs.map((o) => o.org_id)).toEqual([orgA]);
  });

  // IDN-016: a refresh carries the claims as they are then
  it("refresh_reads_current_memberships", async () => {
    const p = await member("grows");
    const t = await loginTokens(p);
    await signIn(stores, { email: p.email, orgs: [{ slug: slugB, role: "admin" }], home: slugA });
    advance(1000);
    const r = readTokens(await tokenReq({ grant_type: "refresh_token", refresh_token: t.refresh_token }));
    expect(claims(r.access_token).orgs.map((o) => o.org_id)).toEqual([orgA, orgB]);
  });
});

describe("guess budget and caps", () => {
  const WRONG = "BBBB-CCCC";

  /** The i-th kind of failed lookup: unknown on GET, unknown on approve, already decided on deny. */
  function failure(i: number, p: Person, decided: string): Promise<Res> {
    switch (i % 3) {
      case 0:
        return web("GET", `/v1/device/${WRONG}`, p);
      case 1:
        return web("POST", "/v1/device/DDDD-FFFF/approve", p);
      default:
        return web("POST", `/v1/device/${decided}/deny`, p);
    }
  }

  async function decidedCode(by: Person): Promise<string> {
    const d = await startDevice();
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, by)).statusCode).toBe(204);
    return d.user_code;
  }

  // R1 (T11 review): 10 failed lookups per person in 15 minutes, then 429 `rate_limited`
  it("guess_budget_blocks_the_eleventh_failure", async () => {
    const p = await member("guesser");
    const q = await member("bystander");
    const decided = await decidedCode(q);
    for (let i = 0; i < 10; i += 1) {
      const res = await failure(i, p, decided);
      expect(res.statusCode, `failure ${String(i + 1)}`).toBe(i % 3 === 2 ? 409 : 404);
    }
    const blocked = await web("GET", `/v1/device/${WRONG}`, p);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: "rate_limited" } });
    // a correct code from the blocked person is refused too, and stays untouched
    const good = await startDevice();
    expect((await web("GET", `/v1/device/${good.user_code}`, p)).statusCode).toBe(429);
    expect((await web("POST", `/v1/device/${good.user_code}/approve`, p)).statusCode).toBe(429);
    expect((await web("POST", `/v1/device/${good.user_code}/deny`, p)).statusCode).toBe(429);
    // another person is unaffected
    expect((await web("POST", `/v1/device/${good.user_code}/approve`, q)).statusCode).toBe(204);
    // one audit row for the window: the person only, never the guessed code
    const audit = await rows<{ actor_person_id: string; target: string; details: string }>(
      "SELECT actor_person_id, target, details::text AS details FROM audit_log WHERE action = 'device.guess_failed' AND actor_person_id = $1",
      [p.id],
    );
    expect(audit).toEqual([{ actor_person_id: p.id, target: p.id, details: "{}" }]);
    // the window runs 15 minutes from the first failure on the injected clock
    advance(899_999);
    expect((await web("GET", `/v1/device/${WRONG}`, p)).statusCode).toBe(429);
    advance(1);
    const again = await startDevice();
    expect((await web("GET", `/v1/device/${again.user_code}`, p)).statusCode).toBe(200);
    expect((await web("POST", `/v1/device/${again.user_code}/approve`, p)).statusCode).toBe(204);
    // a failure after the window starts a new count
    expect((await web("GET", `/v1/device/${WRONG}`, p)).statusCode).toBe(404);
    const row = await rows<{ failures: number }>(
      "SELECT failures FROM oauth_device_guesses WHERE person_id = $1",
      [p.id],
    );
    expect(row).toEqual([{ failures: 1 }]);
  });

  // R1: a successful lookup does not reset the counter
  it("guess_budget_is_not_reset_by_a_success", async () => {
    const p = await member("steady");
    const decided = await decidedCode(await member("other2"));
    for (let i = 0; i < 9; i += 1) {
      expect([404, 409]).toContain((await failure(i, p, decided)).statusCode);
    }
    const good = await startDevice();
    expect((await web("GET", `/v1/device/${good.user_code}`, p)).statusCode).toBe(200);
    expect((await web("GET", `/v1/device/${WRONG}`, p)).statusCode).toBe(404); // the 10th failure
    expect((await web("GET", `/v1/device/${WRONG}`, p)).statusCode).toBe(429);
  });

  // R1: a code of the wrong shape is a guess too
  it("guess_budget_counts_malformed_codes", async () => {
    const p = await member("sloppy");
    for (let i = 0; i < 10; i += 1) {
      expect((await web("GET", "/v1/device/nope", p)).statusCode).toBe(404);
    }
    expect((await web("GET", "/v1/device/nope", p)).statusCode).toBe(429);
  });

  // R2: at most 1000 live device codes deployment-wide; the pinned CLI fails the login on any non-200
  // (src/auth/client.rs, start_device_flow: "Server error (<status>): <body>", docs/05 section 2.1)
  it("device_code_cap", async () => {
    await scratch.owner.query(
      `INSERT INTO oauth_device_codes (device_code_hash, user_code, status, expires_at)
       SELECT md5(i::text) || md5(i::text || 'x'), 'cap-' || i, 'pending', $1 FROM generate_series(1, 1000) i`,
      [new Date(T0.getTime() + 900_000)],
    );
    try {
      const res = await postJson("/worker/oauth/device/code", {});
      expect(res.statusCode).toBe(429);
      expect(res.json()).toMatchObject({ details: "rate_limited" });
      expect(typeof asJson(res).error).toBe("string");
    } finally {
      await scratch.owner.query("DELETE FROM oauth_device_codes WHERE user_code LIKE 'cap-%'");
    }
    const ok = await postJson("/worker/oauth/device/code", {});
    expect(ok.statusCode, ok.body).toBe(200);
    seenSecrets.push(String(asJson(ok).device_code));
  });

  // R6: a pending person's token is a pending principal, and only allowPending lets it through
  it("pending_token_is_pending_principal", async () => {
    const pending = await signIn(stores, { email: uniqueEmail("pend2"), orgs: [], pending_org: slugA });
    const d = await startDevice();
    expect((await web("POST", `/v1/device/${d.user_code}/approve`, pending)).statusCode).toBe(204);
    const t = readTokens(await pollReq(d.device_code));
    const bearer = { authorization: `Bearer ${t.access_token}` };
    expect(await resolveCli(stores, bearer)).toMatchObject({ kind: "pending", person_id: pending.id });
    const probe = await buildT12App(stores);
    try {
      const allowed = await probe.inject({ method: "GET", url: "/worker/t/who", headers: bearer });
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(allowed.json()).toMatchObject({ kind: "pending", person_id: pending.id });
      const refused = await probe.inject({ method: "GET", url: "/worker/t/org", headers: bearer });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ details: "pending_approval" });
    } finally {
      await probe.close();
    }
  });
});

describe("housekeeping and logs", () => {
  // step 12: stale device codes, nonces and access-token rows are removed, once an hour, by the device-code handler
  it("stale_rows_are_purged", async () => {
    const alice = await member("purge");
    const t = await loginTokens(alice);
    const nonce = await newNonce(alice);
    const device = await startDevice();
    await web("POST", `/v1/device/${device.user_code}/deny`, alice);
    expect((await web("GET", "/v1/device/BBBB-CCCC", alice)).statusCode).toBe(404); // a guess counter row exists
    advance(8 * DAY_MS);
    // the hourly guard: the first device-code call after the interval purges
    await startDevice();
    const left = await rows<{ d: string; n: string; a: string }>(
      `SELECT (SELECT count(*) FROM oauth_device_codes WHERE user_code = $1) AS d,
              (SELECT count(*) FROM install_nonces WHERE nonce_hash = $2) AS n,
              (SELECT count(*) FROM oauth_access_tokens WHERE access_hash = $3) AS a`,
      [device.user_code, sha256(nonce), sha256(t.access_token)],
    );
    expect(left[0]).toEqual({ d: "0", n: "0", a: "0" });
    // the token row itself (the refresh token) stays
    const kept = await rows<{ n: string }>("SELECT count(*) AS n FROM oauth_tokens WHERE person_id = $1", [
      alice.id,
    ]);
    expect(kept[0]?.n).toBe("1");
    const guesses = await rows<{ n: string }>(
      "SELECT count(*) AS n FROM oauth_device_guesses WHERE person_id = $1",
      [alice.id],
    );
    expect(guesses[0]?.n).toBe("0");
  });

  // 09 section 9 item 5: no secret reaches the log (this test runs last in the file)
  it("no_secrets_in_logs", () => {
    expect(seenSecrets.length).toBeGreaterThan(20);
    const log = logLines.join("\n");
    for (const secret of seenSecrets) {
      expect(log.includes(secret)).toBe(false);
    }
    expect(log).not.toContain(SECRET);
  });
});
