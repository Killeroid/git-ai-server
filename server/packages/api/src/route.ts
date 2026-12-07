// Owned by T08.
// The shared plumbing of every route (09 section 5.9): `defineRoute`, the resolvers and `HttpReply`. There is no
// global auth hook: a route that declares no resolver is public.
import {
  AppError,
  isOrgAdmin,
  resolveCli,
  resolveWeb,
  type PlatformRole,
  type Principal,
  type Stores,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";
import type { ZodType } from "zod";
import type { ErrorShape } from "./errors.js";
import type { AppState } from "./state.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Set once by `createApp`; `defineRoute` builds each request's context from it. */
    state: AppState;
  }
  interface FastifyRequest {
    /** The org the `org` resolver chose for this request (null before it ran); the request log line carries it. */
    org_id: Uuid | null;
  }
}

export interface RequestCtx {
  req: FastifyRequest;
  state: AppState;
  stores: Stores;
  log: Logger;
  request_id: string;
}

export type Resolver<T> = (ctx: RequestCtx) => Promise<T>;

/** An explicit status, optional headers and a body: a `Buffer` is sent as is, anything else as JSON. */
export interface HttpReply<R> {
  status: number;
  body: R | Buffer;
  headers?: Record<string, string | string[]>;
}

export interface RouteDef<B, Q, P, R> {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  errorShape: ErrorShape;
  schema?: { body?: ZodType<B>; query?: ZodType<Q>; params?: ZodType<P>; response?: ZodType<R> };
  /** The handler's `body` is the exact `Buffer` received; no schema or JSON parsing is applied. */
  rawBody?: boolean;
  /** Per-request socket timeout in ms (`req.raw.setTimeout`). */
  timeout_ms?: number;
  /** Bytes; the app-wide default is 64 MiB. */
  bodyLimit?: number;
  handler: (ctx: RequestCtx, input: { body: B; query: Q; params: P }) => Promise<R | HttpReply<R>>;
}

/** A `rawBody` route: the handler's `body` is typed `Buffer` and there is no body schema. */
export type RawRouteDef<Q, P, R> = Omit<RouteDef<Buffer, Q, P, R>, "rawBody" | "schema"> & {
  rawBody: true;
  schema?: { query?: ZodType<Q>; params?: ZodType<P>; response?: ZodType<R> };
};

// ---- principals -------------------------------------------------------------------------------------

/** The principal the request's first resolver call accepted, for `org` (a resolver only gets the context). */
const resolved = new WeakMap<FastifyRequest, Principal>();
/** Requests inside an `allowPending(...)` call. */
const pendingAllowed = new WeakSet<FastifyRequest>();
const orgOf = new WeakMap<FastifyRequest, { org_id: Uuid; slug: string }>();

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function accept(ctx: RequestCtx, p: Principal): Principal {
  if (p.kind === "pending" && !pendingAllowed.has(ctx.req)) {
    throw AppError.coded(403, "pending_approval", "your access is waiting for approval");
  }
  resolved.set(ctx.req, p);
  return p;
}

/** `X-API-Key` first, else `Authorization: Bearer` (05 section 1.2, IDN-031); resolution is T12's. */
export const cliPrincipal: Resolver<Principal> = async (ctx) =>
  accept(ctx, await resolveCli(ctx.stores, ctx.req.headers));

/** The session cookie only (IDN-033), after the CSRF check on mutating methods (IDN-010). */
export const webPrincipal: Resolver<Principal> = async (ctx) => {
  if (MUTATING.has(ctx.req.method) && ctx.req.headers["x-requested-with"] !== "gitai-web") {
    throw AppError.forbidden("missing X-Requested-With header");
  }
  return accept(ctx, await resolveWeb(ctx.stores, ctx.req.cookies, ctx.req.headers));
};

/** Lets a pending person through the wrapped resolver (09 section 10 G35 item 7); every other resolver rejects one. */
export function allowPending<T extends Principal>(
  inner: Resolver<T>,
): Resolver<T | Extract<Principal, { kind: "pending" }>> {
  return async (ctx) => {
    pendingAllowed.add(ctx.req);
    try {
      return await inner(ctx);
    } finally {
      pendingAllowed.delete(ctx.req);
    }
  };
}

function orgIdOf(p: Principal): Uuid | null {
  return p.kind === "user" ? (p.org?.org_id ?? null) : p.org_id;
}

/**
 * The org of the request (09 section 10 G34 item 5, ORG-003): the principal's org. For a web session T12's
 * `resolveWeb` has already checked `X-Gitai-Org` against the caller's memberships and platform grants and put the
 * result in `principal.org`; no org (or none the caller may use) is 403 `org_forbidden`. Call it after a principal
 * resolver.
 */
export const org: Resolver<{ org_id: Uuid; slug: string }> = async (ctx) => {
  const cached = orgOf.get(ctx.req);
  if (cached !== undefined) {
    return cached;
  }
  const p = resolved.get(ctx.req);
  if (p === undefined) {
    throw AppError.internal(
      "the org resolver needs a principal resolver (cliPrincipal or webPrincipal) first",
    );
  }
  const org_id = orgIdOf(p);
  const row =
    org_id === null
      ? undefined
      : await ctx.stores.pg.selectFrom("orgs").select("slug").where("id", "=", org_id).executeTakeFirst();
  if (org_id === null || row === undefined) {
    throw AppError.coded(403, "org_forbidden", "no organisation for this request");
  }
  const found = { org_id, slug: row.slug };
  orgOf.set(ctx.req, found);
  ctx.req.org_id = org_id;
  return found;
};

