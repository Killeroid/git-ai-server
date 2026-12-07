// T12 integration tests: API keys, principal resolution (CLI and web), the request org, pending people, scopes.
// Real directory sessions, real keys, a migrated scratch database; probe routes report what the resolvers decided.
// Implements ORG-020 (enforcement), ORG-003 (org access), ORG-010, IDN-017, IDN-023 to IDN-031, IDN-033, IDN-034,
// IDN-039 (created_by_active and the personal key), ING-018 (both auth headers), PRV-001 (the session route).
import { AppError, Secret, createLogger, generateKey, newId, resolveCli, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { onStartup } from "../src/routes/api_keys.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import {
  CSRF,
  asJson,
  asList,
  buildT12App,
  insertToken,
  sha256,
  signIn,
  strings,
  uniqueEmail,
  type Person,
} from "./t12_helpers.js";

const DAY = 24 * 3600 * 1000;
const KEY_SHAPE = /^gai_[0-9A-Za-z]{40}$/;

let scratch: Scratch;
let app: FastifyInstance;
let orgA: Uuid;
let orgB: Uuid;
let slugA = "";
let slugB = "";
const logLines: string[] = [];

function cookieOf(p: Person): Record<string, string> {
  return { cookie: `gitai_session=${p.cookie}` };
}

function get(url: string, p: Person | null, headers: Record<string, string> = {}) {
  return app.inject({ method: "GET", url, headers: { ...(p === null ? {} : cookieOf(p)), ...headers } });
}

function send(
  method: "POST" | "DELETE",
  url: string,
  p: Person,
  payload?: object,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method,
    url,
    headers: { ...cookieOf(p), ...CSRF, ...headers },
    ...(payload === undefined ? {} : { payload }),
  });
}

function withKey(url: string, key: string, headers: Record<string, string> = {}) {
  return app.inject({ method: "GET", url, headers: { "x-api-key": key, ...headers } });
}

function setClock(at: Date | null): void {
  if (scratch.stores.test_clock === null) {
    throw AppError.internal("the test clock is not enabled");
  }
  scratch.stores.test_clock.set(at);
}

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

/** A member of org A (home A), an admin of A, and so on; each with its own address. */
function memberOf(slug: string, role: "member" | "manager" | "admin" = "member"): Promise<Person> {
  return signIn(scratch.stores, { email: uniqueEmail(role), orgs: [{ slug, role }] });
}

async function createOrgKey(
  admin: Person,
  body: object,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const res = await send("POST", "/v1/api-keys", admin, body, headers);
  expect(res.statusCode, res.body).toBe(201);
  return asJson(res);
}

beforeAll(async () => {
  scratch = await createScratch();
  orgA = scratch.config.default_org_id;
  orgB = await scratch.insertOrg("globex-t12");
  slugA = (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA]))[0]?.slug ?? "";
  slugB = "globex-t12";
  const log = createLogger("gitai", "debug", {
    write(chunk: string): void {
      logLines.push(chunk);
    },
  });
  app = await buildT12App({ ...scratch.stores, log });
});

