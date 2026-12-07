// T10 integration tests: Entra and generic OIDC sign-in, server-side sessions, dev login, the directory sync.
// The authority and Graph are the in-process fake of t10_mock_entra.ts (plain http, fake keys and secrets).
// Implements IDN-001 to IDN-009, IDN-011, IDN-012, IDN-039 (the revocation), IDN-041 (the Entra sync), IDN-042 to
// IDN-044, ORG-002, ORG-016 (the sync skip), ORG-018 (creating requests), ORG-025 (the grant), PRV-001.
import { createHash } from "node:crypto";
import { AppError, crypto as coreCrypto, db, directory, newId, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { onStartup } from "../src/routes/web_auth.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import {
  ENTRA_CLIENT_ID,
  ENTRA_SECRET,
  MockEntra,
  OIDC_CLIENT_ID,
  OIDC_SECRET,
  type IssuedClaims,
} from "./t10_mock_entra.js";

const CSRF = { "x-requested-with": "gitai-web" };
const NOW = new Date("2026-12-02T10:00:00.000Z");

let mock: MockEntra;
let scratch: Scratch;
let app: FastifyInstance;
let defaultOrg: Uuid;

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

interface Started {
  state: string;
  nonce: string;
  challenge: string;
  location: URL;
  /** the value of the login-binding cookie set at login start (T10-R3) */
  binding: string;
}

async function appWith(over: Record<string, unknown>): Promise<FastifyInstance> {
  const stores = { ...scratch.stores, config: { ...scratch.stores.config, ...over } };
  return buildApp(createAppState(stores));
}

async function startLogin(url = "/auth/login?return_to=/repos", a = app): Promise<Started> {
  const res = await a.inject({ method: "GET", url });
  expect(res.statusCode).toBe(302);
  const location = new URL(String(res.headers.location));
  const bound = /gitai_login=([^;]*)/.exec((res.headers["set-cookie"] ?? "").toString());
  return {
    binding: bound?.[1] ?? "",
    state: location.searchParams.get("state") ?? "",
    nonce: location.searchParams.get("nonce") ?? "",
    challenge: location.searchParams.get("code_challenge") ?? "",
    location,
  };
}

async function callback(
  claims: IssuedClaims,
  s: Started,
  over: {
    issuer?: "entra" | "oidc";
    nonce?: string;
    challenge?: string;
    state?: string;
    bad_signature?: boolean;
    audience?: string;
    hs256?: boolean;
    /** the login-binding cookie to send: default the right one, null for none */
    binding?: string | null;
  } = {},
  a = app,
): Promise<Res> {
  const code = mock.issueCode(claims, {
    nonce: over.nonce ?? s.nonce,
    challenge: over.challenge ?? s.challenge,
    issuer: over.issuer ?? "entra",
    ...(over.bad_signature === undefined ? {} : { bad_signature: over.bad_signature }),
    ...(over.audience === undefined ? {} : { audience: over.audience }),
    ...(over.hs256 === undefined ? {} : { hs256: over.hs256 }),
  });
  const binding = over.binding === undefined ? s.binding : over.binding;
  return a.inject({
    method: "GET",
    url: `/auth/callback?code=${code}&state=${encodeURIComponent(over.state ?? s.state)}`,
    headers: binding === null ? {} : { cookie: `gitai_login=${binding}` },
  });
}

function setCookies(res: Res): string[] {
  const h = res.headers["set-cookie"];
  return h === undefined ? [] : Array.isArray(h) ? h : [h];
}

function sessionCookie(res: Res): string {
  const c = setCookies(res).find((x) => x.startsWith("gitai_session="));
  return (c ?? "").split(";")[0]?.slice("gitai_session=".length) ?? "";
}

function getSession(value: string, headers: Record<string, string> = {}, a = app): Promise<Res> {
  return a.inject({
    method: "GET",
    url: "/v1/session",
    headers: { cookie: `gitai_session=${value}`, ...headers },
  });
}

async function signIn(claims: IssuedClaims, a = app): Promise<string> {
  const s = await startLogin("/auth/login", a);
  const res = await callback(claims, s, {}, a);
  expect(res.headers.location).toBe("/");
  return sessionCookie(res);
}

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await scratch.owner.query<T>(sql, params);
  return r.rows;
}

async function one<T extends object>(sql: string, params: unknown[] = []): Promise<T> {
  const r = await rows<T>(sql, params);
  expect(r.length).toBe(1);
  return r[0]!;
}

/** The default scenario of the sync tests: groups admin/manager/team and users u1 to u3. */
function seedDirectory(): void {
  mock.addUser("o-u1", "u1@example.com", "User One");
  mock.addUser("o-u2", "u2@example.com", "User Two");
  mock.addUser("o-u3", "u3@example.com", "User Three");
  mock.addGroup("g-admin", "admins", ["o-u3"]);
  mock.addGroup("g-manager", "managers", ["o-u2"]);
  mock.addGroup("g-platform", "eng-team-platform", ["o-u2"], [], ["o-u3"]);
  mock.addGroup("g-alpha", "eng-team-alpha", ["o-u1"], []);
  mock.addGroup("g-other", "other-group", ["o-u1"]);
  const platform = mock.groups.get("g-platform");
  platform?.groups.push("g-alpha");
}

async function reset(): Promise<void> {
  await scratch.owner.query(
    "TRUNCATE people, person_emails, teams, oidc_login_states, audit_log, org_join_requests, platform_role_grants CASCADE",
  );
  await scratch.owner.query("DELETE FROM org_entra_groups");
  await scratch.owner.query("DELETE FROM org_email_domains");
  await scratch.owner.query("DELETE FROM orgs WHERE NOT is_default");
  await scratch.owner.query("DELETE FROM oidc_providers WHERE id <> 'entra-default'");
  mock.users.clear();
  mock.groups.clear();
  mock.graph_calls = 0;
  mock.token_calls = { code: 0, client_credentials: 0 };
  mock.graph_fail = null;
  mock.page_size = 999;
  mock.token_error = false;
  scratch.stores.test_clock?.set(NOW);
}

/** The sync lock is free when a dedicated connection can take and release it. */
async function lockIsFree(): Promise<boolean> {
  const c = await scratch.stores.pool.connect();
  try {
    const r = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext('directory_sync')) AS ok");
    if (r.rows[0]?.ok === true) {
      await c.query("SELECT pg_advisory_unlock(hashtext('directory_sync'))");
      return true;
    }
    return false;
  } finally {
    c.release();
  }
}

function graph(): directory.GraphClient {
  const g = directory.GraphClient.fromConfig(scratch.stores.config);
  if (g === null) {
    throw AppError.internal("graph not configured");
  }
  return g;
}

beforeAll(async () => {
  mock = new MockEntra();
  await mock.start();
  scratch = await createScratch({
    ENTRA_TENANT_ID: "tenant-1",
    ENTRA_CLIENT_ID,
    ENTRA_CLIENT_SECRET: ENTRA_SECRET,
    ENTRA_AUTHORITY_URL: mock.entra_issuer,
    GRAPH_API_URL: mock.graph_url,
    ENTRA_ADMIN_GROUP_ID: "g-admin",
    ENTRA_MANAGER_GROUP_ID: "g-manager",
    ENTRA_TEAM_GROUP_PREFIX: "eng-team-",
    PLATFORM_SUPERUSER_EMAILS: "root@example.com",
  });
  defaultOrg = scratch.config.default_org_id;
  app = await buildApp(createAppState(scratch.stores));
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
  await mock.stop();
});

beforeEach(reset);

