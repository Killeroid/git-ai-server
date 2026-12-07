// Owned by T12. API keys (09 section 3.2, section 4.4, IDN-023 to IDN-030): `gai_` plus 40 base62 characters, stored as
// the sha256 hex of the full key with the first 8 characters after `gai_` as a display prefix; the full key is
// returned once, by `createKey`.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import * as audit from "../audit.js";
import { withOrg, withPlatform, type Tx } from "../db/index.js";
import { AppError } from "../error.js";
import { newId, type Uuid } from "../ids.js";
import * as settings from "../settings.js";
import type { Stores } from "../stores.js";
import { API_KEY_SCOPES, isAdminOf, personId, type Principal } from "./principal.js";

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const KEY_LENGTH = 40;
/** The shape of every key this module issues; anything else is rejected before a database lookup. */
export const KEY_SHAPE = /^gai_[0-9A-Za-z]{40}$/;
const DAY_MS = 24 * 3600 * 1000;
/** Most active keys: per person (personal) and per org (service and ci). A limit reached is 403 `quota_exceeded`. */
export const MAX_PERSONAL_KEYS = 50;
export const MAX_ORG_KEYS = 500;

/** The scopes of the bootstrap worker key (09 section 10 B2, G36 item 7, G39 items 2 and 5). */
export const BOOTSTRAP_SCOPES: readonly string[] = [
  "notes:read",
  "notes:write",
  "notes:reconcile",
  "ingest:replay",
];

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** A new key from the OS RNG: rejection sampling, so every base62 character is equally likely. */
export function generateKey(): { key: string; prefix: string; hash: string } {
  const limit = 256 - (256 % ALPHABET.length);
  let body = "";
  while (body.length < KEY_LENGTH) {
    for (const byte of randomBytes(KEY_LENGTH)) {
      if (byte < limit && body.length < KEY_LENGTH) {
        body += ALPHABET.charAt(byte % ALPHABET.length);
      }
    }
  }
  const key = `gai_${body}`;
  return { key, prefix: body.slice(0, 8), hash: hashKey(key) };
}

/**
 * The scopes a stored key may really use. The create route already enforces these rules; this clamps what an
 * old or hand-edited row says: personal keys hold only `analyze:read`, `ingest:replay` only the bootstrap key,
 * `admin:settings` and `bi:read` never a personal or bootstrap key, `notes:migrate` only a service key.
 */
export function effectiveScopes(row: {
  principal_type: string;
  is_bootstrap: boolean;
  scopes: string[];
}): string[] {
  if (row.principal_type === "personal") {
    return ["analyze:read"];
  }
  return row.scopes.filter((s) => {
    if (!isScope(s)) {
      return false;
    }
    if (s === "ingest:replay") {
      return row.is_bootstrap;
    }
    if (s === "admin:settings" || s === "bi:read") {
      return !row.is_bootstrap;
    }
    if (s === "notes:migrate") {
      return row.principal_type === "service";
    }
    return true;
  });
}

function isScope(s: string): boolean {
  return (API_KEY_SCOPES as readonly string[]).includes(s);
}

export const createKeyBody = z.object({
  name: z.string().trim().min(1).max(100),
  principal_type: z.enum(["personal", "service", "ci"]),
  scopes: z.array(z.string()).optional(),
  expires_in_days: z.number().int().min(1).max(365).nullable().optional(),
});
export type CreateKey = z.infer<typeof createKeyBody>;

export interface ApiKey {
  id: Uuid;
  name: string;
  key_prefix: string;
  principal_type: "service" | "ci" | "personal";
  scopes: string[];
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  /** The creator's `people.active`; null when the creator is gone (09 section 10 G25). */
  created_by_active: boolean | null;
}
export type ApiKeyCreated = ApiKey & { key: string };

function principalType(s: string): ApiKey["principal_type"] {
  if (s === "service" || s === "ci" || s === "personal") {
    return s;
  }
  throw AppError.internal(`unknown principal_type ${s}`);
}

interface KeyRow {
  id: Uuid;
  name: string;
  key_prefix: string;
  principal_type: string;
  scopes: string[];
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  created_by_active: boolean | null;
}

function toApiKey(r: KeyRow): ApiKey {
  return {
    id: r.id,
    name: r.name,
    key_prefix: r.key_prefix,
    principal_type: principalType(r.principal_type),
    scopes: r.scopes,
    created_at: r.created_at.toISOString(),
    expires_at: r.expires_at?.toISOString() ?? null,
    last_used_at: r.last_used_at?.toISOString() ?? null,
    revoked_at: r.revoked_at?.toISOString() ?? null,
    created_by_active: r.created_by_active,
  };
}

