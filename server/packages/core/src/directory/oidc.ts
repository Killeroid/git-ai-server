// Owned by T10. OIDC authorization code flow with PKCE for every provider in `oidc_providers` (09 section 10 G35
// items 2 to 4): `beginLogin` stores state, nonce and the PKCE verifier; `finishLogin` consumes the state once and
// lets openid-client validate the code exchange and the ID token (issuer, audience, nonce, signature via JWKS).
// Never logs a code, a state, a token or a secret.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import * as client from "openid-client";
import * as secrets from "../crypto.js";
import { AppError } from "../error.js";
import type { Stores } from "../stores.js";

/** States expire after 10 minutes (task step 1). */
export const STATE_TTL_MS = 10 * 60 * 1000;
/** The discovered `Configuration` is cached for 1 hour (task step 2). */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
export const ENTRA_PROVIDER_ID = "entra-default";
/** The cookie that binds a login state to the browser that started it (T10-R3), and its life in seconds. */
export const LOGIN_COOKIE = "gitai_login";
export const LOGIN_COOKIE_MAX_AGE_S = STATE_TTL_MS / 1000;

/** The codes of `/login?error=<code>` (task interface; T13 relies on them). `no_org` is the 09 section 4.1 code for a sign-in with no org. */
export type LoginErrorCode =
  "state_invalid" | "token_exchange_failed" | "id_token_invalid" | "account_disabled" | "no_org";

export interface OidcProvider {
  id: string;
  name: string;
  issuer_url: string;
  client_id: string;
  client_secret: string | null;
  scopes: string;
  email_claim: string;
  trust_email: boolean;
}

/** What a finished sign-in tells the caller about the person (claims only; the person is resolved by the caller). */
export interface OidcIdentity {
  provider_id: string;
  /** Entra: the `oid` claim; other providers: `sub`. */
  subject: string;
  /** lowercase */
  email: string;
  display_name: string;
  /** the `email_verified` claim, null when absent */
  email_verified: boolean | null;
  trust_email: boolean;
  return_to: string;
}

export function loginError(code: LoginErrorCode): AppError {
  return AppError.coded(400, code, code);
}

/** `return_to` must be a same-origin path: starts with `/`, not `//`, no backslash or control characters. */
export function sanitizeReturnTo(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw.length > 2048 || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  return /[\\\u0000-\u001f\u007f]/.test(raw) ? "/" : raw;
}

export function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

const ID_TOKEN_CODES = new Set([
  "OAUTH_JWT_CLAIM_COMPARISON_FAILED",
  "OAUTH_JWT_TIMESTAMP_CHECK_FAILED",
  "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED",
  "OAUTH_KEY_SELECTION_FAILED",
  "OAUTH_INVALID_RESPONSE",
  "OAUTH_PARSE_ERROR",
]);

/**
 * A failed `authorizationCodeGrant` is `id_token_invalid` when openid-client rejected a claim, the signature or the
 * shape of the response, and `token_exchange_failed` for everything else (the token request itself, a provider
 * error, the network). Suggested default of the task file's TypeScript notes.
 */
export function classifyGrantError(e: unknown): LoginErrorCode {
  if (e instanceof joseErrors.JOSEError) {
    return "id_token_invalid";
  }
  return e instanceof client.ClientError && e.code !== undefined && ID_TOKEN_CODES.has(e.code)
    ? "id_token_invalid"
    : "token_exchange_failed";
}

export async function loadProvider(stores: Stores, provider_id: string): Promise<OidcProvider> {
  const row = await stores.pg
    .selectFrom("oidc_providers")
    .selectAll()
    .where("id", "=", provider_id)
    .executeTakeFirst();
  if (row === undefined) {
    throw AppError.notFound("unknown sign-in provider");
  }
  const client_secret =
    row.id === ENTRA_PROVIDER_ID
      ? (stores.config.entra_client_secret?.reveal() ?? null)
      : row.client_secret_enc === null
        ? null
        : new TextDecoder().decode(secrets.open(stores.config, new Uint8Array(row.client_secret_enc)));
  return {
    id: row.id,
    name: row.name,
    issuer_url: row.issuer_url,
    client_id: row.client_id,
    client_secret,
    scopes: row.scopes,
    email_claim: row.email_claim,
    trust_email: row.trust_email,
  };
}

