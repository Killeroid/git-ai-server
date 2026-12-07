// Owned by T10 (09 section 4.2): web sign-in with Entra or another OIDC provider, dev login, logout and the session.
// Keep `routes` and `onStartup` exported.
import { fastifyCookie as cookie } from "@fastify/cookie";
import { AppError, directory, personId } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { allowPending, defineRoute, type HttpReply, type RequestCtx, webPrincipal } from "../route.js";
import type { AppState } from "../state.js";

const COOKIE = directory.SESSION_COOKIE;
const EMPTY = Buffer.alloc(0);
/** The codes of `/login?error=<code>` (the task interface plus the 09 section 4.1 `no_org`). */
const LOGIN_CODES = new Set([
  "state_invalid",
  "token_exchange_failed",
  "id_token_invalid",
  "account_disabled",
  "no_org",
]);

function setCookie(value: string): string {
  return cookie.serialize(COOKIE, value, {
    httpOnly: true,
    secure: true, // PUBLIC_BASE_URL is https in every environment (the CLI refuses plain http), so the flag is always on
    sameSite: "lax",
    path: "/",
    maxAge: directory.SESSION_MAX_AGE_S,
  });
}

function clearCookie(): string {
  return cookie.serialize(COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
    expires: new Date(0),
  });
}

/** The cookie that binds a login to the browser that started it: only `/auth`, ten minutes (T10-R3). */
function loginCookie(value: string, maxAge: number): string {
  return cookie.serialize(directory.LOGIN_COOKIE, value, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/auth",
    maxAge,
    ...(maxAge === 0 ? { expires: new Date(0) } : {}),
  });
}

function redirect(location: string, cookies: string[] = []): HttpReply<never> {
  return {
    status: 302,
    body: EMPTY,
    headers: cookies.length === 0 ? { location } : { location, "set-cookie": cookies },
  };
}

function orgHeader(ctx: RequestCtx): string | null {
  const h = ctx.req.headers["x-gitai-org"];
  return typeof h === "string" && h !== "" ? h : null;
}

function userAgent(ctx: RequestCtx): string | null {
  const ua = ctx.req.headers["user-agent"];
  return typeof ua === "string" ? ua : null;
}

const loginQuery = z.object({ return_to: z.string().optional(), login_hint: z.string().max(320).optional() });
const providerParams = z.object({ provider_id: z.string() });

const callbackQuery = z.record(z.string(), z.union([z.string(), z.array(z.string())]));

function firstStrings(q: z.infer<typeof callbackQuery>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(q).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
}

