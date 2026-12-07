// T08 integration tests: the auth resolvers of route.ts on test-only routes. The T12-owned functions `resolveCli`
// and `resolveWeb` are replaced by mocks, so this runs without T12; the org lookup uses a migrated scratch database.
// Implements IDN-010, IDN-029 (the settings-key exception), IDN-031, IDN-033, IDN-034, ORG-003, ORG-020, CMP-003.
import {
  createLogger,
  newId,
  AppError,
  resolveCli,
  resolveWeb,
  type PlatformGrant,
  type Principal,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  allowPending,
  cliPrincipal,
  defineRoute,
  org,
  requireOrgAdmin,
  requirePlatform,
  webPrincipal,
} from "../src/route.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";

vi.mock("@gitai/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gitai/core")>();
  return { ...actual, resolveCli: vi.fn(), resolveWeb: vi.fn() };
});

const cli = vi.mocked(resolveCli);
const web = vi.mocked(resolveWeb);

const HEADER = { "x-requested-with": "gitai-web" };

let scratch: Scratch;
let app: FastifyInstance;
let orgA: Uuid;
let orgB: Uuid;
const lines: string[] = [];

function member(orgId: Uuid, role: "member" | "manager" | "admin" = "member"): Principal {
  return {
    kind: "user",
    person_id: newId(),
    org: { org_id: orgId, via: { kind: "membership", role } },
    platform: [],
  };
}

function platformUser(role: "superuser" | "operator" | "analyst", orgId: Uuid): Principal {
  return {
    kind: "user",
    person_id: newId(),
    org: { org_id: orgId, via: { kind: "platform", role } },
    platform: [{ role, org_ids: null }],
  };
}

function orgKey(scopes: string[], orgId: Uuid | null = orgA): Principal {
  return { kind: "service", key_id: newId(), org_id: orgId, scopes };
}

const pending: Principal = { kind: "pending", person_id: newId(), org_id: newId() };