/** The provider of the org flagged `is_default` (`GET /auth/login`); null when it has none. */
export async function defaultProviderId(stores: Stores): Promise<string | null> {
  const row = await stores.pg
    .selectFrom("orgs")
    .select("oidc_provider_id")
    .where("is_default", "=", true)
    .executeTakeFirst();
  return row?.oidc_provider_id ?? null;
}

const jwkSets = new WeakMap<client.Configuration, ReturnType<typeof createRemoteJWKSet>>();

/** The ID token signature against the provider's JWKS (IDN-001); throws a jose error when it does not verify. */
async function verifySignature(
  config: client.Configuration,
  id_token: string | undefined,
  client_id: string,
): Promise<void> {
  const meta = config.serverMetadata();
  if (id_token === undefined || meta.jwks_uri === undefined) {
    throw new joseErrors.JWTInvalid("no ID token or no jwks_uri");
  }
  let keys = jwkSets.get(config);
  if (keys === undefined) {
    keys = createRemoteJWKSet(new URL(meta.jwks_uri));
    jwkSets.set(config, keys);
  }
  await jwtVerify(id_token, keys, {
    issuer: meta.issuer,
    audience: client_id,
    algorithms: allowedAlgorithms(meta.id_token_signing_alg_values_supported),
  });
}

const ASYMMETRIC = ["RS256", "PS256", "ES256"];

/**
 * The JWS algorithms accepted for an ID token (T10-R5): what the provider advertises, intersected with the asymmetric
 * list; never a symmetric algorithm (HS256 with the client secret) or `none`. Without a usable advertisement, the list.
 */
export function allowedAlgorithms(advertised: readonly string[] | undefined): string[] {
  const both = ASYMMETRIC.filter((a) => advertised?.includes(a) === true);
  return both.length > 0 ? both : ASYMMETRIC;
}

const discovered = new Map<string, { config: client.Configuration; expires_at: Date }>();

async function discover(stores: Stores, p: OidcProvider, now: Date): Promise<client.Configuration> {
  const key = createHash("sha256")
    .update(`${p.id}|${p.issuer_url}|${p.client_id}|${p.client_secret ?? ""}`)
    .digest("hex");
  const hit = discovered.get(key);
  if (hit !== undefined && hit.expires_at > now) {
    return hit.config;
  }
  // Plain-http authorities (the test mocks) need this; never in prod (task TypeScript notes).
  const insecure = stores.config.app_env !== "prod";
  const config = await client.discovery(
    new URL(p.issuer_url),
    p.client_id,
    p.client_secret === null ? undefined : { client_secret: p.client_secret },
    p.client_secret === null ? client.None() : client.ClientSecretPost(p.client_secret),
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to reach plain-http mock authorities; never in prod
    insecure ? { execute: [client.allowInsecureRequests] } : undefined,
  );
  discovered.set(key, { config, expires_at: new Date(now.getTime() + DISCOVERY_TTL_MS) });
  return config;
}

function redirectUri(stores: Stores): string {
  return `${stores.config.public_base_url.replace(/\/+$/, "")}/auth/callback`;
}