/** Scopes of an org key (`service` or `ci`): non-empty, in the catalogue, none that is not for admins to hand out. */
function orgKeyScopes(type: "service" | "ci", requested: string[] | undefined): string[] {
  if (requested === undefined || requested.length === 0) {
    throw AppError.invalidRequest("scopes are required for an org key");
  }
  const unique = [...new Set(requested)];
  for (const s of unique) {
    if (!isScope(s)) {
      throw AppError.invalidRequest(`unknown scope ${s}`);
    }
    if (s === "ingest:replay") {
      throw AppError.invalidRequest("scope ingest:replay is only for the bootstrap key");
    }
    if (s === "notes:migrate" && type !== "service") {
      throw AppError.invalidRequest("scope notes:migrate is only for service keys");
    }
  }
  return unique;
}

async function homeOrg(stores: Stores, person: Uuid): Promise<Uuid | null> {
  return withPlatform(stores, async (tx) => {
    const row = await tx
      .selectFrom("org_memberships")
      .select("org_id")
      .where("person_id", "=", person)
      .where("is_home", "=", true)
      .executeTakeFirst();
    return row?.org_id ?? null;
  });
}

/**
 * Creates a key for the request org `org` and returns it with the full key, once (IDN-023 to IDN-025). A personal key
 * is for any signed-in user, holds exactly `analyze:read`, belongs to the person's home org (09 section 10 G34 item 5)
 * and expires after `expires_in_days`, default the `personal_key_days` setting. An org key (`service` or `ci`) is for
 * an admin of `org` only. The audit row never holds the key.
 */
export async function createKey(
  stores: Stores,
  org: Uuid,
  req: CreateKey,
  creator: Principal,
  now: Date,
): Promise<ApiKeyCreated> {
  const creator_id = creator.kind === "user" ? creator.person_id : null;
  if (creator_id === null) {
    throw AppError.forbidden("only a signed-in person creates keys");
  }
  let key_org = org;
  let scopes: string[];
  let person_id: Uuid | null = null;
  if (req.principal_type === "personal") {
    if (req.scopes !== undefined && !(req.scopes.length === 1 && req.scopes[0] === "analyze:read")) {
      throw AppError.invalidRequest("a personal key has exactly the scope analyze:read");
    }
    if (req.expires_in_days === null) {
      throw AppError.invalidRequest("a personal key always expires");
    }
    scopes = ["analyze:read"];
    person_id = creator_id;
    key_org = (await homeOrg(stores, creator_id)) ?? org;
  } else {
    if (!isAdminOf(creator, org)) {
      throw AppError.forbidden("only an org admin creates org keys");
    }
    scopes = orgKeyScopes(req.principal_type, req.scopes);
  }
  const { key, prefix, hash } = generateKey();
  const id = newId();
  const row = await withOrg(stores, key_org, async (tx) => {
    const days =
      req.expires_in_days !== undefined
        ? req.expires_in_days
        : req.principal_type === "personal"
          ? await settings.value(tx, key_org, "personal_key_days", z.number().int().min(1))
          : null;
    const expires_at = days === null ? null : new Date(now.getTime() + days * DAY_MS);
    const active = tx
      .selectFrom("api_keys")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("revoked_at", "is", null)
      .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]));
    const held = await (
      person_id === null
        ? active.where("org_id", "=", key_org).where("principal_type", "<>", "personal")
        : active.where("person_id", "=", person_id)
    ).executeTakeFirstOrThrow();
    if (Number(held.n) >= (person_id === null ? MAX_ORG_KEYS : MAX_PERSONAL_KEYS)) {
      throw AppError.coded(403, "quota_exceeded", "too many active keys; revoke one first");
    }
    await tx
      .insertInto("api_keys")
      .values({
        id,
        org_id: key_org,
        name: req.name,
        key_hash: hash,
        key_prefix: prefix,
        principal_type: req.principal_type,
        is_bootstrap: false,
        person_id,
        scopes,
        created_by: creator_id,
        created_at: now,
        expires_at,
      })
      .execute();
    await audit.record(tx, key_org, creator_id, "api_key.create", id, {
      id,
      principal_type: req.principal_type,
      scopes,
    });
    return { expires_at };
  });
  stores.log.info({ org_id: key_org, key_id: id, principal_type: req.principal_type }, "api key created");
  return {
    id,
    name: req.name,
    key_prefix: prefix,
    principal_type: req.principal_type,
    scopes,
    created_at: now.toISOString(),
    expires_at: row.expires_at?.toISOString() ?? null,
    last_used_at: null,
    revoked_at: null,
    created_by_active: true,
    key,
  };
}

const KEY_COLUMNS = [
  "k.id",
  "k.name",
  "k.key_prefix",
  "k.principal_type",
  "k.scopes",
  "k.created_at",
  "k.expires_at",
  "k.last_used_at",
  "k.revoked_at",
  "p.active as created_by_active",
] as const;

/**
 * `all = false`: the caller's own personal keys. `all = true` (org admins only): every key of the request org.
 * Newest first, never with the key or its hash. The bootstrap key has no org and is never listed.
 */
