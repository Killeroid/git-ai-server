// Owned by T10. Dev login (09 section 10 B3, G36 item 3): `POST /auth/dev-login` in dev and test replaces Entra. The
// identity is `person_identities('dev', <email>)`; memberships, teams, parents and managers are set exactly as given.
// Teams made here have `idp_group_id = 'dev:' + name`, which the directory sync never touches.
import { sql } from "kysely";
import { z } from "zod";
import { withPlatform, type Tx } from "../db/index.js";
import { AppError } from "../error.js";
import { newId, type Uuid } from "../ids.js";
import type { Stores } from "../stores.js";
import { grantEnvSuperuser, pendingRequestIn, upsertIdentity } from "./people.js";

const role = z.enum(["member", "manager", "admin"]);
const teamName = z.string().min(1).max(100);

export const devLoginBody = z.object({
  email: z.email(),
  name: z.string().min(1).max(200).optional(),
  role: role.optional(),
  teams: z.array(teamName).optional(),
  parent_teams: z.record(teamName, teamName).optional(),
  orgs: z
    .array(
      z.object({
        slug: z.string().min(1),
        role,
        teams: z.array(teamName).optional(),
        manages: z.array(teamName).optional(),
      }),
    )
    .optional(),
  home: z.string().min(1).optional(),
  platform_role: z.enum(["superuser", "operator", "analyst"]).optional(),
  pending_org: z.string().min(1).optional(),
});
export type DevLoginBody = z.infer<typeof devLoginBody>;

interface OrgSpec {
  slug: string;
  role: "member" | "manager" | "admin";
  teams: string[];
  manages: string[];
}

async function orgBySlug(tx: Tx, slug: string): Promise<{ id: Uuid; slug: string }> {
  const o = await tx.selectFrom("orgs").select(["id", "slug"]).where("slug", "=", slug).executeTakeFirst();
  if (o === undefined) {
    throw AppError.invalidRequest(`unknown org ${slug}`);
  }
  return o;
}

async function devTeam(tx: Tx, org: Uuid, name: string): Promise<Uuid> {
  const group = `dev:${name}`;
  const have = await tx
    .selectFrom("teams")
    .select("id")
    .where("org_id", "=", org)
    .where("idp_group_id", "=", group)
    .executeTakeFirst();
  if (have !== undefined) {
    return have.id;
  }
  const id = newId();
  await tx.insertInto("teams").values({ id, org_id: org, name, idp_group_id: group }).execute();
  return id;
}

/** The person's `dev:` team rows of `table` in `org` become exactly `wanted` (manual manager rows only). */
async function replaceDevRows(
  tx: Tx,
  table: "team_members" | "team_managers",
  org: Uuid,
  person: Uuid,
  wanted: Uuid[],
): Promise<void> {
  const devTeams = tx
    .selectFrom("teams")
    .select("id")
    .where("org_id", "=", org)
    .where(sql<boolean>`idp_group_id LIKE 'dev:%'`);
  if (table === "team_members") {
    await tx
      .deleteFrom("team_members")
      .where("person_id", "=", person)
      .where("team_id", "in", devTeams)
      .where("team_id", "not in", wanted.length === 0 ? [newId()] : wanted)
      .execute();
    for (const team_id of wanted) {
      await tx
        .insertInto("team_members")
        .values({ org_id: org, team_id, person_id: person })
        .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
        .execute();
    }
    return;
  }
  await tx
    .deleteFrom("team_managers")
    .where("person_id", "=", person)
    .where("source", "=", "manual")
    .where("team_id", "in", devTeams)
    .where("team_id", "not in", wanted.length === 0 ? [newId()] : wanted)
    .execute();
  for (const team_id of wanted) {
    await tx
      .insertInto("team_managers")
      .values({ org_id: org, team_id, person_id: person, source: "manual" })
      .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
      .execute();
  }
}

async function applyParents(tx: Tx, org: Uuid, parents: Record<string, string>): Promise<void> {
  const entries = Object.entries(parents);
  for (const [child, parent] of entries) {
    if (child === parent) {
      throw AppError.invalidRequest("a team cannot be its own parent");
    }
  }
  for (const [child, parent] of entries) {
    const child_id = await devTeam(tx, org, child);
    const parent_id = await devTeam(tx, org, parent);
    await tx.updateTable("teams").set({ parent_team_id: parent_id }).where("id", "=", child_id).execute();
  }
}

