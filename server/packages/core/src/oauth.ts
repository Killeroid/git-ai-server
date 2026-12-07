// Owned by T11. The OAuth device flow, refresh and install nonce the stock git-ai CLI uses (05 section 2, IDN-013 to
// IDN-022), and the bearer lookup T12 calls. Every table here is deployment-level (09 section 10 G34 item 2): device
// codes, tokens and nonces carry no org. Codes, tokens and nonces are stored only as sha256 hex; the secrets exist in
// memory and in the HTTP response, never in the database or a log (IDN-017).
import { createHash, randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { sql } from "kysely";
import * as audit from "./audit.js";
import { withOrg, withPlatform, type Tx } from "./db/index.js";
import { AppError } from "./error.js";
import { newId, type Uuid } from "./ids.js";
import { jsonText, type JsonValue } from "./json.js";
import type { Stores } from "./stores.js";

export const CLIENT_IDS: readonly string[] = ["git-ai-cli", "gitai-otel-helper"];
/** The RFC 8628 grant type the CLI sends (05 section 2.2). */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const DEVICE_TTL_S = 900;
const DEVICE_INTERVAL_S = 5;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 7_776_000;
const NONCE_TTL_S = 3600;
const MAX_USER_CODE_TRIES = 5;
const DAY_MS = 24 * 3600 * 1000;
const PURGE_EVERY_MS = 3600 * 1000;
/** T11 review R1: failed user-code lookups a person may make per window; the next one is 429 `rate_limited`. */
const GUESS_LIMIT = 10;
const GUESS_WINDOW_MS = 15 * 60 * 1000;
/** T11 review R2: live (pending or approved, unexpired) device codes, deployment-wide. */
const MAX_LIVE_DEVICE_CODES = 1000;

/** 20 letters without vowels or look-alikes, so a code read aloud or typed cannot spell a word (owner, D54). */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const USER_CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;
const MAX_TOKEN_LENGTH = 4096;

/** The error codes of RFC 6749 and 8628 the CLI understands (05 section 2.2); the route answers each with 400. */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unsupported_grant_type"
  | "authorization_pending"
  | "slow_down"
  | "access_denied"
  | "expired_token";

export class OAuthError extends Error {
  readonly code: OAuthErrorCode;
  constructor(code: OAuthErrorCode) {
    super(code);
    this.name = "OAuthError";
    this.code = code;
  }
}

export interface IssuedTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  refresh_expires_in: number;
}

/** sha256 lowercase hex: how every token, device code and nonce is stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function isClientId(client_id: string): boolean {
  return CLIENT_IDS.includes(client_id);
}

/** `n` characters of `alphabet` from the OS RNG by rejection sampling, so every character is equally likely. */
function randomChars(alphabet: string, n: number): string {
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < n) {
    for (const byte of randomBytes(n)) {
      if (byte < limit && out.length < n) {
        out += alphabet.charAt(byte % alphabet.length);
      }
    }
  }
  return out;
}

/** `XXXX-XXXX` from a user's input (any case, dash optional), or null when it cannot be a user code. */
export function normalizeUserCode(raw: string): string | null {
  const s = raw.replace(/[\s-]/g, "").toUpperCase();
  return USER_CODE_SHAPE.test(s) ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}

// ---- housekeeping -------------------------------------------------------------------------------------

const lastPurge = new WeakMap<object, number>();

/**
 * Opportunistic cleanup, at most once an hour per process (a clock that moves backwards counts as due): device codes
 * older than a day, nonces used or expired for over a week, access-token rows expired for over a day, guess counters whose window is over. A failure
 * never fails the request that triggered it.
 */
async function purgeStale(stores: Stores, now: Date): Promise<void> {
  const last = lastPurge.get(stores.pg);
  const t = now.getTime();
  if (last !== undefined && t >= last && t - last < PURGE_EVERY_MS) {
    return;
  }
  lastPurge.set(stores.pg, t);
  try {
    await withPlatform(stores, async (tx) => {
      await tx
        .deleteFrom("oauth_device_codes")
        .where("created_at", "<", new Date(t - DAY_MS))
        .execute();
      const week_ago = new Date(t - 7 * DAY_MS);
      await tx
        .deleteFrom("install_nonces")
        .where((eb) => eb.or([eb("expires_at", "<", week_ago), eb("used_at", "<", week_ago)]))
        .execute();
      await tx
        .deleteFrom("oauth_access_tokens")
        .where("expires_at", "<", new Date(t - DAY_MS))
        .execute();
      await tx
        .deleteFrom("oauth_device_guesses")
        .where("window_start", "<", new Date(t - GUESS_WINDOW_MS))
        .execute();
    });
  } catch (e) {
    stores.log.warn(
      { org_id: "platform", err: e instanceof Error ? e.message : "unknown" },
      "oauth purge failed",
    );
  }
}