describe("OIDC sign-in (Entra)", () => {
  // IDN-001
  it("login_redirects_with_pkce", async () => {
    const res = await app.inject({ method: "GET", url: "/auth/login?return_to=/repos" });
    expect(res.statusCode).toBe(302);
    const loc = new URL(String(res.headers.location));
    expect(loc.origin).toBe(mock.base);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("state")).toBeTruthy();
    expect(loc.searchParams.get("nonce")).toBeTruthy();
    expect(loc.searchParams.get("client_id")).toBe(ENTRA_CLIENT_ID);
    expect(loc.searchParams.get("redirect_uri")).toBe("https://gitai.localtest.me/auth/callback");
    expect(loc.searchParams.get("scope")).toBe("openid email profile");
    const states = await rows<{ state_hash: string; provider_id: string; return_to: string }>(
      "SELECT state_hash, provider_id, return_to FROM oidc_login_states",
    );
    expect(states).toHaveLength(1);
    expect(states[0]?.provider_id).toBe("entra-default");
    expect(states[0]?.return_to).toBe("/repos");
    // only the hash of the state is stored
    const state = loc.searchParams.get("state") ?? "";
    expect(states[0]?.state_hash).toBe(createHash("sha256").update(state).digest("hex"));
    expect(states[0]?.state_hash).not.toBe(state);
  });

  // IDN-001, IDN-002, IDN-004, IDN-007
  it("callback_creates_person_and_session", async () => {
    mock.addUser("o1", "Ada@Example.com", "Ada");
    mock.addGroup("g-admin", "admins", ["o1"]);
    mock.addGroup("g-alpha", "eng-team-alpha", ["o1"]);
    const s = await startLogin();
    const res = await callback({ oid: "o1", email: "Ada@Example.com", name: "Ada" }, s);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/repos");
    const person = await one<{ id: string; primary_email: string; display_name: string; active: boolean }>(
      "SELECT id, primary_email, display_name, active FROM people",
    );
    expect(person.primary_email).toBe("ada@example.com");
    expect(person.display_name).toBe("Ada");
    expect(person.active).toBe(true);
    const ident = await one<{ provider: string; subject: string }>(
      "SELECT provider, subject FROM person_identities",
    );
    expect(ident).toEqual({ provider: "entra-default", subject: "o1" });
    const m = await one<{ org_id: string; role: string; is_home: boolean }>(
      "SELECT org_id, role, is_home FROM org_memberships",
    );
    expect(m).toEqual({ org_id: defaultOrg, role: "admin", is_home: true });
    const emails = await rows<{ email: string; source: string }>("SELECT email, source FROM person_emails");
    expect(emails).toEqual([{ email: "ada@example.com", source: "idp" }]);
    // a login creates no team (the next syncAll does), but the session cookie is set
    expect(await rows("SELECT 1 FROM teams")).toHaveLength(0);
    const cookie = setCookies(res).find((c) => c.startsWith("gitai_session=")) ?? "";
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/Max-Age=43200/);
    // the token and code never reach the log or a header
    expect(JSON.stringify(res.headers)).not.toMatch(/id_token|user-access-token/);
    expect(mock.token_calls.code).toBe(1);
  });

  // IDN-008, IDN-041: the cookie value is 32 random bytes, base64url; only its sha256 is stored
  it("session_cookie_is_random_and_stored_hashed", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = createHash("sha256").update(value).digest("hex");
    const stored = await rows<{ id_hash: string; expires_at: Date; created_at: Date }>(
      "SELECT id_hash, expires_at, created_at FROM web_sessions",
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id_hash).toBe(hash);
    expect(stored[0]?.id_hash).toMatch(/^[0-9a-f]{64}$/);
    const lifetime = (stored[0]?.expires_at.getTime() ?? 0) - NOW.getTime();
    expect(lifetime).toBe(12 * 3600 * 1000);
  });

  // IDN-001
  it("callback_rejects_reused_state", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const s = await startLogin();
    const first = await callback({ oid: "o1", email: "ada@example.com", name: "Ada" }, s);
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe("/repos");
    const second = await callback({ oid: "o1", email: "ada@example.com", name: "Ada" }, s);
    expect(second.statusCode).toBe(302);
    expect(second.headers.location).toBe("/login?error=state_invalid");
    expect(sessionCookie(second)).toBe("");
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(1);
  });

  // IDN-001
  it("callback_rejects_unknown_missing_and_expired_state", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const s = await startLogin();
    const unknown = await callback({ oid: "o1", email: "ada@example.com" }, s, { state: "not-a-state" });
    expect(unknown.headers.location).toBe("/login?error=state_invalid");
    const missing = await app.inject({
      method: "GET",
      url: "/auth/callback?code=abc",
      headers: { cookie: `gitai_login=${s.binding}` },
    });
    expect(missing.headers.location).toBe("/login?error=state_invalid");
    // the state row is consumed by an expired attempt too: 10 minutes pass on the injected clock
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 10 * 60 * 1000 + 1000));
    const expired = await callback({ oid: "o1", email: "ada@example.com" }, s);
    expect(expired.headers.location).toBe("/login?error=state_invalid");
    expect(await rows("SELECT 1 FROM oidc_login_states")).toHaveLength(0);
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(0);
  });

  // IDN-001: expired states are deleted when a new login starts
  it("login_deletes_expired_states", async () => {
    await startLogin();
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 11 * 60 * 1000));
    await startLogin();
    expect(await rows("SELECT 1 FROM oidc_login_states")).toHaveLength(1);
  });

  // IDN-001
  it("callback_rejects_nonce_signature_audience_and_exchange_failures", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const claims = { oid: "o1", email: "ada@example.com", name: "Ada" };
    const nonce = await callback(claims, await startLogin(), { nonce: "other-nonce" });
    expect(nonce.headers.location).toBe("/login?error=id_token_invalid");
    const sig = await callback(claims, await startLogin(), { bad_signature: true });
    expect(sig.headers.location).toBe("/login?error=id_token_invalid");
    // T10-R5: an HS256 token (signed with the client secret) is refused by the algorithm allow-list
    const hs = await callback(claims, await startLogin(), { hs256: true });
    expect(hs.headers.location).toBe("/login?error=id_token_invalid");
    const aud = await callback(claims, await startLogin(), { audience: "someone-else" });
    expect(aud.headers.location).toBe("/login?error=id_token_invalid");
    const pkce = await callback(claims, await startLogin(), { challenge: "wrong-challenge" });
    expect(pkce.headers.location).toBe("/login?error=token_exchange_failed");
    mock.token_error = true;
    const exchange = await callback(claims, await startLogin(), {});
    expect(exchange.headers.location).toBe("/login?error=token_exchange_failed");
    const s = await startLogin();
    const denied = await app.inject({
      method: "GET",
      url: `/auth/callback?error=access_denied&state=${s.state}`,
      headers: { cookie: `gitai_login=${s.binding}` },
    });
    expect(denied.headers.location).toBe("/login?error=token_exchange_failed");
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(0);
    expect(await rows("SELECT 1 FROM people")).toHaveLength(0);
  });

  // IDN-001
  it("return_to_open_redirect_blocked", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    for (const bad of ["//evil.com", "/\\evil.com", "https://evil.com", "evil", "/a\r\nb", ""]) {
      const s = await startLogin(`/auth/login?return_to=${encodeURIComponent(bad)}`);
      const res = await callback({ oid: "o1", email: "ada@example.com", name: "Ada" }, s);
      expect(res.headers.location, bad).toBe("/");
    }
    const ok = await startLogin(`/auth/login?return_to=${encodeURIComponent("/o/acme/repos?x=1")}`);
    const res = await callback({ oid: "o1", email: "ada@example.com", name: "Ada" }, ok);
    expect(res.headers.location).toBe("/o/acme/repos?x=1");
  });

  // IDN-003
  it("email_autolink", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    await scratch.owner.query(
      "INSERT INTO person_emails (email, person_id, source) VALUES ('ada@example.com', NULL, 'git')",
    );
    await signIn({ oid: "o1", email: "Ada@Example.com", name: "Ada" });
    const person = await one<{ id: string }>("SELECT id FROM people");
    const e = await one<{ person_id: string; source: string }>(
      "SELECT person_id, source FROM person_emails WHERE email = 'ada@example.com'",
    );
    expect(e.person_id).toBe(person.id);
    expect(e.source).toBe("git");
  });

  // IDN-003: an email row of a different person is never taken over
  it("email_conflict_is_audited_and_not_overwritten", async () => {
    const other = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'Other', 'other@example.com')",
      [other],
    );
    await scratch.owner.query(
      "INSERT INTO person_emails (email, person_id, source) VALUES ('ada@example.com', $1, 'git')",
      [other],
    );
    mock.addUser("o1", "ada@example.com", "Ada");
    await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    const e = await one<{ person_id: string }>(
      "SELECT person_id FROM person_emails WHERE email = 'ada@example.com'",
    );
    expect(e.person_id).toBe(other);
    const audit = await rows<{ action: string }>(
      "SELECT action FROM audit_log WHERE action = 'identity.email_conflict'",
    );
    expect(audit).toHaveLength(1);
  });

  // IDN-044
  it("identity_linked_by_trusted_email", async () => {
    const existing = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'Old Name', 'ada@example.com')",
      [existing],
    );
    await scratch.owner.query(
      "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'member', 'manual', true, 'manual')",
      [defaultOrg, existing],
    );
    mock.addUser("o1", "ada@example.com", "Ada");
    await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    const people = await rows<{ id: string; display_name: string }>("SELECT id, display_name FROM people");
    expect(people).toHaveLength(1);
    expect(people[0]?.id).toBe(existing);
    expect(people[0]?.display_name).toBe("Ada");
    const ident = await one<{ person_id: string; provider: string; subject: string }>(
      "SELECT person_id, provider, subject FROM person_identities",
    );
    expect(ident).toEqual({ person_id: existing, provider: "entra-default", subject: "o1" });
  });

  // IDN-007: a disabled person cannot sign in
  it("callback_rejects_disabled_person", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    await scratch.owner.query("UPDATE people SET active = false, deactivated_at = now()");
    const s = await startLogin();
    const res = await callback({ oid: "o1", email: "ada@example.com", name: "Ada" }, s);
    expect(res.headers.location).toBe("/login?error=account_disabled");
    expect(sessionCookie(res)).toBe("");
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(1);
    // Entra reporting the account as disabled is refused as well, and no person is created for it
    mock.addUser("o2", "bob@example.com", "Bob", false);
    const res2 = await callback({ oid: "o2", email: "bob@example.com", name: "Bob" }, await startLogin());
    expect(res2.headers.location).toBe("/login?error=account_disabled");
    expect(await rows("SELECT 1 FROM people WHERE primary_email = 'bob@example.com'")).toHaveLength(0);
  });

  // IDN-001: Graph being down does not block a sign-in of an already known person
  it("callback_survives_graph_outage", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    mock.graph_fail = 503;
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    expect((await getSession(value)).statusCode).toBe(200);
    const m = await one<{ role: string }>("SELECT role FROM org_memberships");
    expect(m.role).toBe("member");
  });
});

