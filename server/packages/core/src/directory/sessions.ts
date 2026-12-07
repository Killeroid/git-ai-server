// Owned by T10. Server-side web sessions (09 section 3.2 `web_sessions`, IDN-008): the cookie holds 32 random bytes,
// base64url without padding; the database holds only the sha256 hex of it. `web_sessions` is deployment-level.
import { createHash, randomBytes } from "node:crypto";
import type { Uuid } from "../ids.js";
import type { Stores } from "../stores.js";

export const SESSION_COOKIE = "gitai_session";
/** Absolute lifetime: 12 hours (task context). */
export const SESSION_TTL_MS = 12 * 3600 * 1000;
/** Cookie `Max-Age` in seconds. */
export const SESSION_MAX_AGE_S = SESSION_TTL_MS / 1000;

const COOKIE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

function hashOf(cookie_value: string): string {
  return createHash("sha256").update(cookie_value).digest("hex");
}

/** Deletes the sessions that have expired (T10-R8); run at every login and by the directory sync. */
export async function purgeExpiredSessions(stores: Stores, now: Date): Promise<number> {
  const r = await stores.pg.deleteFrom("web_sessions").where("expires_at", "<=", now).executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** Creates the session and returns the cookie value (shown once; only its hash is stored). */
export async function createSession(
  stores: Stores,
  org: Uuid,
  person_id: Uuid,
  user_agent: string | null,
  now: Date,
): Promise<string> {
  await purgeExpiredSessions(stores, now);
  const value = randomBytes(32).toString("base64url");
  await stores.pg
    .insertInto("web_sessions")
    .values({
      id_hash: hashOf(value),
      person_id,
      created_at: now,
      expires_at: new Date(now.getTime() + SESSION_TTL_MS),
      user_agent: user_agent === null ? null : user_agent.slice(0, 512),
    })
    .execute();
  stores.log.info({ org_id: org, person_id }, "web session created");
  return value;
}

/** The person of a live session (active person, not revoked, not expired), else null. */
export async function sessionPerson(stores: Stores, cookie_value: string, now: Date): Promise<Uuid | null> {
  if (!COOKIE_SHAPE.test(cookie_value)) {
    return null;
  }
  const row = await stores.pg
    .selectFrom("web_sessions as s")
    .innerJoin("people as p", "p.id", "s.person_id")
    .select("s.person_id")
    .where("s.id_hash", "=", hashOf(cookie_value))
    .where("s.revoked_at", "is", null)
    .where("s.expires_at", ">", now)
    .where("p.active", "=", true)
    .executeTakeFirst();
  return row?.person_id ?? null;
}

/** Sets `revoked_at` once; revoking again changes nothing. */
export async function revokeSession(stores: Stores, cookie_value: string, now: Date): Promise<void> {
  if (!COOKIE_SHAPE.test(cookie_value)) {
    return;
  }
  await stores.pg
    .updateTable("web_sessions")
    .set({ revoked_at: now })
    .where("id_hash", "=", hashOf(cookie_value))
    .where("revoked_at", "is", null)
    .execute();
}