export async function listKeys(
  stores: Stores,
  org: Uuid,
  caller: Principal,
  all: boolean,
): Promise<ApiKey[]> {
  const person = personId(caller);
  if (person === null || caller.kind !== "user") {
    throw AppError.forbidden("only a signed-in person lists keys");
  }
  if (all && !isAdminOf(caller, org)) {
    throw AppError.forbidden("only an org admin lists every key");
  }
  const rows = all
    ? await withOrg(stores, org, (tx) =>
        tx
          .selectFrom("api_keys as k")
          .leftJoin("people as p", "p.id", "k.created_by")
          .select(KEY_COLUMNS)
          .where("k.org_id", "=", org)
          .orderBy("k.created_at", "desc")
          .orderBy("k.id", "desc")
          .execute(),
      )
    : await withPlatform(stores, (tx) =>
        tx
          .selectFrom("api_keys as k")
          .leftJoin("people as p", "p.id", "k.created_by")
          .select(KEY_COLUMNS)
          .where("k.principal_type", "=", "personal")
          .where("k.person_id", "=", person)
          .orderBy("k.created_at", "desc")
          .orderBy("k.id", "desc")
          .execute(),
      );
  return rows.map(toApiKey);
}

/**
 * Revokes a key (IDN-026): the owner of a personal key, or an admin of the key's org. A key outside the request org
 * that the caller does not own is `not_found`, so ids of other orgs are not confirmed; a key of the org that the
 * caller may not revoke is `forbidden`. Revoking twice is not an error and writes one audit row.
 */
export async function revokeKey(
  stores: Stores,
  org: Uuid,
  caller: Principal,
  id: Uuid,
  now: Date,
): Promise<void> {
  const person = caller.kind === "user" ? caller.person_id : null;
  if (person === null) {
    throw AppError.forbidden("only a signed-in person revokes keys");
  }
  await withPlatform(stores, async (tx) => {
    const key = await tx
      .selectFrom("api_keys")
      .select(["id", "org_id", "person_id", "principal_type", "revoked_at"])
      .where("id", "=", id)
      .executeTakeFirst();
    const own = key?.principal_type === "personal" && key.person_id === person;
    if (key === undefined || key.org_id === null || (key.org_id !== org && !own)) {
      throw AppError.notFound("api key not found");
    }
    const admin = isAdminOf(caller, key.org_id);
    if (!own && !admin) {
      throw AppError.forbidden("only the owner or an org admin revokes a key");
    }
    const done = await tx
      .updateTable("api_keys")
      .set({ revoked_at: now })
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    if (done.numUpdatedRows > 0n) {
      await audit.record(tx, key.org_id, person, "api_key.revoke", id, {
        id,
        principal_type: key.principal_type,
      });
      stores.log.info({ org_id: key.org_id, key_id: id }, "api key revoked");
    }
  });
}

/**
 * Creates or refreshes the row of the worker's bootstrap key (IDN-030, 09 section 10 B2, G36 item 7): `service`, no
 * org, `is_bootstrap`, exactly the four bootstrap scopes, keyed by its hash. A bootstrap row of an earlier key is
 * revoked, so rotating `GITAI_SERVICE_API_KEY` ends the old key. Running it again changes nothing.
 */
export async function ensureBootstrapServiceKey(stores: Stores, key: string): Promise<void> {
  if (!KEY_SHAPE.test(key)) {
    throw AppError.invalidRequest("GITAI_SERVICE_API_KEY must be gai_ followed by 40 letters and digits");
  }
  const hash = hashKey(key);
  const now = stores.clock.now();
  await withPlatform(stores, async (tx: Tx) => {
    const known = await tx
      .selectFrom("api_keys")
      .select("revoked_at")
      .where("key_hash", "=", hash)
      .where("is_bootstrap", "=", true)
      .executeTakeFirst();
    if (known?.revoked_at != null) {
      // a rotated-out key never comes back: a revoked hash stays revoked
      throw AppError.invalidRequest(
        "GITAI_SERVICE_API_KEY is a key that was rotated out earlier; set a new value",
      );
    }
    await tx
      .insertInto("api_keys")
      .values({
        id: newId(),
        org_id: null,
        name: "worker",
        key_hash: hash,
        key_prefix: key.slice(4, 12),
        principal_type: "service",
        is_bootstrap: true,
        person_id: null,
        scopes: [...BOOTSTRAP_SCOPES],
        created_by: null,
        created_at: now,
        expires_at: null,
      })
      .onConflict((oc) =>
        oc
          .column("key_hash")
          .doUpdateSet({ scopes: [...BOOTSTRAP_SCOPES], name: "worker", expires_at: null })
          .where("api_keys.is_bootstrap", "=", true),
      )
      .execute();
    await tx
      .updateTable("api_keys")
      .set({ revoked_at: now })
      .where("is_bootstrap", "=", true)
      .where("key_hash", "<>", hash)
      .where("revoked_at", "is", null)
      .execute();
  });
}
