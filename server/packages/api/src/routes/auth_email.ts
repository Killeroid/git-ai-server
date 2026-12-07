// Owned by T48 (09 section 4.2, 10 G35 items 4 and 10, G36 item 14; IDN-045, IDN-046, IDN-047). Sign-in by an emailed
// one-time code, for orgs without a directory connection. Keep `routes` and `onStartup` exported.
//   POST /auth/email-code/request {email}        202 always (the answer never tells whether the address is known)
//   POST /auth/email-code/verify  {email, code}  200 with the session cookie, or 400 `code_invalid` for every failure
// A code is six digits, valid 10 minutes, single use, at most 5 attempts; at most 5 requests per address and 20 per client
// address per hour (429 beyond). It is stored as SHA-256 of `{address}:{code}` and never logged or returned. A request for an
// address that gets no code (unknown, an admin of an org that forbids codes, no code method) leaves a spent row so the
// per-address count, the answer and the delay look the same, and the mail itself is sent after the answer.
import { createHmac, hkdfSync, randomInt, timingSafeEqual } from "node:crypto";
import { fastifyCookie as cookie } from "@fastify/cookie";
import {
  AppError,
  db,
  directory,
  email,
  emailCode,
  newId,
  sql,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, type HttpReply, type RequestCtx } from "../route.js";

const CODE_TTL_MS = 10 * 60_000;
const WINDOW_MS = 3_600_000;
const MAX_ATTEMPTS = 5;
const MAX_PER_ADDRESS = 5;
const MAX_PER_IP = 20;
const KEEP_ROWS_MS = 24 * 3_600_000;

const requestBody = z.object({ email: z.email().max(320) });
const verifyBody = z.object({ email: z.email().max(320), code: z.string().regex(/^\d{6}$/) });

/**
 * HMAC-SHA256 over a domain-separation prefix, the address and the code, keyed by a key derived (HKDF-SHA256, a fixed context
 * string) from `SECRETS_ENCRYPTION_KEY`; the raw key is never used for it. Codes stored under an earlier hash simply fail (they
 * live 10 minutes).
 */
function hashOf(stores: Stores, address: string, code: string): string {
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      stores.config.secrets_encryption_key.reveal(),
      Buffer.alloc(0),
      "gitai email-code hmac v1",
      32,
    ),
  );
  return createHmac("sha256", key).update(`gitai:email-code:v1\0${address}\0${code}`).digest("hex");
}

/** The two routes are for the web app: the CSRF header is required like on every browser route (09 section 4.1). */
function requireWebHeader(ctx: RequestCtx): void {
  if (ctx.req.headers["x-requested-with"] !== "gitai-web") {
    throw AppError.forbidden("missing X-Requested-With header");
  }
}

const invalid = (): AppError => AppError.coded(400, "code_invalid", "the code is not valid");

function tooMany(): HttpReply<unknown> {
  return {
    status: 429,
    body: { error: { code: "rate_limited", message: "too many requests, try again later" } },
    headers: { "retry-after": "3600" },
  };
}

/**
 * The client address as the trusted proxy saw it: the last `X-Forwarded-For` entry (the proxy appends the client, a client
 * can only forge earlier entries), else the socket address. Interim until the api sets `trustProxy` (docs/questions/T48-q5.md).
 */
export function clientIp(ctx: RequestCtx): string {
  const forwarded = ctx.req.headers["x-forwarded-for"];
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded)?.split(",").at(-1)?.trim();
  if (last === undefined || last === "") {
    return ctx.req.ip;
  }
  // some proxies append `address:port` (IPv4) or `[address]:port` (IPv6)
  return /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(last)?.[1] ?? /^\[(.+)\]:\d+$/.exec(last)?.[1] ?? last;
}

/** Requests per client address in the last hour, per process (no column holds an address; docs/questions/T48-q2.md). */
const ipHits = new Map<string, number[]>();

function ipLimited(ip: string, now: Date): boolean {
  const cutoff = now.getTime() - WINDOW_MS;
  if (ipHits.size > 10_000) {
    for (const [k, v] of ipHits) {
      if ((v.at(-1) ?? 0) <= cutoff) {
        ipHits.delete(k);
      }
    }
  }
  const recent = (ipHits.get(ip) ?? []).filter((t) => t > cutoff);
  if (recent.length >= MAX_PER_IP) {
    ipHits.set(ip, recent);
    return true;
  }
  recent.push(now.getTime());
  ipHits.set(ip, recent);
  return false;
}

interface Found {
  id: Uuid;
  active: boolean;
}