afterEach(() => {
  setClock(null);
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

describe("CLI principal resolution", () => {
  // IDN-031, IDN-017, IDN-026, IDN-027, ING-018
  it("cli_resolution_order", async () => {
    const admin = await memberOf(slugA, "admin");
    const service = await createOrgKey(admin, {
      name: "ci",
      principal_type: "service",
      scopes: ["notes:write"],
    });
    const serviceKey = String(service.key);
    const alice = await memberOf(slugA);
    const token = await insertToken(scratch, alice.id);
    const bearer = { authorization: `Bearer ${token}` };

    // valid key and valid bearer (both headers are accepted): the key wins
    let res = await withKey("/worker/t/who", serviceKey, bearer);
    expect(res.statusCode).toBe(200);
    expect(asJson(res)).toMatchObject({ kind: "service", org_id: orgA, scopes: ["notes:write"] });
    expect(asJson(res).key_id).toBe(service.id);

    // invalid key and valid bearer: the bearer's user, in the home org
    res = await withKey("/worker/t/who", `gai_${"z".repeat(40)}`, bearer);
    expect(asJson(res)).toMatchObject({ kind: "user", person_id: alice.id, org_id: orgA });
    res = await withKey("/worker/t/who", "not-a-key", bearer);
    expect(asJson(res)).toMatchObject({ kind: "user", person_id: alice.id });

    // the bearer scheme is case-insensitive; other schemes are not a bearer
    res = await get("/worker/t/who", null, { authorization: `bearer ${token}` });
    expect(asJson(res)).toMatchObject({ kind: "user" });
    res = await get("/worker/t/who", null, { authorization: `Basic ${token}` });
    expect(res.statusCode).toBe(401);

    // neither: 401 with a JSON body holding a string `error` (CLI shape)
    res = await get("/worker/t/who", null);
    expect(res.statusCode).toBe(401);
    expect(typeof asJson(res).error).toBe("string");
    res = await withKey("/worker/t/who", `gai_${"z".repeat(40)}`);
    expect(res.statusCode).toBe(401);
    expect(typeof asJson(res).error).toBe("string");

    // a bearer that was never issued (IDN-017 AC2), a revoked row (AC1) and an expired row
    res = await get("/worker/t/who", null, { authorization: `Bearer ${sha256("never issued")}` });
    expect(res.statusCode).toBe(401);
    const revoked = await insertToken(scratch, alice.id, { revoked: true });
    res = await get("/worker/t/who", null, { authorization: `Bearer ${revoked}` });
    expect(res.statusCode).toBe(401);
    const shortLived = await insertToken(scratch, alice.id, { expires_in_ms: 60_000 });
    res = await get("/worker/t/who", null, { authorization: `Bearer ${shortLived}` });
    expect(res.statusCode).toBe(200);
    setClock(new Date(scratch.stores.clock.now().getTime() + 2 * 60_000));
    res = await get("/worker/t/who", null, { authorization: `Bearer ${shortLived}` });
    expect(res.statusCode).toBe(401);
    setClock(null);

    // revoking the row after use ends the token even though it is still unexpired
    expect((await get("/worker/t/who", null, bearer)).statusCode).toBe(200);
    await scratch.owner.query("UPDATE oauth_tokens SET revoked_at = now() WHERE access_hash = $1", [
      sha256(token),
    ]);
    expect((await get("/worker/t/who", null, bearer)).statusCode).toBe(401);

    // a deactivated person's token stops working
    const bob = await memberOf(slugA);
    const bobToken = await insertToken(scratch, bob.id);
    expect((await get("/worker/t/who", null, { authorization: `Bearer ${bobToken}` })).statusCode).toBe(200);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [bob.id]);
    expect((await get("/worker/t/who", null, { authorization: `Bearer ${bobToken}` })).statusCode).toBe(401);

    // a revoked key and an expired key
    const doomed = await createOrgKey(admin, {
      name: "doomed",
      principal_type: "service",
      scopes: ["notes:read"],
    });
    expect((await withKey("/worker/t/who", String(doomed.key))).statusCode).toBe(200);
    expect((await send("DELETE", `/v1/api-keys/${String(doomed.id)}`, admin)).statusCode).toBe(204);
    expect((await withKey("/worker/t/who", String(doomed.key))).statusCode).toBe(401);
    const brief = await createOrgKey(admin, {
      name: "brief",
      principal_type: "ci",
      scopes: ["notes:read"],
      expires_in_days: 2,
    });
    expect((await withKey("/worker/t/who", String(brief.key))).statusCode).toBe(200);
    setClock(new Date(scratch.stores.clock.now().getTime() + 3 * DAY));
    expect((await withKey("/worker/t/who", String(brief.key))).statusCode).toBe(401);
  });

  // IDN-027: the 91-day personal key of the task file
  it("personal_key_expires_after_90_days", async () => {
    const alice = await memberOf(slugA);
    const created = asJson(
      await send("POST", "/v1/api-keys", alice, { name: "laptop", principal_type: "personal" }),
    );
    const key = String(created.key);
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(200);
    setClock(new Date(scratch.stores.clock.now().getTime() + 89 * DAY));
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(200);
    setClock(new Date(scratch.stores.clock.now().getTime() + 91 * DAY));
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(401);
  });

  // ORG-003: a CLI user's org is the home org, whatever the web header says (the CLI sends none)
  it("cli_user_org_is_the_home_org", async () => {
    const erin = await signIn(scratch.stores, {
      email: uniqueEmail("erin"),
      orgs: [
        { slug: slugA, role: "member" },
        { slug: slugB, role: "member" },
      ],
      home: slugB,
    });
    const token = await insertToken(scratch, erin.id);
    const res = await get("/worker/t/org", null, { authorization: `Bearer ${token}`, "x-gitai-org": slugA });
    expect(asJson(res)).toMatchObject({ org_id: orgB, slug: slugB });
  });
});

describe("api keys", () => {
  // IDN-025, IDN-023, IDN-026
  it("personal_key_lifecycle", async () => {
    const alice = await memberOf(slugA);
    const before = scratch.stores.clock.now().getTime();
    const res = await send("POST", "/v1/api-keys", alice, {
      name: "laptop analyze",
      principal_type: "personal",
    });
    expect(res.statusCode).toBe(201);
    const created = asJson(res);
    const key = String(created.key);
    expect(key).toMatch(KEY_SHAPE);
    expect(created).toMatchObject({
      name: "laptop analyze",
      principal_type: "personal",
      scopes: ["analyze:read"],
      key_prefix: key.slice(4, 12),
      revoked_at: null,
      last_used_at: null,
      created_by_active: true,
    });
    const expires = Date.parse(String(created.expires_at));
    expect(Math.abs(expires - (before + 90 * DAY))).toBeLessThan(60_000);

    // stored hashed: the sha256 of the full key, an 8 character prefix, and the key itself nowhere
    const stored = await rows<Record<string, unknown>>("SELECT * FROM api_keys WHERE id = $1", [created.id]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      key_hash: sha256(key),
      key_prefix: key.slice(4, 12),
      principal_type: "personal",
      person_id: alice.id,
      org_id: orgA,
      created_by: alice.id,
      scopes: ["analyze:read"],
      is_bootstrap: false,
    });
    expect(JSON.stringify(stored[0])).not.toContain(key);
    const audit = await rows<{ details: unknown; target: string }>(
      "SELECT target, details FROM audit_log WHERE action = 'api_key.create' AND target = $1",
      [created.id],
    );
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain(key);
    expect(audit[0]?.details).toEqual({
      id: created.id,
      principal_type: "personal",
      scopes: ["analyze:read"],
    });

    // listing: own keys only, with the prefix, never the key or the hash
    const list = asList(await get("/v1/api-keys", alice));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: created.id, key_prefix: key.slice(4, 12) });
    expect(list[0]).not.toHaveProperty("key");
    expect(list[0]).not.toHaveProperty("key_hash");
    expect(JSON.stringify(list)).not.toContain(key);
    expect(JSON.stringify(list)).not.toContain(sha256(key));

    // a personal key holds analyze:read only (IDN-029)
    const who = asJson(await withKey("/worker/t/who", key));
    expect(who).toMatchObject({ kind: "personal", person_id: alice.id, scopes: ["analyze:read"] });
    expect((await withKey("/worker/t/scope/analyze:read", key)).statusCode).toBe(200);
    for (const scope of ["notes:write", "notes:read", "admin:settings", "ingest:replay", "bi:read"]) {
      const denied = await withKey(`/worker/t/scope/${scope}`, key);
      expect(denied.statusCode, scope).toBe(403);
      expect(typeof asJson(denied).error).toBe("string");
    }

    // delete: 204, again 204 with one audit row, and the key is dead (IDN-026)
    expect((await send("DELETE", `/v1/api-keys/${String(created.id)}`, alice)).statusCode).toBe(204);
    expect((await send("DELETE", `/v1/api-keys/${String(created.id)}`, alice)).statusCode).toBe(204);
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(401);
    const revokes = await rows("SELECT 1 FROM audit_log WHERE action = 'api_key.revoke' AND target = $1", [
      created.id,
    ]);
    expect(revokes).toHaveLength(1);
    const after = asList(await get("/v1/api-keys", alice));
    expect(after[0]?.revoked_at).not.toBeNull();
  });

  // IDN-025 AC2 (SPECS wins over the task file's "forced" wording: docs/questions/T12-q2.md)
  it("personal_key_rejects_other_scopes_and_bad_expiry", async () => {
    const alice = await memberOf(slugA);
    const bad = [
      { name: "x", principal_type: "personal", scopes: ["notes:write"] },
      { name: "x", principal_type: "personal", scopes: ["analyze:read", "notes:write"] },
      { name: "x", principal_type: "personal", scopes: [] },
      { name: "x", principal_type: "personal", expires_in_days: 366 },
      { name: "x", principal_type: "personal", expires_in_days: 0 },
      { name: "x", principal_type: "personal", expires_in_days: null },
      { name: "", principal_type: "personal" },
      { name: "n".repeat(101), principal_type: "personal" },
      { name: "x", principal_type: "root" },
      {},
    ];
    for (const body of bad) {
      const res = await send("POST", "/v1/api-keys", alice, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(asJson(res).error).toMatchObject({ code: "invalid_request" });
    }
    const ok = await send("POST", "/v1/api-keys", alice, {
      name: "x",
      principal_type: "personal",
      scopes: ["analyze:read"],
      expires_in_days: 30,
    });
    expect(ok.statusCode).toBe(201);
    expect(
      Math.abs(Date.parse(String(asJson(ok).expires_at)) - (scratch.stores.clock.now().getTime() + 30 * DAY)),
    ).toBeLessThan(60_000);
    // nothing was created by the failures
    expect(asList(await get("/v1/api-keys", alice))).toHaveLength(1);
  });

  // IDN-025: a personal key belongs to the person's home org even when created from another org's pages
  it("personal_key_belongs_to_the_home_org", async () => {
    const erin = await signIn(scratch.stores, {
      email: uniqueEmail("erin"),
      orgs: [
        { slug: slugA, role: "member" },
        { slug: slugB, role: "member" },
      ],
      home: slugA,
    });
    const created = asJson(
      await send(
        "POST",
        "/v1/api-keys",
        erin,
        { name: "k", principal_type: "personal" },
        { "x-gitai-org": slugB },
      ),
    );
    const who = asJson(await withKey("/worker/t/who", String(created.key)));
    expect(who).toMatchObject({ kind: "personal", org_id: orgA });
    // she sees it in her own list from either org
    expect(asList(await get("/v1/api-keys", erin, { "x-gitai-org": slugB }))).toHaveLength(1);
  });

  // IDN-024
  it("member_cannot_create_service_key", async () => {
    const alice = await memberOf(slugA);
    const bob = await memberOf(slugA);
    const manager = await memberOf(slugA, "manager");
    for (const p of [alice, manager]) {
      for (const principal_type of ["service", "ci"]) {
        const res = await send("POST", "/v1/api-keys", p, {
          name: "k",
          principal_type,
          scopes: ["notes:read"],
        });
        expect(res.statusCode).toBe(403);
        expect(asJson(res).error).toMatchObject({ code: "forbidden" });
      }
    }
    expect((await get("/v1/api-keys?all=true", alice)).statusCode).toBe(403);
    expect((await get("/v1/api-keys?all=true", manager)).statusCode).toBe(403);

    // bob cannot revoke alice's personal key (403); the key still works
    const created = asJson(
      await send("POST", "/v1/api-keys", alice, { name: "k", principal_type: "personal" }),
    );
    const denied = await send("DELETE", `/v1/api-keys/${String(created.id)}`, bob);
    expect(denied.statusCode).toBe(403);
    expect((await withKey("/worker/t/who", String(created.key))).statusCode).toBe(200);
    // an unknown id and an id that is not a uuid
    expect((await send("DELETE", `/v1/api-keys/${newId()}`, bob)).statusCode).toBe(404);
    expect((await send("DELETE", "/v1/api-keys/not-a-uuid", bob)).statusCode).toBe(400);
    // nobody signed in, and no CSRF header
    expect((await app.inject({ method: "GET", url: "/v1/api-keys" })).statusCode).toBe(401);
    const noCsrf = await app.inject({
      method: "POST",
      url: "/v1/api-keys",
      headers: cookieOf(alice),
      payload: { name: "k", principal_type: "personal" },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(asJson(noCsrf).error).toMatchObject({ code: "forbidden" });
  });

  // IDN-024, IDN-029, IDN-039
  it("admin_creates_service_key", async () => {
    const admin = await memberOf(slugA, "admin");
    const second = await memberOf(slugA, "admin");
    const base = { name: "worker", principal_type: "service" };

    // scope validation: closed set, non-empty, nothing for the bootstrap key only
    for (const scopes of [
      ["notes:write", "bogus"],
      [],
      ["ingest:replay"],
      ["notes:write", "ingest:replay"],
      [""],
    ]) {
      const res = await send("POST", "/v1/api-keys", admin, { ...base, scopes });
      expect(res.statusCode, JSON.stringify(scopes)).toBe(400);
    }
    expect((await send("POST", "/v1/api-keys", admin, base)).statusCode).toBe(400);
    expect(
      (
        await send("POST", "/v1/api-keys", admin, {
          name: "c",
          principal_type: "ci",
          scopes: ["notes:migrate"],
        })
      ).statusCode,
    ).toBe(400);
    expect(await rows("SELECT 1 FROM api_keys WHERE created_by = $1", [admin.id])).toHaveLength(0);

    const created = await createOrgKey(admin, { ...base, scopes: ["notes:write", "notes:write"] });
    expect(String(created.key)).toMatch(KEY_SHAPE);
    expect(created).toMatchObject({ scopes: ["notes:write"], principal_type: "service", expires_at: null });
    const audit = await rows<{ details: unknown }>(
      "SELECT details FROM audit_log WHERE action = 'api_key.create' AND actor_person_id = $1",
      [admin.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toEqual({ id: created.id, principal_type: "service", scopes: ["notes:write"] });
    expect(JSON.stringify(audit)).not.toContain(String(created.key));

    const ci = await createOrgKey(admin, {
      name: "deploys",
      principal_type: "ci",
      scopes: ["deployments:write", "admin:settings", "bi:read"],
      expires_in_days: 30,
    });
    expect(ci.scopes).toEqual(["deployments:write", "admin:settings", "bi:read"]);
    const migrate = await createOrgKey(admin, {
      name: "import",
      principal_type: "service",
      scopes: ["notes:migrate"],
    });

    const listed = asList(await get("/v1/api-keys?all=true", second));
    const byId = new Map(listed.map((k) => [k.id, k]));
    expect(byId.get(created.id)).toMatchObject({
      key_prefix: String(created.key).slice(4, 12),
      created_by_active: true,
    });
    expect(byId.get(ci.id)).toMatchObject({ principal_type: "ci", key_prefix: String(ci.key).slice(4, 12) });
    expect(byId.has(migrate.id)).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(String(created.key));
    for (const k of listed) {
      expect(k).not.toHaveProperty("key");
      expect(k).not.toHaveProperty("key_hash");
    }
    // newest first
    const stamps = listed.map((k) => Date.parse(String(k.created_at)));
    expect([...stamps].sort((a, b) => b - a)).toEqual(stamps);

    // the creator leaves: the key still works and is flagged (IDN-039 AC3)
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [admin.id]);
    const after = asList(await get("/v1/api-keys?all=true", second));
    expect(after.find((k) => k.id === created.id)).toMatchObject({ created_by_active: false });
    const who = asJson(await withKey("/worker/t/who", String(created.key)));
    expect(who).toMatchObject({ kind: "service", org_id: orgA });
    expect((await withKey("/worker/t/scope/notes:write", String(created.key))).statusCode).toBe(200);
    expect((await withKey("/worker/t/scope/notes:read", String(created.key))).statusCode).toBe(403);
    // the deactivated admin's own session is dead
    expect((await get("/v1/api-keys", admin)).statusCode).toBe(401);
    // a creator row that is gone: null
    await scratch.owner.query("UPDATE api_keys SET created_by = NULL WHERE id = $1", [created.id]);
    const gone = asList(await get("/v1/api-keys?all=true", second));
    expect(gone.find((k) => k.id === created.id)).toMatchObject({ created_by_active: null });
  });

  // IDN-039: the person behind a personal key must be active
  it("personal_key_stops_when_the_person_is_deactivated", async () => {
    const alice = await memberOf(slugA);
    const created = asJson(
      await send("POST", "/v1/api-keys", alice, { name: "k", principal_type: "personal" }),
    );
    expect((await withKey("/worker/t/who", String(created.key))).statusCode).toBe(200);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [alice.id]);
    expect((await withKey("/worker/t/who", String(created.key))).statusCode).toBe(401);
    // re-enabling the person does not need to revoke; the key row still has its own revocation state
    await scratch.owner.query("UPDATE people SET active = true WHERE id = $1", [alice.id]);
    expect((await withKey("/worker/t/who", String(created.key))).statusCode).toBe(200);
  });

  // IDN-024, ORG-003: org keys cannot cross orgs
  it("org_keys_do_not_cross_orgs", async () => {
    const adminA = await memberOf(slugA, "admin");
    const adminB = await memberOf(slugB, "admin");
    const keyA = await createOrgKey(adminA, { name: "a", principal_type: "service", scopes: ["notes:read"] });
    const keyB = await createOrgKey(adminB, { name: "b", principal_type: "ci", scopes: ["notes:read"] });
    expect(asJson(await withKey("/worker/t/org", String(keyA.key)))).toMatchObject({ org_id: orgA });
    expect(asJson(await withKey("/worker/t/org", String(keyB.key)))).toMatchObject({ org_id: orgB });
    const listB = asList(await get("/v1/api-keys?all=true", adminB));
    expect(listB.some((k) => k.id === keyA.id)).toBe(false);
    expect(listB.some((k) => k.id === keyB.id)).toBe(true);
    // revoking another org's key: not found, and it keeps working
    expect((await send("DELETE", `/v1/api-keys/${String(keyA.id)}`, adminB)).statusCode).toBe(404);
    expect((await withKey("/worker/t/who", String(keyA.key))).statusCode).toBe(200);
    // an admin of A asking for B's pages is refused
    expect((await get("/v1/api-keys?all=true", adminA, { "x-gitai-org": slugB })).statusCode).toBe(403);
    expect(
      (
        await send(
          "POST",
          "/v1/api-keys",
          adminA,
          { name: "x", principal_type: "service", scopes: ["notes:read"] },
          { "x-gitai-org": slugB },
        )
      ).statusCode,
    ).toBe(403);
    // a member of B who is an admin of A only: creating in B is forbidden
    const mixed = await signIn(scratch.stores, {
      email: uniqueEmail("mixed"),
      orgs: [
        { slug: slugA, role: "admin" },
        { slug: slugB, role: "member" },
      ],
      home: slugA,
    });
    const refused = await send(
      "POST",
      "/v1/api-keys",
      mixed,
      { name: "x", principal_type: "ci", scopes: ["notes:read"] },
      { "x-gitai-org": slugB },
    );
    expect(refused.statusCode).toBe(403);
    expect(asJson(refused).error).toMatchObject({ code: "forbidden" });
    expect(
      (
        await send(
          "POST",
          "/v1/api-keys",
          mixed,
          { name: "x", principal_type: "ci", scopes: ["notes:read"] },
          { "x-gitai-org": slugA },
        )
      ).statusCode,
    ).toBe(201);
  });

  // IDN-024: a platform superuser by grant is an admin of the org; operators and analysts are not
  it("platform_roles_and_org_keys", async () => {
    const su = await signIn(scratch.stores, {
      email: uniqueEmail("su"),
      orgs: [],
      platform_role: "superuser",
    });
    const body = { name: "p", principal_type: "service", scopes: ["notes:read"] };
    const res = await send("POST", "/v1/api-keys", su, body, { "x-gitai-org": slugB });
    expect(res.statusCode, res.body).toBe(201);
    expect(asJson(await withKey("/worker/t/who", String(asJson(res).key)))).toMatchObject({ org_id: orgB });
    expect((await get("/v1/api-keys?all=true", su, { "x-gitai-org": slugB })).statusCode).toBe(200);
    for (const role of ["operator", "analyst"] as const) {
      const p = await signIn(scratch.stores, { email: uniqueEmail(role), orgs: [], platform_role: role });
      expect((await send("POST", "/v1/api-keys", p, body, { "x-gitai-org": slugB })).statusCode, role).toBe(
        403,
      );
    }
  });

  // IDN-030
  it("bootstrap_service_key", async () => {
    const key = `gai_${"B".repeat(40)}`;
    const state = createAppState({
      ...scratch.stores,
      config: { ...scratch.stores.config, gitai_service_api_key: new Secret(key) },
    });
    await onStartup(state);
    await onStartup(state);
    const found = await rows<Record<string, unknown>>("SELECT * FROM api_keys WHERE is_bootstrap");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      name: "worker",
      org_id: null,
      principal_type: "service",
      is_bootstrap: true,
      key_hash: sha256(key),
      key_prefix: "BBBBBBBB",
      person_id: null,
    });
    expect([...strings(found[0]?.scopes)].sort()).toEqual([
      "ingest:replay",
      "notes:read",
      "notes:reconcile",
      "notes:write",
    ]);
    const who = asJson(await withKey("/worker/t/who", key));
    expect(who).toMatchObject({ kind: "service", org_id: null });
    expect([...strings(who.scopes)].sort()).toEqual([
      "ingest:replay",
      "notes:read",
      "notes:reconcile",
      "notes:write",
    ]);
    expect((await withKey("/worker/t/scope/ingest:replay", key)).statusCode).toBe(200);
    expect((await withKey("/worker/t/scope/metrics:write", key)).statusCode).toBe(403);
    expect((await withKey("/worker/t/scope/admin:settings", key)).statusCode).toBe(403);
    // no org: the org resolver refuses (09 section 10 G36 item 7)
    const noOrg = await withKey("/worker/t/org", key);
    expect(noOrg.statusCode).toBe(403);
    // never listed and never revocable through the api
    const admin = await memberOf(slugA, "admin");
    expect(asList(await get("/v1/api-keys?all=true", admin)).some((k) => k.id === found[0]?.id)).toBe(false);
    expect((await send("DELETE", `/v1/api-keys/${String(found[0]?.id)}`, admin)).statusCode).toBe(404);

    // rotation: the new key works, the old one is revoked
    const next = `gai_${"C".repeat(40)}`;
    await onStartup(
      createAppState({
        ...scratch.stores,
        config: { ...scratch.stores.config, gitai_service_api_key: new Secret(next) },
      }),
    );
    expect((await withKey("/worker/t/who", next)).statusCode).toBe(200);
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(401);
    expect(await rows("SELECT 1 FROM api_keys WHERE is_bootstrap AND revoked_at IS NULL")).toHaveLength(1);
    // coming back to the first key is refused: a rotated-out key stays revoked (T12-R1), and the new one still works
    const back = onStartup(state);
    await expect(back).rejects.toMatchObject({ status: 400 });
    await expect(back).rejects.toThrow(/GITAI_SERVICE_API_KEY/);
    await expect(back).rejects.not.toThrow(key);
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(401);
    expect((await withKey("/worker/t/who", next)).statusCode).toBe(200);

    // a malformed value stops startup instead of storing a weak key
    await expect(
      onStartup(
        createAppState({
          ...scratch.stores,
          config: { ...scratch.stores.config, gitai_service_api_key: new Secret("short") },
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    // nothing set: nothing happens
    await onStartup(
      createAppState({
        ...scratch.stores,
        config: { ...scratch.stores.config, gitai_service_api_key: null },
      }),
    );
  });

  // IDN-029: a stored row can never grant more than the rules allow
  it("stored_scopes_are_clamped", async () => {
    const alice = await memberOf(slugA);
    const mk = async (type: string, scopes: string[]): Promise<string> => {
      const { key, prefix, hash } = generateKey();
      await scratch.owner.query(
        `INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, person_id, scopes)
         VALUES ($1, $2, 'row', $3, $4, $5, $6, $7)`,
        [newId(), orgA, hash, prefix, type, type === "personal" ? alice.id : null, scopes],
      );
      return key;
    };
    const personal = await mk("personal", ["notes:write", "analyze:read", "admin:settings"]);
    expect(asJson(await withKey("/worker/t/who", personal)).scopes).toEqual(["analyze:read"]);
    const ci = await mk("ci", ["ingest:replay", "notes:migrate", "deployments:write", "bogus"]);
    expect(asJson(await withKey("/worker/t/who", ci)).scopes).toEqual(["deployments:write"]);
    const service = await mk("service", ["ingest:replay", "notes:migrate", "admin:settings"]);
    expect(asJson(await withKey("/worker/t/who", service)).scopes).toEqual([
      "notes:migrate",
      "admin:settings",
    ]);
  });

  // IDN-028
  it("last_used_throttle", async () => {
    const admin = await memberOf(slugA, "admin");
    const created = await createOrgKey(admin, {
      name: "u",
      principal_type: "service",
      scopes: ["notes:read"],
    });
    const key = String(created.key);
    const at = new Date("2027-03-01T10:00:00.000Z");
    setClock(at);
    const read = async (): Promise<{ last_used_at: Date | null; updated_at: Date }> =>
      (
        await rows<{ last_used_at: Date | null; updated_at: Date }>(
          "SELECT last_used_at, updated_at FROM api_keys WHERE id = $1",
          [created.id],
        )
      )[0]!;
    expect((await read()).last_used_at).toBeNull();
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(200);
    const first = await read();
    expect(first.last_used_at?.toISOString()).toBe(at.toISOString());
    // within 60 s: unchanged, the row is not even touched
    setClock(new Date(at.getTime() + 30_000));
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(200);
    const second = await read();
    expect(second.last_used_at?.toISOString()).toBe(at.toISOString());
    expect(second.updated_at.toISOString()).toBe(first.updated_at.toISOString());
    // after 60 s: written again
    setClock(new Date(at.getTime() + 61_000));
    expect((await withKey("/worker/t/who", key)).statusCode).toBe(200);
    expect((await read()).last_used_at?.toISOString()).toBe(new Date(at.getTime() + 61_000).toISOString());
    // the listing shows it (IDN-028)
    const reader = await memberOf(slugA, "admin"); // a session made at the test clock's time
    const listed = asList(await get("/v1/api-keys?all=true", reader));
    expect(listed.find((k) => k.id === created.id)?.last_used_at).toBe(
      new Date(at.getTime() + 61_000).toISOString(),
    );
  });

  // IDN-029
  it("scope_enforcement_on_cli_routes", async () => {
    const admin = await memberOf(slugA, "admin");
    const service = await createOrgKey(admin, {
      name: "s",
      principal_type: "service",
      scopes: ["notes:write", "metrics:write"],
    });
    const key = String(service.key);
    expect((await withKey("/worker/t/scope/notes:write", key)).statusCode).toBe(200);
    expect((await withKey("/worker/t/scope/metrics:write", key)).statusCode).toBe(200);
    for (const scope of ["notes:read", "cas:write", "logs:write", "analyze:read", "deployments:write"]) {
      const res = await withKey(`/worker/t/scope/${scope}`, key);
      expect(res.statusCode, scope).toBe(403);
      expect(asJson(res)).toMatchObject({ error: `missing scope ${scope}` });
    }
    // a signed-in CLI user holds the five CLI scopes and nothing else
    const alice = await memberOf(slugA);
    const token = await insertToken(scratch, alice.id);
    const bearer = { authorization: `Bearer ${token}` };
    for (const scope of ["notes:read", "notes:write", "metrics:write", "logs:write", "cas:write"]) {
      expect((await get(`/worker/t/scope/${scope}`, null, bearer)).statusCode, scope).toBe(200);
    }
    for (const scope of [
      "analyze:read",
      "notes:reconcile",
      "notes:migrate",
      "admin:replay",
      "deployments:write",
      "ingest:replay",
      "admin:settings",
      "bi:read",
    ]) {
      expect((await get(`/worker/t/scope/${scope}`, null, bearer)).statusCode, scope).toBe(403);
    }
  });

  // TS9: no key, token or cookie reaches the log
  it("secrets_never_reach_the_log", async () => {
    const admin = await memberOf(slugA, "admin");
    const created = await createOrgKey(admin, {
      name: "logged",
      principal_type: "service",
      scopes: ["notes:read"],
    });
    const key = String(created.key);
    const token = await insertToken(scratch, admin.id);
    await withKey("/worker/t/who", key, { authorization: `Bearer ${token}` });
    await withKey("/worker/t/who", `gai_${"q".repeat(40)}`);
    await send("DELETE", `/v1/api-keys/${String(created.id)}`, admin);
    const all = logLines.join("\n");
    expect(all).toContain("api key created");
    for (const secret of [key, token, admin.cookie, sha256(key)]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("web principal resolution", () => {
  // IDN-033
  it("web_routes_cookie_only", async () => {
    const alice = await memberOf(slugA);
    const token = await insertToken(scratch, alice.id);
    const created = asJson(
      await send("POST", "/v1/api-keys", alice, { name: "k", principal_type: "personal" }),
    );
    let res = await get("/v1/session", null, { authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(401);
    expect(asJson(res).error).toMatchObject({ code: "unauthenticated" });
    res = await get("/v1/session", null, { "x-api-key": String(created.key) });
    expect(res.statusCode).toBe(401);
    expect((await get("/v1/t/strict", null, { authorization: `Bearer ${token}` })).statusCode).toBe(401);
    // a made-up cookie, a malformed cookie
    const fake = { cookie: `gitai_session=${"A".repeat(43)}` };
    expect((await app.inject({ method: "GET", url: "/v1/session", headers: fake })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/v1/session", headers: { cookie: "gitai_session=short" } }))
        .statusCode,
    ).toBe(401);
    // the cookie works, with a bearer next to it too
    res = await get("/v1/session", alice, { authorization: "Bearer junk" });
    expect(res.statusCode).toBe(200);
    expect(asJson(res)).toMatchObject({ person_id: alice.id, pending: false });
  });

  // IDN-008, IDN-010: logout revokes; the session stops
  it("logout_and_expiry", async () => {
    const alice = await memberOf(slugA);
    expect((await get("/v1/session", alice)).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "POST", url: "/auth/logout", headers: cookieOf(alice) })).statusCode,
    ).toBe(403);
    expect((await send("POST", "/auth/logout", alice)).statusCode).toBe(204);
    expect((await get("/v1/session", alice)).statusCode).toBe(401);
    const bob = await memberOf(slugA);
    setClock(new Date(scratch.stores.clock.now().getTime() + 13 * 3600 * 1000));
    expect((await get("/v1/session", bob)).statusCode).toBe(401);
    // a deactivated person
    setClock(null);
    const carol = await memberOf(slugA);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [carol.id]);
    expect((await get("/v1/session", carol)).statusCode).toBe(401);
  });

  // ORG-003, TS17 item 3: the X-Gitai-Org matrix
  it("x_gitai_org_matrix", async () => {
    const both = await signIn(scratch.stores, {
      email: uniqueEmail("both"),
      orgs: [
        { slug: slugA, role: "member" },
        { slug: slugB, role: "admin" },
      ],
      home: slugA,
    });
    const one = await memberOf(slugA);
    const none = await signIn(scratch.stores, { email: uniqueEmail("none"), orgs: [] });
    const su = await signIn(scratch.stores, {
      email: uniqueEmail("su"),
      orgs: [],
      platform_role: "superuser",
    });
    const op = await signIn(scratch.stores, {
      email: uniqueEmail("op"),
      orgs: [],
      platform_role: "operator",
    });
    const analyst = await signIn(scratch.stores, {
      email: uniqueEmail("an"),
      orgs: [],
      platform_role: "analyst",
    });
    // an analyst whose grant covers only org A
    const limited = await signIn(scratch.stores, {
      email: uniqueEmail("lim"),
      orgs: [],
      platform_role: "analyst",
    });
    await scratch.owner.query("UPDATE platform_role_grants SET org_ids = $2 WHERE person_id = $1", [
      limited.id,
      [orgA],
    ]);

    const orgOf = async (p: Person, slug: string | null) => {
      const res = await get("/v1/t/org", p, slug === null ? {} : { "x-gitai-org": slug });
      return { status: res.statusCode, body: asJson(res) };
    };

    // a member of both: the header picks, the home org without it
    expect((await orgOf(both, slugB)).body).toMatchObject({
      org_id: orgB,
      via: { kind: "membership", role: "admin" },
    });
    expect((await orgOf(both, slugA)).body).toMatchObject({
      org_id: orgA,
      via: { kind: "membership", role: "member" },
    });
    expect((await orgOf(both, null)).body).toMatchObject({ org_id: orgA, slug: slugA });
    // a member of one: the other is org_forbidden (also an unknown slug: nothing is confirmed)
    expect((await orgOf(one, slugA)).status).toBe(200);
    for (const slug of [slugB, "no-such-org", "GLOBEX-T12"]) {
      const r = await orgOf(one, slug);
      expect(r.status, slug).toBe(403);
      expect(r.body.error).toMatchObject({ code: "org_forbidden" });
    }
    // no membership and no grant
    expect((await orgOf(none, slugA)).body.error).toMatchObject({ code: "org_forbidden" });
    expect((await orgOf(none, null)).body.error).toMatchObject({ code: "org_forbidden" });
    // a platform superuser by grant gets every org, as an admin through the platform
    expect((await orgOf(su, slugB)).body).toMatchObject({
      org_id: orgB,
      via: { kind: "platform", role: "superuser" },
    });
    expect((await orgOf(su, slugA)).body).toMatchObject({
      org_id: orgA,
      via: { kind: "platform", role: "superuser" },
    });
    expect((await orgOf(su, null)).body.error).toMatchObject({ code: "org_forbidden" }); // no home org
    // an operator has no org data; an analyst reads the orgs of its grant
    expect((await orgOf(op, slugA)).body.error).toMatchObject({ code: "org_forbidden" });
    expect((await orgOf(analyst, slugB)).body).toMatchObject({
      org_id: orgB,
      via: { kind: "platform", role: "analyst" },
    });
    expect((await orgOf(limited, slugA)).status).toBe(200);
    expect((await orgOf(limited, slugB)).body.error).toMatchObject({ code: "org_forbidden" });
    // the session route resolves the org the same way
    expect((await get("/v1/session", one, { "x-gitai-org": slugB })).statusCode).toBe(403);
    expect(asJson(await get("/v1/session", both, { "x-gitai-org": slugB })).org).toMatchObject({
      id: orgB,
      role: "admin",
    });
  });

  // ORG-010: with PLATFORM_DATA_ACCESS=none no platform role reaches org data, unless the person is an admin there
  it("platform_data_access_none", async () => {
    const none = await buildT12App({
      ...scratch.stores,
      config: { ...scratch.stores.config, platform_data_access: "none" },
    });
    try {
      const su = await signIn(scratch.stores, {
        email: uniqueEmail("su"),
        orgs: [],
        platform_role: "superuser",
      });
      const analyst = await signIn(scratch.stores, {
        email: uniqueEmail("an"),
        orgs: [],
        platform_role: "analyst",
      });
      const suAdmin = await signIn(scratch.stores, {
        email: uniqueEmail("sa"),
        orgs: [{ slug: slugA, role: "admin" }],
        platform_role: "superuser",
      });
      const suMember = await signIn(scratch.stores, {
        email: uniqueEmail("sm"),
        orgs: [{ slug: slugA, role: "member" }],
        platform_role: "superuser",
      });
      const call = (url: string, p: Person, slug: string) =>
        none.inject({ method: "GET", url, headers: { ...cookieOf(p), "x-gitai-org": slug } });
      expect((await call("/v1/t/org", su, slugA)).statusCode).toBe(403);
      expect((await call("/v1/t/admin", su, slugA)).statusCode).toBe(403);
      expect((await call("/v1/t/org", analyst, slugA)).statusCode).toBe(403);
      // setup routes stay (platform role, no org)
      expect(
        (await none.inject({ method: "GET", url: "/v1/t/platform", headers: cookieOf(su) })).statusCode,
      ).toBe(200);
      // an admin of the org keeps admin; a plain member who is a superuser stays a member
      expect(asJson(await call("/v1/t/admin", suAdmin, slugA))).toMatchObject({
        via: { kind: "membership", role: "admin" },
      });
      expect((await call("/v1/t/admin", suMember, slugA)).statusCode).toBe(403);
      // and with the default (full) the same member-superuser is an admin of the org through the platform grant
      const full = await get("/v1/t/admin", suMember, { "x-gitai-org": slugA });
      expect(full.statusCode).toBe(200);
      expect(asJson(full)).toMatchObject({ via: { kind: "platform", role: "superuser" } });
    } finally {
      await none.close();
    }
  });

  // IDN-034
  it("admin_routes_need_admin", async () => {
    const admin = await memberOf(slugA, "admin");
    const manager = await memberOf(slugA, "manager");
    const member = await memberOf(slugA);
    const superuser = await signIn(scratch.stores, {
      email: uniqueEmail("su"),
      orgs: [],
      platform_role: "superuser",
    });
    const operator = await signIn(scratch.stores, {
      email: uniqueEmail("op"),
      orgs: [],
      platform_role: "operator",
    });
    const analyst = await signIn(scratch.stores, {
      email: uniqueEmail("an"),
      orgs: [],
      platform_role: "analyst",
    });
    const adminOfBoth = await signIn(scratch.stores, {
      email: uniqueEmail("ab"),
      orgs: [
        { slug: slugA, role: "admin" },
        { slug: slugB, role: "member" },
      ],
      home: slugA,
    });

    let res = await get("/v1/t/admin", manager);
    expect(res.statusCode).toBe(403);
    expect(asJson(res).error).toMatchObject({ code: "forbidden" });
    expect((await get("/v1/t/admin", member)).statusCode).toBe(403);
    expect((await get("/v1/t/admin", null)).statusCode).toBe(401);
    expect((await get("/v1/t/admin", admin)).statusCode).toBe(200);
    // admin of org A with the header naming org B (not a member): org_forbidden
    res = await get("/v1/t/admin", admin, { "x-gitai-org": slugB });
    expect(res.statusCode).toBe(403);
    expect(asJson(res).error).toMatchObject({ code: "org_forbidden" });
    // admin of A, plain member of B: admin only in A
    expect((await get("/v1/t/admin", adminOfBoth, { "x-gitai-org": slugA })).statusCode).toBe(200);
    res = await get("/v1/t/admin", adminOfBoth, { "x-gitai-org": slugB });
    expect(res.statusCode).toBe(403);
    expect(asJson(res).error).toMatchObject({ code: "forbidden" });
    // platform: operator and analyst 403, superuser 200
    expect((await get("/v1/t/admin", operator, { "x-gitai-org": slugA })).statusCode).toBe(403);
    expect((await get("/v1/t/admin", analyst, { "x-gitai-org": slugA })).statusCode).toBe(403);
    expect((await get("/v1/t/admin", superuser, { "x-gitai-org": slugA })).statusCode).toBe(200);
    expect((await get("/v1/t/admin", superuser, { "x-gitai-org": slugB })).statusCode).toBe(200);
    // requirePlatform
    expect((await get("/v1/t/platform", superuser)).statusCode).toBe(200);
    expect((await get("/v1/t/platform", operator)).statusCode).toBe(403);
    expect((await get("/v1/t/platform", admin)).statusCode).toBe(403);
  });
});

describe("pending people", () => {
  // ORG-020 (enforcement), IDN-009
  it("pending_rejected", async () => {
    const pat = await signIn(scratch.stores, { email: uniqueEmail("pat"), orgs: [], pending_org: slugB });
    let res = await get("/v1/t/strict", pat);
    expect(res.statusCode).toBe(403);
    expect(asJson(res).error).toMatchObject({ code: "pending_approval" });
    res = await get("/v1/t/org", pat);
    expect(asJson(res).error).toMatchObject({ code: "pending_approval" });
    expect(asJson(await get("/v1/t/admin", pat)).error).toMatchObject({ code: "pending_approval" });
    expect(asJson(await get("/v1/t/platform", pat)).error).toMatchObject({ code: "pending_approval" });
    expect(
      (await send("POST", "/v1/api-keys", pat, { name: "k", principal_type: "personal" })).statusCode,
    ).toBe(403);
    expect((await get("/v1/api-keys", pat)).statusCode).toBe(403);
    // allowed routes: the principal is `pending`, with the org of the request
    res = await get("/v1/t/who", pat);
    expect(res.statusCode).toBe(200);
    expect(asJson(res)).toMatchObject({ kind: "pending", person_id: pat.id, org_id: orgB });
    // the header does not give a pending person an org
    res = await get("/v1/t/who", pat, { "x-gitai-org": slugA });
    expect(asJson(res)).toMatchObject({ kind: "pending", org_id: orgB });
    // the session route (allowPending) shows pending, and logout works
    const info = asJson(await get("/v1/session", pat));
    expect(info).toMatchObject({ pending: true, org: null });
    expect((await send("POST", "/auth/logout", pat)).statusCode).toBe(204);
    expect((await get("/v1/session", pat)).statusCode).toBe(401);
  });

  // ORG-020: a pending CLI user (bearer) gets the pending principal and the five CLI scopes, nothing else
  it("pending_cli_principal", async () => {
    const pat = await signIn(scratch.stores, { email: uniqueEmail("pat"), orgs: [], pending_org: slugB });
    const token = await insertToken(scratch, pat.id);
    const bearer = { authorization: `Bearer ${token}` };
    expect(asJson(await get("/worker/t/who", null, bearer))).toMatchObject({ kind: "pending", org_id: orgB });
    expect((await get("/worker/t/scope/notes:write", null, bearer)).statusCode).toBe(200);
    expect((await get("/worker/t/scope/analyze:read", null, bearer)).statusCode).toBe(403);
    // a route that does not allow pending people refuses (cliPrincipal alone)
    const res = await get("/worker/t/org", null, bearer);
    expect(res.statusCode).toBe(403);
    expect(asJson(res)).toMatchObject({ error: "your access is waiting for approval" });
    // once the request is approved (a membership exists) the person is a user
    await scratch.owner.query(
      "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) VALUES ($1, $2, 'member', 'manual', true, 'manual')",
      [orgB, pat.id],
    );
    expect(asJson(await get("/worker/t/who", null, bearer))).toMatchObject({ kind: "user", org_id: orgB });
  });
});

describe("resolveCli direct", () => {
  // ING-018: header names arrive lower-cased; the resolver reads exactly those
  it("resolve_cli_reads_lowercase_headers", async () => {
    const admin = await memberOf(slugA, "admin");
    const created = await createOrgKey(admin, {
      name: "d",
      principal_type: "service",
      scopes: ["notes:read"],
    });
    const p = await resolveCli(scratch.stores, { "x-api-key": String(created.key) });
    expect(p).toMatchObject({ kind: "service", org_id: orgA });
    await expect(resolveCli(scratch.stores, {})).rejects.toMatchObject({ status: 401 });
    await expect(
      resolveCli(scratch.stores, { "x-api-key": undefined, authorization: undefined }),
    ).rejects.toBeInstanceOf(AppError);
  });
});

describe("review fixes", () => {
  // ORG-003 (T12-R5): a present but empty X-Gitai-Org is not "no header"
  it("empty_org_header_is_forbidden", async () => {
    const both = await signIn(scratch.stores, {
      email: uniqueEmail("both"),
      orgs: [
        { slug: slugA, role: "member" },
        { slug: slugB, role: "member" },
      ],
      home: slugA,
    });
    const res = await get("/v1/t/org", both, { "x-gitai-org": "" });
    expect(res.statusCode).toBe(403);
    expect(asJson(res).error).toMatchObject({ code: "org_forbidden" });
    expect((await get("/v1/t/org", both)).statusCode).toBe(200);
    expect((await get("/v1/session", both, { "x-gitai-org": "" })).statusCode).toBe(403);
  });

  // IDN-023 (T12-R6): at most 50 active personal keys per person, 500 active org keys per org
  it("key_caps", async () => {
    const insert = async (n: number, type: string, person: Uuid | null, org: Uuid): Promise<void> => {
      for (let i = 0; i < n; i++) {
        const { prefix, hash } = generateKey();
        await scratch.owner.query(
          `INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, person_id, scopes)
           VALUES ($1, $2, 'cap', $3, $4, $5, $6, $7)`,
          [newId(), org, hash, prefix, type, person, type === "personal" ? ["analyze:read"] : ["notes:read"]],
        );
      }
    };
    const alice = await memberOf(slugA);
    await insert(50, "personal", alice.id, orgA);
    const body = { name: "one more", principal_type: "personal" };
    const refused = await send("POST", "/v1/api-keys", alice, body);
    expect(refused.statusCode).toBe(403);
    expect(asJson(refused).error).toMatchObject({
      code: "quota_exceeded",
      message: "too many active keys; revoke one first",
    });
    // another person is not affected; revoking one makes room
    expect((await send("POST", "/v1/api-keys", await memberOf(slugA), body)).statusCode).toBe(201);
    await scratch.owner.query(
      "UPDATE api_keys SET revoked_at = now() WHERE id = (SELECT id FROM api_keys WHERE person_id = $1 LIMIT 1)",
      [alice.id],
    );
    expect((await send("POST", "/v1/api-keys", alice, body)).statusCode).toBe(201);
    expect((await send("POST", "/v1/api-keys", alice, body)).statusCode).toBe(403);

    const orgC = await scratch.insertOrg("cap-org-t12");
    const admin = await signIn(scratch.stores, {
      email: uniqueEmail("capadmin"),
      orgs: [{ slug: "cap-org-t12", role: "admin" }],
    });
    await insert(500, "ci", null, orgC);
    const orgBody = { name: "k", principal_type: "service", scopes: ["notes:read"] };
    const full = await send("POST", "/v1/api-keys", admin, orgBody);
    expect(full.statusCode).toBe(403);
    expect(asJson(full).error).toMatchObject({
      code: "quota_exceeded",
      message: "too many active keys; revoke one first",
    });
    await scratch.owner.query(
      "UPDATE api_keys SET revoked_at = now() WHERE id = (SELECT id FROM api_keys WHERE org_id = $1 LIMIT 1)",
      [orgC],
    );
    expect((await send("POST", "/v1/api-keys", admin, orgBody)).statusCode).toBe(201);
    // personal keys of the org do not count against the org cap
    expect(
      (await send("POST", "/v1/api-keys", admin, { name: "p", principal_type: "personal" })).statusCode,
    ).toBe(201);
  });
});
