// Owned by T19 (09 section 4.2, 10 F1, G33, G35 item 7; docs/tasks/T19-otel-user-tokens.md).
// `POST /v1/otel/token` (a short-lived RS256 OTel JWT for a signed-in person), `GET /.well-known/jwks.json` and
// `GET /.well-known/openid-configuration` (what the collector's `oidc` authenticator and the proxy validate with).
import { AppError, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { allowPending, cliPrincipal, defineRoute, type HttpReply } from "../route.js";
import type { AppState } from "../state.js";
import { baseUrl, buildClaims, jwksDocument, liveKeyRows, otelKey } from "../otel-jwt.js";

/** At most this many tokens per person per window, in memory per api pod (T19 step 2; confirmed by the owner, D56). */
const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 3600 * 1000;
const RETRY_AFTER_S = "60";
const JWKS_CACHE_CONTROL = "public, max-age=300";

const issued = new Map<Uuid, number[]>();
let tokensIssued = 0;

/** True and the call is counted, or false when `person` has used up the window. */
function takeSlot(person: Uuid, now: Date): boolean {
  const since = now.getTime() - RATE_WINDOW_MS;
  const recent = (issued.get(person) ?? []).filter((t) => t > since);
  if (recent.length >= RATE_LIMIT) {
    issued.set(person, recent);
    return false;
  }
  recent.push(now.getTime());
  issued.set(person, recent);
  if (issued.size > 10_000) {
    for (const [id, times] of issued) {
      if (times.every((t) => t <= since)) {
        issued.delete(id);
      }
    }
  }
  return true;
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/v1/otel/token",
    errorShape: "api",
    handler: async (ctx): Promise<HttpReply<unknown> | { token: string; expires_at: string }> => {
      const { stores } = ctx;
      const p = await allowPending(cliPrincipal)(ctx);
      if (p.kind !== "user" && p.kind !== "pending") {
        throw AppError.forbidden("sign in with git-ai login to get an OTel token");
      }
      const person = await stores.pg
        .selectFrom("people")
        .select(["primary_email", "active"])
        .where("id", "=", p.person_id)
        .executeTakeFirst();
      if (!person?.active) {
        throw AppError.forbidden("this account is not active");
      }
      const org_id = p.kind === "pending" ? p.org_id : (p.org?.org_id ?? null);
      if (org_id === null) {
        throw AppError.coded(403, "no_org", "no organisation for this person");
      }
      const now = stores.clock.now();
      if (!takeSlot(p.person_id, now)) {
        return {
          status: 429,
          headers: { "retry-after": RETRY_AFTER_S },
          body: { error: { code: "rate_limited", message: "too many OTel tokens requested; retry later" } },
        };
      }
      const claims = buildClaims(
        stores.config,
        {
          sub: p.person_id,
          email: person.primary_email,
          org_id,
          ...(p.kind === "pending" ? { pending: true as const } : {}),
        },
        now,
        stores.config.otel_token_ttl_seconds,
      );
      const token = await (await otelKey(stores)).sign(claims);
      tokensIssued += 1;
      ctx.log.debug(
        { org_id, person_id: p.person_id, jti: claims.jti, issued: tokensIssued },
        "otel token issued",
      );
      return { token, expires_at: new Date(claims.exp * 1000).toISOString() };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/.well-known/jwks.json",
    errorShape: "api",
    handler: async (ctx): Promise<HttpReply<unknown>> => {
      await otelKey(ctx.stores); // the current key is always listed, also on the first request after a start
      const rows = await liveKeyRows(ctx.stores, ctx.stores.clock.now());
      return { status: 200, headers: { "cache-control": JWKS_CACHE_CONTROL }, body: jwksDocument(rows) };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/.well-known/openid-configuration",
    errorShape: "api",
    handler: (ctx) => {
      const issuer = baseUrl(ctx.stores.config);
      return Promise.resolve({
        issuer,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        token_endpoint: `${issuer}/v1/otel/token`,
        authorization_endpoint: `${issuer}/device`,
        response_types_supported: ["token"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    },
  });
}

/** Reads the signing key and registers it in `signing_keys`; a missing or unreadable key fails startup (T19 step 1). */
export async function onStartup(state: AppState): Promise<void> {
  await otelKey(state.stores);
}