/** The settings routes also accept an org key with `admin:settings` (09 section 10 G37 item 2, G39 item 2). */
const SETTINGS_URLS = new Set(["/v1/admin/settings", "/v1/admin/settings/:key"]);

/** Membership `admin` in the request org, or a platform superuser with data access (`via` is `platform`). */
export const requireOrgAdmin: Resolver<Principal> = async (ctx) => {
  if (SETTINGS_URLS.has(ctx.req.routeOptions.url ?? "") && ctx.req.headers["x-api-key"] !== undefined) {
    const key = await cliPrincipal(ctx);
    // org keys only (never personal keys or the bootstrap key, which has no org)
    if (key.kind === "service" && key.org_id !== null && key.scopes.includes("admin:settings")) {
      await org(ctx);
      return key;
    }
    throw AppError.forbidden("admin only");
  }
  const p = await webPrincipal(ctx);
  const { org_id } = await org(ctx);
  // a platform superuser (G34 item 7) reaches the org through `org.via`, or through a grant that covers it
  // (unless PLATFORM_DATA_ACCESS=none keeps platform roles away from org data)
  const superuser =
    p.kind === "user" &&
    ((p.org?.via.kind === "platform" && p.org.via.role === "superuser") ||
      (ctx.state.config.platform_data_access === "full" &&
        p.platform.some(
          (g) => g.role === "superuser" && (g.org_ids === null || g.org_ids.includes(org_id)),
        )));
  if (isOrgAdmin(p) || superuser) {
    return p;
  }
  throw AppError.forbidden("admin only");
};

/** A platform grant with one of `roles` (09 section 10 G34 item 7). */
export function requirePlatform(roles: PlatformRole[]): Resolver<Principal> {
  return async (ctx) => {
    const p = await webPrincipal(ctx);
    if (p.kind === "user" && p.platform.some((g) => roles.includes(g.role))) {
      return p;
    }
    throw AppError.forbidden("platform role required");
  };
}

// ---- defineRoute ------------------------------------------------------------------------------------

/** The stub every unbuilt route answers with (09 section 4.2): 501 `not_implemented`. */
export const notImplemented = (): Promise<never> => Promise.reject(AppError.notImplemented());

function parseWith(schema: ZodType | undefined, value: unknown): unknown {
  if (schema === undefined) {
    return value; // no schema: the handler gets the unparsed value
  }
  const r = schema.safeParse(value);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`);
    throw AppError.invalidRequest(issues.join("; "));
  }
  return r.data;
}

function isHttpReply<R>(x: unknown): x is HttpReply<R> {
  if (typeof x !== "object" || x === null || Buffer.isBuffer(x) || !("status" in x) || !("body" in x)) {
    return false;
  }
  return (
    typeof x.status === "number" &&
    Object.keys(x).every((k) => k === "status" || k === "body" || k === "headers")
  );
}

export function defineRoute<Q = unknown, P = unknown, R = unknown>(
  app: FastifyInstance,
  def: RawRouteDef<Q, P, R>,
): void;
export function defineRoute<B, Q, P, R>(app: FastifyInstance, def: RouteDef<B, Q, P, R>): void;
export function defineRoute(
  app: FastifyInstance,
  def: RouteDef<unknown, unknown, unknown, unknown> | RawRouteDef<unknown, unknown, unknown>,
): void {
  const run = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const { state } = app;
    if (def.timeout_ms !== undefined) {
      req.raw.setTimeout(def.timeout_ms);
    }
    const ctx: RequestCtx = {
      req,
      state,
      stores: state.stores,
      log: state.stores.log.child({ request_id: req.id }),
      request_id: req.id,
    };
    const query = parseWith(def.schema?.query, req.query);
    const params = parseWith(def.schema?.params, req.params);
    const result = isRaw(def)
      ? await def.handler(ctx, {
          body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
          query,
          params,
        })
      : await def.handler(ctx, { body: parseWith(def.schema?.body, req.body), query, params });
    const out: HttpReply<unknown> = isHttpReply<unknown>(result) ? result : { status: 200, body: result };
    const responseSchema = def.schema?.response;
    const checked =
      responseSchema === undefined || Buffer.isBuffer(out.body)
        ? out.body
        : parseResponse(responseSchema, out.body);
    if (out.headers !== undefined) {
      reply.headers(out.headers);
    }
    return reply.status(out.status).send(checked);
  };
  const options = {
    method: def.method,
    url: def.url,
    config: { errorShape: def.errorShape },
    ...(def.bodyLimit === undefined ? {} : { bodyLimit: def.bodyLimit }),
    handler: run,
  };
  if (isRaw(def)) {
    // Its own encapsulated scope, so the other routes keep the JSON parser: one "*" parser delivers the exact bytes
    // for every content type (also none, also `Content-Encoding: gzip`; decompression is the route's job).
    app.register((scope, _opts, done) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("*", { parseAs: "buffer" }, (_req, buf, next) => {
        next(null, buf);
      });
      scope.route(options);
      done();
    });
  } else {
    app.route(options);
  }
}

function isRaw<Q, P, R>(def: RouteDef<unknown, Q, P, R> | RawRouteDef<Q, P, R>): def is RawRouteDef<Q, P, R> {
  return def.rawBody === true;
}

function parseResponse<R>(schema: ZodType<R>, value: unknown): R {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw AppError.internal(r.error);
  }
  return r.data;
}