describe("sessions", () => {
  // IDN-009, PRV-001
  it("session_info_shape", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    mock.addGroup("g-alpha", "eng-team-alpha", ["o1"]);
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    await directory.syncAll(scratch.stores, graph());
    const res = await getSession(value);
    expect(res.statusCode).toBe(200);
    const body = res.json<
      { org: Record<string, unknown> & { teams: { name: string }[] } } & Record<string, unknown>
    >();
    expect(Object.keys(body).sort()).toEqual(
      [
        "display_name",
        "email",
        "home_org_slug",
        "org",
        "orgs",
        "pending",
        "person_id",
        "platform_data_access",
        "platform_roles",
      ].sort(),
    );
    const org = body.org;
    expect(Object.keys(org).sort()).toEqual(
      [
        "can_read_transcripts",
        "can_view_people",
        "id",
        "managed_teams",
        "per_person_views",
        "role",
        "slug",
        "teams",
      ].sort(),
    );
    expect(org.per_person_views).toBe(false);
    expect(org.id).toBe(defaultOrg);
    expect(org.role).toBe("member");
    expect(body.email).toBe("ada@example.com");
    expect(body.display_name).toBe("Ada");
    expect(body.pending).toBe(false);
    expect(body.home_org_slug).toBe("acme-test");
    expect(body.orgs).toEqual([
      { id: defaultOrg, slug: "acme-test", name: "Acme (test)", role: "member", is_home: true },
    ]);
    expect(body.platform_roles).toEqual([]);
    expect(org.teams.map((t) => t.name)).toEqual(["alpha"]);
  });

  // PRV-001: the setting drives the flag
  it("session_info_per_person_views_follows_the_setting", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    await scratch.owner.query(
      "INSERT INTO settings (org_id, key, value) VALUES ($1, 'per_person_views', 'true'::jsonb)",
      [defaultOrg],
    );
    const body = (await getSession(value)).json<{ org: { per_person_views: boolean } }>();
    expect(body.org.per_person_views).toBe(true);
  });

  // IDN-008, IDN-009
  it("session_requires_a_valid_cookie", async () => {
    const none = await app.inject({ method: "GET", url: "/v1/session" });
    expect(none.statusCode).toBe(401);
    expect(none.json()).toEqual({ error: { code: "unauthenticated", message: "unauthenticated" } });
    const bad = await getSession("x".repeat(43));
    expect(bad.statusCode).toBe(401);
  });

  // IDN-008: the session lifetime is 12 hours on the injected clock
  it("session_expires_after_twelve_hours", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 12 * 3600 * 1000 - 1000));
    expect((await getSession(value)).statusCode).toBe(200);
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 12 * 3600 * 1000 + 1000));
    expect((await getSession(value)).statusCode).toBe(401);
  });

  // IDN-008
  it("logout_requires_csrf_header", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    const cookie = { cookie: `gitai_session=${value}` };
    const noHeader = await app.inject({ method: "POST", url: "/auth/logout", headers: cookie });
    expect(noHeader.statusCode).toBe(403);
    expect(noHeader.json<{ error: { code: string } }>().error.code).toBe("forbidden");
    expect((await getSession(value)).statusCode).toBe(200);
    const wrongValue = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { ...cookie, "x-requested-with": "other" },
    });
    expect(wrongValue.statusCode).toBe(403);
    const ok = await app.inject({ method: "POST", url: "/auth/logout", headers: { ...cookie, ...CSRF } });
    expect(ok.statusCode).toBe(204);
    const cleared = setCookies(ok).find((c) => c.startsWith("gitai_session=")) ?? "";
    expect(cleared).toMatch(/Max-Age=0/);
    expect((await getSession(value)).statusCode).toBe(401);
    const row = await one<{ revoked_at: Date | null }>("SELECT revoked_at FROM web_sessions");
    expect(row.revoked_at?.getTime()).toBe(NOW.getTime());
    // a second logout with the revoked cookie is unauthenticated, never a 5xx
    const again = await app.inject({ method: "POST", url: "/auth/logout", headers: { ...cookie, ...CSRF } });
    expect(again.statusCode).toBe(401);
  });

  // IDN-007, IDN-039: a deactivated person's session stops working
  it("session_rejects_inactive_person", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const value = await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    await scratch.owner.query("UPDATE people SET active = false");
    expect((await getSession(value)).statusCode).toBe(401);
  });

  // ORG-002: X-Gitai-Org picks the org, an org without access is 403 org_forbidden
  it("session_info_honours_x_gitai_org", async () => {
    const other = await scratch.insertOrg("globex");
    const noAccess = await scratch.insertOrg("initech");
    const a = await appWith({ dev_auth: true });
    const res = await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: {
        email: "dana@acme.test",
        orgs: [
          { slug: "acme-test", role: "member" },
          { slug: "globex", role: "admin" },
        ],
      },
    });
    const value = sessionCookie(res);
    const inGlobex = (await getSession(value, { "x-gitai-org": "globex" }, a)).json<{
      org: { id: string; role: string };
    }>();
    expect(inGlobex.org).toMatchObject({ id: other, role: "admin" });
    const home = (await getSession(value, {}, a)).json<{ org: { id: string }; home_org_slug: string }>();
    expect(home.org.id).toBe(defaultOrg);
    expect(home.home_org_slug).toBe("acme-test");
    const forbidden = await getSession(value, { "x-gitai-org": "initech" }, a);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json<{ error: { code: string } }>().error.code).toBe("org_forbidden");
    expect(noAccess).toBeTruthy();
    await a.close();
  });
});

describe("dev login", () => {
  // IDN-011
  it("dev_login_disabled_in_prod_config", async () => {
    for (const over of [
      { app_env: "prod", dev_auth: false },
      { app_env: "prod", dev_auth: true },
      { app_env: "test", dev_auth: false },
    ]) {
      const a = await appWith(over);
      const res = await a.inject({ method: "POST", url: "/auth/dev-login", payload: { email: "a@x.test" } });
      expect(res.statusCode, JSON.stringify(over)).toBe(404);
      await a.close();
    }
    expect(await rows("SELECT 1 FROM people")).toHaveLength(0);
    // the default test config has DEV_AUTH unset
    const res = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { email: "a@x.test" } });
    expect(res.statusCode).toBe(404);
  });

  // IDN-012
  it("prod_refuses_dev_auth", async () => {
    const stores = {
      ...scratch.stores,
      config: { ...scratch.stores.config, app_env: "prod" as const, dev_auth: true },
    };
    await expect(onStartup(createAppState(stores))).rejects.toThrow(/DEV_AUTH/);
  });

  // IDN-011, IDN-005
  it("dev_login_session", async () => {
    const a = await appWith({ dev_auth: true });
    const res = await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: {
        email: "Dev1@Acme.test",
        role: "manager",
        teams: ["alpha"],
        parent_teams: { alpha: "platform" },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ email: string; org: { role: string; teams: { id: string; name: string }[] } }>();
    expect(body.email).toBe("dev1@acme.test");
    expect(body.org.role).toBe("manager");
    expect(body.org.teams.map((t) => t.name)).toEqual(["alpha"]);
    const cookie = setCookies(res).find((c) => c.startsWith("gitai_session=")) ?? "";
    expect(cookie).toMatch(/HttpOnly/);
    const again = (await getSession(sessionCookie(res), {}, a)).json<{ org: { role: string } }>();
    expect(again.org.role).toBe("manager");
    const t = await rows<{
      name: string;
      idp_group_id: string;
      parent_team_id: string | null;
      org_id: string;
    }>("SELECT name, idp_group_id, parent_team_id, org_id FROM teams ORDER BY name");
    const alpha = t.find((x) => x.name === "alpha");
    const platform = t.find((x) => x.name === "platform");
    expect(alpha?.idp_group_id).toBe("dev:alpha");
    expect(platform?.idp_group_id).toBe("dev:platform");
    expect(alpha?.org_id).toBe(defaultOrg);
    const platformId = (await one<{ id: string }>("SELECT id FROM teams WHERE name = 'platform'")).id;
    expect(alpha?.parent_team_id).toBe(platformId);
    const ident = await one<{ provider: string; subject: string }>(
      "SELECT provider, subject FROM person_identities",
    );
    expect(ident).toEqual({ provider: "dev", subject: "dev1@acme.test" });
    await a.close();
  });

  // IDN-011: default role is member, a second login replaces the previous dev memberships
  it("dev_login_replaces_previous_memberships_and_defaults_to_member", async () => {
    const a = await appWith({ dev_auth: true });
    await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: { email: "a@x.test", teams: ["alpha", "beta"] },
    });
    const second = await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: { email: "a@x.test", name: "Ada", teams: ["beta"] },
    });
    const body = second.json<{ display_name: string; org: { role: string; teams: { name: string }[] } }>();
    expect(body.org.role).toBe("member");
    expect(body.display_name).toBe("Ada");
    expect(body.org.teams.map((t) => t.name)).toEqual(["beta"]);
    expect(await rows("SELECT 1 FROM people")).toHaveLength(1);
    await a.close();
  });

  // IDN-011, ORG-002: the G36 item 3 body
  it("dev_login_orgs_home_manages_platform_role_and_pending_org", async () => {
    const globex = await scratch.insertOrg("globex");
    const initech = await scratch.insertOrg("initech");
    const a = await appWith({ dev_auth: true });
    const res = await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: {
        email: "root@x.test",
        orgs: [
          { slug: "acme-test", role: "member", teams: ["alpha"] },
          { slug: "globex", role: "manager", teams: ["core"], manages: ["core"] },
        ],
        home: "globex",
        platform_role: "analyst",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      home_org_slug: string;
      platform_roles: string[];
      orgs: { slug: string; role: string; is_home: boolean }[];
    }>();
    expect(body.home_org_slug).toBe("globex");
    expect(body.platform_roles).toEqual(["analyst"]);
    expect(body.orgs.map((o) => [o.slug, o.role, o.is_home]).sort()).toEqual([
      ["acme-test", "member", false],
      ["globex", "manager", true],
    ]);
    const managed = await rows<{ org_id: string; source: string }>(
      "SELECT org_id, source FROM team_managers",
    );
    expect(managed).toEqual([{ org_id: globex, source: "manual" }]);
    const info = (await getSession(sessionCookie(res), { "x-gitai-org": "globex" }, a)).json<{
      org: { managed_teams: { name: string }[]; can_view_people: boolean };
    }>();
    expect(info.org.managed_teams.map((t) => t.name)).toEqual(["core"]);
    // a person who is only pending in an org
    const pend = await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: { email: "p@x.test", orgs: [], pending_org: "initech" },
    });
    expect(pend.statusCode).toBe(200);
    const p = pend.json<{ pending: boolean; org: unknown; orgs: unknown[] }>();
    expect(p.pending).toBe(true);
    expect(p.org).toBeNull();
    expect(p.orgs).toEqual([]);
    const jr = await one<{ org_id: string; status: string }>("SELECT org_id, status FROM org_join_requests");
    expect(jr).toEqual({ org_id: initech, status: "pending" });
    // the same login again creates no second request
    await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: { email: "p@x.test", orgs: [], pending_org: "initech" },
    });
    expect(await rows("SELECT 1 FROM org_join_requests")).toHaveLength(1);
    await a.close();
  });

  // ORG-002: row-level security keeps the orgs' rows apart
  it("two_org_isolation_of_dev_teams", async () => {
    const globex = await scratch.insertOrg("globex");
    const a = await appWith({ dev_auth: true });
    await a.inject({
      method: "POST",
      url: "/auth/dev-login",
      payload: {
        email: "a@x.test",
        orgs: [
          { slug: "acme-test", role: "member", teams: ["alpha"] },
          { slug: "globex", role: "member", teams: ["beta"] },
        ],
      },
    });
    const inAcme = await db.withOrg(scratch.stores, defaultOrg, (tx) =>
      tx.selectFrom("teams").select("name").execute(),
    );
    const inGlobex = await db.withOrg(scratch.stores, globex, (tx) =>
      tx.selectFrom("teams").select("name").execute(),
    );
    expect(inAcme.map((t) => t.name)).toEqual(["alpha"]);
    expect(inGlobex.map((t) => t.name)).toEqual(["beta"]);
    const members = await db.withOrg(scratch.stores, globex, (tx) =>
      tx.selectFrom("team_members").select("org_id").execute(),
    );
    expect(members.map((m) => m.org_id)).toEqual([globex]);
    await a.close();
  });
});