// ---- device codes -------------------------------------------------------------------------------------

export interface NewDeviceCode {
  device_code: string;
  user_code: string;
  expires_in: number;
  interval: number;
}

/** IDN-013: a pending device code, stored hashed, with a user code that is unique among all stored ones. */
export async function createDeviceCode(stores: Stores, now: Date): Promise<NewDeviceCode> {
  await purgeStale(stores, now);
  // soft cap (check, then insert): a burst can overshoot it by the number of concurrent requests
  const live = await stores.pg
    .selectFrom("oauth_device_codes")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("status", "in", ["pending", "approved"])
    .where("expires_at", ">", now)
    .executeTakeFirstOrThrow();
  if (Number(live.n) >= MAX_LIVE_DEVICE_CODES) {
    throw AppError.coded(429, "rate_limited", "too many device logins in progress, try again later");
  }
  const device_code = randomBytes(32).toString("base64url");
  const expires_at = new Date(now.getTime() + DEVICE_TTL_S * 1000);
  for (let attempt = 0; attempt < MAX_USER_CODE_TRIES; attempt += 1) {
    const s = randomChars(USER_CODE_ALPHABET, 8);
    const user_code = `${s.slice(0, 4)}-${s.slice(4)}`;
    const r = await stores.pg
      .insertInto("oauth_device_codes")
      .values({
        device_code_hash: hashToken(device_code),
        user_code,
        status: "pending",
        expires_at,
        interval_s: DEVICE_INTERVAL_S,
        created_at: now,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst();
    if (Number(r.numInsertedOrUpdatedRows) === 1) {
      return { device_code, user_code, expires_in: DEVICE_TTL_S, interval: DEVICE_INTERVAL_S };
    }
  }
  throw AppError.internal("no free user code after several tries");
}

export interface DeviceInfo {
  user_code: string;
  status: "pending" | "approved" | "denied";
  expires_at: string;
}

function liveStatus(status: string): status is DeviceInfo["status"] {
  return status === "pending" || status === "approved" || status === "denied";
}

/** The audit and counter writes of a person with no org run platform-scoped. */
function inScope<T>(stores: Stores, org: Uuid | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return org === null ? withPlatform(stores, fn) : withOrg(stores, org, fn);
}

/** R1: refuses (429) a person who already used up the window's failed lookups, even for a correct code. */
async function assertGuessBudget(stores: Stores, person_id: Uuid, now: Date): Promise<void> {
  const row = await stores.pg
    .selectFrom("oauth_device_guesses")
    .select(["window_start", "failures"])
    .where("person_id", "=", person_id)
    .executeTakeFirst();
  if (
    row !== undefined &&
    row.failures >= GUESS_LIMIT &&
    row.window_start.getTime() + GUESS_WINDOW_MS > now.getTime()
  ) {
    throw AppError.coded(429, "rate_limited", "too many wrong device codes, try again later");
  }
}

/**
 * R1: counts one failed lookup in a fixed window that starts at the first failure (one atomic upsert, so concurrent
 * failures get distinct counts). The failure that reaches the limit writes one `device.guess_failed` audit row: the
 * person only, never the guessed code. A success never resets the count.
 */
async function recordGuessFailure(
  stores: Stores,
  person_id: Uuid,
  org: Uuid | null,
  now: Date,
): Promise<void> {
  await inScope(stores, org, async (tx) => {
    const r = await sql<{ failures: number }>`
      INSERT INTO oauth_device_guesses (person_id, window_start, failures)
      VALUES (${person_id}, ${now}::timestamptz, 1)
      ON CONFLICT (person_id) DO UPDATE SET
        failures = CASE WHEN oauth_device_guesses.window_start + interval '15 minutes' <= ${now}::timestamptz
                        THEN 1 ELSE oauth_device_guesses.failures + 1 END,
        window_start = CASE WHEN oauth_device_guesses.window_start + interval '15 minutes' <= ${now}::timestamptz
                            THEN ${now}::timestamptz ELSE oauth_device_guesses.window_start END
      RETURNING failures`.execute(tx);
    if (r.rows[0]?.failures === GUESS_LIMIT) {
      await audit.record(tx, org, person_id, "device.guess_failed", person_id, {});
    }
  });
}

/** Runs one lookup under the guess budget: a 404 or 409 from it counts as a failed guess by `person_id`. */
async function guarded<T>(
  stores: Stores,
  person_id: Uuid,
  org: Uuid | null,
  now: Date,
  lookup: () => Promise<T>,
): Promise<T> {
  await assertGuessBudget(stores, person_id, now);
  try {
    return await lookup();
  } catch (e) {
    if (e instanceof AppError && (e.kind === "not_found" || e.kind === "conflict")) {
      await recordGuessFailure(stores, person_id, org, now);
    }
    throw e;
  }
}

/** IDN-014 AC3: 404 for a code that is unknown, expired or already collected (status `expired`). Counts as a guess (R1). */
export async function deviceInfo(
  stores: Stores,
  raw_user_code: string,
  person_id: Uuid,
  org: Uuid | null,
  now: Date,
): Promise<DeviceInfo> {
  return guarded(stores, person_id, org, now, async () => {
    const user_code = normalizeUserCode(raw_user_code);
    const row =
      user_code === null
        ? undefined
        : await stores.pg
            .selectFrom("oauth_device_codes")
            .select(["status", "expires_at"])
            .where("user_code", "=", user_code)
            .executeTakeFirst();
    if (user_code === null || row === undefined || row.expires_at <= now || !liveStatus(row.status)) {
      throw AppError.notFound("device code not found");
    }
    return { user_code, status: row.status, expires_at: row.expires_at.toISOString() };
  });
}

/**
 * IDN-014: binds a pending, unexpired code to `person_id` (approve) or refuses it (deny) and writes the audit row in
 * the approver's org (`org`; null when they have none). 404 for an unknown, expired or collected code, 409 when the
 * code was decided before. The row is locked, so two decisions cannot both win. Both failures count against the
 * person's guess budget (R1).
 */
export async function decideDevice(
  stores: Stores,
  raw_user_code: string,
  decision: "approve" | "deny",
  person_id: Uuid,
  org: Uuid | null,
  now: Date,
): Promise<void> {
  const user_code = await guarded(stores, person_id, org, now, async () => {
    const code = normalizeUserCode(raw_user_code);
    if (code === null) {
      throw AppError.notFound("device code not found");
    }
    await inScope(stores, org, async (tx) => {
      const row = await tx
        .selectFrom("oauth_device_codes")
        .select(["status", "expires_at"])
        .where("user_code", "=", code)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined || row.status === "expired" || row.expires_at <= now) {
        throw AppError.notFound("device code not found");
      }
      if (row.status !== "pending") {
        throw AppError.conflict("this device code was already decided");
      }
      await tx
        .updateTable("oauth_device_codes")
        .set(
          decision === "approve" ? { status: "approved", person_id, approved_at: now } : { status: "denied" },
        )
        .where("user_code", "=", code)
        .execute();
      await audit.record(tx, org, person_id, `device.${decision}`, code, {});
    });
    return code;
  });
  stores.log.info({ org_id: org ?? "platform", person_id, user_code, decision }, "device code decided");
}

// ---- tokens -------------------------------------------------------------------------------------------

interface Membership {
  org_id: string;
  org_name: string;
  org_slug: string;
  role: string;
  is_home: boolean;
}

/** The home org first (IDN-016), then the others by slug. */
async function membershipsOf(tx: Tx, person_id: Uuid): Promise<Membership[]> {
  const rows = await tx
    .selectFrom("org_memberships as m")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .select(["m.org_id", "o.name as org_name", "o.slug as org_slug", "m.role", "m.is_home"])
    .where("m.person_id", "=", person_id)
    .execute();
  return rows.sort((a, b) => Number(b.is_home) - Number(a.is_home) || a.org_slug.localeCompare(b.org_slug));
}

/** A new access JWT (HS256, IDN-016) for an active person; `invalid_grant` for an inactive or unknown one. */
async function mintAccessToken(
  stores: Stores,
  tx: Tx,
  person_id: Uuid,
  now: Date,
): Promise<{ jwt: string; expires_at: Date }> {
  const secret = stores.config.oauth_token_signing_secret;
  if (secret === null) {
    throw AppError.internal("OAUTH_TOKEN_SIGNING_SECRET is not set");
  }
  const person = await tx
    .selectFrom("people")
    .select(["primary_email", "display_name", "active"])
    .where("id", "=", person_id)
    .executeTakeFirst();
  if (!person?.active) {
    throw new OAuthError("invalid_grant");
  }
  const memberships = await membershipsOf(tx, person_id);
  const home = memberships.find((m) => m.is_home);
  const iat = Math.floor(now.getTime() / 1000);
  const jwt = await new SignJWT({
    email: person.primary_email,
    name: person.display_name,
    ...(home === undefined ? {} : { personal_org_id: home.org_id }),
    orgs: memberships.map((m) => ({
      org_id: m.org_id,
      org_name: m.org_name,
      org_slug: m.org_slug,
      role: m.role,
    })),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(stores.config.public_base_url)
    .setSubject(person_id)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ACCESS_TTL_S)
    .setJti(newId())
    .sign(new TextEncoder().encode(secret.reveal()));
  return { jwt, expires_at: new Date((iat + ACCESS_TTL_S) * 1000) };
}

/**
 * IDN-016, IDN-017, IDN-019: a token pair for an active person. Call it inside a `withPlatform` transaction so the
 * grant that earned it (a used device code or nonce) commits or rolls back with it. `client_info` is stored on the
 * token row (user agent, distinct id, client id; no secrets).
 */
export async function issueTokens(
  stores: Stores,
  tx: Tx,
  person_id: Uuid,
  client_info: JsonValue,
  now: Date,
): Promise<IssuedTokens> {
  const access = await mintAccessToken(stores, tx, person_id, now);
  const refresh_token = `grt_${randomChars(BASE62, 40)}`;
  const id = newId();
  await tx
    .insertInto("oauth_tokens")
    .values({
      id,
      person_id,
      access_hash: hashToken(access.jwt),
      refresh_hash: hashToken(refresh_token),
      access_expires_at: access.expires_at,
      refresh_expires_at: new Date(now.getTime() + REFRESH_TTL_S * 1000),
      client_info: sql`${jsonText(client_info)}::jsonb`,
      created_at: now,
    })
    .execute();
  await tx
    .insertInto("oauth_access_tokens")
    .values({
      access_hash: hashToken(access.jwt),
      token_id: id,
      expires_at: access.expires_at,
      created_at: now,
    })
    .execute();
  stores.log.info({ org_id: "platform", person_id }, "oauth tokens issued");
  return {
    access_token: access.jwt,
    refresh_token,
    expires_in: ACCESS_TTL_S,
    refresh_expires_in: REFRESH_TTL_S,
  };
}

type DeviceOutcome = { tokens: IssuedTokens } | { error: OAuthErrorCode };

/**
 * IDN-015: one poll of the device grant. The row is locked for the poll, so concurrent polls of an approved code
 * issue tokens once. `pending` answers record the poll time for `slow_down`; an approved code becomes `expired`
 * (single use) in the same transaction as its tokens.
 */
export async function exchangeDeviceCode(
  stores: Stores,
  device_code: string,
  client_info: JsonValue,
  now: Date,
): Promise<IssuedTokens> {
  const outcome = await withPlatform(stores, async (tx): Promise<DeviceOutcome> => {
    const hash = hashToken(device_code);
    const row = await tx
      .selectFrom("oauth_device_codes")
      .select(["status", "expires_at", "interval_s", "last_polled_at", "person_id"])
      .where("device_code_hash", "=", hash)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) {
      return { error: "invalid_grant" };
    }
    if (row.status === "expired" || row.expires_at <= now) {
      return { error: "expired_token" };
    }
    if (row.status === "denied") {
      return { error: "access_denied" };
    }
    if (row.status === "pending") {
      if (
        row.last_polled_at !== null &&
        now.getTime() - row.last_polled_at.getTime() < row.interval_s * 1000
      ) {
        return { error: "slow_down" };
      }
      await tx
        .updateTable("oauth_device_codes")
        .set({ last_polled_at: now })
        .where("device_code_hash", "=", hash)
        .execute();
      return { error: "authorization_pending" };
    }
    if (row.status !== "approved" || row.person_id === null) {
      return { error: "invalid_grant" };
    }
    await tx
      .updateTable("oauth_device_codes")
      .set({ status: "expired" })
      .where("device_code_hash", "=", hash)
      .execute();
    return { tokens: await issueTokens(stores, tx, row.person_id, client_info, now) };
  });
  if ("error" in outcome) {
    throw new OAuthError(outcome.error);
  }
  return outcome.tokens;
}

/**
 * IDN-018: a new access token for a live refresh token. The refresh token is not rotated (09 section 10 B1: the CLI
 * may refresh from two processes at once), so it is returned as sent with its remaining lifetime, and every access
 * token issued from it keeps its own `oauth_access_tokens` row. `invalid_grant` for an unknown, expired or revoked
 * refresh token or an inactive person.
 */
export async function refreshTokens(stores: Stores, refresh_token: string, now: Date): Promise<IssuedTokens> {
  return withPlatform(stores, async (tx) => {
    const row = await tx
      .selectFrom("oauth_tokens as t")
      .innerJoin("people as p", "p.id", "t.person_id")
      .select(["t.id", "t.person_id", "t.refresh_expires_at"])
      .where("t.refresh_hash", "=", hashToken(refresh_token))
      .where("t.revoked_at", "is", null)
      .where("t.refresh_expires_at", ">", now)
      .where("p.active", "=", true)
      .executeTakeFirst();
    if (row === undefined) {
      throw new OAuthError("invalid_grant");
    }
    const access = await mintAccessToken(stores, tx, row.person_id, now);
    await tx
      .insertInto("oauth_access_tokens")
      .values({
        access_hash: hashToken(access.jwt),
        token_id: row.id,
        expires_at: access.expires_at,
        created_at: now,
      })
      .execute();
    await tx
      .updateTable("oauth_tokens")
      .set({ access_expires_at: access.expires_at })
      .where("id", "=", row.id)
      .execute();
    stores.log.info({ org_id: "platform", person_id: row.person_id }, "oauth access token refreshed");
    return {
      access_token: access.jwt,
      refresh_token,
      expires_in: ACCESS_TTL_S,
      refresh_expires_in: Math.max(1, Math.floor((row.refresh_expires_at.getTime() - now.getTime()) / 1000)),
    };
  });
}

// ---- install nonce ------------------------------------------------------------------------------------

/** IDN-021: a single-use nonce for `person_id`, valid for an hour; only its hash is stored. Audit-logged in `org`. */
export async function createInstallNonce(
  stores: Stores,
  person_id: Uuid,
  org: Uuid | null,
  now: Date,
): Promise<{ nonce: string; expires_at: string }> {
  const nonce = randomBytes(32).toString("base64url");
  const expires_at = new Date(now.getTime() + NONCE_TTL_S * 1000);
  const run = async (tx: Tx): Promise<void> => {
    await tx
      .insertInto("install_nonces")
      .values({ nonce_hash: hashToken(nonce), person_id, expires_at, created_at: now })
      .execute();
    await audit.record(tx, org, person_id, "install_nonce.create", person_id, {});
  };
  await (org === null ? withPlatform(stores, run) : withOrg(stores, org, run));
  return { nonce, expires_at: expires_at.toISOString() };
}

/**
 * IDN-022: tokens for the person a nonce is bound to. The nonce is marked used by one conditional update, so of any
 * number of concurrent exchanges exactly one succeeds; a nonce whose person is inactive stays unused (the
 * transaction rolls back) and is refused.
 */
export async function exchangeInstallNonce(
  stores: Stores,
  nonce: string,
  client_info: JsonValue,
  now: Date,
): Promise<IssuedTokens> {
  return withPlatform(stores, async (tx) => {
    const row = await tx
      .updateTable("install_nonces")
      .set({ used_at: now })
      .where("nonce_hash", "=", hashToken(nonce))
      .where("used_at", "is", null)
      .where("expires_at", ">", now)
      .returning("person_id")
      .executeTakeFirst();
    if (row === undefined) {
      throw new OAuthError("invalid_grant");
    }
    return issueTokens(stores, tx, row.person_id, client_info, now);
  });
}

// ---- bearer lookup ------------------------------------------------------------------------------------

/**
 * IDN-017, 09 section 10 B1, G1: the active person of a live access token. The sha256 of the token must match an
 * `oauth_access_tokens` row that has not expired, whose `oauth_tokens` row is not revoked; the JWT's own signature
 * is not what is trusted, so a correctly signed token that was never issued has no row and gets null.
 */
export async function personForAccessToken(stores: Stores, token: string, now: Date): Promise<Uuid | null> {
  if (token === "" || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }
  const row = await stores.pg
    .selectFrom("oauth_access_tokens as a")
    .innerJoin("oauth_tokens as t", "t.id", "a.token_id")
    .innerJoin("people as p", "p.id", "t.person_id")
    .select("t.person_id")
    .where("a.access_hash", "=", hashToken(token))
    .where("a.expires_at", ">", now)
    .where("t.revoked_at", "is", null)
    .where("p.active", "=", true)
    .executeTakeFirst();
  return row?.person_id ?? null;
}