async function personOf(tx: Tx, address: string): Promise<Found | undefined> {
  const byIdentity = await tx
    .selectFrom("person_identities as i")
    .innerJoin("people as p", "p.id", "i.person_id")
    .select(["p.id", "p.active"])
    .where("i.provider", "=", "email")
    .where("i.subject", "=", address)
    .executeTakeFirst();
  if (byIdentity !== undefined) {
    return byIdentity;
  }
  return tx
    .selectFrom("people")
    .select(["id", "active"])
    .where(sql<boolean>`lower(primary_email) = ${address}`)
    .executeTakeFirst();
}

/**
 * May this address be sent (and sign in with) a code? Members need an org that has not turned codes off (setting); an admin of an org with
 * `email_code_for_admins = false` never does (IDN-046); a platform role holder only when they administer at least one org and
 * every org they administer allows codes for admins; a person with no membership needs a pending request in, or an allowed
 * domain of, an org that enabled codes. Unknown addresses may when their domain is allowed (they become pending).
 */
async function mayUseCode(stores: Stores, address: string): Promise<boolean> {
  return db.withPlatform(stores, async (tx) => {
    // ADM1: the platform kill switch stops every code; an org admin's setting stops the org's
    if (!(await emailCode.platformSwitch(stores, tx)).effective) {
      return false;
    }
    const off = await emailCode.orgsWithCodesOff(tx);
    const person = await personOf(tx, address);
    if (person?.active === false) {
      return false;
    }
    const memberships =
      person === undefined
        ? []
        : await tx
            .selectFrom("org_memberships as m")
            .innerJoin("orgs as o", "o.id", "m.org_id")
            .select(["m.org_id", "m.role", "o.email_code_for_admins"])
            .where("m.person_id", "=", person.id)
            .execute();
    // the only switch for an org's members is its setting `auth.email_code_enabled` (default on)
    const allows = (org_id: Uuid): boolean => !off.has(org_id);
    if (person !== undefined && memberships.length > 0) {
      const admin = memberships.filter((m) => m.role === "admin");
      if (admin.some((m) => !m.email_code_for_admins)) {
        return false;
      }
      const grants = await tx
        .selectFrom("platform_role_grants")
        .select("id")
        .where("person_id", "=", person.id)
        .limit(1)
        .executeTakeFirst();
      if (grants !== undefined && (admin.length === 0 || !admin.every((m) => allows(m.org_id)))) {
        return false;
      }
      return memberships.some((m) => allows(m.org_id));
    }
    const request =
      person === undefined
        ? undefined
        : await tx
            .selectFrom("org_join_requests")
            .select("org_id")
            .where("person_id", "=", person.id)
            .where("status", "=", "pending")
            .executeTakeFirst();
    if (request !== undefined) {
      return allows(request.org_id);
    }
    const domain = await tx
      .selectFrom("org_email_domains")
      .select("org_id")
      .where("domain", "=", address.split("@")[1] ?? "")
      .where("status", "=", "approved")
      .executeTakeFirst();
    return domain !== undefined && allows(domain.org_id);
  });
}