/** Stores a fresh login state and returns the authorize URL to redirect the browser to. */
export async function beginLogin(
  stores: Stores,
  provider_id: string,
  opts: { return_to: string | null | undefined; login_hint: string | null | undefined },
  now: Date,
): Promise<{ url: string; binding: string }> {
  const provider = await loadProvider(stores, provider_id);
  const config = await discover(stores, provider, now).catch((e: unknown) => {
    throw AppError.internal(e);
  });
  const state = client.randomState();
  const nonce = client.randomNonce();
  const verifier = client.randomPKCECodeVerifier();
  // the state is bound to the browser that started the login (T10-R3): its cookie value is stored hashed
  const binding = randomBytes(32).toString("base64url");
  await stores.pg.deleteFrom("oidc_login_states").where("expires_at", "<=", now).execute();
  await stores.pg
    .insertInto("oidc_login_states")
    .values({
      state_hash: hashState(state),
      provider_id: provider.id,
      nonce,
      pkce_verifier: verifier,
      binder_hash: hashState(binding),
      return_to: sanitizeReturnTo(opts.return_to),
      created_at: now,
      expires_at: new Date(now.getTime() + STATE_TTL_MS),
    })
    .execute();
  const params: Record<string, string> = {
    redirect_uri: redirectUri(stores),
    scope: provider.scopes,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  };
  if (typeof opts.login_hint === "string" && opts.login_hint !== "") {
    params.login_hint = opts.login_hint;
  }
  return { url: client.buildAuthorizationUrl(config, params).href, binding };
}

/** The login-binding cookie must be the one whose hash was stored with the state (constant-time compare). */
function bindingMatches(stored_hash: string | null, binding: string | undefined): boolean {
  if (stored_hash === null || binding === undefined || binding === "") {
    return false;
  }
  const a = Buffer.from(hashState(binding));
  const b = Buffer.from(stored_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

function claimString(claims: client.IDToken, name: string): string | null {
  const v = claims[name];
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * Completes a callback: consumes the state (single use, 10-minute lifetime), exchanges the code with the stored PKCE
 * verifier, validates the ID token with the stored nonce and reads the claims. Throws `AppError.coded(400, <code>)`
 * with a `LoginErrorCode` for every failure.
 */
export async function finishLogin(
  stores: Stores,
  query: Record<string, string | undefined>,
  binding: string | undefined,
  now: Date,
): Promise<OidcIdentity> {
  const state = query.state;
  if (state === undefined || state === "") {
    throw loginError("state_invalid");
  }
  const stored = await stores.pg
    .deleteFrom("oidc_login_states")
    .where("state_hash", "=", hashState(state))
    .returningAll()
    .executeTakeFirst();
  if (stored === undefined || stored.expires_at <= now || !bindingMatches(stored.binder_hash, binding)) {
    throw loginError("state_invalid");
  }
  const provider = await loadProvider(stores, stored.provider_id).catch(() => {
    throw loginError("state_invalid");
  });
  const current = new URL(redirectUri(stores));
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) {
      current.searchParams.set(k, v);
    }
  }
  let claims: client.IDToken | undefined;
  try {
    const config = await discover(stores, provider, now);
    const tokens = await client.authorizationCodeGrant(config, current, {
      pkceCodeVerifier: stored.pkce_verifier,
      expectedNonce: stored.nonce,
      expectedState: state,
      idTokenExpected: true,
    });
    claims = tokens.claims();
    // openid-client validates the claims; the signature of an ID token from the token endpoint is checked here too
    await verifySignature(config, tokens.id_token, provider.client_id);
  } catch (e) {
    stores.log.warn(
      { org_id: "platform", provider_id: provider.id, reason: e instanceof Error ? e.name : "unknown" },
      "oidc callback failed",
    );
    throw loginError(classifyGrantError(e));
  }
  if (claims === undefined) {
    throw loginError("id_token_invalid");
  }
  const subject = provider.id === ENTRA_PROVIDER_ID ? claimString(claims, "oid") : claimString(claims, "sub");
  const email = claimString(claims, provider.email_claim) ?? claimString(claims, "preferred_username");
  if (subject === null || !email?.includes("@")) {
    throw loginError("id_token_invalid");
  }
  const verified = claims.email_verified;
  return {
    provider_id: provider.id,
    subject,
    email: email.toLowerCase(),
    display_name: claimString(claims, "name") ?? email,
    email_verified: typeof verified === "boolean" ? verified : null,
    trust_email: provider.trust_email,
    return_to: stored.return_to ?? "/",
  };
}
