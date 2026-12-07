// T47 integration tests for the platform routes (docs/tasks/T47-platform-admin.md): roles, orgs, settings with locks,
// OIDC providers, OTel onboarding, installations, overview scope, health, erasure approval, home org, and the audit rows.
// Implements ORG-001, ORG-009, ORG-011, ORG-012, IDN-042, ADM-009, OTL-014 (ORG-013 is the worker test t47_org_remap).
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { db, newId, settings, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { routes } from "../src/routes/platform.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

let scratch: Scratch;
let app: FastifyInstance;
let appShared: FastifyInstance;
let appNoData: FastifyInstance;
let superuser: Person;
let operator: Person;
let analyst: Person;
let member: Person;
let counter = 0;

async function build(patch: Record<string, string>): Promise<FastifyInstance> {
  const state = createAppState(scratch.stores);
  const a = await createApp({ ...state, config: { ...state.config, ...patch } });
  routes(a);
  await a.ready();
  return a;
}

beforeAll(async () => {
  scratch = await createScratch();
  app = await build({});
  appShared = await build({ otel_authenticator: "shared" });
  appNoData = await build({ platform_data_access: "none" });
  superuser = await signIn(scratch.stores, { email: uniqueEmail("su"), platform_role: "superuser" });
  operator = await signIn(scratch.stores, { email: uniqueEmail("op"), platform_role: "operator" });
  analyst = await signIn(scratch.stores, { email: uniqueEmail("an"), platform_role: "analyst" });
  member = await signIn(scratch.stores, { email: uniqueEmail("mem") });
});

afterAll(async () => {
  await app.close();
  await appShared.close();
  await appNoData.close();
  await scratch.drop();
});

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function call(
  who: Person | null,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
  on: FastifyInstance = app,
): Promise<Res> {
  return on.inject({
    method,
    url,
    headers: who === null ? {} : { cookie: `gitai_session=${who.cookie}`, ...CSRF },
    ...(payload === undefined ? {} : { payload: payload }),
  });
}

function slug(label: string): string {
  counter += 1;
  return `${label}-${String(counter)}`;
}

async function auditCount(): Promise<number> {
  const r = await scratch.owner.query<{ n: string }>(
    "SELECT count(*) AS n FROM audit_log WHERE org_id IS NULL",
  );
  return Number(r.rows[0]?.n);
}

async function auditRows(
  action: string,
): Promise<{ target: string; actor_person_id: string | null; details: unknown }[]> {
  const r = await scratch.owner.query<{ target: string; actor_person_id: string | null; details: unknown }>(
    "SELECT target, actor_person_id, details FROM audit_log WHERE org_id IS NULL AND action = $1 ORDER BY at, id",
    [action],
  );
  return r.rows;
}

async function createOrg(label: string, who: Person = superuser): Promise<{ id: Uuid; slug: string }> {
  const s = slug(label);
  const r = await call(who, "POST", "/v1/platform/orgs", { name: `Org ${s}`, slug: s });
  expect(r.statusCode, r.body).toBe(201);
  return { id: r.json<{ id: Uuid }>().id, slug: s };
}

async function installation(org: Uuid): Promise<Uuid> {
  const id = newId();
  await scratch.owner.query(
    "INSERT INTO git_installations (id, org_id, provider, external_id, account_login) VALUES ($1, $2, 'github', $3, $4)",
    [id, org, `ext-${id}`, `login-${id.slice(0, 8)}`],
  );
  return id;
}

describe("T47 role checks (ORG-009)", () => {
  it("test_T47_role_checks: superuser all, operator setup and health, analyst overview and health, member none", async () => {
    const cases: { method: "GET"; url: string; allowed: Person[] }[] = [
      { method: "GET", url: "/v1/platform/orgs", allowed: [superuser, operator] },
      { method: "GET", url: "/v1/platform/installations", allowed: [superuser, operator] },
      { method: "GET", url: "/v1/platform/settings", allowed: [superuser, operator] },
      { method: "GET", url: "/v1/platform/roles", allowed: [superuser] },
      { method: "GET", url: "/v1/platform/overview", allowed: [superuser, analyst] },
      { method: "GET", url: "/v1/platform/health", allowed: [superuser, operator, analyst] },
      { method: "GET", url: "/v1/platform/oidc-providers", allowed: [superuser, operator] },
      { method: "GET", url: "/v1/platform/agent-identities", allowed: [superuser, operator] },
      { method: "GET", url: "/v1/platform/otel-sources", allowed: [superuser, operator] },
      { method: "GET", url: "/v1/platform/erasure-requests", allowed: [superuser] },
    ];
    for (const c of cases) {
      for (const who of [superuser, operator, analyst, member]) {
        const r = await call(who, c.method, c.url);
        if (c.allowed.includes(who)) {
          expect(r.statusCode, `${c.url} ${who.email}: ${r.body}`).toBe(200);
        } else {
          expect(r.statusCode, `${c.url} ${who.email}`).toBe(403);
        }
      }
      expect((await call(null, c.method, c.url)).statusCode, c.url).toBe(401);
    }
    // writes: an operator may not grant roles or approve erasure; an analyst may not set up
    expect(
      (await call(operator, "POST", "/v1/platform/roles", { person_id: member.id, role: "analyst" }))
        .statusCode,
    ).toBe(403);
    expect((await call(analyst, "POST", "/v1/platform/orgs", { name: "No", slug: "no-an" })).statusCode).toBe(
      403,
    );
    expect(
      (await call(operator, "POST", `/v1/platform/erasure-requests/${newId()}/approve`)).statusCode,
    ).toBe(403);
    expect(
      (await call(operator, "POST", "/v1/platform/erasure", { person_id: member.id, mode: "erasure" }))
        .statusCode,
    ).toBe(403);
  });
});

describe("T47 orgs (ORG-001)", () => {
  it("test_T47_create_org: 201, schedules copied, no teams, slug conflict, proxy required, audited", async () => {
    const before = await auditCount();
    const o = await createOrg("acme");
    expect(await auditCount()).toBe(before + 1);
    const rows = await auditRows("org.create");
    expect(rows.at(-1)?.target).toBe(o.id);
    expect(rows.at(-1)?.actor_person_id).toBe(superuser.id);

    const def = await scratch.owner.query<{ name: string; interval_seconds: number }>(
      "SELECT name, interval_seconds FROM job_schedules WHERE org_id = $1 ORDER BY name",
      [scratch.config.default_org_id],
    );
    const mine = await scratch.owner.query<{ name: string; interval_seconds: number }>(
      "SELECT name, interval_seconds FROM job_schedules WHERE org_id = $1 ORDER BY name",
      [o.id],
    );
    expect(mine.rows).toEqual(def.rows);
    const teams = await scratch.owner.query("SELECT 1 FROM teams WHERE org_id = $1", [o.id]);
    expect(teams.rows).toHaveLength(0);

    const dup = await call(superuser, "POST", "/v1/platform/orgs", { name: "Again", slug: o.slug });
    expect(dup.statusCode).toBe(409);
    const bad = await call(superuser, "POST", "/v1/platform/orgs", { name: "Bad", slug: "Not A Slug" });
    expect(bad.statusCode).toBe(400);
    const shared = await call(
      superuser,
      "POST",
      "/v1/platform/orgs",
      { name: "Two", slug: slug("shared") },
      appShared,
    );
    expect(shared.statusCode).toBe(409);
    expect(shared.json<{ error: { code: string } }>().error.code).toBe("otel_proxy_required");

    const list = await call(operator, "GET", "/v1/platform/orgs");
    const items = list.json<{
      items: { id: string; slug: string; installations: unknown[]; entra_groups: unknown[] }[];
    }>().items;
    expect(items.some((i) => i.id === o.id)).toBe(true);
    expect(items.some((i) => i.id === scratch.config.default_org_id)).toBe(true);
  });

  it("rename, group columns and the OIDC provider of an org; a group row (priority) and its removal", async () => {
    const o = await createOrg("patch");
    const r = await call(operator, "PATCH", `/v1/platform/orgs/${o.id}`, {
      name: "Renamed",
      entra_admin_group_id: "g-admin",
      team_group_prefix: "team-",
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json<{ name: string; entra_admin_group_id: string }>()).toMatchObject({
      name: "Renamed",
      entra_admin_group_id: "g-admin",
    });
    const missing = await call(operator, "PATCH", `/v1/platform/orgs/${o.id}`, {
      oidc_provider_id: "no-such-provider",
    });
    expect(missing.statusCode).toBe(400);
    expect((await call(operator, "PATCH", `/v1/platform/orgs/${newId()}`, { name: "x" })).statusCode).toBe(
      404,
    );

    const put = await call(operator, "PUT", `/v1/platform/orgs/${o.id}/entra-groups/grp-1`, { priority: 5 });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toEqual({ group_id: "grp-1", priority: 5 });
    expect((await call(operator, "GET", `/v1/platform/orgs/${o.id}/entra-groups/grp-1`)).json()).toEqual({
      group_id: "grp-1",
      priority: 5,
    });
    expect((await call(operator, "DELETE", `/v1/platform/orgs/${o.id}/entra-groups/grp-1`)).statusCode).toBe(
      204,
    );
    expect((await call(operator, "GET", `/v1/platform/orgs/${o.id}/entra-groups/grp-1`)).statusCode).toBe(
      404,
    );
    expect((await call(operator, "DELETE", `/v1/platform/orgs/${o.id}/entra-groups/grp-1`)).statusCode).toBe(
      404,
    );
  });
});

describe("T47 settings with locks (ORG-011)", () => {
  it("test_T47_settings_lock: validation, deployment value wins while locked, unlocking restores the org row", async () => {
    const o = await createOrg("lock");
    await db.withOrg(scratch.stores, o.id, (tx) => settings.set(tx, o.id, "min_team_size", 9, superuser.id));

    const bad = await call(superuser, "PUT", "/v1/platform/settings/min_team_size", {
      value: 0,
      locked: false,
    });
    expect(bad.statusCode).toBe(400);
    const unknown = await call(superuser, "PUT", "/v1/platform/settings/nope", { value: 1, locked: false });
    expect(unknown.statusCode).toBe(404);

    const before = await auditCount();
    const ok = await call(operator, "PUT", "/v1/platform/settings/min_team_size", { value: 7, locked: true });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await auditCount()).toBe(before + 1);
    const resolved = await db.withOrg(scratch.stores, o.id, (tx) => settings.get(tx, o.id, "min_team_size"));
    expect(resolved).toMatchObject({ value: 7, source: "deployment", locked: true });

    const list = await call(operator, "GET", "/v1/platform/settings");
    const row = list
      .json<{
        items: { key: string; value: unknown; locked: boolean; source: string; overridden_by_orgs: number }[];
      }>()
      .items.find((i) => i.key === "min_team_size");
    expect(row).toMatchObject({ value: 7, locked: true, source: "deployment" });
    expect(row?.overridden_by_orgs).toBeGreaterThanOrEqual(1);

    // locking does not delete the org row; unlocking makes it effective again
    const rows = await scratch.owner.query(
      "SELECT 1 FROM settings WHERE org_id = $1 AND key = 'min_team_size'",
      [o.id],
    );
    expect(rows.rows).toHaveLength(1);
    await call(superuser, "PUT", "/v1/platform/settings/min_team_size", { value: 7, locked: false });
    const after = await db.withOrg(scratch.stores, o.id, (tx) => settings.get(tx, o.id, "min_team_size"));
    expect(after).toMatchObject({ value: 9, source: "org", locked: false });
    await scratch.owner.query("DELETE FROM deployment_settings WHERE key = 'min_team_size'");
  });
});

describe("T47 roles and the last superuser (ORG-009)", () => {
  it("test_T47_last_superuser: entra and env grants cannot be removed; the last superuser is kept", async () => {
    const lone = await scratch.owner.query<{ n: string }>(
      "SELECT count(*) AS n FROM platform_role_grants WHERE role = 'superuser'",
    );
    const supers = Number(lone.rows[0]?.n);
    expect(supers).toBeGreaterThanOrEqual(1);

    const grants = (await call(superuser, "GET", "/v1/platform/roles")).json<{
      items: { id: string; person_id: string; role: string; source: string; email: string }[];
    }>().items;
    const mine = grants.find((g) => g.person_id === superuser.id && g.role === "superuser");
    expect(mine?.email).toBe(superuser.email);

    // an env grant (as PLATFORM_SUPERUSER_EMAILS makes) and an entra grant cannot be removed through the API
    const envPerson = await signIn(scratch.stores, { email: uniqueEmail("env") });
    const envGrant = newId();
    await scratch.owner.query(
      "INSERT INTO platform_role_grants (id, person_id, role, org_ids, source) VALUES ($1, $2, 'superuser', NULL, 'env')",
      [envGrant, envPerson.id],
    );
    expect((await call(superuser, "DELETE", `/v1/platform/roles/${envGrant}`)).statusCode).toBe(409);
    const entraPerson = await signIn(scratch.stores, { email: uniqueEmail("entra") });
    const entraGrant = newId();
    await scratch.owner.query(
      "INSERT INTO platform_role_grants (id, person_id, role, org_ids, source) VALUES ($1, $2, 'analyst', NULL, 'entra')",
      [entraGrant, entraPerson.id],
    );
    expect((await call(superuser, "DELETE", `/v1/platform/roles/${entraGrant}`)).statusCode).toBe(409);

    // a manual grant goes while another superuser remains
    const extra = await signIn(scratch.stores, { email: uniqueEmail("extra") });
    const made = await call(superuser, "POST", "/v1/platform/roles", {
      person_id: extra.id,
      role: "superuser",
    });
    expect(made.statusCode, made.body).toBe(201);
    const extraId = made.json<{ id: string }>().id;
    const before = await auditCount();
    expect((await call(superuser, "DELETE", `/v1/platform/roles/${extraId}`)).statusCode).toBe(204);
    expect(await auditCount()).toBe(before + 1);
    expect((await call(superuser, "DELETE", `/v1/platform/roles/${extraId}`)).statusCode).toBe(404);

    // the only remaining superuser grant (of any source) is kept: remove every other one first, then try the last
    await scratch.owner.query("DELETE FROM platform_role_grants WHERE role = 'superuser' AND id <> $1", [
      mine?.id,
    ]);
    const last = await call(superuser, "DELETE", `/v1/platform/roles/${mine?.id ?? ""}`);
    expect(last.statusCode).toBe(409);
  });

  it("grants: an analyst may be limited to orgs; a superuser grant has no org list; unknown people are 404", async () => {
    const o = await createOrg("grant");
    const p = await signIn(scratch.stores, { email: uniqueEmail("g") });
    const r = await call(superuser, "POST", "/v1/platform/roles", {
      person_id: p.id,
      role: "analyst",
      org_ids: [o.id],
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ role: "analyst", source: "manual", org_ids: [o.id] });
    expect(
      (
        await call(superuser, "POST", "/v1/platform/roles", {
          person_id: p.id,
          role: "superuser",
          org_ids: [o.id],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await call(superuser, "POST", "/v1/platform/roles", { person_id: newId(), role: "analyst" }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await call(superuser, "POST", "/v1/platform/roles", {
          person_id: p.id,
          role: "analyst",
          org_ids: [newId()],
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe("T47 OIDC providers (IDN-042)", () => {
  it("test_T47_oidc_provider_secret: the secret is sealed, never returned, and an analyst is refused", async () => {
    const id = slug("idp");
    const created = await call(operator, "POST", "/v1/platform/oidc-providers", {
      id,
      name: "Example IdP",
      issuer_url: "https://idp.example.com",
      client_id: "client-1",
      client_secret: "s3cret-plain-value",
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.body).not.toContain("s3cret");
    const listed = await call(operator, "GET", "/v1/platform/oidc-providers");
    expect(listed.body).not.toContain("s3cret");
    const item = listed
      .json<{ items: { id: string; has_secret: boolean }[] }>()
      .items.find((i) => i.id === id);
    expect(item?.has_secret).toBe(true);
    const stored = await scratch.owner.query<{ client_secret_enc: Buffer }>(
      "SELECT client_secret_enc FROM oidc_providers WHERE id = $1",
      [id],
    );
    const enc = stored.rows[0]?.client_secret_enc;
    expect(enc).toBeInstanceOf(Buffer);
    expect(enc?.toString("utf8")).not.toContain("s3cret");

    expect((await call(analyst, "GET", "/v1/platform/oidc-providers")).statusCode).toBe(403);
    expect(
      (
        await call(operator, "POST", "/v1/platform/oidc-providers", {
          id,
          name: "d",
          issuer_url: "https://i.example",
          client_id: "c",
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await call(operator, "POST", "/v1/platform/oidc-providers", {
          id: "Bad Id",
          name: "d",
          issuer_url: "https://i.example",
          client_id: "c",
        })
      ).statusCode,
    ).toBe(400);

    const patched = await call(operator, "PATCH", `/v1/platform/oidc-providers/${id}`, {
      name: "Renamed IdP",
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<{ name: string; has_secret: boolean }>()).toMatchObject({
      name: "Renamed IdP",
      has_secret: true,
    });
    const cleared = await call(operator, "PATCH", `/v1/platform/oidc-providers/${id}`, {
      client_secret: null,
    });
    expect(cleared.json<{ has_secret: boolean }>().has_secret).toBe(false);

    // an org that uses the provider blocks its removal
    const o = await createOrg("idp-use");
    expect(
      (await call(operator, "PATCH", `/v1/platform/orgs/${o.id}`, { oidc_provider_id: id })).statusCode,
    ).toBe(200);
    expect((await call(operator, "DELETE", `/v1/platform/oidc-providers/${id}`)).statusCode).toBe(409);
    await call(operator, "PATCH", `/v1/platform/orgs/${o.id}`, { oidc_provider_id: null });
    expect((await call(operator, "DELETE", `/v1/platform/oidc-providers/${id}`)).statusCode).toBe(204);
    expect((await call(operator, "DELETE", `/v1/platform/oidc-providers/${id}`)).statusCode).toBe(404);
  });
});

describe("T47 OTel onboarding (ADM-009, OTL-014)", () => {
  const ALLOW = {
    resource: ["service.name"],
    metrics: ["session.id"],
    logs: ["event.name", "tool_name"],
    traces: ["session.id"],
    keep_log_body: false,
  };

  it("test_T47_otel_onboard: status onboarded, a queued replay, a snippet naming the service", async () => {
    await scratch.owner.query(
      "INSERT INTO otel_sources (service_name, status, first_seen_at) VALUES ('codex-cli', 'pending', now()) ON CONFLICT DO NOTHING",
    );
    const listed = (await call(operator, "GET", "/v1/platform/otel-sources")).json<{
      items: { service_name: string }[];
    }>();
    expect(listed.items.some((i) => i.service_name === "codex-cli")).toBe(true);

    const r = await call(operator, "POST", "/v1/platform/otel-sources/codex-cli/onboard", {
      allow_list: ALLOW,
      person_attribute: "user.email",
      cost_source: "otel",
    });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json<{
      status: string;
      service_name: string;
      collector_snippet: string;
      onboarded_at: string;
    }>();
    expect(body.status).toBe("onboarded");
    expect(body.service_name).toBe("codex-cli");
    expect(body.collector_snippet).toContain("codex-cli");
    expect(body.collector_snippet).toContain("keep_keys");
    const jobsRows = await scratch.owner.query<{ payload: { service_name: string }; org_id: string | null }>(
      "SELECT payload, org_id FROM jobs WHERE kind = 'otel_quarantine_replay' AND payload->>'service_name' = 'codex-cli'",
    );
    expect(jobsRows.rows).toHaveLength(1);
    expect(jobsRows.rows[0]?.org_id).toBeNull();
    expect((await auditRows("otel_source.onboard")).at(-1)?.target).toBe("codex-cli");

    // a second onboarding while the replay is queued or running: 409, no second job, no second audit row (the dedupe key would
    // drop the job, so the request must not pretend to have queued one)
    const before = (await auditRows("otel_source.onboard")).length;
    const again = await call(operator, "POST", "/v1/platform/otel-sources/codex-cli/onboard", {
      allow_list: ALLOW,
      person_attribute: "user.email",
      cost_source: "otel",
    });
    expect(again.statusCode).toBe(409);
    expect((await auditRows("otel_source.onboard")).length).toBe(before);
    const jobsAgain = await scratch.owner.query(
      "SELECT 1 FROM jobs WHERE kind = 'otel_quarantine_replay' AND payload->>'service_name' = 'codex-cli' AND status IN ('queued','running','parked')",
    );
    expect(jobsAgain.rows).toHaveLength(1);
    // once the replay has finished, onboarding again is allowed
    await scratch.owner.query(
      "UPDATE jobs SET status = 'done' WHERE kind = 'otel_quarantine_replay' AND payload->>'service_name' = 'codex-cli'",
    );
    const third = await call(operator, "POST", "/v1/platform/otel-sources/codex-cli/onboard", {
      allow_list: ALLOW,
      person_attribute: "user.email",
      cost_source: "otel",
    });
    expect(third.statusCode, third.body).toBe(200);
  });

  it("refuses content, reserved and malformed keys, and a no-platform org admin gets 403", async () => {
    for (const bad of [
      { ...ALLOW, logs: ["prompt"] },
      { ...ALLOW, logs: ["tool_output"] },
      { ...ALLOW, metrics: ["gen_ai.Response.text"] },
      { ...ALLOW, keep_log_body: true },
      { ...ALLOW, logs: ["gitai.evil"] },
      { ...ALLOW, logs: ['a"]) or true'] },
    ]) {
      const r = await call(operator, "POST", "/v1/platform/otel-sources/codex-cli/onboard", {
        allow_list: bad,
        person_attribute: "user.email",
        cost_source: "otel",
      });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    const badName = await call(operator, "POST", "/v1/platform/otel-sources/bad%22name/onboard", {
      allow_list: ALLOW,
      person_attribute: "user.email",
      cost_source: "otel",
    });
    expect(badName.statusCode).toBe(400);
    const unknown = await call(operator, "POST", "/v1/platform/otel-sources/never-seen/onboard", {
      allow_list: ALLOW,
      person_attribute: "user.email",
      cost_source: "otel",
    });
    expect(unknown.statusCode).toBe(404);
    const o = await createOrg("otel-admin");
    const admin = await signIn(scratch.stores, {
      email: uniqueEmail("oa"),
      orgs: [{ slug: o.slug, role: "admin" }],
    });
    expect(
      (
        await call(admin, "POST", "/v1/platform/otel-sources/codex-cli/onboard", {
          allow_list: ALLOW,
          person_attribute: "user.email",
          cost_source: "otel",
        })
      ).statusCode,
    ).toBe(403);
  });

  it("the shipped Claude Code allow-list passes the check", async () => {
    const shipped: unknown = JSON.parse(
      await readFile(
        resolve(import.meta.dirname, "../../../../deploy/otel-collector/allowlist.json"),
        "utf8",
      ),
    );
    await scratch.owner.query(
      "INSERT INTO otel_sources (service_name, status, first_seen_at) VALUES ('claude-like', 'pending', now()) ON CONFLICT DO NOTHING",
    );
    const r = await call(operator, "POST", "/v1/platform/otel-sources/claude-like/onboard", {
      allow_list: shipped,
      person_attribute: "user.email",
      cost_source: "otel",
    });
    expect(r.statusCode, r.body).toBe(200);
  });
});

describe("T47 agent identities", () => {
  it("deployment-wide rows: create, duplicate, delete, audited", async () => {
    const before = await auditCount();
    const r = await call(operator, "POST", "/v1/platform/agent-identities", {
      match_kind: "login",
      pattern: "T47-Bot[bot]",
      agent: "t47bot",
    });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json<{ id: string; scope: string }>();
    expect(id.scope).toBe("deployment");
    expect(
      (
        await call(operator, "POST", "/v1/platform/agent-identities", {
          match_kind: "login",
          pattern: "t47-bot[bot]",
          agent: "t47bot",
        })
      ).statusCode,
    ).toBe(409);
    const row = await scratch.owner.query<{ org_id: string | null }>(
      "SELECT org_id FROM agent_identities WHERE id = $1",
      [id.id],
    );
    expect(row.rows[0]?.org_id).toBeNull();
    expect((await call(operator, "DELETE", `/v1/platform/agent-identities/${id.id}`)).statusCode).toBe(204);
    expect((await call(operator, "DELETE", `/v1/platform/agent-identities/${id.id}`)).statusCode).toBe(404);
    expect(await auditCount()).toBe(before + 2);
  });
});

describe("T47 installations", () => {
  it("PUT queues org_remap once, the same org is a no-op, an unknown org is 404", async () => {
    const a = await createOrg("inst-a");
    const b = await createOrg("inst-b");
    const inst = await installation(a.id);
    const listed = (await call(operator, "GET", "/v1/platform/installations")).json<{
      items: { id: string; org_id: string; org_slug: string }[];
    }>();
    expect(listed.items.find((i) => i.id === inst)).toMatchObject({ org_id: a.id, org_slug: a.slug });

    const same = await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: a.id });
    expect(same.statusCode).toBe(200);
    expect((await scratch.owner.query("SELECT 1 FROM jobs WHERE kind = 'org_remap'")).rows.length).toBe(0);

    const r = await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: b.id });
    expect(r.statusCode, r.body).toBe(202);
    await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: b.id });
    const queued = await scratch.owner.query<{
      payload: { installation_id: string; to_org: string };
      org_id: string | null;
    }>("SELECT payload, org_id FROM jobs WHERE kind = 'org_remap' AND status = 'queued'");
    expect(queued.rows).toHaveLength(1);
    expect(queued.rows[0]?.payload).toEqual({ installation_id: inst, to_org: b.id });
    expect(queued.rows[0]?.org_id).toBeNull();
    expect((await auditRows("installation.remap")).length).toBeGreaterThanOrEqual(1);
    expect(
      (await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: newId() })).statusCode,
    ).toBe(404);
    expect(
      (await call(operator, "PUT", `/v1/platform/installations/${newId()}`, { org_id: a.id })).statusCode,
    ).toBe(404);
  });
});

describe("T47 home org", () => {
  it("sets a manual home org, clears the override, requires a membership", async () => {
    const a = await createOrg("home-a");
    const b = await createOrg("home-b");
    const p = await signIn(scratch.stores, {
      email: uniqueEmail("h"),
      orgs: [
        { slug: a.slug, role: "member" },
        { slug: b.slug, role: "member" },
      ],
      home: a.slug,
    });
    const r = await call(operator, "PUT", `/v1/platform/people/${p.id}/home-org`, { org_id: b.id });
    expect(r.statusCode, r.body).toBe(200);
    const m = await scratch.owner.query<{ org_id: string; is_home: boolean; home_source: string }>(
      "SELECT org_id, is_home, home_source FROM org_memberships WHERE person_id = $1 ORDER BY org_id",
      [p.id],
    );
    expect(m.rows.filter((x) => x.is_home)).toEqual([{ org_id: b.id, is_home: true, home_source: "manual" }]);
    const cleared = await call(operator, "PUT", `/v1/platform/people/${p.id}/home-org`, { org_id: null });
    expect(cleared.statusCode).toBe(200);
    const after = await scratch.owner.query<{ home_source: string }>(
      "SELECT home_source FROM org_memberships WHERE person_id = $1",
      [p.id],
    );
    expect(after.rows.every((x) => x.home_source !== "manual")).toBe(true);
    const c = await createOrg("home-c");
    expect(
      (await call(operator, "PUT", `/v1/platform/people/${p.id}/home-org`, { org_id: c.id })).statusCode,
    ).toBe(400);
    expect(
      (await call(operator, "PUT", `/v1/platform/people/${newId()}/home-org`, { org_id: b.id })).statusCode,
    ).toBe(404);
  });
});

describe("T47 overview and health (ORG-012)", () => {
  it("test_T47_overview_scope: superuser sees all orgs, a scoped analyst only its own, none is 403", async () => {
    const a = await createOrg("ov-a");
    const b = await createOrg("ov-b");
    const scoped = await signIn(scratch.stores, { email: uniqueEmail("scoped") });
    expect(
      (
        await call(superuser, "POST", "/v1/platform/roles", {
          person_id: scoped.id,
          role: "analyst",
          org_ids: [a.id],
        })
      ).statusCode,
    ).toBe(201);

    const all = (await call(superuser, "GET", "/v1/platform/overview")).json<{
      orgs: { org_id: string; slug: string; members: number; repos: number }[];
    }>();
    const ids = all.orgs.map((o) => o.org_id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
    const mine = (await call(scoped, "GET", "/v1/platform/overview")).json<{ orgs: { org_id: string }[] }>();
    expect(mine.orgs.map((o) => o.org_id)).toEqual([a.id]);
    expect((await call(superuser, "GET", "/v1/platform/overview", undefined, appNoData)).statusCode).toBe(
      403,
    );
    expect((await call(analyst, "GET", "/v1/platform/overview", undefined, appNoData)).statusCode).toBe(403);
    // setup stays with PLATFORM_DATA_ACCESS=none
    expect((await call(operator, "GET", "/v1/platform/orgs", undefined, appNoData)).statusCode).toBe(200);
    const first = all.orgs[0];
    expect(first).toBeDefined();
    expect(typeof first?.members).toBe("number");
    expect(typeof first?.repos).toBe("number");
  });

  it("a cached overview is filtered to the caller's scope", async () => {
    const a = await createOrg("cache-a");
    const b = await createOrg("cache-b");
    const scoped = await signIn(scratch.stores, { email: uniqueEmail("cs") });
    await call(superuser, "POST", "/v1/platform/roles", {
      person_id: scoped.id,
      role: "analyst",
      org_ids: [a.id],
    });
    const entry = (org_id: string, slugText: string): Record<string, unknown> => ({
      org_id,
      slug: slugText,
      name: slugText,
      m01_pct_ai: 0.5,
      m03_coverage: 0.9,
      m31_seat_cost_usd: 10,
      members: 3,
      repos: 2,
      last_ingest_at: null,
    });
    const doc = {
      computed_at: scratch.stores.clock.now().toISOString(),
      orgs: [entry(a.id, a.slug), entry(b.id, b.slug)],
    };
    await scratch.stores
      .blobContainer("cache")
      .put("platform/overview.json", Buffer.from(JSON.stringify(doc)), { content_type: "application/json" });
    const r = (await call(scoped, "GET", "/v1/platform/overview")).json<{
      orgs: { org_id: string; m01_pct_ai: number }[];
    }>();
    expect(r.orgs).toEqual([expect.objectContaining({ org_id: a.id, m01_pct_ai: 0.5 })]);
    const full = (await call(superuser, "GET", "/v1/platform/overview")).json<{
      orgs: { org_id: string }[];
    }>();
    expect(full.orgs.map((o) => o.org_id)).toEqual(expect.arrayContaining([a.id, b.id]));
    await scratch.stores.blobContainer("cache").delete("platform/overview.json");
  });

  it("health lists every org with counts for any platform role", async () => {
    const o = await createOrg("health");
    const h = (await call(analyst, "GET", "/v1/platform/health")).json<{
      orgs: {
        org_id: string;
        members: number;
        installations: number;
        repos: number;
        queue_depth: number;
        failed_jobs: number;
      }[];
      deployment: { queue_depth: number; failed_jobs: number };
    }>();
    const row = h.orgs.find((x) => x.org_id === o.id);
    expect(row).toMatchObject({ members: 0, installations: 0, repos: 0, queue_depth: 0, failed_jobs: 0 });
    expect(typeof h.deployment.queue_depth).toBe("number");
  });
});

describe("T47 erasure approval", () => {
  async function request(
    scope: "org" | "all",
    status: string,
  ): Promise<{ id: string; person: Person; org: Uuid }> {
    const o = await createOrg("erase");
    const person = await signIn(scratch.stores, {
      email: uniqueEmail("er"),
      orgs: [{ slug: o.slug, role: "member" }],
      home: o.slug,
    });
    const id = newId();
    await scratch.owner.query(
      "INSERT INTO erasure_requests (id, org_id, person_id, mode, scope, status, trigger, requested_by) VALUES ($1, $2, $3, 'erasure', $4, $5, 'admin', NULL)",
      [id, o.id, person.id, scope, status],
    );
    return { id, person, org: o.id };
  }

  it("approve queues person_erasure in the request's org; a second approve is 409; list filters by status", async () => {
    const r = await request("all", "awaiting_platform");
    const listed = (
      await call(superuser, "GET", "/v1/platform/erasure-requests?status=awaiting_platform")
    ).json<{ items: { id: string; status: string }[] }>();
    expect(listed.items.some((i) => i.id === r.id)).toBe(true);
    expect(listed.items.every((i) => i.status === "awaiting_platform")).toBe(true);
    const ok = await call(superuser, "POST", `/v1/platform/erasure-requests/${r.id}/approve`);
    expect(ok.statusCode, ok.body).toBe(200);
    const row = await scratch.owner.query<{ status: string }>(
      "SELECT status FROM erasure_requests WHERE id = $1",
      [r.id],
    );
    expect(row.rows[0]?.status).toBe("queued");
    const queued = await scratch.owner.query<{ org_id: string }>(
      "SELECT org_id FROM jobs WHERE kind = 'person_erasure' AND payload->>'erasure_request_id' = $1",
      [r.id],
    );
    expect(queued.rows).toEqual([{ org_id: r.org }]);
    expect((await call(superuser, "POST", `/v1/platform/erasure-requests/${r.id}/approve`)).statusCode).toBe(
      409,
    );
    expect((await auditRows("erasure.approve")).at(-1)?.target).toBe(r.id);
    expect(
      (await call(superuser, "POST", `/v1/platform/erasure-requests/${newId()}/approve`)).statusCode,
    ).toBe(404);
  });

  it("reject marks the request failed with the reason and runs nothing; the person is untouched", async () => {
    const r = await request("all", "awaiting_platform");
    const ok = await call(superuser, "POST", `/v1/platform/erasure-requests/${r.id}/reject`, {
      reason: "not authorised",
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const row = await scratch.owner.query<{ status: string; report: { rejected: boolean; reason: string } }>(
      "SELECT status, report FROM erasure_requests WHERE id = $1",
      [r.id],
    );
    expect(row.rows[0]?.status).toBe("failed");
    expect(row.rows[0]?.report).toMatchObject({ rejected: true, reason: "not authorised" });
    expect(
      (
        await scratch.owner.query(
          "SELECT 1 FROM jobs WHERE kind = 'person_erasure' AND payload->>'erasure_request_id' = $1",
          [r.id],
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (await call(superuser, "POST", `/v1/platform/erasure-requests/${r.id}/reject`, {})).statusCode,
    ).toBe(409);
  });

  it("a superuser starts a deployment-wide erasure directly; the person must exist", async () => {
    const o = await createOrg("direct");
    const p = await signIn(scratch.stores, {
      email: uniqueEmail("d"),
      orgs: [{ slug: o.slug, role: "member" }],
      home: o.slug,
    });
    const r = await call(superuser, "POST", "/v1/platform/erasure", { person_id: p.id, mode: "erasure" });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json<{ id: string; status: string }>();
    expect(id.status).toBe("queued");
    const row = await scratch.owner.query<{ scope: string; org_id: string; requested_by: string }>(
      "SELECT scope, org_id, requested_by FROM erasure_requests WHERE id = $1",
      [id.id],
    );
    expect(row.rows[0]).toEqual({ scope: "all", org_id: o.id, requested_by: superuser.id });
    expect(
      (await call(superuser, "POST", "/v1/platform/erasure", { person_id: newId(), mode: "erasure" }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call(superuser, "POST", "/v1/platform/erasure", { person_id: p.id, mode: "nope" })).statusCode,
    ).toBe(400);
  });
});

describe("T47 platform_writes_audited", () => {
  it("every write route writes exactly one audit_log row with org_id NULL", async () => {
    const o = await createOrg("audited");
    const o2 = await createOrg("audited2");
    const inst = await installation(o.id);
    const person = await signIn(scratch.stores, {
      email: uniqueEmail("aud"),
      orgs: [
        { slug: o.slug, role: "member" },
        { slug: o2.slug, role: "member" },
      ],
      home: o.slug,
    });
    const erased = await signIn(scratch.stores, {
      email: uniqueEmail("aud-e"),
      orgs: [{ slug: o.slug, role: "member" }],
      home: o.slug,
    });
    const providerId = slug("aud-idp");
    const writes: { label: string; run: () => Promise<Res> }[] = [
      {
        label: "PATCH org",
        run: () => call(superuser, "PATCH", `/v1/platform/orgs/${o.id}`, { name: "Audited" }),
      },
      {
        label: "PUT group",
        run: () => call(superuser, "PUT", `/v1/platform/orgs/${o.id}/entra-groups/g1`, { priority: 1 }),
      },
      {
        label: "DELETE group",
        run: () => call(superuser, "DELETE", `/v1/platform/orgs/${o.id}/entra-groups/g1`),
      },
      {
        label: "PUT installation",
        run: () => call(superuser, "PUT", `/v1/platform/installations/${inst}`, { org_id: o2.id }),
      },
      {
        label: "PUT setting",
        run: () =>
          call(superuser, "PUT", "/v1/platform/settings/untracked_grace_hours", { value: 30, locked: false }),
      },
      {
        label: "POST role",
        run: () => call(superuser, "POST", "/v1/platform/roles", { person_id: person.id, role: "operator" }),
      },
      {
        label: "PUT home org",
        run: () => call(superuser, "PUT", `/v1/platform/people/${person.id}/home-org`, { org_id: o2.id }),
      },
      {
        label: "POST provider",
        run: () =>
          call(superuser, "POST", "/v1/platform/oidc-providers", {
            id: providerId,
            name: "A",
            issuer_url: "https://a.example",
            client_id: "c",
          }),
      },
      {
        label: "PATCH provider",
        run: () => call(superuser, "PATCH", `/v1/platform/oidc-providers/${providerId}`, { name: "B" }),
      },
      {
        label: "DELETE provider",
        run: () => call(superuser, "DELETE", `/v1/platform/oidc-providers/${providerId}`),
      },
      {
        label: "POST agent",
        run: () =>
          call(superuser, "POST", "/v1/platform/agent-identities", {
            match_kind: "login",
            pattern: "aud[bot]",
            agent: "aud",
          }),
      },
      {
        label: "POST erasure",
        run: () => call(superuser, "POST", "/v1/platform/erasure", { person_id: erased.id, mode: "leaver" }),
      },
    ];
    for (const w of writes) {
      const before = await auditCount();
      const r = await w.run();
      expect(r.statusCode, `${w.label}: ${r.body}`).toBeLessThan(300);
      expect(await auditCount(), w.label).toBe(before + 1);
    }
    // a role delete and an agent delete
    const grant = (await call(superuser, "GET", "/v1/platform/roles"))
      .json<{ items: { id: string; person_id: string; role: string }[] }>()
      .items.find((g) => g.person_id === person.id);
    for (const w of [() => call(superuser, "DELETE", `/v1/platform/roles/${grant?.id ?? ""}`)]) {
      const before = await auditCount();
      expect((await w()).statusCode).toBe(204);
      expect(await auditCount()).toBe(before + 1);
    }
    // a refused write leaves no row
    const before = await auditCount();
    await call(superuser, "PUT", "/v1/platform/settings/min_team_size", { value: -1, locked: false });
    await call(superuser, "POST", "/v1/platform/orgs", { name: "Dup", slug: o.slug });
    expect(await auditCount()).toBe(before);
  });
});

describe("T47 review round 1", () => {
  it("M2: PUT installation twice with the same target is 202 with one audit row; another target is 409", async () => {
    const a = await createOrg("m2-a");
    const b = await createOrg("m2-b");
    const c = await createOrg("m2-c");
    const inst = await installation(a.id);
    const first = await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: b.id });
    expect(first.statusCode).toBe(202);
    const rows = async (): Promise<number> =>
      (await auditRows("installation.remap")).filter((r) => r.target === inst).length;
    expect(await rows()).toBe(1);
    const repeat = await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: b.id });
    expect(repeat.statusCode).toBe(202);
    expect(repeat.json<{ to_org: string; status: string }>()).toMatchObject({
      to_org: b.id,
      status: "queued",
    });
    expect(await rows()).toBe(1);
    const other = await call(operator, "PUT", `/v1/platform/installations/${inst}`, { org_id: c.id });
    expect(other.statusCode).toBe(409);
    expect(await rows()).toBe(1);
    const queued = await scratch.owner.query(
      "SELECT 1 FROM jobs WHERE kind = 'org_remap' AND payload->>'installation_id' = $1",
      [inst],
    );
    expect(queued.rows).toHaveLength(1);
  });

  it("m1: two concurrent removals of the last two superuser grants leave exactly one", async () => {
    const x = await signIn(scratch.stores, { email: uniqueEmail("race-x"), platform_role: "superuser" });
    const y = await signIn(scratch.stores, { email: uniqueEmail("race-y"), platform_role: "superuser" });
    const grants = await scratch.owner.query<{ id: string; person_id: string }>(
      "SELECT id, person_id FROM platform_role_grants WHERE role = 'superuser' AND person_id IN ($1, $2)",
      [x.id, y.id],
    );
    const gx = grants.rows.find((g) => g.person_id === x.id)?.id ?? "";
    const gy = grants.rows.find((g) => g.person_id === y.id)?.id ?? "";
    const keep = await scratch.owner.query<{ person_id: string }>(
      "SELECT person_id FROM platform_role_grants WHERE role = 'superuser' AND id NOT IN ($1, $2)",
      [gx, gy],
    );
    await scratch.owner.query(
      "DELETE FROM platform_role_grants WHERE role = 'superuser' AND id NOT IN ($1, $2)",
      [gx, gy],
    );
    try {
      const [rx, ry] = await Promise.all([
        call(x, "DELETE", `/v1/platform/roles/${gy}`),
        call(y, "DELETE", `/v1/platform/roles/${gx}`),
      ]);
      expect([rx.statusCode, ry.statusCode].filter((c) => c === 204)).toHaveLength(1);
      const left = await scratch.owner.query("SELECT 1 FROM platform_role_grants WHERE role = 'superuser'");
      expect(left.rows).toHaveLength(1);
    } finally {
      // the other tests of this file sign in as `superuser`
      for (const k of keep.rows) {
        await scratch.owner.query(
          "INSERT INTO platform_role_grants (id, person_id, role, org_ids, source) VALUES ($1, $2, 'superuser', NULL, 'manual')",
          [newId(), k.person_id],
        );
      }
    }
  });

  it("m2: health lists only the orgs of an analyst limited to orgs", async () => {
    const a = await createOrg("h-a");
    const b = await createOrg("h-b");
    const scoped = await signIn(scratch.stores, { email: uniqueEmail("hs") });
    await call(superuser, "POST", "/v1/platform/roles", {
      person_id: scoped.id,
      role: "analyst",
      org_ids: [a.id],
    });
    const mine = (await call(scoped, "GET", "/v1/platform/health")).json<{ orgs: { org_id: string }[] }>();
    expect(mine.orgs.map((o) => o.org_id)).toEqual([a.id]);
    const all = (await call(operator, "GET", "/v1/platform/health")).json<{ orgs: { org_id: string }[] }>();
    expect(all.orgs.map((o) => o.org_id)).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("m3: changing the issuer or client id drops the sealed secret unless a new one comes with it; entra-default refuses both", async () => {
    const id = slug("m3");
    const make = async (): Promise<void> => {
      await scratch.owner.query("DELETE FROM oidc_providers WHERE id = $1", [id]);
      const r = await call(operator, "POST", "/v1/platform/oidc-providers", {
        id,
        name: "M3",
        issuer_url: "https://idp.example.com",
        client_id: "c1",
        client_secret: "secret-one",
      });
      expect(r.statusCode, r.body).toBe(201);
    };
    await make();
    const issuer = await call(operator, "PATCH", `/v1/platform/oidc-providers/${id}`, {
      issuer_url: "https://evil.example.com",
    });
    expect(issuer.statusCode).toBe(200);
    expect(issuer.json<{ has_secret: boolean }>().has_secret).toBe(false);
    await make();
    const client = await call(operator, "PATCH", `/v1/platform/oidc-providers/${id}`, { client_id: "c2" });
    expect(client.json<{ has_secret: boolean }>().has_secret).toBe(false);
    await make();
    const both = await call(operator, "PATCH", `/v1/platform/oidc-providers/${id}`, {
      issuer_url: "https://new.example.com",
      client_secret: "secret-two",
    });
    expect(both.json<{ has_secret: boolean }>().has_secret).toBe(true);
    const same = await call(operator, "PATCH", `/v1/platform/oidc-providers/${id}`, {
      issuer_url: "https://new.example.com",
    });
    expect(same.json<{ has_secret: boolean }>().has_secret).toBe(true); // unchanged issuer keeps the secret
    await scratch.owner.query("DELETE FROM oidc_providers WHERE id = $1", [id]);

    await scratch.owner.query(
      "INSERT INTO oidc_providers (id, name, issuer_url, client_id) VALUES ('entra-default', 'Entra', 'https://login.example/t', 'cid') ON CONFLICT DO NOTHING",
    );
    expect(
      (
        await call(operator, "PATCH", "/v1/platform/oidc-providers/entra-default", {
          issuer_url: "https://x.example.com",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await call(operator, "PATCH", "/v1/platform/oidc-providers/entra-default", { client_id: "other" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await call(operator, "PATCH", "/v1/platform/oidc-providers/entra-default", { name: "Entra ID" }))
        .statusCode,
    ).toBe(200);
    await scratch.owner.query("DELETE FROM oidc_providers WHERE id = 'entra-default'");
  });

  it("m7: no-op writes write no audit row", async () => {
    const o = await createOrg("noop");
    const before = await auditCount();
    expect((await call(superuser, "PATCH", `/v1/platform/orgs/${o.id}`, {})).statusCode).toBe(200);
    expect(
      (await call(superuser, "PATCH", `/v1/platform/orgs/${o.id}`, { name: `Org ${o.slug}` })).statusCode,
    ).toBe(200);
    expect(
      (await call(superuser, "PUT", `/v1/platform/orgs/${o.id}/entra-groups/g-noop`, { priority: 3 }))
        .statusCode,
    ).toBe(200);
    const afterFirst = await auditCount();
    expect(afterFirst).toBe(before + 1); // only the first group mapping changed anything
    expect(
      (await call(superuser, "PUT", `/v1/platform/orgs/${o.id}/entra-groups/g-noop`, { priority: 3 }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await call(superuser, "PUT", "/v1/platform/settings/join_request_retry_days", {
          value: 31,
          locked: false,
        })
      ).statusCode,
    ).toBe(200);
    const afterSetting = await auditCount();
    expect(afterSetting).toBe(afterFirst + 1);
    expect(
      (
        await call(superuser, "PUT", "/v1/platform/settings/join_request_retry_days", {
          value: 31,
          locked: false,
        })
      ).statusCode,
    ).toBe(200);
    const id = slug("noop-idp");
    await call(superuser, "POST", "/v1/platform/oidc-providers", {
      id,
      name: "N",
      issuer_url: "https://n.example.com",
      client_id: "c",
    });
    const afterProvider = await auditCount();
    expect((await call(superuser, "PATCH", `/v1/platform/oidc-providers/${id}`, {})).statusCode).toBe(200);
    expect(
      (await call(superuser, "PATCH", `/v1/platform/oidc-providers/${id}`, { name: "N" })).statusCode,
    ).toBe(200);
    expect(await auditCount()).toBe(afterProvider);
    await scratch.owner.query("DELETE FROM deployment_settings WHERE key = 'join_request_retry_days'");
  });

  it("m10: a platform write without X-Requested-With is 403 and writes nothing", async () => {
    const before = await auditCount();
    const r = await app.inject({
      method: "POST",
      url: "/v1/platform/orgs",
      headers: { cookie: `gitai_session=${superuser.cookie}` },
      payload: { name: "No csrf", slug: slug("nocsrf") },
    });
    expect(r.statusCode).toBe(403);
    expect(await auditCount()).toBe(before);
  });
});