describe("directory sync", () => {
  // IDN-005
  it("sync_all_builds_hierarchy", async () => {
    seedDirectory();
    const report = await directory.syncAll(scratch.stores, graph());
    expect(report.teams).toBe(2);
    const teams = await rows<{
      id: string;
      name: string;
      parent_team_id: string | null;
      idp_group_id: string;
      source: string;
      parent_source: string;
    }>("SELECT id, name, parent_team_id, idp_group_id, source, parent_source FROM teams ORDER BY name");
    expect(teams.map((t) => t.name)).toEqual(["alpha", "platform"]);
    const alpha = teams.find((t) => t.name === "alpha");
    const platform = teams.find((t) => t.name === "platform");
    expect(alpha?.parent_team_id).toBe(platform?.id);
    expect(platform?.parent_team_id).toBeNull();
    expect(alpha?.idp_group_id).toBe("g-alpha");
    expect(alpha?.parent_source).toBe("entra");
    const members = await rows<{ team: string; email: string }>(
      "SELECT t.name AS team, p.primary_email AS email FROM team_members tm JOIN teams t ON t.id = tm.team_id JOIN people p ON p.id = tm.person_id ORDER BY 1, 2",
    );
    // platform contains alpha's members transitively (u1 via alpha) and u2
    expect(members).toContainEqual({ team: "alpha", email: "u1@example.com" });
    expect(members).toContainEqual({ team: "platform", email: "u2@example.com" });
    expect(await rows("SELECT 1 FROM seat_assignments")).toHaveLength(0);
    // memberships: every team member is in the default org; admin and manager group give the role
    const roles = await rows<{ email: string; role: string }>(
      "SELECT p.primary_email AS email, m.role FROM org_memberships m JOIN people p ON p.id = m.person_id ORDER BY 1",
    );
    expect(roles).toContainEqual({ email: "u1@example.com", role: "member" });
    expect(roles).toContainEqual({ email: "u2@example.com", role: "manager" });
    const audit = await rows<{ details: { people: number } }>(
      "SELECT details FROM audit_log WHERE action = 'directory.sync'",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details.people).toBeGreaterThan(0);
  });

  // IDN-005: team managers come from the owners of the team group
  it("sync_all_reads_team_owners_as_managers", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    const mgr = await rows<{ team: string; email: string; source: string }>(
      "SELECT t.name AS team, p.primary_email AS email, tm.source FROM team_managers tm JOIN teams t ON t.id = tm.team_id JOIN people p ON p.id = tm.person_id",
    );
    expect(mgr).toEqual([{ team: "platform", email: "u3@example.com", source: "entra" }]);
    // a manual manager row survives the next sync
    const u1 = await one<{ id: string }>("SELECT id FROM people WHERE primary_email = 'u1@example.com'");
    const alpha = await one<{ id: string }>("SELECT id FROM teams WHERE name = 'alpha'");
    await scratch.owner.query(
      "INSERT INTO team_managers (org_id, team_id, person_id, source) VALUES ($1, $2, $3, 'manual')",
      [defaultOrg, alpha.id, u1.id],
    );
    await directory.syncAll(scratch.stores, graph());
    expect(await rows("SELECT 1 FROM team_managers")).toHaveLength(2);
  });

  // IDN-005
  it("sync_all_is_idempotent", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    const snapshot = async (): Promise<unknown[]> => {
      const out: unknown[] = [];
      for (const t of [
        "teams",
        "team_members",
        "team_managers",
        "people",
        "person_identities",
        "person_emails",
        "org_memberships",
        "platform_role_grants",
      ]) {
        out.push(await rows(`SELECT * FROM ${t} ORDER BY 1, 2`));
      }
      return out;
    };
    const before = await snapshot();
    const second = await directory.syncAll(scratch.stores, graph());
    expect(await snapshot()).toEqual(before);
    expect(second).toEqual({ people: 0, teams: 0, memberships: 0, deactivated: 0 });
  });

  // IDN-005, IDN-040: a manual role is never changed by the sync
  it("sync_keeps_manual_roles", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    const u1 = await one<{ id: string }>("SELECT id FROM people WHERE primary_email = 'u1@example.com'");
    await scratch.owner.query(
      "UPDATE org_memberships SET role = 'admin', role_source = 'manual' WHERE person_id = $1",
      [u1.id],
    );
    await directory.syncAll(scratch.stores, graph());
    const m = await one<{ role: string }>("SELECT role FROM org_memberships WHERE person_id = $1", [u1.id]);
    expect(m.role).toBe("admin");
  });

  // IDN-007, IDN-039, RET-012
  it("disabled_user_deactivated", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    const u1 = await one<{ id: string }>("SELECT id FROM people WHERE primary_email = 'u1@example.com'");
    const value = await directory.createSession(scratch.stores, defaultOrg, u1.id, null, NOW);
    await scratch.owner.query(
      "INSERT INTO oauth_tokens (id, person_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at) VALUES ($1, $2, 'a', 'r', now() + interval '1 hour', now() + interval '1 day')",
      [newId(), u1.id],
    );
    await scratch.owner.query(
      "INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, person_id, scopes) VALUES ($1, $2, 'k', 'h', 'abcd1234', 'personal', $3, '{notes:read}')",
      [newId(), defaultOrg, u1.id],
    );
    expect((await getSession(value)).statusCode).toBe(200);
    const mockUser = mock.users.get("o-u1");
    if (mockUser !== undefined) {
      mockUser.accountEnabled = false;
    }
    const report = await directory.syncAll(scratch.stores, graph());
    expect(report.deactivated).toBe(1);
    const p = await one<{ active: boolean; deactivated_at: Date | null }>(
      "SELECT active, deactivated_at FROM people WHERE id = $1",
      [u1.id],
    );
    expect(p.active).toBe(false);
    expect(p.deactivated_at).not.toBeNull();
    expect(
      await rows("SELECT 1 FROM web_sessions WHERE person_id = $1 AND revoked_at IS NULL", [u1.id]),
    ).toHaveLength(0);
    expect(
      await rows("SELECT 1 FROM oauth_tokens WHERE person_id = $1 AND revoked_at IS NULL", [u1.id]),
    ).toHaveLength(0);
    expect(
      await rows("SELECT 1 FROM api_keys WHERE person_id = $1 AND revoked_at IS NULL", [u1.id]),
    ).toHaveLength(0);
    const audit = await rows<{
      target: string;
      details: { sessions: number; oauth_tokens: number; personal_keys: number };
    }>("SELECT target, details FROM audit_log WHERE action = 'person.deactivated'");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.target).toBe(u1.id);
    expect(audit[0]?.details).toEqual({ sessions: 1, oauth_tokens: 1, personal_keys: 1 });
    expect(await rows("SELECT 1 FROM org_memberships WHERE person_id = $1", [u1.id])).toHaveLength(0);
    expect(await rows("SELECT 1 FROM team_members WHERE person_id = $1", [u1.id])).toHaveLength(0);
    expect((await getSession(value)).statusCode).toBe(401);
    // a second sync deactivates nobody again and writes no second audit row
    expect((await directory.syncAll(scratch.stores, graph())).deactivated).toBe(0);
    expect(await rows("SELECT 1 FROM audit_log WHERE action = 'person.deactivated'")).toHaveLength(1);
    // re-enabled: active again, deactivated_at cleared, the credentials stay revoked
    if (mockUser !== undefined) {
      mockUser.accountEnabled = true;
    }
    await directory.syncAll(scratch.stores, graph());
    const back = await one<{ active: boolean; deactivated_at: Date | null }>(
      "SELECT active, deactivated_at FROM people WHERE id = $1",
      [u1.id],
    );
    expect(back.active).toBe(true);
    expect(back.deactivated_at).toBeNull();
    expect(
      await rows("SELECT 1 FROM web_sessions WHERE person_id = $1 AND revoked_at IS NULL", [u1.id]),
    ).toHaveLength(0);
    expect(
      await rows("SELECT 1 FROM oauth_tokens WHERE person_id = $1 AND revoked_at IS NULL", [u1.id]),
    ).toHaveLength(0);
    expect(
      await rows("SELECT 1 FROM api_keys WHERE person_id = $1 AND revoked_at IS NULL", [u1.id]),
    ).toHaveLength(0);
    expect((await getSession(value)).statusCode).toBe(401);
  });

  // IDN-007: a user missing from Entra is deactivated too
  it("user_missing_from_entra_is_deactivated", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    mock.users.delete("o-u1");
    mock.groups.get("g-alpha")?.users.splice(0);
    const report = await directory.syncAll(scratch.stores, graph());
    expect(report.deactivated).toBe(1);
    const p = await one<{ active: boolean }>(
      "SELECT active FROM people WHERE primary_email = 'u1@example.com'",
    );
    expect(p.active).toBe(false);
  });

  // IDN-006
  it("sync_all_single_replica", async () => {
    seedDirectory();
    const holder = await scratch.stores.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('directory_sync'))");
      const report = await directory.syncAll(scratch.stores, graph());
      expect(report).toEqual({ people: 0, teams: 0, memberships: 0, deactivated: 0 });
      expect(mock.graph_calls).toBe(0);
      expect(await rows("SELECT 1 FROM teams")).toHaveLength(0);
      expect(await rows("SELECT 1 FROM people")).toHaveLength(0);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext('directory_sync'))");
      holder.release();
    }
    // the lock was released by the holder, so the next run works (and releases its own lock)
    expect((await directory.syncAll(scratch.stores, graph())).teams).toBeGreaterThan(0);
    expect(await lockIsFree()).toBe(true);
  });

  // IDN-006
  it("sync_all_graph_down_changes_nothing", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    const stamp = async (): Promise<unknown[]> => [
      await rows("SELECT id, updated_at FROM teams ORDER BY id"),
      await rows("SELECT team_id, person_id, updated_at FROM team_members ORDER BY 1, 2"),
      await rows("SELECT id, updated_at FROM people ORDER BY id"),
    ];
    const before = await stamp();
    const auditBefore = await rows("SELECT 1 FROM audit_log");
    mock.graph_fail = 503;
    await expect(directory.syncAll(scratch.stores, graph())).rejects.toThrow();
    expect(await stamp()).toEqual(before);
    expect(await rows("SELECT 1 FROM audit_log")).toHaveLength(auditBefore.length);
    // the lock was released in the finally block
    expect(await lockIsFree()).toBe(true);
  });

  // IDN-005
  it("sync_all_breaks_parent_cycle", async () => {
    mock.addUser("o-u1", "u1@example.com");
    mock.addGroup("g-a", "eng-team-a", ["o-u1"], ["g-b"]);
    mock.addGroup("g-b", "eng-team-b", [], ["g-a"]);
    await directory.syncAll(scratch.stores, graph());
    const teams = await rows<{ name: string; parent_team_id: string | null }>(
      "SELECT name, parent_team_id FROM teams ORDER BY name",
    );
    expect(teams).toHaveLength(2);
    expect(teams.filter((t) => t.parent_team_id === null)).toHaveLength(1);
  });

  // IDN-005: lowest displayName wins among several parents
  it("sync_all_picks_lowest_named_parent", async () => {
    mock.addGroup("g-c", "eng-team-child", []);
    mock.addGroup("g-p2", "eng-team-zeta", [], ["g-c"]);
    mock.addGroup("g-p1", "eng-team-beta", [], ["g-c"]);
    await directory.syncAll(scratch.stores, graph());
    const child = await one<{ parent: string }>(
      "SELECT p.name AS parent FROM teams c JOIN teams p ON p.id = c.parent_team_id WHERE c.name = 'child'",
    );
    expect(child.parent).toBe("beta");
  });

  // IDN-005, ADM-014
  it("sync_all_keeps_admin_parent", async () => {
    seedDirectory();
    mock.addGroup("g-gamma", "eng-team-gamma", [], ["g-alpha"]);
    await directory.syncAll(scratch.stores, graph());
    const alpha = await one<{ id: string; parent_team_id: string | null }>(
      "SELECT id, parent_team_id FROM teams WHERE name = 'alpha'",
    );
    expect(alpha.parent_team_id).not.toBeNull();
    await scratch.owner.query(
      "UPDATE teams SET parent_team_id = NULL, parent_source = 'admin' WHERE name = 'alpha'",
    );
    await directory.syncAll(scratch.stores, graph());
    const after = await one<{ parent_team_id: string | null; parent_source: string }>(
      "SELECT parent_team_id, parent_source FROM teams WHERE name = 'alpha'",
    );
    expect(after).toEqual({ parent_team_id: null, parent_source: "admin" });
    // a team with parent_source entra is still updated from Entra
    const gamma = await one<{ id: string }>("SELECT id FROM teams WHERE name = 'gamma'");
    await scratch.owner.query("UPDATE teams SET parent_team_id = NULL WHERE name = 'platform'");
    mock.groups.get("g-gamma")?.groups.push("g-platform");
    await directory.syncAll(scratch.stores, graph());
    const platform = await one<{ parent_team_id: string | null }>(
      "SELECT parent_team_id FROM teams WHERE name = 'platform'",
    );
    expect(platform.parent_team_id).toBe(gamma.id);
  });

  // IDN-004
  it("role_downgrade_on_sync", async () => {
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    const role = async (): Promise<string> =>
      (
        await one<{ role: string }>(
          "SELECT m.role FROM org_memberships m JOIN people p ON p.id = m.person_id WHERE p.primary_email = 'u2@example.com'",
        )
      ).role;
    expect(await role()).toBe("manager");
    mock.groups.get("g-manager")?.users.splice(0);
    await directory.syncAll(scratch.stores, graph());
    expect(await role()).toBe("member");
  });

  // IDN-004: the admin group beats the manager group, nested groups count
  it("admin_group_beats_manager_group_and_nesting_counts", async () => {
    mock.addUser("o-u1", "u1@example.com");
    mock.addGroup("g-inner", "inner", ["o-u1"]);
    mock.addGroup("g-admin", "admins", [], ["g-inner"]);
    mock.addGroup("g-manager", "managers", ["o-u1"]);
    mock.addGroup("g-alpha", "eng-team-alpha", ["o-u1"]);
    await directory.syncAll(scratch.stores, graph());
    const m = await one<{ role: string }>("SELECT role FROM org_memberships");
    expect(m.role).toBe("admin");
  });

  // IDN-006: Graph pages are followed
  it("sync_follows_graph_pagination", async () => {
    seedDirectory();
    mock.page_size = 1;
    await directory.syncAll(scratch.stores, graph());
    expect(await rows("SELECT 1 FROM teams")).toHaveLength(2);
    const groups = await graph().transitiveGroupIds("o-u1");
    expect(groups.sort()).toEqual(["g-alpha", "g-other", "g-platform"]);
    expect(mock.consistency_headers.some((h) => h === "eventual")).toBe(true);
  });

  // ORG-016 (the sync skip)
  it("sync_skips_manual_org", async () => {
    seedDirectory();
    const manual = await scratch.insertOrg("manual-co");
    await scratch.owner.query(
      "UPDATE orgs SET team_group_prefix = 'eng-team-', entra_admin_group_id = 'g-admin' WHERE id = $1",
      [manual],
    );
    await scratch.owner.query(
      "INSERT INTO org_entra_groups (org_id, group_id, priority) VALUES ($1, 'g-alpha', 1)",
      [manual],
    );
    const person = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'Mia', 'mia@manual.test')",
      [person],
    );
    await scratch.owner.query(
      "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'member', 'manual', true, 'manual')",
      [manual, person],
    );
    const mt = newId();
    await scratch.owner.query(
      "INSERT INTO teams (id, org_id, name, idp_group_id, source) VALUES ($1, $2, 'hand-made', NULL, 'manual')",
      [mt, manual],
    );
    await scratch.owner.query("INSERT INTO team_members (org_id, team_id, person_id) VALUES ($1, $2, $3)", [
      manual,
      mt,
      person,
    ]);
    await directory.syncAll(scratch.stores, graph());
    expect(await rows("SELECT 1 FROM teams WHERE org_id = $1", [manual])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM team_members WHERE org_id = $1", [manual])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM org_memberships WHERE org_id = $1", [manual])).toHaveLength(1);
    // a manual team inside an entra org keeps its members too
    const dteam = newId();
    const u1 = await one<{ id: string }>("SELECT id FROM people WHERE primary_email = 'u1@example.com'");
    await scratch.owner.query(
      "INSERT INTO teams (id, org_id, name, idp_group_id, source) VALUES ($1, $2, 'mine', NULL, 'manual')",
      [dteam, defaultOrg],
    );
    await scratch.owner.query("INSERT INTO team_members (org_id, team_id, person_id) VALUES ($1, $2, $3)", [
      defaultOrg,
      dteam,
      u1.id,
    ]);
    await directory.syncAll(scratch.stores, graph());
    expect(await rows("SELECT 1 FROM team_members WHERE team_id = $1", [dteam])).toHaveLength(1);
    // a person with a manual-org membership is never deactivated by the sync, even when Entra says disabled
    await scratch.owner.query(
      "INSERT INTO person_identities (provider, subject, person_id) VALUES ('entra-default', 'o-mia', $1)",
      [person],
    );
    mock.addUser("o-mia", "mia@manual.test", "Mia", false);
    await directory.syncAll(scratch.stores, graph());
    expect((await one<{ active: boolean }>("SELECT active FROM people WHERE id = $1", [person])).active).toBe(
      true,
    );
  });

  // ORG-002, IDN-041: syncOrg(A) changes no row of B
  it("sync_org_only_touches_that_org", async () => {
    seedDirectory();
    mock.addGroup("gb-1", "b-team-one", ["o-b1"]);
    mock.addUser("o-b1", "b1@globex.test", "Bea");
    mock.addGroup("gb-all", "globex-all", ["o-b1"]);
    const globex = await scratch.insertOrg("globex");
    await scratch.owner.query(
      "UPDATE orgs SET directory_source = 'entra', team_group_prefix = 'b-team-' WHERE id = $1",
      [globex],
    );
    await scratch.owner.query(
      "INSERT INTO org_entra_groups (org_id, group_id, priority) VALUES ($1, 'gb-all', 10)",
      [globex],
    );
    await directory.syncOrg(scratch.stores, graph(), defaultOrg);
    expect(await rows("SELECT 1 FROM teams WHERE org_id = $1", [globex])).toHaveLength(0);
    expect(await rows("SELECT 1 FROM org_memberships WHERE org_id = $1", [globex])).toHaveLength(0);
    expect(await rows("SELECT 1 FROM teams WHERE org_id = $1", [defaultOrg])).toHaveLength(2);
    const snapshot = async (): Promise<unknown[]> => [
      await rows("SELECT * FROM teams WHERE org_id = $1 ORDER BY id", [globex]),
      await rows("SELECT * FROM team_members WHERE org_id = $1 ORDER BY 1, 2", [globex]),
      await rows("SELECT * FROM org_memberships WHERE org_id = $1 ORDER BY 1, 2", [globex]),
    ];
    await directory.syncOrg(scratch.stores, graph(), globex);
    const afterB = await snapshot();
    expect(afterB[0]).toHaveLength(1);
    expect(afterB[2]).toHaveLength(1);
    const aSnapshot = await rows("SELECT * FROM teams WHERE org_id = $1 ORDER BY id", [defaultOrg]);
    await directory.syncOrg(scratch.stores, graph(), defaultOrg);
    expect(await snapshot()).toEqual(afterB);
    expect(await rows("SELECT * FROM teams WHERE org_id = $1 ORDER BY id", [defaultOrg])).toEqual(aSnapshot);
  });

  // ORG-002: the home org is the membership whose group has the lowest priority
  it("home_org_is_the_lowest_priority_group", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    mock.addGroup("gb-all", "globex-all", ["o1"]);
    mock.addGroup("gc-all", "initech-all", ["o1"]);
    const globex = await scratch.insertOrg("globex");
    const initech = await scratch.insertOrg("initech");
    await scratch.owner.query("UPDATE orgs SET directory_source = 'entra' WHERE id = ANY($1)", [
      [globex, initech],
    ]);
    await scratch.owner.query(
      "INSERT INTO org_entra_groups (org_id, group_id, priority) VALUES ($1, 'gb-all', 20), ($2, 'gc-all', 5)",
      [globex, initech],
    );
    await signIn({ oid: "o1", email: "ada@example.com", name: "Ada" });
    const memberships = await rows<{ org_id: string; is_home: boolean }>(
      "SELECT org_id, is_home FROM org_memberships ORDER BY org_id",
    );
    expect(memberships.find((m) => m.is_home)?.org_id).toBe(initech);
    expect(memberships.map((m) => m.org_id).sort()).toEqual([globex, initech].sort());
    expect(memberships.filter((m) => m.is_home)).toHaveLength(1);
    // a manual home is never moved
    await scratch.owner.query("UPDATE org_memberships SET is_home = false");
    await scratch.owner.query(
      "UPDATE org_memberships SET is_home = true, home_source = 'manual' WHERE org_id = $1",
      [globex],
    );
    await directory.syncAll(scratch.stores, graph());
    const after = await rows<{ org_id: string; is_home: boolean }>(
      "SELECT org_id, is_home FROM org_memberships",
    );
    expect(after.find((m) => m.is_home)?.org_id).toBe(globex);
  });

  // ORG-025 (the grant): Entra platform groups and PLATFORM_SUPERUSER_EMAILS
  it("platform_grants_from_entra_groups_and_env_emails", async () => {
    const config = {
      ...scratch.stores.config,
      entra_platform_superuser_group_id: "g-super",
      entra_platform_analyst_group_id: "g-analyst",
    };
    const stores = { ...scratch.stores, config };
    mock.addUser("o-s", "super@example.com");
    mock.addUser("o-a", "analyst@example.com");
    mock.addGroup("g-super", "platform-super", ["o-s"]);
    mock.addGroup("g-analyst", "platform-analyst", ["o-a"]);
    const g = directory.GraphClient.fromConfig(config);
    expect(g).not.toBeNull();
    if (g === null) {
      return;
    }
    await directory.syncAll(stores, g);
    const grants = async (): Promise<
      { email: string; role: string; source: string; org_ids: string[] | null }[]
    > =>
      rows(
        "SELECT p.primary_email AS email, g.role, g.source, g.org_ids FROM platform_role_grants g JOIN people p ON p.id = g.person_id ORDER BY 1",
      );
    expect(await grants()).toEqual([
      { email: "analyst@example.com", role: "analyst", source: "entra", org_ids: null },
      { email: "super@example.com", role: "superuser", source: "entra", org_ids: null },
    ]);
    // removed from the group: the entra grant goes, a manual grant stays
    mock.groups.get("g-analyst")?.users.splice(0);
    const analyst = await one<{ id: string }>(
      "SELECT id FROM people WHERE primary_email = 'analyst@example.com'",
    );
    await scratch.owner.query(
      "INSERT INTO platform_role_grants (id, person_id, role, source) VALUES ($1, $2, 'operator', 'manual')",
      [newId(), analyst.id],
    );
    await directory.syncAll(stores, g);
    expect(await grants()).toEqual([
      { email: "analyst@example.com", role: "operator", source: "manual", org_ids: null },
      { email: "super@example.com", role: "superuser", source: "entra", org_ids: null },
    ]);
    // the env address becomes a superuser on sign-in (source env), once
    mock.addUser("o-r", "root@example.com", "Root");
    const value = await signIn({ oid: "o-r", email: "ROOT@example.com", name: "Root" });
    const info = (await getSession(value)).json<{ platform_roles: string[] }>();
    expect(info.platform_roles).toEqual(["superuser"]);
    await signIn({ oid: "o-r", email: "root@example.com", name: "Root" });
    const env = await rows("SELECT 1 FROM platform_role_grants WHERE source = 'env'");
    expect(env).toHaveLength(1);
  });

  // IDN-041: without ENTRA_* there is no Graph client and the sync never runs
  it("graph_client_is_null_without_entra_settings", () => {
    expect(directory.GraphClient.fromConfig({ ...scratch.stores.config, entra_tenant_id: null })).toBeNull();
    expect(
      directory.GraphClient.fromConfig({ ...scratch.stores.config, entra_client_secret: null }),
    ).toBeNull();
  });
});