beforeAll(async () => {
  scratch = await createScratch();
  orgA = await scratch.insertOrg("acme-a");
  orgB = await scratch.insertOrg("globex-b");
  const log = createLogger("gitai", "info", {
    write(chunk: string): void {
      lines.push(chunk);
    },
  });
  app = await createApp(createAppState({ ...scratch.stores, log }));
  const route = {
    errorShape: "api",
  } as const;
  defineRoute(app, {
    ...route,
    method: "POST",
    url: "/v1/t",
    handler: async (ctx) => ({ kind: (await webPrincipal(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/t",
    handler: async (ctx) => ({ kind: (await webPrincipal(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/admin/t",
    handler: async (ctx) => ({ kind: (await requireOrgAdmin(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "PUT",
    url: "/v1/admin/settings/:key",
    handler: async (ctx) => ({ kind: (await requireOrgAdmin(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/admin/settings",
    handler: async (ctx) => ({ kind: (await requireOrgAdmin(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/platform/t",
    handler: async (ctx) => ({ kind: (await requirePlatform(["superuser", "operator"])(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/pending/strict",
    handler: async (ctx) => ({ kind: (await webPrincipal(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/pending/allowed",
    handler: async (ctx) => ({ kind: (await allowPending(webPrincipal)(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/pending/after-allowed",
    handler: async (ctx) => {
      await allowPending(webPrincipal)(ctx);
      return { kind: (await webPrincipal(ctx)).kind }; // allowPending does not leak to later resolver calls
    },
  });
  defineRoute(app, {
    method: "POST",
    url: "/worker/t",
    errorShape: "cli",
    handler: async (ctx) => ({ kind: (await cliPrincipal(ctx)).kind }),
  });
  defineRoute(app, {
    method: "POST",
    url: "/worker/pending",
    errorShape: "cli",
    handler: async (ctx) => ({ kind: (await allowPending(cliPrincipal)(ctx)).kind }),
  });
  defineRoute(app, {
    ...route,
    method: "GET",
    url: "/v1/org",
    handler: async (ctx) => {
      await webPrincipal(ctx);
      return org(ctx);
    },
  });
  defineRoute(app, {
    method: "GET",
    url: "/worker/org",
    errorShape: "cli",
    handler: async (ctx) => {
      await cliPrincipal(ctx);
      return org(ctx);
    },
  });
  defineRoute(app, { ...route, method: "GET", url: "/v1/org-without-principal", handler: (ctx) => org(ctx) });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app.close();
  await scratch.drop();
}, 60_000);

beforeEach(() => {
  cli.mockReset();
  web.mockReset();
});

const errorBody = z.object({ error: z.object({ code: z.string() }) });
const code = (res: { json: () => unknown }): string => errorBody.parse(res.json()).error.code;
const parseLine = (l: string): Record<string, unknown> =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(l));

describe("web resolvers", () => {
  it("csrf_required (IDN-010)", async () => {
    web.mockRejectedValue(AppError.unauthenticated());
    const missing = await app.inject({ method: "POST", url: "/v1/t" });
    expect(missing.statusCode).toBe(403);
    expect(code(missing)).toBe("forbidden");
    expect(web).not.toHaveBeenCalled(); // the CSRF check comes before any session lookup

    const wrongValue = await app.inject({
      method: "POST",
      url: "/v1/t",
      headers: { "x-requested-with": "xhr" },
    });
    expect(wrongValue.statusCode).toBe(403);

    const ok = await app.inject({ method: "POST", url: "/v1/t", headers: HEADER });
    expect(ok.statusCode).toBe(401);
    expect(code(ok)).toBe("unauthenticated");

    // a read needs no header (IDN-010 covers mutating requests)
    const read = await app.inject({ method: "GET", url: "/v1/t" });
    expect(read.statusCode).toBe(401);
  });

  it("web_principal_reads_only_the_cookie (IDN-033)", async () => {
    web.mockResolvedValue(member(orgA));
    const res = await app.inject({
      method: "GET",
      url: "/v1/t",
      headers: { cookie: "gitai_session=abc", authorization: "Bearer xyz", "x-gitai-org": "acme-a" },
    });
    expect(res.statusCode).toBe(200);
    expect(cli).not.toHaveBeenCalled();
    const call = web.mock.calls[0];
    expect(call?.[1]).toEqual({ gitai_session: "abc" });
    expect(call?.[2]?.["x-gitai-org"]).toBe("acme-a");
  });

  it("require_admin_rejects (IDN-034)", async () => {
    web.mockResolvedValue(member(orgA, "member"));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(403);
    web.mockResolvedValue(member(orgA, "manager"));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(403);
    web.mockResolvedValue(platformUser("operator", orgA));
    const op = await app.inject({ method: "GET", url: "/v1/admin/t" });
    expect(op.statusCode).toBe(403);
    expect(code(op)).toBe("forbidden");
    web.mockResolvedValue(platformUser("analyst", orgA));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(403);

    web.mockResolvedValue(platformUser("superuser", orgA));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(200);
    web.mockResolvedValue(member(orgA, "admin"));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(200);
    web.mockRejectedValue(AppError.unauthenticated());
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(401);
  });

  it("superuser_grant_covering_the_org_is_admin (IDN-034)", async () => {
    const asMember = (grants: PlatformGrant[]): Principal => ({
      kind: "user",
      person_id: newId(),
      org: { org_id: orgA, via: { kind: "membership", role: "member" } },
      platform: grants,
    });
    web.mockResolvedValue(asMember([{ role: "superuser", org_ids: null }]));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(200);
    web.mockResolvedValue(asMember([{ role: "superuser", org_ids: [orgA] }]));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(200);
    // not covering this org, or not a superuser
    web.mockResolvedValue(asMember([{ role: "superuser", org_ids: [orgB] }]));
    expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode).toBe(403);
    for (const role of ["operator", "analyst"] as const) {
      web.mockResolvedValue(asMember([{ role, org_ids: null }]));
      expect((await app.inject({ method: "GET", url: "/v1/admin/t" })).statusCode, role).toBe(403);
    }
  });

  it("settings_key_accepted (IDN-029)", async () => {
    const key = { "x-api-key": "gai_test" };
    cli.mockResolvedValue(orgKey(["admin:settings"]));
    for (const url of ["/v1/admin/settings/min_team_size", "/v1/admin/settings"]) {
      const method = url.endsWith("settings") ? "GET" : "PUT";
      const ok = await app.inject({ method, url, headers: { ...key, ...HEADER } });
      expect(ok.statusCode, url).toBe(200);
    }
    // the same key on a route that is not a settings route
    web.mockResolvedValue(orgKey(["admin:settings"]));
    const other = await app.inject({ method: "GET", url: "/v1/admin/t", headers: key });
    expect(other.statusCode).toBe(403);
    // a key without the scope, a personal key and the bootstrap key (no org) on the settings route
    cli.mockResolvedValue(orgKey(["notes:read"]));
    expect((await app.inject({ method: "GET", url: "/v1/admin/settings", headers: key })).statusCode).toBe(
      403,
    );
    cli.mockResolvedValue({
      kind: "personal",
      key_id: newId(),
      person_id: newId(),
      org_id: orgA,
      scopes: ["admin:settings"],
    });
    expect((await app.inject({ method: "GET", url: "/v1/admin/settings", headers: key })).statusCode).toBe(
      403,
    );
    cli.mockResolvedValue(orgKey(["admin:settings"], null));
    expect((await app.inject({ method: "GET", url: "/v1/admin/settings", headers: key })).statusCode).toBe(
      403,
    );
    // without an X-API-Key a settings route takes the session cookie as every other admin route
    web.mockResolvedValue(member(orgA, "admin"));
    expect((await app.inject({ method: "GET", url: "/v1/admin/settings" })).statusCode).toBe(200);
  });

  it("require_platform (IDN-034)", async () => {
    web.mockResolvedValue(platformUser("operator", orgA));
    expect((await app.inject({ method: "GET", url: "/v1/platform/t" })).statusCode).toBe(200);
    web.mockResolvedValue(platformUser("analyst", orgA));
    const analyst = await app.inject({ method: "GET", url: "/v1/platform/t" });
    expect(analyst.statusCode).toBe(403);
    web.mockResolvedValue(member(orgA, "admin"));
    expect((await app.inject({ method: "GET", url: "/v1/platform/t" })).statusCode).toBe(403);
  });

  it("pending_rejected_unless_allowed (ORG-020)", async () => {
    web.mockResolvedValue(pending);
    const strict = await app.inject({ method: "GET", url: "/v1/pending/strict" });
    expect(strict.statusCode).toBe(403);
    expect(code(strict)).toBe("pending_approval");
    const allowed = await app.inject({ method: "GET", url: "/v1/pending/allowed" });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ kind: "pending" });
    const after = await app.inject({ method: "GET", url: "/v1/pending/after-allowed" });
    expect(after.statusCode).toBe(403);
    expect(code(after)).toBe("pending_approval");
    // every other resolver rejects a pending person too
    for (const url of ["/v1/admin/t", "/v1/platform/t", "/v1/org"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(403);
      expect(code(res), url).toBe("pending_approval");
    }
  });
});

describe("cli resolvers", () => {
  it("cli_principal_rejects (IDN-031, CMP-003)", async () => {
    cli.mockRejectedValue(AppError.unauthenticated());
    const res = await app.inject({ method: "POST", url: "/worker/t" });
    expect(res.statusCode).toBe(401);
    expect(typeof res.json<{ error: unknown }>().error).toBe("string");
    expect(res.json()).toEqual({ error: "unauthenticated", details: "unauthenticated" });
    expect(web).not.toHaveBeenCalled();
  });

  it("cli_principal_gets_the_headers (IDN-031, ING-018)", async () => {
    cli.mockResolvedValue(orgKey(["notes:write"]));
    const res = await app.inject({
      method: "POST",
      url: "/worker/t",
      headers: { "x-api-key": "gai_k", authorization: "Bearer t" },
    });
    expect(res.statusCode).toBe(200);
    const headers = cli.mock.calls[0]?.[1];
    expect(headers?.["x-api-key"]).toBe("gai_k");
    expect(headers?.authorization).toBe("Bearer t");
  });

  it("cli_pending_rejected_in_the_cli_shape (ORG-020, CMP-003)", async () => {
    cli.mockResolvedValue({ ...pending });
    const strict = await app.inject({ method: "GET", url: "/worker/org" });
    expect(strict.statusCode).toBe(403);
    expect(strict.json()).toMatchObject({ details: "pending_approval" });
    const allowed = await app.inject({ method: "POST", url: "/worker/pending" });
    expect(allowed.statusCode).toBe(200);
  });
});

describe("org resolver", () => {
  it("org_resolver_two_orgs (ORG-003)", async () => {
    const lineCount = lines.length;
    web.mockResolvedValue(member(orgA));
    const a = await app.inject({ method: "GET", url: "/v1/org", headers: { "x-request-id": "org-a" } });
    expect(a.json()).toEqual({ org_id: orgA, slug: "acme-a" });
    web.mockResolvedValue(member(orgB));
    const b = await app.inject({ method: "GET", url: "/v1/org" });
    expect(b.json()).toEqual({ org_id: orgB, slug: "globex-b" });

    // the request log line carries the resolved org (NFR-020)
    const logged = lines
      .slice(lineCount)
      .map(parseLine)
      .find((l) => l.request_id === "org-a" && l.status === 200);
    expect(logged?.org_id).toBe(orgA);
  });

  it("org_comes_from_the_principal (ORG-003)", async () => {
    // API key: the key's org; personal key: its org; pending: the join request's org
    cli.mockResolvedValue(orgKey(["notes:write"], orgB));
    expect((await app.inject({ method: "GET", url: "/worker/org" })).json()).toEqual({
      org_id: orgB,
      slug: "globex-b",
    });
    cli.mockResolvedValue({
      kind: "personal",
      key_id: newId(),
      person_id: newId(),
      org_id: orgA,
      scopes: [],
    });
    expect((await app.inject({ method: "GET", url: "/worker/org" })).json()).toEqual({
      org_id: orgA,
      slug: "acme-a",
    });
  });

  it("org_forbidden_without_an_org (ORG-003)", async () => {
    // a web session whose X-Gitai-Org was refused by resolution arrives without an org
    web.mockResolvedValue({ kind: "user", person_id: newId(), org: null, platform: [] });
    const none = await app.inject({ method: "GET", url: "/v1/org" });
    expect(none.statusCode).toBe(403);
    expect(code(none)).toBe("org_forbidden");
    // the bootstrap service key has no org of its own
    cli.mockResolvedValue(orgKey(["notes:write"], null));
    const bootstrap = await app.inject({ method: "GET", url: "/worker/org" });
    expect(bootstrap.statusCode).toBe(403);
    expect(bootstrap.json<{ details: string }>().details).toBe("org_forbidden");
    // an org id with no row (never happens with a real resolver) is refused, not a 500
    web.mockResolvedValue(member(newId()));
    expect((await app.inject({ method: "GET", url: "/v1/org" })).statusCode).toBe(403);
  });

  it("org_needs_a_principal_resolver_first (ORG-003)", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/org-without-principal" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: "internal", message: "internal error" } });
  });
});