/** Counts the last hour's rows for the address, then replaces any live code with the new row; null when over the limit. */
async function issue(
  stores: Stores,
  address: string,
  hash: string,
  live: boolean,
  now: Date,
): Promise<boolean> {
  return db.withPlatform(stores, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${address}, 45))`.execute(tx);
    const recent = await tx
      .selectFrom("email_login_codes")
      .select(sql<string>`count(*)`.as("n"))
      .where("email", "=", address)
      .where("created_at", ">", new Date(now.getTime() - WINDOW_MS))
      .executeTakeFirstOrThrow();
    if (Number(recent.n) >= MAX_PER_ADDRESS) {
      return false;
    }
    await tx
      .deleteFrom("email_login_codes")
      .where("created_at", "<", new Date(now.getTime() - KEEP_ROWS_MS))
      .execute();
    await tx
      .updateTable("email_login_codes")
      .set({ used_at: now })
      .where("email", "=", address)
      .where("used_at", "is", null)
      .execute();
    await tx
      .insertInto("email_login_codes")
      .values({
        id: newId(),
        email: address,
        code_hash: hash,
        expires_at: new Date(now.getTime() + CODE_TTL_MS),
        attempts: 0,
        used_at: live ? null : now,
        created_at: now,
      })
      .execute();
    return true;
  });
}

/** Checks the code against the newest live row: one attempt is counted whether or not it matches; a match is spent. */
async function checkCode(stores: Stores, address: string, code: string, now: Date): Promise<boolean> {
  const wanted = Buffer.from(hashOf(stores, address, code), "hex");
  return db.withPlatform(stores, async (tx) => {
    const row = await tx
      .selectFrom("email_login_codes")
      .select(["id", "code_hash", "attempts"])
      .where("email", "=", address)
      .where("used_at", "is", null)
      .where("expires_at", ">", now)
      .orderBy("created_at", "desc")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
    const stored = Buffer.from(row?.code_hash ?? "0".repeat(64), "hex");
    const same = stored.length === wanted.length && timingSafeEqual(stored, wanted);
    if (row === undefined || row.attempts >= MAX_ATTEMPTS) {
      return false;
    }
    await tx
      .updateTable("email_login_codes")
      .set({ attempts: row.attempts + 1 })
      .where("id", "=", row.id)
      .execute();
    if (!same) {
      return false;
    }
    await tx.updateTable("email_login_codes").set({ used_at: now }).where("id", "=", row.id).execute();
    return true;
  });
}

/** The person of a proven address: found or created, never an inactive one; null when they belong nowhere. */
async function signInPerson(stores: Stores, address: string, now: Date): Promise<Uuid | null> {
  const person = await db.withPlatform(stores, async (tx) => {
    const r = await directory.upsertIdentity(
      tx,
      null,
      {
        provider: "email",
        subject: address,
        email: address,
        display_name: address.split("@")[0] ?? address,
        trusted: true,
        authoritative: false,
      },
      null,
      now,
    );
    const p = await tx
      .selectFrom("people")
      .select("active")
      .where("id", "=", r.person_id)
      .executeTakeFirstOrThrow();
    const anyOrg = await tx
      .selectFrom("org_memberships")
      .select("org_id")
      .where("person_id", "=", r.person_id)
      .limit(1)
      .executeTakeFirst();
    const waiting = await tx
      .selectFrom("org_join_requests")
      .select("id")
      .where("person_id", "=", r.person_id)
      .where("status", "=", "pending")
      .limit(1)
      .executeTakeFirst();
    return { id: r.person_id, active: p.active, placed: anyOrg !== undefined || waiting !== undefined };
  });
  if (!person.active) {
    return null;
  }
  if (!person.placed && !(await directory.requestJoin(stores, person.id, address, now))) {
    return null;
  }
  return person.id;
}

function sessionCookie(value: string): string {
  return cookie.serialize(directory.SESSION_COOKIE, value, {
    httpOnly: true,
    secure: true, // PUBLIC_BASE_URL is https in every environment
    sameSite: "lax",
    path: "/",
    maxAge: directory.SESSION_MAX_AGE_S,
  });
}

export function routes(app: FastifyInstance): void {
  // IDN-045, IDN-047
  defineRoute(app, {
    method: "POST",
    url: "/auth/email-code/request",
    errorShape: "api",
    schema: { body: requestBody },
    handler: async (ctx, { body }) => {
      requireWebHeader(ctx);
      const { stores } = ctx;
      const now = stores.clock.now();
      const address = body.email.toLowerCase();
      if (ipLimited(clientIp(ctx), now)) {
        return tooMany();
      }
      const live = (await mayUseCode(stores, address)) && email.configured();
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const hash = live
        ? hashOf(stores, address, code)
        : hashOf(stores, address, String(randomInt(0, 1_000_000_000_000)));
      if (!(await issue(stores, address, hash, live, now))) {
        return tooMany();
      }
      if (live) {
        // after the answer is ready, so a slow relay cannot tell a known address from an unknown one
        email
          .send(
            address,
            "Your sign-in code",
            `Your sign-in code is ${code}.\n\nIt expires in 10 minutes and works once. If you did not ask for it, ignore this message.`,
          )
          .catch((e: unknown) => {
            ctx.log.warn(
              { org_id: "platform", reason: e instanceof AppError ? e.code : "unknown" },
              "sign-in code email failed",
            );
          });
      }
      ctx.log.info({ org_id: "platform", issued: live }, "email code requested");
      return { status: 202, body: {} };
    },
  });

  // IDN-045, IDN-046
  defineRoute(app, {
    method: "POST",
    url: "/auth/email-code/verify",
    errorShape: "api",
    schema: { body: verifyBody },
    handler: async (ctx, { body }) => {
      requireWebHeader(ctx);
      const { stores } = ctx;
      const now = stores.clock.now();
      const address = body.email.toLowerCase();
      if (!(await checkCode(stores, address, body.code, now)) || !(await mayUseCode(stores, address))) {
        throw invalid();
      }
      const person = await signInPerson(stores, address, now);
      if (person === null) {
        throw invalid();
      }
      const ua = ctx.req.headers["user-agent"];
      const value = await directory.createSession(
        stores,
        stores.config.default_org_id,
        person,
        typeof ua === "string" ? ua : null,
        now,
      );
      const header = ctx.req.headers["x-gitai-org"];
      const info = await directory.sessionInfo(
        stores,
        person,
        typeof header === "string" && header !== "" ? header : null,
      );
      ctx.log.info({ org_id: "platform", person_id: person }, "sign-in by email code");
      return { status: 200, body: info, headers: { "set-cookie": sessionCookie(value) } };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
