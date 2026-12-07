// Owned by T10. The `SessionInfo` of 09 section 4.4 as amended by G36 item 2, for `GET /v1/session` and dev login.
// T12's `resolveWeb` resolves `X-Gitai-Org` the same way for every other route; until it lands this is the only place.
import { withPlatform } from "../db/index.js";
import { AppError } from "../error.js";
import type { Uuid } from "../ids.js";
import * as settings from "../settings.js";
import type { Stores } from "../stores.js";

import type { PlatformRole, Role } from "../auth/principal.js";

export interface SessionInfo {
  person_id: string;
  email: string;
  display_name: string;
  pending: boolean;
  home_org_slug: string | null;
  orgs: { id: string; slug: string; name: string; role: Role; is_home: boolean }[];
  platform_roles: PlatformRole[];
  platform_data_access: boolean;
  org: {
    id: string;
    slug: string;
    role: Role;
    teams: { id: string; name: string }[];
    managed_teams: { id: string; name: string }[];
    per_person_views: boolean;
    can_view_people: boolean;
    can_read_transcripts: boolean;
  } | null;
}

const ROLE_ORDER: PlatformRole[] = ["superuser", "operator", "analyst"];

function isRole(r: string): r is Role {
  return r === "member" || r === "manager" || r === "admin";
}

/**
 * `org_slug` is the `X-Gitai-Org` header: the org must be one the person belongs to, or one a platform grant with data
 * access covers (superuser as `admin`, analyst as `member`); otherwise 403 `org_forbidden`. Without it the home org is
 * used. A pending person (only a pending join request) has no org.
 */
export async function sessionInfo(
  stores: Stores,
  person_id: Uuid,
  org_slug: string | null,
): Promise<SessionInfo> {
  return withPlatform(stores, async (tx) => {
    const person = await tx
      .selectFrom("people")
      .select(["primary_email", "display_name"])
      .where("id", "=", person_id)
      .executeTakeFirstOrThrow();
    const memberships = await tx
      .selectFrom("org_memberships as m")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .select(["o.id", "o.slug", "o.name", "m.role", "m.is_home"])
      .where("m.person_id", "=", person_id)
      .orderBy("o.slug")
      .execute();
    const orgs = memberships.flatMap((m) =>
      isRole(m.role) ? [{ id: m.id, slug: m.slug, name: m.name, role: m.role, is_home: m.is_home }] : [],
    );
    const grants = await tx
      .selectFrom("platform_role_grants")
      .select(["role", "org_ids"])
      .where("person_id", "=", person_id)
      .execute();
    const platform_roles = ROLE_ORDER.filter((r) => grants.some((g) => g.role === r));
    const data_access =
      stores.config.platform_data_access === "full" &&
      platform_roles.some((r) => r === "superuser" || r === "analyst");
    const pending =
      orgs.length === 0 &&
      (await tx
        .selectFrom("org_join_requests")
        .select("id")
        .where("person_id", "=", person_id)
        .where("status", "=", "pending")
        .limit(1)
        .executeTakeFirst()) !== undefined;
    const home = orgs.find((o) => o.is_home) ?? null;
    const base = {
      person_id,
      email: person.primary_email,
      display_name: person.display_name,
      pending,
      home_org_slug: home?.slug ?? null,
      orgs,
      platform_roles,
      platform_data_access: data_access,
    };
    if (pending) {
      return { ...base, org: null };
    }
    const wanted = org_slug ?? home?.slug ?? null;
    if (wanted === null) {
      return { ...base, org: null };
    }
    const member = orgs.find((o) => o.slug === wanted);
    let org_id: Uuid;
    let role: Role;
    let via_platform: PlatformRole | null = null;
    if (member !== undefined) {
      org_id = member.id;
      role = member.role;
    } else {
      const target = await tx.selectFrom("orgs").select("id").where("slug", "=", wanted).executeTakeFirst();
      const covering =
        target === undefined
          ? undefined
          : grants.find(
              (g) =>
                (g.role === "superuser" || g.role === "analyst") &&
                (g.org_ids === null || g.org_ids.includes(target.id)),
            );
      if (target === undefined || covering === undefined || !data_access) {
        throw AppError.coded(403, "org_forbidden", "no access to this organisation");
      }
      org_id = target.id;
      via_platform = covering.role === "superuser" ? "superuser" : "analyst";
      role = via_platform === "superuser" ? "admin" : "member";
    }
    const teams = await tx
      .selectFrom("team_members as tm")
      .innerJoin("teams as t", "t.id", "tm.team_id")
      .select(["t.id", "t.name"])
      .where("tm.person_id", "=", person_id)
      .where("tm.org_id", "=", org_id)
      .orderBy("t.name")
      .execute();
    const managed_teams = await tx
      .selectFrom("team_managers as tm")
      .innerJoin("teams as t", "t.id", "tm.team_id")
      .select(["t.id", "t.name"])
      .where("tm.person_id", "=", person_id)
      .where("tm.org_id", "=", org_id)
      .orderBy("t.name")
      .execute();
    const flag = (await settings.get(tx, org_id, "per_person_views")).value === true;
    const all = role === "admin" || via_platform !== null;
    return {
      ...base,
      org: {
        id: org_id,
        slug: wanted,
        role,
        teams,
        managed_teams,
        per_person_views: flag,
        can_view_people: all || (role === "manager" && flag),
        can_read_transcripts: role === "admin",
      },
    };
  });
}
