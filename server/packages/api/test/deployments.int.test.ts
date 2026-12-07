// T38 integration tests: `POST /v1/deployments` (provider `api`). Implements PRD-002 (only the configured provider
// marks), PRD-007 (the endpoint, its auth and repo resolution), PRD-008 (idempotent repeats). Real stores and the real
// route, keys made through the real `createKey`.
import { randomBytes } from "node:crypto";
import { createKey, newId, type Principal, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { routes } from "../src/routes/deployments.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { signIn, uniqueEmail } from "./t12_helpers.js";

const SHA = "a".repeat(40);

let scratch: Scratch;
let app: FastifyInstance;

interface Tenant {
  org: Uuid;
  slug: string;
  repo: Uuid;
  full_name: string;
  key: string;
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

async function adminOf(slug: string, org: Uuid): Promise<Principal> {
  const admin = await signIn(scratch.stores, {
    email: uniqueEmail("admin"),
    orgs: [{ slug, role: "admin" }],
  });
  return {
    kind: "user",
    person_id: admin.id,
    org: { org_id: org, via: { kind: "membership", role: "admin" } },
    platform: [],
  };
}

async function orgKey(t: { org: Uuid; slug: string }, scopes: string[]): Promise<string> {
  const made = await createKey(
    scratch.stores,
    t.org,
    { name: "cd", principal_type: "service", scopes },
    await adminOf(t.slug, t.org),
    scratch.stores.clock.now(),
  );
  return made.key;
}

async function tenant(label: string): Promise<Tenant> {
  const slug = `${label}-${randomBytes(3).toString("hex")}`;
  const org = await scratch.insertOrg(slug);
  const repo = newId();
  const full_name = `${slug}/alpha`;
  await rows(
    `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key)
     VALUES ($1, $2, 'github', $3, $4, $5, $5)`,
    [repo, org, repo, full_name, `https://github.com/${full_name}`],
  );
  return { org, slug, repo, full_name, key: await orgKey({ org, slug }, ["deployments:write"]) };
}

async function configure(t: Tenant, provider: string, params: object = {}): Promise<void> {
  await rows(
    "INSERT INTO repo_production_config (id, org_id, repo_id, provider, params) VALUES ($1, $2, $3, $4, $5)",
    [newId(), t.org, t.repo, provider, JSON.stringify(params)],
  );
}

function post(payload: object, key: string | null): Promise<Res> {
  return app.inject({
    method: "POST",
    url: "/v1/deployments",
    headers: key === null ? {} : { "x-api-key": key },
    payload,
  });
}

function json(res: Res): Record<string, unknown> {
  return res.json<Record<string, unknown>>();
}

async function deployments(org: Uuid): Promise<Record<string, unknown>[]> {
  return rows("SELECT * FROM deployments WHERE org_id = $1 ORDER BY created_at", [org]);
}

async function markJobs(org: Uuid): Promise<{ dedupe_key: string }[]> {
  return rows("SELECT dedupe_key FROM jobs WHERE org_id = $1 AND kind = 'production_mark'", [org]);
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

describe("POST /v1/deployments", () => {
  // PRD-007
  it("post_deployment_created", async () => {
    const t = await tenant("created");
    await configure(t, "api");
    const res = await post({ repo: t.full_name, sha: SHA, at: "2026-11-02T10:00:00Z" }, t.key);
    expect(res.statusCode).toBe(201);
    const b = json(res);
    expect(b).toMatchObject({ status: "accepted", marking: true });
    const found = await deployments(t.org);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: b.deployment_id,
      provider: "api",
      repo_id: t.repo,
      sha: SHA,
      environment: "production",
      is_production: true,
    });
    expect(new Date(String(found[0]?.succeeded_at)).toISOString()).toBe("2026-11-02T10:00:00.000Z");
    expect((await markJobs(t.org)).map((j) => j.dedupe_key)).toEqual([`prod:${String(b.deployment_id)}`]);
  });

  // PRD-008
  it("post_deployment_idempotent", async () => {
    const t = await tenant("idem");
    await configure(t, "api");
    const call = { repo: t.full_name, sha: SHA, at: "2026-11-02T10:00:00Z", environment: "Production" };
    const first = await post(call, t.key);
    const second = await post(call, t.key);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(json(second).deployment_id).toBe(json(first).deployment_id);
    expect(json(second).marking).toBe(true);
    expect(await deployments(t.org)).toHaveLength(1);
    expect(await markJobs(t.org)).toHaveLength(1);
    // a caller-supplied id is the key, whatever else changes
    const a = await post({ ...call, id: "run-7", sha: "b".repeat(40) }, t.key);
    const b = await post({ ...call, id: "run-7", sha: "c".repeat(40) }, t.key);
    expect([a.statusCode, b.statusCode]).toEqual([201, 200]);
    expect(json(b).deployment_id).toBe(json(a).deployment_id);
    expect(await deployments(t.org)).toHaveLength(2);
  });

  // PRD-002
  it("post_deployment_other_provider_recorded", async () => {
    const t = await tenant("other");
    await configure(t, "release_tag", { tag_pattern: "v*" });
    const res = await post({ repo: t.full_name, sha: SHA }, t.key);
    expect(res.statusCode).toBe(201);
    expect(json(res).marking).toBe(false);
    expect(await deployments(t.org)).toHaveLength(1);
    expect(await markJobs(t.org)).toEqual([]);
  });

  // PRD-002, PRD-003
  it("post_deployment_staging_recorded_not_marking", async () => {
    const t = await tenant("staging");
    await configure(t, "api");
    const res = await post({ repo: t.full_name, sha: SHA, environment: "staging" }, t.key);
    expect(res.statusCode).toBe(201);
    expect(json(res).marking).toBe(false);
    expect((await deployments(t.org))[0]).toMatchObject({ environment: "staging", is_production: false });
    expect(await markJobs(t.org)).toEqual([]);
  });

  // PRD-007
  it("post_deployment_auth", async () => {
    const t = await tenant("auth");
    await configure(t, "api");
    const payload = { repo: t.full_name, sha: SHA };
    const none = await post(payload, null);
    expect(none.statusCode).toBe(401);
    expect(json(none)).toMatchObject({ error: { code: "unauthenticated" } });
    const noScope = await post(payload, await orgKey(t, ["notes:read"]));
    expect(noScope.statusCode).toBe(403);
    // a personal key (analyze:read) and a user token are never accepted
    const person = await signIn(scratch.stores, {
      email: uniqueEmail("dev"),
      orgs: [{ slug: t.slug, role: "member" }],
    });
    const creator: Principal = {
      kind: "user",
      person_id: person.id,
      org: { org_id: t.org, via: { kind: "membership", role: "member" } },
      platform: [],
    };
    const personal = await createKey(
      scratch.stores,
      t.org,
      { name: "me", principal_type: "personal" },
      creator,
      scratch.stores.clock.now(),
    );
    const viaPersonal = await post(payload, personal.key);
    expect(viaPersonal.statusCode).toBe(403);
    const viaSession = await app.inject({
      method: "POST",
      url: "/v1/deployments",
      headers: { cookie: person.cookie, "x-requested-with": "gitai-web" },
      payload,
    });
    expect([401, 403]).toContain(viaSession.statusCode);
    expect(await deployments(t.org)).toEqual([]);
  });

  // PRD-007
  it("post_deployment_alias_repo", async () => {
    const t = await tenant("alias");
    await configure(t, "api");
    const fork = `https://github.com/someone-${t.slug}/alpha-fork`;
    await rows(
      "INSERT INTO repo_aliases (org_id, url_key, repo_id, source) VALUES ($1, lower($2), $3, 'fork')",
      [t.org, fork, t.repo],
    );
    const res = await post({ repo: `${fork}.git`, sha: SHA }, t.key);
    expect(res.statusCode).toBe(201);
    expect((await deployments(t.org))[0]).toMatchObject({ repo_id: t.repo });
    // the repo as a URL, in any case, resolves too
    const byUrl = await post({ repo: `https://github.com/${t.full_name.toUpperCase()}`, sha: SHA }, t.key);
    expect(byUrl.statusCode).toBe(201);
  });

  // PRD-007
  it("post_deployment_bad_input", async () => {
    const t = await tenant("bad");
    await configure(t, "api");
    const unknown = await post({ repo: "nobody/nothing", sha: SHA }, t.key);
    expect(unknown.statusCode).toBe(404);
    expect(json(unknown)).toMatchObject({ error: { code: "not_found" } });
    for (const payload of [
      { repo: t.full_name, sha: "a".repeat(39) },
      { repo: t.full_name, sha: "z".repeat(40) },
      { repo: t.full_name, sha: SHA, at: "yesterday" },
      { repo: t.full_name, sha: SHA, environment: "" },
      { sha: SHA },
    ]) {
      const res = await post(payload, t.key);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(json(res)).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(await deployments(t.org)).toEqual([]);
  });

  // PRD-007, NFR (org isolation)
  it("post_deployment_other_org_isolated", async () => {
    const a = await tenant("orga");
    const b = await tenant("orgb");
    await configure(a, "api");
    const res = await post({ repo: a.full_name, sha: SHA }, b.key);
    expect(res.statusCode).toBe(404);
    expect(await deployments(a.org)).toEqual([]);
    expect(await deployments(b.org)).toEqual([]);
    // the same caller id in two orgs is two deployments
    await configure(b, "api");
    const ra = await post({ repo: a.full_name, sha: SHA, id: "same" }, a.key);
    const rb = await post({ repo: b.full_name, sha: SHA, id: "same" }, b.key);
    expect([ra.statusCode, rb.statusCode]).toEqual([201, 201]);
    expect(json(ra).deployment_id).not.toBe(json(rb).deployment_id);
  });
});

describe("v_repo_production_status", () => {
  // PRD-011
  it("status_view_configured_follows_effective_provider", async () => {
    const t = await tenant("view");
    const status = async (): Promise<{ provider: string; configured: boolean } | undefined> =>
      (
        await rows<{ provider: string; configured: boolean }>(
          "SELECT provider, configured FROM v_repo_production_status WHERE repo_id = $1",
          [t.repo],
        )
      )[0];
    expect(await status()).toEqual({ provider: "github_deployments", configured: false });
    await configure(t, "api");
    expect(await status()).toEqual({ provider: "api", configured: false });
    await post({ repo: t.full_name, sha: SHA }, t.key);
    expect(await status()).toEqual({ provider: "api", configured: true });
    // a deployment of another provider does not count
    await rows(
      "UPDATE repo_production_config SET provider = 'branch', params = '{\"branch\":\"x\"}' WHERE repo_id = $1",
      [t.repo],
    );
    expect(await status()).toEqual({ provider: "branch", configured: false });
  });

  // ADM-007 (G49): owner rights, the app role never reads it
  it("status_view_grants", async () => {
    const grants = await rows<{ grantee: string }>(
      "SELECT grantee FROM information_schema.role_table_grants WHERE table_name = 'v_repo_production_status'",
    );
    const who = new Set(grants.map((g) => g.grantee));
    expect(who.has("gitai_dict_reader")).toBe(true);
    expect(who.has("gitai_app_rw")).toBe(false);
  });
});
