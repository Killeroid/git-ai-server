// Helpers of the T12 integration tests: people and sessions through the real directory functions, OAuth rows,
// and probe routes that expose what the resolvers decided. No mocks of T12 code.
import { createHash, randomBytes } from "node:crypto";
import {
  directory,
  newId,
  principalId,
  requireScope,
  type Principal,
  type Stores,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createApp } from "../src/app.js";
import * as api_keys from "../src/routes/api_keys.js";
import * as web_auth from "../src/routes/web_auth.js";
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
import type { Scratch } from "./support.js";

export const CSRF = { "x-requested-with": "gitai-web" };

export interface Person {
  id: Uuid;
  email: string;
  cookie: string;
}

let counter = 0;
export function uniqueEmail(label: string): string {
  counter += 1;
  return `${label}-${String(counter)}-${randomBytes(3).toString("hex")}@t12.test`;
}

/** A person made by the dev login (memberships, teams, grants as given) with a live session. */
export async function signIn(stores: Stores, body: directory.DevLoginBody): Promise<Person> {
  const now = stores.clock.now();
  const id = await directory.devLogin(stores, body, now);
  const cookie = await directory.createSession(stores, stores.config.default_org_id, id, null, now);
  return { id, email: body.email, cookie };
}

/**
 * PRV2: an access window of eight hours over every person of `org` for `person`, as an admin opens through
 * `POST /v1/admin/person-access`. A principal reads its windows when it is resolved, so open it before the request.
 */
export async function openWindow(scratch: Scratch, person: Uuid, org: Uuid): Promise<void> {
  const now = scratch.stores.clock.now();
  await scratch.owner.query(
    `INSERT INTO person_access_windows (id, org_id, actor_person_id, reason, person_ids, starts_at, ends_at)
     VALUES ($1, $2, $3, 'integration test window', NULL, $4, $5)`,
    [newId(), org, person, new Date(now.getTime() - 60_000), new Date(now.getTime() + 8 * 3_600_000)],
  );
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** An OAuth access token row (as T11 will write it): only the hash of the token is stored. */
export async function insertToken(
  scratch: Scratch,
  person: Uuid,
  opts: { expires_in_ms?: number; revoked?: boolean } = {},
): Promise<string> {
  const token = `gat_${randomBytes(30).toString("base64url")}`;
  const now = scratch.stores.clock.now();
  const id = newId();
  const expires = new Date(now.getTime() + (opts.expires_in_ms ?? 400 * 24 * 3600 * 1000));
  await scratch.owner.query(
    `INSERT INTO oauth_tokens (id, person_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, revoked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      person,
      sha256(token),
      sha256(`grt_${randomBytes(30).toString("base64url")}`),
      expires,
      new Date(now.getTime() + 400 * 24 * 3600 * 1000),
      opts.revoked === true ? now : null,
    ],
  );
  // T11 (09 section 10 G1): bearer lookup goes through one oauth_access_tokens row per access token
  await scratch.owner.query(
    "INSERT INTO oauth_access_tokens (access_hash, token_id, expires_at) VALUES ($1, $2, $3)",
    [sha256(token), id, expires],
  );
  return token;
}

function summary(p: Principal): Record<string, unknown> {
  switch (p.kind) {
    case "user":
      return { kind: p.kind, person_id: p.person_id, org_id: p.org?.org_id ?? null, via: p.org?.via ?? null };
    case "pending":
      return { kind: p.kind, person_id: p.person_id, org_id: p.org_id };
    case "personal":
      return { kind: p.kind, key_id: p.key_id, person_id: p.person_id, org_id: p.org_id, scopes: p.scopes };
    case "service":
      return { kind: p.kind, key_id: p.key_id, org_id: p.org_id, scopes: p.scopes };
  }
}

/**
 * The app of the T12 tests: the real api key and web auth routes plus probe routes (CLI shape under /worker/t, api
 * shape under /v1/t) that report what each resolver decided.
 */
export async function buildT12App(stores: Stores): Promise<FastifyInstance> {
  const state = createAppState(stores);
  const app = await createApp(state);
  api_keys.routes(app);
  web_auth.routes(app, state);
  defineRoute(app, {
    method: "GET",
    url: "/worker/t/who",
    errorShape: "cli",
    handler: async (ctx) => {
      const p = await allowPending(cliPrincipal)(ctx);
      return { ...summary(p), principal_id: principalId(p) };
    },
  });
  defineRoute(app, {
    method: "GET",
    url: "/worker/t/scope/:scope",
    errorShape: "cli",
    schema: { params: z.object({ scope: z.string() }) },
    handler: async (ctx, { params }) => {
      const p = await allowPending(cliPrincipal)(ctx);
      requireScope(p, params.scope);
      return { ok: true };
    },
  });
  defineRoute(app, {
    method: "GET",
    url: "/worker/t/org",
    errorShape: "cli",
    handler: async (ctx) => {
      await cliPrincipal(ctx);
      return org(ctx);
    },
  });
  defineRoute(app, {
    method: "GET",
    url: "/v1/t/who",
    errorShape: "api",
    handler: async (ctx) => summary(await allowPending(webPrincipal)(ctx)),
  });
  defineRoute(app, {
    method: "GET",
    url: "/v1/t/strict",
    errorShape: "api",
    handler: async (ctx) => summary(await webPrincipal(ctx)),
  });
  defineRoute(app, {
    method: "GET",
    url: "/v1/t/org",
    errorShape: "api",
    handler: async (ctx) => {
      const p = await webPrincipal(ctx);
      return { ...(await org(ctx)), ...summary(p) };
    },
  });
  defineRoute(app, {
    method: "GET",
    url: "/v1/t/admin",
    errorShape: "api",
    handler: async (ctx) => summary(await requireOrgAdmin(ctx)),
  });
  defineRoute(app, {
    method: "GET",
    url: "/v1/t/platform",
    errorShape: "api",
    handler: async (ctx) => summary(await requirePlatform(["superuser"])(ctx)),
  });
  await app.ready();
  return app;
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

export function asJson(res: Res): Record<string, unknown> {
  return res.json<Record<string, unknown>>();
}

export function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export function asList(res: Res): Record<string, unknown>[] {
  return res.json<Record<string, unknown>[]>();
}
