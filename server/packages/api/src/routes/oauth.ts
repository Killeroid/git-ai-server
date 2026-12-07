// Owned by T11 (09 section 4.2): the OAuth device flow, token grants and install nonce the stock git-ai CLI uses
// (05 section 2). Keep `routes` and `onStartup` exported.
import { oauth, principalId, type Principal } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { allowPending, defineRoute, webPrincipal, type HttpReply, type RequestCtx } from "../route.js";

/** The CLI sends `{}` and a token request is a few hundred bytes: nothing larger is read. */
const BODY_LIMIT = 16 * 1024;
const EMPTY = Buffer.alloc(0);
/** RFC 6749 section 5.1: token responses must not be cached. */
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const MAX_FIELD = 4096;

const userCodeParams = z.object({ user_code: z.string() });
const jsonObject = z.record(z.string(), z.unknown());

/** The 400 `{"error": <code>}` body the CLI parses (05 section 2.2; not the `details` shape of `AppError`). */
function oauthError(code: oauth.OAuthErrorCode): HttpReply<unknown> {
  return { status: 400, body: { error: code }, headers: NO_STORE };
}

function header(ctx: RequestCtx, name: string, max: number): string | null {
  const v = ctx.req.headers[name];
  return typeof v === "string" && v !== "" ? v.slice(0, max) : null;
}

function clientInfo(ctx: RequestCtx, client_id: string): Record<string, string | null> {
  return {
    user_agent: header(ctx, "user-agent", 256),
    distinct_id: header(ctx, "x-distinct-id", 128),
    client_id,
  };
}

function field(body: Record<string, unknown>, name: string): string | null {
  const v = body[name];
  return typeof v === "string" ? v : null;
}

/** The org an audit row is written in: the principal's own, or none (a person with no org). */
function orgOf(p: Principal): string | null {
  return p.kind === "user" ? (p.org?.org_id ?? null) : p.org_id;
}

async function token(ctx: RequestCtx, raw: Buffer): Promise<HttpReply<unknown>> {
  const now = ctx.stores.clock.now();
  let body: Record<string, unknown>;
  try {
    body = jsonObject.parse(JSON.parse(raw.toString("utf8")));
  } catch {
    return oauthError("invalid_request");
  }
  // IDN-020: the client id first, then the grant (SPECS IDN-020, task step 5)
  const client_id = field(body, "client_id");
  if (client_id === null || !oauth.isClientId(client_id)) {
    return oauthError("invalid_client");
  }
  const info = clientInfo(ctx, client_id);
  const grant = field(body, "grant_type");
  const secret = (name: string): string | null => {
    const v = field(body, name);
    return v !== null && v.length <= MAX_FIELD ? v : null;
  };
  let tokens: oauth.IssuedTokens;
  try {
    if (grant === oauth.DEVICE_GRANT) {
      const device_code = secret("device_code");
      if (device_code === null) {
        return oauthError("invalid_request");
      }
      tokens = await oauth.exchangeDeviceCode(ctx.stores, device_code, info, now);
    } else if (grant === "refresh_token") {
      const refresh_token = secret("refresh_token");
      if (refresh_token === null) {
        return oauthError("invalid_request");
      }
      tokens = await oauth.refreshTokens(ctx.stores, refresh_token, now);
    } else if (grant === "install_nonce") {
      const nonce = secret("install_nonce");
      if (nonce === null) {
        return oauthError("invalid_request");
      }
      tokens = await oauth.exchangeInstallNonce(ctx.stores, nonce, info, now);
    } else {
      return oauthError("unsupported_grant_type");
    }
  } catch (e) {
    if (e instanceof oauth.OAuthError) {
      return oauthError(e.code);
    }
    throw e;
  }
  // every field the CLI requires, whole numbers (05 section 2.2)
  return {
    status: 200,
    body: {
      access_token: tokens.access_token,
      token_type: "Bearer",
      expires_in: tokens.expires_in,
      refresh_token: tokens.refresh_token,
      refresh_expires_in: tokens.refresh_expires_in,
    },
    headers: NO_STORE,
  };
}

async function decide(
  ctx: RequestCtx,
  user_code: string,
  decision: "approve" | "deny",
): Promise<HttpReply<Buffer>> {
  // a pending person may approve their own CLI login (09 section 10 G35 item 7); the CSRF header is checked there
  const p = await allowPending(webPrincipal)(ctx);
  await oauth.decideDevice(ctx.stores, user_code, decision, principalId(p), orgOf(p), ctx.stores.clock.now());
  return { status: 204, body: EMPTY };
}

export function routes(app: FastifyInstance): void {
  // IDN-013: no auth, any body (the CLI sends `{}`)
  defineRoute(app, {
    method: "POST",
    url: "/worker/oauth/device/code",
    errorShape: "cli",
    rawBody: true,
    bodyLimit: BODY_LIMIT,
    handler: async (ctx) => {
      const code = await oauth.createDeviceCode(ctx.stores, ctx.stores.clock.now());
      const base = ctx.state.config.public_base_url.replace(/\/+$/, "");
      return {
        status: 200,
        body: {
          device_code: code.device_code,
          user_code: code.user_code,
          verification_uri: `${base}/device`,
          verification_uri_complete: `${base}/device?user_code=${code.user_code}`,
          expires_in: code.expires_in,
          interval: code.interval,
        },
        headers: NO_STORE,
      };
    },
  });

  // IDN-015, IDN-018, IDN-020, IDN-022: no auth; the body is parsed here so every failure is an OAuth error
  defineRoute(app, {
    method: "POST",
    url: "/worker/oauth/token",
    errorShape: "cli",
    rawBody: true,
    bodyLimit: BODY_LIMIT,
    handler: (ctx, { body }) => token(ctx, body),
  });

  // IDN-014
  defineRoute(app, {
    method: "GET",
    url: "/v1/device/:user_code",
    errorShape: "api",
    schema: { params: userCodeParams },
    handler: async (ctx, { params }) => {
      const p = await allowPending(webPrincipal)(ctx);
      return oauth.deviceInfo(ctx.stores, params.user_code, principalId(p), orgOf(p), ctx.stores.clock.now());
    },
  });
  defineRoute(app, {
    method: "POST",
    url: "/v1/device/:user_code/approve",
    errorShape: "api",
    schema: { params: userCodeParams },
    handler: (ctx, { params }) => decide(ctx, params.user_code, "approve"),
  });
  defineRoute(app, {
    method: "POST",
    url: "/v1/device/:user_code/deny",
    errorShape: "api",
    schema: { params: userCodeParams },
    handler: (ctx, { params }) => decide(ctx, params.user_code, "deny"),
  });

  // IDN-021: a pending person has no install page (only device approval is open to them)
  defineRoute(app, {
    method: "POST",
    url: "/v1/install-nonce",
    errorShape: "api",
    handler: async (ctx) => {
      const p = await webPrincipal(ctx);
      const created = await oauth.createInstallNonce(
        ctx.stores,
        principalId(p),
        orgOf(p),
        ctx.stores.clock.now(),
      );
      return { status: 201, body: created, headers: NO_STORE };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
