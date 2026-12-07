// Owned by T12. Every request becomes a `Principal` here (09 section 5.2): CLI routes by `X-API-Key` or
// `Authorization: Bearer`, web routes by the session cookie. Both read deployment-level tables (keys, tokens,
// sessions, memberships, grants) through `withPlatform` (09 section 10 G34 item 11).
import { withPlatform } from "../db/index.js";
import { SESSION_COOKIE, sessionPerson } from "../directory/sessions.js";
import { AppError } from "../error.js";
import type { Uuid } from "../ids.js";
import * as oauth from "../oauth.js";
import type { Stores } from "../stores.js";
import { forActor } from "./access_windows.js";
import { KEY_SHAPE, effectiveScopes, hashKey } from "./keys.js";
import type { OrgCtx, PlatformGrant, PlatformRole, Principal, Role } from "./principal.js";

type Headers = Record<string, string | string[] | undefined>;

/** `last_used_at` is written at most once a minute per key (IDN-028). */
const LAST_USED_THROTTLE_MS = 60_000;
const BEARER = /^Bearer\s+(\S{1,4096})$/i;

function headerValue(headers: Headers, name: string): string | null {
  const v = headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" && s !== "" ? s : null;
}

function isRole(r: string): r is Role {
  return r === "member" || r === "manager" || r === "admin";
}

function isPlatformRole(r: string): r is PlatformRole {
  return r === "superuser" || r === "operator" || r === "analyst";
}

/** The principal of a valid, unrevoked, unexpired key (and an active person for a personal key), else null. */
async function keyPrincipal(stores: Stores, key: string, now: Date): Promise<Principal | null> {
  if (!KEY_SHAPE.test(key)) {
    return null;
  }
  const hash = hashKey(key);
  const row = await withPlatform(stores, (tx) =>
    tx
      .selectFrom("api_keys as k")
      .leftJoin("people as p", "p.id", "k.person_id")
      .select([
        "k.id",
        "k.org_id",
        "k.principal_type",
        "k.person_id",
        "k.scopes",
        "k.is_bootstrap",
        "k.last_used_at",
        "p.active as person_active",
      ])
      .where("k.key_hash", "=", hash)
      .where("k.revoked_at", "is", null)
      .where((eb) => eb.or([eb("k.expires_at", "is", null), eb("k.expires_at", ">", now)]))
      .executeTakeFirst(),
  );
  if (row === undefined) {
    return null;
  }
  const scopes = effectiveScopes(row);
  let principal: Principal;
  if (row.principal_type === "personal") {
    // a personal key works only while its person is active (IDN-039)
    if (row.person_id === null || row.org_id === null || row.person_active !== true) {
      return null;
    }
    principal = { kind: "personal", key_id: row.id, person_id: row.person_id, org_id: row.org_id, scopes };
  } else if (row.principal_type === "service" || row.principal_type === "ci") {
    if (row.org_id === null && !row.is_bootstrap) {
      return null;
    }
    principal = { kind: "service", key_id: row.id, org_id: row.org_id, scopes };
  } else {
    return null;
  }
  if (row.last_used_at === null || now.getTime() - row.last_used_at.getTime() >= LAST_USED_THROTTLE_MS) {
    try {
      await withPlatform(stores, (tx) =>
        tx
          .updateTable("api_keys")
          .set({ last_used_at: now })
          .where("id", "=", row.id)
          .where((eb) =>
            eb.or([
              eb("last_used_at", "is", null),
              eb("last_used_at", "<", new Date(now.getTime() - LAST_USED_THROTTLE_MS)),
            ]),
          )
          .execute(),
      );
    } catch (e) {
      // usage tracking never fails a request
      stores.log.warn(
        { key_id: row.id, err: e instanceof Error ? e.message : "unknown" },
        "last_used_at not updated",
      );
    }
  }
  return principal;
}

function covers(g: PlatformGrant, org: Uuid): boolean {
  return g.org_ids === null || g.org_ids.includes(org);
}

/**
 * The org context of a person in `org`, or null when they have no access. An admin membership is the strongest; then a
 * platform superuser, then an analyst (both only with `PLATFORM_DATA_ACCESS=full` and a grant that covers the org,
 * ORG-010); then the plain membership role. An operator has no org data (09 section 10 G34 item 7).
 */
function orgContext(
  org: Uuid,
  role: Role | null,
  grants: PlatformGrant[],
  data_access: boolean,
): OrgCtx | null {
  if (role === "admin") {
    return { org_id: org, via: { kind: "membership", role } };
  }
  const covering = data_access ? grants.filter((g) => covers(g, org)) : [];
  if (covering.some((g) => g.role === "superuser")) {
    return { org_id: org, via: { kind: "platform", role: "superuser" } };
  }
  if (covering.some((g) => g.role === "analyst")) {
    return { org_id: org, via: { kind: "platform", role: "analyst" } };
  }
  return role === null ? null : { org_id: org, via: { kind: "membership", role } };
}