export function routes(app: FastifyInstance, state: AppState): void {
  const graph = directory.GraphClient.fromConfig(state.config);

  // IDN-001: start the default org's provider
  defineRoute(app, {
    method: "GET",
    url: "/auth/login",
    errorShape: "api",
    schema: { query: loginQuery },
    handler: async (ctx, { query }) => {
      const provider = await directory.defaultProviderId(ctx.stores);
      if (provider === null) {
        throw AppError.notFound("no sign-in provider is configured");
      }
      const started = await directory.beginLogin(
        ctx.stores,
        provider,
        { return_to: query.return_to, login_hint: query.login_hint },
        ctx.stores.clock.now(),
      );
      return redirect(started.url, [loginCookie(started.binding, directory.LOGIN_COOKIE_MAX_AGE_S)]);
    },
  });

  // IDN-042: start any provider, with an optional login hint
  defineRoute(app, {
    method: "GET",
    url: "/auth/oidc/:provider_id/login",
    errorShape: "api",
    schema: { query: loginQuery, params: providerParams },
    handler: async (ctx, { query, params }) => {
      const started = await directory.beginLogin(
        ctx.stores,
        params.provider_id,
        { return_to: query.return_to, login_hint: query.login_hint },
        ctx.stores.clock.now(),
      );
      return redirect(started.url, [loginCookie(started.binding, directory.LOGIN_COOKIE_MAX_AGE_S)]);
    },
  });

  // IDN-001, IDN-002, IDN-007: one callback for every provider; a failure is a redirect with a code
  defineRoute(app, {
    method: "GET",
    url: "/auth/callback",
    errorShape: "api",
    handler: async (ctx) => {
      const now = ctx.stores.clock.now();
      try {
        const identity = await directory.finishLogin(
          ctx.stores,
          firstStrings(callbackQuery.parse(ctx.req.query)),
          ctx.req.cookies[directory.LOGIN_COOKIE],
          now,
        );
        const person = await directory.completeSignIn(ctx.stores, graph, identity, now);
        const value = await directory.createSession(
          ctx.stores,
          ctx.stores.config.default_org_id,
          person,
          userAgent(ctx),
          now,
        );
        ctx.log.info({ org_id: "platform", person_id: person, provider_id: identity.provider_id }, "sign-in");
        return redirect(identity.return_to, [loginCookie("", 0), setCookie(value)]);
      } catch (e) {
        if (e instanceof AppError && LOGIN_CODES.has(e.code)) {
          ctx.log.info({ org_id: "platform", code: e.code }, "sign-in refused");
          return redirect(`/login?error=${e.code}`, [loginCookie("", 0)]);
        }
        throw e;
      }
    },
  });

  // IDN-008
  defineRoute(app, {
    method: "POST",
    url: "/auth/logout",
    errorShape: "api",
    handler: async (ctx) => {
      await allowPending(webPrincipal)(ctx); // CSRF header and a live session; a pending person may sign out
      const cookie_value = ctx.req.cookies[COOKIE];
      if (cookie_value !== undefined) {
        await directory.revokeSession(ctx.stores, cookie_value, ctx.stores.clock.now());
      }
      return { status: 204, body: EMPTY, headers: { "set-cookie": clearCookie() } };
    },
  });

  // IDN-011: only with DEV_AUTH=1 and APP_ENV dev or test
  defineRoute(app, {
    method: "POST",
    url: "/auth/dev-login",
    errorShape: "api",
    handler: async (ctx, { body }) => {
      const c = ctx.stores.config;
      if (!c.dev_auth || (c.app_env !== "dev" && c.app_env !== "test")) {
        throw AppError.notFound("not found");
      }
      const parsed = directory.devLoginBody.safeParse(body);
      if (!parsed.success) {
        throw AppError.invalidRequest(
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        );
      }
      const now = ctx.stores.clock.now();
      const person = await directory.devLogin(ctx.stores, parsed.data, now);
      const value = await directory.createSession(ctx.stores, c.default_org_id, person, userAgent(ctx), now);
      const info = await directory.sessionInfo(ctx.stores, person, orgHeader(ctx));
      return { status: 200, body: info, headers: { "set-cookie": setCookie(value) } };
    },
  });

  // IDN-009, PRV-001: pending people may call it (the web app shows /pending)
  defineRoute(app, {
    method: "GET",
    url: "/v1/session",
    errorShape: "api",
    handler: async (ctx) => {
      const p = await allowPending(webPrincipal)(ctx);
      const person_id = personId(p);
      if (person_id === null) {
        throw AppError.unauthenticated();
      }
      return directory.sessionInfo(ctx.stores, person_id, orgHeader(ctx));
    },
  });

  // IDN-042
  defineRoute(app, {
    method: "POST",
    url: "/auth/discover",
    errorShape: "api",
    schema: { body: z.object({ email: z.email() }) },
    handler: (ctx, { body }) => directory.discover(ctx.stores, body.email.toLowerCase()),
  });
}

/** IDN-012: `DEV_AUTH=1` in prod stops startup; then the hourly directory sync loop starts (IDN-006). */
export function onStartup(state: AppState): Promise<void> {
  if (state.config.app_env === "prod" && state.config.dev_auth) {
    return Promise.reject(AppError.coded(500, "internal", "DEV_AUTH must not be enabled when APP_ENV=prod"));
  }
  directory.startSyncLoop(state.stores, directory.GraphClient.fromConfig(state.config));
  return Promise.resolve();
}
