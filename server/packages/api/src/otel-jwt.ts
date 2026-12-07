// Owned by T19. OTel JWTs (09 section 10 G33, T19 task file step 1): the RS256 signing key read from
// OTEL_JWT_PRIVATE_KEY_PATH, its `kid` and JWKS entry, the claims, and verification against the `signing_keys` rows.
// No package beyond `jose` and `node:crypto` (09 section 10 A7).
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AppError, newId, type Config, type Stores, type Uuid } from "@gitai/core";
import { createLocalJWKSet, jwtVerify, SignJWT } from "jose";
import { z } from "zod";

export const OTEL_AUDIENCE = "gitai-otel";
/** A retired key stays in the JWKS, and its tokens stay valid, this long after `retired_at` (09 section 10 G33). */
export const RETIRED_KEY_GRACE_MS = 2 * 3600 * 1000;
/** `nbf` is this many seconds before `iat` (clock skew, T19 "Rules and edge cases"). */
const NOT_BEFORE_SKEW_S = 30;
/** `signing_keys` rows are cached this long by the verifier; an unknown `kid` refreshes the cache at most every 5 s. */
const KEY_CACHE_MS = 60_000;
const KEY_REFRESH_MIN_MS = 5_000;
const RSA_BITS = [2048, 3072];

export interface OtelClaims {
  iss: string;
  aud: string;
  sub: string;
  email: string;
  org_id?: Uuid;
  pending?: true;
  iat: number;
  nbf: number;
  exp: number;
  jti: Uuid;
}

const publicJwkSchema = z.object({ kty: z.literal("RSA"), n: z.string().min(1), e: z.string().min(1) });
export type PublicJwk = z.infer<typeof publicJwkSchema>;

export interface OtelKey {
  kid: string;
  jwk: PublicJwk;
  sign(claims: OtelClaims): Promise<string>;
}

/** The `signing_keys` columns the JWKS and the verifier need. */
export interface KeyRow {
  kid: string;
  public_jwk: unknown;
  retired_at: Date | null;
}

/** What the proxy needs from a verified token. */
export interface VerifiedOtelToken {
  sub: string;
  email: string;
  org_id: Uuid | null;
  pending: boolean;
  jti: string;
}

/** `PUBLIC_BASE_URL` without a trailing slash: the one place that normalises it for `iss`, `issuer` and the URLs. */
export function baseUrl(config: Pick<Config, "public_base_url">): string {
  return config.public_base_url.replace(/\/+$/, "");
}

/** Reads the PEM (PKCS#8 or PKCS#1, RSA 2048 or 3072 bits); the message names the variable, never the key. */
export async function loadOtelKey(path: string): Promise<OtelKey> {
  let priv: KeyObject;
  try {
    priv = createPrivateKey(await readFile(path));
  } catch {
    throw AppError.coded(
      500,
      "internal",
      `OTEL_JWT_PRIVATE_KEY_PATH: cannot read an RSA private key from ${path}`,
    );
  }
  const bits = priv.asymmetricKeyDetails?.modulusLength;
  if (priv.asymmetricKeyType !== "rsa" || bits === undefined || !RSA_BITS.includes(bits)) {
    throw AppError.coded(
      500,
      "internal",
      "OTEL_JWT_PRIVATE_KEY_PATH: the key must be RSA, 2048 or 3072 bits",
    );
  }
  const pub = createPublicKey(priv);
  const jwk = publicJwkSchema.parse(pub.export({ format: "jwk" }));
  const der = pub.export({ type: "spki", format: "der" });
  const kid = createHash("sha256").update(der).digest().subarray(0, 16).toString("base64url");
  return {
    kid,
    jwk: { kty: "RSA", n: jwk.n, e: jwk.e },
    async sign(claims) {
      try {
        return await new SignJWT({ ...claims })
          .setProtectedHeader({ alg: "RS256", typ: "JWT", kid })
          .sign(priv);
      } catch (cause) {
        throw AppError.internal(cause);
      }
    },
  };
}

/** The claims of a token for `subject` issued at `now` (09 section 10 G33; T19 task file "Interfaces you provide"). */
export function buildClaims(
  config: Config,
  subject: { sub: string; email: string; org_id?: Uuid; pending?: true },
  now: Date,
  ttl_seconds: number,
): OtelClaims {
  const iat = Math.floor(now.getTime() / 1000);
  return {
    iss: baseUrl(config),
    aud: OTEL_AUDIENCE,
    sub: subject.sub,
    email: subject.email.toLowerCase(),
    ...(subject.org_id === undefined ? {} : { org_id: subject.org_id }),
    ...(subject.pending === true ? { pending: true as const } : {}),
    iat,
    nbf: iat - NOT_BEFORE_SKEW_S,
    exp: iat + ttl_seconds,
    jti: newId(),
  };
}

function toJwks(rows: KeyRow[]): ({ kty: "RSA"; use: "sig"; alg: "RS256"; kid: string } & PublicJwk)[] {
  return rows.flatMap((r) => {
    const jwk = publicJwkSchema.safeParse(r.public_jwk);
    return jwk.success
      ? [
          {
            kty: "RSA" as const,
            use: "sig" as const,
            alg: "RS256" as const,
            kid: r.kid,
            n: jwk.data.n,
            e: jwk.data.e,
          },
        ]
      : [];
  });
}