/** Upserts the dev person and applies the body; returns the person (the caller creates the session). */
export async function devLogin(stores: Stores, body: DevLoginBody, now: Date): Promise<Uuid> {
  const address = body.email.toLowerCase();
  const default_org = stores.config.default_org_id;
  const person = await withPlatform(stores, async (tx) => {
    const existing = await tx
      .selectFrom("people")
      .select(["id", "display_name", "active"])
      .where(sql<boolean>`lower(primary_email) = ${address}`)
      .executeTakeFirst();
    if (existing?.active === false) {
      throw AppError.forbidden("account disabled");
    }
    const { person_id } = await upsertIdentity(
      tx,
      default_org,
      {
        provider: "dev",
        subject: address,
        email: address,
        display_name: body.name ?? existing?.display_name ?? address.split("@")[0] ?? address,
        trusted: true,
        authoritative: true,
      },
      null,
      now,
    );
    let specs: OrgSpec[];
    if (body.orgs === undefined) {
      const def = await tx
        .selectFrom("orgs")
        .select("slug")
        .where("id", "=", default_org)
        .executeTakeFirstOrThrow();
      specs = [{ slug: def.slug, role: body.role ?? "member", teams: body.teams ?? [], manages: [] }];
    } else {
      specs = body.orgs.map((o) => ({
        slug: o.slug,
        role: o.role,
        teams: o.teams ?? [],
        manages: o.manages ?? [],
      }));
    }
    let first: Uuid | null = null;
    for (const spec of specs) {
      const org = await orgBySlug(tx, spec.slug);
      first ??= org.id;
      await tx
        .insertInto("org_memberships")
        .values({
          org_id: org.id,
          person_id,
          role: spec.role,
          role_source: "manual",
          is_home: false,
          home_source: "manual",
        })
        .onConflict((oc) =>
          oc.columns(["org_id", "person_id"]).doUpdateSet({ role: spec.role, role_source: "manual" }),
        )
        .execute();
      const wanted: Uuid[] = [];
      for (const name of spec.teams) {
        wanted.push(await devTeam(tx, org.id, name));
      }
      await replaceDevRows(tx, "team_members", org.id, person_id, wanted);
      const managed: Uuid[] = [];
      for (const name of spec.manages) {
        managed.push(await devTeam(tx, org.id, name));
      }
      await replaceDevRows(tx, "team_managers", org.id, person_id, managed);
    }
    if (body.parent_teams !== undefined && first !== null) {
      await applyParents(tx, first, body.parent_teams);
    }
    const homeSlug = body.home ?? null;
    const homeOrg = homeSlug === null ? null : await orgBySlug(tx, homeSlug);
    const hasHome = await tx
      .selectFrom("org_memberships")
      .select("org_id")
      .where("person_id", "=", person_id)
      .where("is_home", "=", true)
      .executeTakeFirst();
    const target = homeOrg?.id ?? (hasHome === undefined ? first : null);
    if (target !== null) {
      const member = await tx
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", person_id)
        .where("org_id", "=", target)
        .executeTakeFirst();
      if (member === undefined) {
        throw AppError.invalidRequest("home must be an org of the person");
      }
      await tx
        .updateTable("org_memberships")
        .set({ is_home: false })
        .where("person_id", "=", person_id)
        .where("is_home", "=", true)
        .execute();
      await tx
        .updateTable("org_memberships")
        .set({ is_home: true, home_source: "manual" })
        .where("person_id", "=", person_id)
        .where("org_id", "=", target)
        .execute();
    }
    if (body.platform_role !== undefined) {
      const has = await tx
        .selectFrom("platform_role_grants")
        .select("id")
        .where("person_id", "=", person_id)
        .where("role", "=", body.platform_role)
        .where("source", "=", "manual")
        .executeTakeFirst();
      if (has === undefined) {
        await tx
          .insertInto("platform_role_grants")
          .values({ id: newId(), person_id, role: body.platform_role, org_ids: null, source: "manual" })
          .execute();
      }
    }
    return person_id;
  });
  if (body.pending_org !== undefined) {
    const org = await withPlatform(stores, (tx) => orgBySlug(tx, body.pending_org ?? ""));
    await pendingRequestIn(stores, org.id, person, address, now);
  }
  await grantEnvSuperuser(stores, person, address);
  return person;
}