/**
 * The principal of an active person: `pending` when their only org link is a pending join request (09 section 10 G35
 * item 7); else a user whose org is `org_slug` (the web `X-Gitai-Org`, 403 `org_forbidden` when they have no access to
 * it) or, without one, their home org (null when they have none).
 */
async function userPrincipal(stores: Stores, person_id: Uuid, org_slug: string | null): Promise<Principal> {
  const data_access = stores.config.platform_data_access === "full";
  return withPlatform(stores, async (tx): Promise<Principal> => {
    const memberships = (
      await tx
        .selectFrom("org_memberships as m")
        .innerJoin("orgs as o", "o.id", "m.org_id")
        .select(["m.org_id", "o.slug", "m.role", "m.is_home"])
        .where("m.person_id", "=", person_id)
        .execute()
    ).flatMap((m) =>
      isRole(m.role) ? [{ org_id: m.org_id, slug: m.slug, role: m.role, is_home: m.is_home }] : [],
    );
    if (memberships.length === 0) {
      const request = await tx
        .selectFrom("org_join_requests")
        .select("org_id")
        .where("person_id", "=", person_id)
        .where("status", "=", "pending")
        .orderBy("requested_at", "desc")
        .limit(1)
        .executeTakeFirst();
      if (request !== undefined) {
        return { kind: "pending", person_id, org_id: request.org_id };
      }
    }
    const platform = (
      await tx
        .selectFrom("platform_role_grants")
        .select(["role", "org_ids"])
        .where("person_id", "=", person_id)
        .execute()
    ).flatMap((g) => (isPlatformRole(g.role) ? [{ role: g.role, org_ids: g.org_ids }] : []));

    let target: { org_id: Uuid; role: Role | null } | null;
    if (org_slug === null) {
      const home = memberships.find((m) => m.is_home);
      target = home === undefined ? null : { org_id: home.org_id, role: home.role };
    } else {
      const member = memberships.find((m) => m.slug === org_slug);
      if (member === undefined) {
        const found = await tx
          .selectFrom("orgs")
          .select("id")
          .where("slug", "=", org_slug)
          .executeTakeFirst();
        target = found === undefined ? null : { org_id: found.id, role: null };
      } else {
        target = { org_id: member.org_id, role: member.role };
      }
      if (target === null) {
        throw AppError.coded(403, "org_forbidden", "no access to this organisation");
      }
    }
    if (target === null) {
      return { kind: "user", person_id, org: null, platform };
    }
    const org = orgContext(target.org_id, target.role, platform, data_access);
    if (org === null) {
      throw AppError.coded(403, "org_forbidden", "no access to this organisation");
    }
    // an admin or a platform superuser or analyst gets the reason step (PRV2): the org setting and the active windows
    const sees = org.via.kind === "platform" || org.via.role === "admin";
    if (sees) {
      org.person_access = await forActor(tx, org.org_id, person_id, stores.clock.now());
    }
    return { kind: "user", person_id, org, platform };
  });
}

/**
 * CLI routes (05 section 1.2, IDN-031): a valid `X-API-Key` wins; else a valid `Authorization: Bearer`; else 401. An
 * invalid key together with a valid bearer resolves to the bearer's user, in their home org (ORG-003).
 */
export async function resolveCli(stores: Stores, headers: Headers): Promise<Principal> {
  const now = stores.clock.now();
  const key = headerValue(headers, "x-api-key");
  if (key !== null) {
    const p = await keyPrincipal(stores, key, now);
    if (p !== null) {
      return p;
    }
  }
  const auth = headerValue(headers, "authorization");
  const token = auth === null ? null : (BEARER.exec(auth)?.[1] ?? null);
  if (token !== null) {
    const person = await oauth.personForAccessToken(stores, token, now);
    if (person !== null) {
      return userPrincipal(stores, person, null);
    }
  }
  throw AppError.unauthenticated();
}

/**
 * Web routes (IDN-033): the session cookie only. The request org is `X-Gitai-Org` (a slug; the person must have a
 * membership in it or a covering platform grant with data access, else 403 `org_forbidden`) or, without the header,
 * the home org (ORG-003, 09 section 10 TS17 item 3).
 */
export async function resolveWeb(
  stores: Stores,
  cookies: Record<string, string | undefined>,
  headers: Headers = {},
): Promise<Principal> {
  const cookie = cookies[SESSION_COOKIE];
  const person = cookie === undefined ? null : await sessionPerson(stores, cookie, stores.clock.now());
  if (person === null) {
    throw AppError.unauthenticated();
  }
  // a present but empty X-Gitai-Org is not "no header": it names no org (ORG-003)
  const asked = headers["x-gitai-org"];
  if (asked !== undefined && headerValue(headers, "x-gitai-org") === null) {
    throw AppError.coded(403, "org_forbidden", "no access to this organisation");
  }
  return userPrincipal(stores, person, headerValue(headers, "x-gitai-org"));
}