/** `{"keys":[...]}` of the given rows (09 section 10 F1, T19 task file "Interfaces you provide"). */
export function jwksDocument(rows: KeyRow[]): { keys: ReturnType<typeof toJwks> } {
  return { keys: toJwks(rows) };
}

function isLive(row: KeyRow, now: Date): boolean {
  return row.retired_at === null || row.retired_at.getTime() > now.getTime() - RETIRED_KEY_GRACE_MS;
}

/** All rows whose key is still live at `now`: not retired, or retired less than 2 h ago. */
export async function liveKeyRows(stores: Stores, now: Date): Promise<KeyRow[]> {
  const rows = await stores.pg
    .selectFrom("signing_keys")
    .select(["kid", "public_jwk", "retired_at"])
    .orderBy("created_at")
    .execute();
  return rows.filter((r) => isLive(r, now));
}

const signers = new WeakMap<Stores, Promise<OtelKey>>();

/**
 * The signing key of this deployment, loaded once from `config.otel_jwt_private_key_path` and upserted into
 * `signing_keys` (deployment-level; the private key is stored nowhere else). Running it again changes nothing.
 */
export function otelKey(stores: Stores): Promise<OtelKey> {
  const cached = signers.get(stores);
  if (cached !== undefined) {
    return cached;
  }
  const path = stores.config.otel_jwt_private_key_path;
  const loading = (
    path === null
      ? Promise.reject(AppError.coded(500, "internal", "OTEL_JWT_PRIVATE_KEY_PATH is not set"))
      : loadOtelKey(path)
  ).then(async (key) => {
    // a kid that was retired stays retired: a pod started with an old PEM must not bring it back (rotation runbook, T43)
    const known = await stores.pg
      .selectFrom("signing_keys")
      .select("retired_at")
      .where("kid", "=", key.kid)
      .executeTakeFirst();
    if (known?.retired_at != null) {
      throw AppError.coded(
        500,
        "internal",
        `OTEL_JWT_PRIVATE_KEY_PATH names a key (kid ${key.kid}) that was retired; deploy the current key, never roll back to a retired one`,
      );
    }
    await stores.pg
      .insertInto("signing_keys")
      .values({ kid: key.kid, alg: "RS256", public_jwk: key.jwk, created_at: stores.clock.now() })
      .onConflict((oc) => oc.column("kid").doNothing())
      .execute();
    return key;
  });
  signers.set(stores, loading);
  loading.catch(() => {
    signers.delete(stores); // a failed start is retried by the next call
  });
  return loading;
}

interface KeyCache {
  rows: KeyRow[];
  at: number;
}
const caches = new WeakMap<Stores, KeyCache>();

async function cachedRows(stores: Stores, now: Date, force: boolean): Promise<KeyRow[]> {
  const hit = caches.get(stores);
  const age = hit === undefined ? Infinity : now.getTime() - hit.at;
  const limit = force ? KEY_REFRESH_MIN_MS : KEY_CACHE_MS;
  if (hit !== undefined && age >= 0 && age < limit) {
    return hit.rows;
  }
  const rows = await stores.pg
    .selectFrom("signing_keys")
    .select(["kid", "public_jwk", "retired_at"])
    .execute();
  caches.set(stores, { rows, at: now.getTime() });
  return rows;
}

const payloadSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  org_id: z.uuid().optional(),
  pending: z.literal(true).optional(),
  jti: z.string().min(1),
});

async function verifyWith(stores: Stores, token: string, now: Date, rows: KeyRow[]): Promise<unknown> {
  const keys = toJwks(rows.filter((r) => isLive(r, now)));
  const { payload } = await jwtVerify(token, createLocalJWKSet({ keys }), {
    issuer: baseUrl(stores.config),
    audience: OTEL_AUDIENCE,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "nbf", "iat", "sub", "jti"],
    currentDate: now,
  });
  return payload;
}

/**
 * Verifies an OTel JWT locally: RS256, `iss`, `aud`, `exp`, `nbf`, and a `kid` in `signing_keys` that is not retired
 * more than 2 h ago. The rows are cached for 60 s; no database call otherwise. Anything else is 401 `unauthenticated`.
 */
export async function verifyOtelToken(stores: Stores, token: string): Promise<VerifiedOtelToken> {
  const now = stores.clock.now();
  let payload: unknown;
  try {
    payload = await verifyWith(stores, token, now, await cachedRows(stores, now, false));
  } catch {
    try {
      // a key created by another pod since the last refresh
      payload = await verifyWith(stores, token, now, await cachedRows(stores, now, true));
    } catch {
      throw AppError.unauthenticated();
    }
  }
  const claims = payloadSchema.safeParse(payload);
  if (!claims.success) {
    throw AppError.unauthenticated();
  }
  return {
    sub: claims.data.sub,
    email: claims.data.email,
    org_id: claims.data.org_id ?? null,
    pending: claims.data.pending === true,
    jti: claims.data.jti,
  };
}