describe("other OIDC providers and onboarding", () => {
  async function secondProvider(opts: { domain?: string; invited?: string } = {}): Promise<Uuid> {
    const sealed = coreCrypto.seal(scratch.stores.config, new TextEncoder().encode(OIDC_SECRET));
    await scratch.owner.query(
      "INSERT INTO oidc_providers (id, name, issuer_url, client_id, client_secret_enc) VALUES ('second-idp', 'Globex SSO', $1, $2, $3)",
      [mock.oidc_issuer, OIDC_CLIENT_ID, Buffer.from(sealed)],
    );
    const org = await scratch.insertOrg("globex");
    await scratch.owner.query("UPDATE orgs SET oidc_provider_id = 'second-idp' WHERE id = $1", [org]);
    if (opts.domain !== undefined) {
      await scratch.owner.query("INSERT INTO org_email_domains (domain, org_id) VALUES ($1, $2)", [
        opts.domain,
        org,
      ]);
    }
    if (opts.invited !== undefined) {
      const p = newId();
      await scratch.owner.query(
        "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'Invited', $2)",
        [p, opts.invited],
      );
      await scratch.owner.query(
        "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'member', 'manual', true, 'manual')",
        [org, p],
      );
    }
    return org;
  }

  // IDN-042 (sign-in), IDN-043
  it("oidc_login_with_second_provider", async () => {
    const org = await secondProvider({ invited: "bob@globex.test" });
    const s = await startLogin(
      "/auth/oidc/second-idp/login?login_hint=bob%40globex.test&return_to=/o/globex",
    );
    expect(s.location.origin).toBe(mock.base);
    expect(s.location.pathname).toBe("/oidc/authorize");
    expect(s.location.searchParams.get("login_hint")).toBe("bob@globex.test");
    expect(s.location.searchParams.get("client_id")).toBe(OIDC_CLIENT_ID);
    const state = await one<{ provider_id: string }>("SELECT provider_id FROM oidc_login_states");
    expect(state.provider_id).toBe("second-idp");
    const res = await callback(
      { sub: "s-bob", email: "bob@globex.test", name: "Bob", email_verified: true },
      s,
      { issuer: "oidc" },
    );
    expect(res.headers.location).toBe("/o/globex");
    const ident = await one<{ provider: string; subject: string }>(
      "SELECT provider, subject FROM person_identities",
    );
    expect(ident).toEqual({ provider: "second-idp", subject: "s-bob" });
    const info = (await getSession(sessionCookie(res))).json<{
      org: { id: string } | null;
      home_org_slug: string;
    }>();
    expect(info.org?.id).toBe(org);
    expect(info.home_org_slug).toBe("globex");
    expect(mock.graph_calls).toBe(0);
    // an unknown provider id is a 404 in the api error shape
    const missing = await app.inject({ method: "GET", url: "/auth/oidc/nope-idp/login" });
    expect(missing.statusCode).toBe(404);
  });

  // IDN-044: a provider that does not vouch for the email address does not link by it
  it("untrusted_email_is_not_linked", async () => {
    await secondProvider({ invited: "bob@globex.test" });
    await scratch.owner.query("UPDATE oidc_providers SET trust_email = false WHERE id = 'second-idp'");
    const s = await startLogin("/auth/oidc/second-idp/login");
    const res = await callback({ sub: "s-bob", email: "bob@globex.test", name: "Bob" }, s, {
      issuer: "oidc",
    });
    // the address belongs to an existing person and the provider does not vouch for it: no link, no sign-in
    expect(res.headers.location).toBe("/login?error=id_token_invalid");
    expect(await rows("SELECT 1 FROM people")).toHaveLength(1);
    expect(await rows("SELECT 1 FROM person_identities WHERE provider = 'second-idp'")).toHaveLength(0);
    expect(sessionCookie(res)).toBe("");
  });

  // IDN-044: email_verified false is not trusted either
  it("email_verified_false_is_not_linked", async () => {
    await secondProvider({ invited: "bob@globex.test" });
    const s = await startLogin("/auth/oidc/second-idp/login");
    const res = await callback({ sub: "s-bob", email: "bob@globex.test", email_verified: false }, s, {
      issuer: "oidc",
    });
    expect(res.headers.location).toBe("/login?error=id_token_invalid");
    expect(sessionCookie(res)).toBe("");
    expect(await rows("SELECT 1 FROM person_identities")).toHaveLength(0);
  });

  // ORG-018 (creating requests)
  it("domain_signin_creates_join_request", async () => {
    const org = await secondProvider({ domain: "globex.test" });
    const admin = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'Boss', 'boss@globex.test')",
      [admin],
    );
    await scratch.owner.query(
      "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'admin', 'manual', true, 'manual')",
      [org, admin],
    );
    const s = await startLogin("/auth/oidc/second-idp/login");
    const res = await callback(
      { sub: "s-new", email: "new@globex.test", name: "Newbie", email_verified: true },
      s,
      { issuer: "oidc" },
    );
    expect(res.statusCode).toBe(302);
    const jr = await one<{ org_id: string; status: string; person_id: string }>(
      "SELECT org_id, status, person_id FROM org_join_requests",
    );
    expect(jr.org_id).toBe(org);
    expect(jr.status).toBe("pending");
    const info = (await getSession(sessionCookie(res))).json<{
      pending: boolean;
      org: unknown;
      orgs: unknown[];
    }>();
    expect(info.pending).toBe(true);
    expect(info.org).toBeNull();
    expect(info.orgs).toEqual([]);
    // signing in again does not create a second request
    const again = await startLogin("/auth/oidc/second-idp/login");
    await callback({ sub: "s-new", email: "new@globex.test", name: "Newbie", email_verified: true }, again, {
      issuer: "oidc",
    });
    expect(await rows("SELECT 1 FROM org_join_requests")).toHaveLength(1);
    // a rejected request blocks a new one until join_request_retry_days have passed
    await scratch.owner.query("UPDATE org_join_requests SET status = 'rejected', decided_at = $1", [NOW]);
    const blocked = await startLogin("/auth/oidc/second-idp/login");
    const res3 = await callback(
      { sub: "s-new", email: "new@globex.test", name: "Newbie", email_verified: true },
      blocked,
      { issuer: "oidc" },
    );
    expect(res3.headers.location).toBe("/login?error=no_org");
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 31 * 24 * 3600 * 1000));
    const later = await startLogin("/auth/oidc/second-idp/login");
    const res4 = await callback(
      { sub: "s-new", email: "new@globex.test", name: "Newbie", email_verified: true },
      later,
      { issuer: "oidc" },
    );
    expect(res4.headers.location).toBe("/");
    expect(await rows("SELECT 1 FROM org_join_requests WHERE status = 'pending'")).toHaveLength(1);
  });

  // IDN-042: no membership and no allowed domain
  it("signin_without_membership_or_domain_is_no_org", async () => {
    await secondProvider({ domain: "globex.test" });
    const s = await startLogin("/auth/oidc/second-idp/login");
    const res = await callback(
      { sub: "s-x", email: "x@elsewhere.test", name: "X", email_verified: true },
      s,
      { issuer: "oidc" },
    );
    expect(res.headers.location).toBe("/login?error=no_org");
    expect(sessionCookie(res)).toBe("");
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(0);
  });

  // IDN-042, ORG-018
  it("discover_unknown_email_is_generic", async () => {
    await secondProvider({ domain: "globex.test" });
    const post = (email: string): Promise<Res> =>
      app.inject({ method: "POST", url: "/auth/discover", payload: { email } });
    const unknown = await post("who@nowhere.test");
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toEqual({ methods: ["email_code"] });
    // the domain of an org gives that org's methods and its provider
    const domain = await post("Someone@Globex.test");
    expect(domain.json()).toEqual({
      methods: ["oidc", "email_code"],
      provider_id: "second-idp",
      provider_name: "Globex SSO",
    });
    // a person with a home org: that org's provider
    const p = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'Ann', 'ann@acme.test')",
      [p],
    );
    await scratch.owner.query(
      "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'member', 'entra', true, 'entra')",
      [defaultOrg, p],
    );
    const home = await post("ann@acme.test");
    expect(home.json()).toEqual({
      methods: ["oidc", "email_code"], // ADM1: codes are on by default for every org
      provider_id: "entra-default",
      provider_name: "Microsoft Entra ID",
    });
    const bad = await app.inject({
      method: "POST",
      url: "/auth/discover",
      payload: { email: "not-an-email" },
    });
    expect(bad.statusCode).toBe(400);
    const none = await app.inject({ method: "POST", url: "/auth/discover", payload: {} });
    expect(none.statusCode).toBe(400);
  });

  // IDN-042: /auth/login uses the default org's provider
  it("login_uses_the_default_orgs_provider", async () => {
    const s = await startLogin("/auth/login");
    expect(s.location.pathname).toBe("/tenant-1/oauth2/v2.0/authorize");
    await scratch.owner.query("UPDATE orgs SET oidc_provider_id = NULL WHERE is_default");
    const res = await app.inject({ method: "GET", url: "/auth/login" });
    expect(res.statusCode).toBe(404);
    await scratch.owner.query("UPDATE orgs SET oidc_provider_id = 'entra-default' WHERE is_default");
  });

  // directory source: a person created by a second provider is never deactivated by the sync
  it("sync_never_deactivates_people_of_other_providers", async () => {
    await secondProvider({ invited: "bob@globex.test" });
    const s = await startLogin("/auth/oidc/second-idp/login");
    await callback({ sub: "s-bob", email: "bob@globex.test", name: "Bob", email_verified: true }, s, {
      issuer: "oidc",
    });
    await directory.syncAll(scratch.stores, graph());
    const p = await one<{ active: boolean }>("SELECT active FROM people");
    expect(p.active).toBe(true);
  });
});

describe("session functions", () => {
  // IDN-008
  it("create_session_person_and_revoke", async () => {
    const person = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'P', 'p@x.test')",
      [person],
    );
    const value = await directory.createSession(scratch.stores, defaultOrg, person, "agent/1", NOW);
    expect(await directory.sessionPerson(scratch.stores, value, NOW)).toBe(person);
    expect(await directory.sessionPerson(scratch.stores, "nope", NOW)).toBeNull();
    expect(
      await directory.sessionPerson(scratch.stores, value, new Date(NOW.getTime() + 13 * 3600 * 1000)),
    ).toBeNull();
    await directory.revokeSession(scratch.stores, value, NOW);
    expect(await directory.sessionPerson(scratch.stores, value, NOW)).toBeNull();
    // revoking twice changes nothing
    const before = await one<{ revoked_at: Date }>("SELECT revoked_at FROM web_sessions");
    await directory.revokeSession(scratch.stores, value, new Date(NOW.getTime() + 1000));
    const after = await one<{ revoked_at: Date }>("SELECT revoked_at FROM web_sessions");
    expect(after.revoked_at).toEqual(before.revoked_at);
    expect((await one<{ user_agent: string }>("SELECT user_agent FROM web_sessions")).user_agent).toBe(
      "agent/1",
    );
  });
});

// ---- independent review fixes (T10-R1 to R8) ----------------------------------------------------------

describe("review fixes", () => {
  async function provider(opts: { trust: boolean; domain?: string }): Promise<Uuid> {
    const sealed = coreCrypto.seal(scratch.stores.config, new TextEncoder().encode(OIDC_SECRET));
    await scratch.owner.query(
      "INSERT INTO oidc_providers (id, name, issuer_url, client_id, client_secret_enc, trust_email) VALUES ('second-idp', 'Globex SSO', $1, $2, $3, $4)",
      [mock.oidc_issuer, OIDC_CLIENT_ID, Buffer.from(sealed), opts.trust],
    );
    const org = await scratch.insertOrg("globex");
    await scratch.owner.query("UPDATE orgs SET oidc_provider_id = 'second-idp' WHERE id = $1", [org]);
    if (opts.domain !== undefined) {
      await scratch.owner.query("INSERT INTO org_email_domains (domain, org_id) VALUES ($1, $2)", [
        opts.domain,
        org,
      ]);
    }
    return org;
  }

  const viaProvider = async (claims: IssuedClaims): Promise<Res> =>
    callback(claims, await startLogin("/auth/oidc/second-idp/login"), { issuer: "oidc" });

  // T10-R3 (login CSRF): the state is bound to the browser that started the login
  it("login_binding_cookie_is_set_and_stored_hashed", async () => {
    const res = await app.inject({ method: "GET", url: "/auth/login" });
    const cookie = setCookies(res).find((c) => c.startsWith("gitai_login=")) ?? "";
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/auth/);
    expect(cookie).toMatch(/Max-Age=600/);
    const value = cookie.split(";")[0]?.slice("gitai_login=".length) ?? "";
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await one<{ binder_hash: string }>("SELECT binder_hash FROM oidc_login_states");
    expect(row.binder_hash).toBe(createHash("sha256").update(value).digest("hex"));
  });

  // T10-R3
  it("callback_requires_the_binding_cookie", async () => {
    mock.addUser("o1", "ada@example.com", "Ada");
    const claims = { oid: "o1", email: "ada@example.com", name: "Ada" };
    const none = await callback(claims, await startLogin(), { binding: null });
    expect(none.headers.location).toBe("/login?error=state_invalid");
    expect(setCookies(none).find((c) => c.startsWith("gitai_session="))).toBeUndefined();
    const wrong = await callback(claims, await startLogin(), { binding: "x".repeat(43) });
    expect(wrong.headers.location).toBe("/login?error=state_invalid");
    // the cookie of another login does not open this one
    const a = await startLogin();
    const b = await startLogin();
    const crossed = await callback(claims, a, { binding: b.binding });
    expect(crossed.headers.location).toBe("/login?error=state_invalid");
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(0);
    // a failed attempt consumed the state: the right cookie no longer helps
    const late = await callback(claims, a);
    expect(late.headers.location).toBe("/login?error=state_invalid");
    // the right cookie works once and is cleared; reuse fails
    const s = await startLogin();
    const ok = await callback(claims, s);
    expect(ok.headers.location).toBe("/repos");
    const cleared = setCookies(ok).find((c) => c.startsWith("gitai_login=")) ?? "";
    expect(cleared).toMatch(/Max-Age=0/);
    const again = await callback(claims, s);
    expect(again.headers.location).toBe("/login?error=state_invalid");
    expect(await rows("SELECT 1 FROM web_sessions")).toHaveLength(1);
    // failures clear the cookie too
    expect(setCookies(again).find((c) => c.startsWith("gitai_login="))).toMatch(/Max-Age=0/);
  });

  // T10-R1 (ORG-025): PLATFORM_SUPERUSER_EMAILS needs an address the provider vouches for
  it("env_superuser_needs_a_trusted_verified_address", async () => {
    const grants = (): Promise<unknown[]> => rows("SELECT 1 FROM platform_role_grants WHERE source = 'env'");
    const claim = { sub: "s-root", email: "root@example.com", name: "Root", email_verified: true };
    await provider({ trust: false });
    // an untrusted provider
    await viaProvider(claim);
    expect(await grants()).toHaveLength(0);
    // a trusted provider that says the address is not verified
    await scratch.owner.query("UPDATE oidc_providers SET trust_email = true WHERE id = 'second-idp'");
    await viaProvider({ ...claim, sub: "s-root-2", email_verified: false });
    expect(await grants()).toHaveLength(0);
    // Entra with Graph down: the claim alone is not enough
    mock.addUser("o-r", "root@example.com", "Root");
    mock.graph_fail = 503;
    await signIn({ oid: "o-r", email: "root@example.com", name: "Root" });
    expect(await grants()).toHaveLength(0);
    mock.graph_fail = null;
    // a trusted provider and a verified address: the grant is made
    await viaProvider({ ...claim, sub: "s-root-3" });
    expect(await grants()).toHaveLength(1);
  });

  // T10-R1: Entra with the address confirmed by the directory only
  it("env_superuser_for_entra_needs_the_directory_address", async () => {
    mock.addUser("o-r", "root@example.com", "Root");
    const u = mock.users.get("o-r");
    if (u !== undefined) {
      u.mail = "someone.else@example.com";
      u.userPrincipalName = "someone.else@example.com";
    }
    // the ID token claims root@example.com, the directory says otherwise
    await signIn({ oid: "o-r", email: "root@example.com", name: "Root" });
    expect(await rows("SELECT 1 FROM platform_role_grants WHERE source = 'env'")).toHaveLength(0);
  });

  // T10-R2: an unverified address never owns a person, never links, never starts a join request
  it("untrusted_identity_cannot_prehijack_an_address", async () => {
    const org = await provider({ trust: false, domain: "example.com" });
    const attack = await viaProvider({ sub: "s-attacker", email: "victim@example.com", name: "Mallory" });
    expect(attack.headers.location).toBe("/login?error=no_org");
    expect(await rows("SELECT 1 FROM org_join_requests WHERE org_id = $1", [org])).toHaveLength(0);
    const mallory = await one<{ id: string; primary_email: string }>("SELECT id, primary_email FROM people");
    expect(mallory.primary_email).not.toBe("victim@example.com");
    expect(await rows("SELECT 1 FROM person_emails WHERE email = 'victim@example.com'")).toHaveLength(0);
    // the real victim signs in through Entra: a different person
    mock.addUser("o-v", "victim@example.com", "Victim");
    const value = await signIn({ oid: "o-v", email: "victim@example.com", name: "Victim" });
    const people = await rows<{ id: string; primary_email: string }>("SELECT id, primary_email FROM people");
    expect(people).toHaveLength(2);
    const victim = people.find((p) => p.primary_email === "victim@example.com");
    expect(victim?.id).toBeDefined();
    expect(victim?.id).not.toBe(mallory.id);
    expect((await getSession(value)).json<{ person_id: string }>().person_id).toBe(victim?.id);
    // the attacker's identity still points at the attacker's own person
    const ident = await one<{ person_id: string }>(
      "SELECT person_id FROM person_identities WHERE provider = 'second-idp'",
    );
    expect(ident.person_id).toBe(mallory.id);
  });

  // T10-R4: the address of an Entra person is the directory's, so sign-in and sync agree
  it("entra_email_is_stable_between_signin_and_sync", async () => {
    mock.addUser("o1", "mail@example.com", "Ada");
    const u = mock.users.get("o1");
    if (u !== undefined) {
      u.userPrincipalName = "upn@example.com";
    }
    mock.addGroup("g-alpha", "eng-team-alpha", ["o1"]);
    const claims = {
      oid: "o1",
      email: "upn@example.com",
      preferred_username: "upn@example.com",
      name: "Ada",
    };
    await signIn(claims);
    await directory.syncAll(scratch.stores, graph());
    const snapshot = async (): Promise<unknown[]> => [
      await rows("SELECT * FROM people ORDER BY id"),
      await rows("SELECT * FROM person_emails ORDER BY email"),
      await rows("SELECT * FROM person_identities ORDER BY 1, 2"),
      await rows("SELECT * FROM org_memberships ORDER BY 1, 2"),
    ];
    const before = await snapshot();
    const person = await one<{ primary_email: string }>("SELECT primary_email FROM people");
    expect(person.primary_email).toBe("mail@example.com");
    await signIn(claims);
    expect(await snapshot()).toEqual(before);
    expect(await directory.syncAll(scratch.stores, graph())).toEqual({
      people: 0,
      teams: 0,
      memberships: 0,
      deactivated: 0,
    });
    expect(await snapshot()).toEqual(before);
  });

  // T10-R8: expired sessions are purged at login and by the sync
  it("expired_sessions_are_purged", async () => {
    const p = newId();
    await scratch.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'P', 'p@x.test')",
      [p],
    );
    const insert = (hash: string, offset_s: number): Promise<unknown> =>
      scratch.owner.query("INSERT INTO web_sessions (id_hash, person_id, expires_at) VALUES ($1, $2, $3)", [
        hash,
        p,
        new Date(NOW.getTime() + offset_s * 1000),
      ]);
    const hashes = async (): Promise<string[]> =>
      (await rows<{ id_hash: string }>("SELECT id_hash FROM web_sessions")).map((r) => r.id_hash);
    await insert("old1", -60);
    await insert("live", 3600);
    await directory.createSession(scratch.stores, defaultOrg, p, null, NOW);
    expect(await hashes()).not.toContain("old1");
    expect(await hashes()).toHaveLength(2);
    await insert("old2", -1);
    seedDirectory();
    await directory.syncAll(scratch.stores, graph());
    expect(await hashes()).not.toContain("old2");
    expect(await hashes()).toHaveLength(2);
  });
});
