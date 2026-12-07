// Owned by T10. The Entra directory sync (09 section 10 B4, G34 item 4, G35 items 1 and 11, G36 item 8): teams with
// their hierarchy, team managers, org memberships with roles and home org, platform grants and deactivation. It runs
// inside the api (an hourly, advisory-locked loop); every Graph read happens before the first write, and all writes
// of one run are one transaction, so a Graph outage changes nothing (IDN-006).
import { sql } from "kysely";
import * as audit from "../audit.js";
import { withPlatform, type Tx } from "../db/index.js";
import { AppError } from "../error.js";
import { newId, type Uuid } from "../ids.js";
import type { JsonValue } from "../json.js";
import type { Stores } from "../stores.js";
import type { DirectoryUser, GraphClient, Group } from "./graph.js";
import type { Role } from "../auth/principal.js";
import { ensureHome, ensureMembership, setHome, upsertIdentity } from "./people.js";
import { ENTRA_PROVIDER_ID } from "./oidc.js";

export interface SyncReport {
  people: number;
  teams: number;
  memberships: number;
  deactivated: number;
}

const ZERO: SyncReport = { people: 0, teams: 0, memberships: 0, deactivated: 0 };
const LOCK_KEY = "directory_sync";
/** Teams made by dev login (`idp_group_id = 'dev:' + name`) are not Entra groups; the sync never touches them. */
const DEV_GROUP = "dev:%";
/** Graph reads per team group run this many at a time. */
const READ_CONCURRENCY = 6;

// ---- pure rules -------------------------------------------------------------------------------------

/** The role rule (task context): admin group, else manager group, else member. `manual` rows are skipped by the caller. */
export function roleOf(
  groups: ReadonlySet<string>,
  admin_group: string | null,
  manager_group: string | null,
): Role {
  if (admin_group !== null && groups.has(admin_group)) {
    return "admin";
  }
  return manager_group !== null && groups.has(manager_group) ? "manager" : "member";
}

export interface ParentInput {
  /** every team of the org that has a group: id and name (a team with a fixed parent is not recomputed) */
  teams: { id: string; name: string }[];
  /** child id to the ids of every team group it is a direct member of */
  candidates: ReadonlyMap<string, readonly string[]>;
  /** parents that are fixed (set by an admin); they count as edges when looking for cycles */
  fixed: ReadonlyMap<string, string | null>;
}

export interface ParentResult {
  parents: Map<string, string | null>;
  /** children with more than one candidate parent (the lowest name won) */
  multiple: string[];
  /** children whose parent edge would have closed a cycle (their parent stays null) */
  cycle: string[];
}

/** D47, IDN-005: the parent is the candidate with the lowest name (then id); an edge that closes a cycle is dropped. */
export function computeParents(input: ParentInput): ParentResult {
  const byId = new Map(input.teams.map((t) => [t.id, t]));
  const parentOf = new Map<string, string | null>(input.fixed);
  const parents = new Map<string, string | null>();
  const multiple: string[] = [];
  const cycle: string[] = [];
  const order = input.teams
    .filter((t) => !input.fixed.has(t.id))
    .sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)));
  for (const child of order) {
    const options = (input.candidates.get(child.id) ?? [])
      .filter((p) => p !== child.id)
      .map((p) => byId.get(p) ?? { id: p, name: p })
      .sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)));
    if (options.length > 1) {
      multiple.push(child.id);
    }
    const chosen = options[0]?.id ?? null;
    let closes = false;
    for (let at = chosen; at !== null; at = parentOf.get(at) ?? null) {
      if (at === child.id) {
        closes = true;
        break;
      }
    }
    if (closes) {
      cycle.push(child.id);
    }
    const parent = closes ? null : chosen;
    parentOf.set(child.id, parent);
    parents.set(child.id, parent);
  }
  return { parents, multiple, cycle };
}

// ---- reading the directory --------------------------------------------------------------------------

interface OrgInfo {
  id: Uuid;
  slug: string;
  is_default: boolean;
  admin_group: string | null;
  manager_group: string | null;
  prefix: string | null;
  groups: { group_id: string; priority: number }[];
}

interface TeamSnap {
  group: Group;
  member_groups: string[];
  users: DirectoryUser[];
  owners: DirectoryUser[];
}

interface OrgSnap {
  org: OrgInfo;
  group_users: Map<string, DirectoryUser[]>;
  teams: TeamSnap[];
}

interface PlatformSnap {
  role: "superuser" | "operator" | "analyst";
  users: DirectoryUser[];
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item !== undefined) {
        out[i] = await fn(item);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function loadEntraOrgs(stores: Stores, only?: Uuid): Promise<OrgInfo[]> {
  const cfg = stores.config;
  return withPlatform(stores, async (tx) => {
    let q = tx.selectFrom("orgs").selectAll().where("directory_source", "=", "entra").orderBy("id");
    if (only !== undefined) {
      q = q.where("id", "=", only);
    }
    const orgs = await q.execute();
    const groups = await tx
      .selectFrom("org_entra_groups")
      .select(["org_id", "group_id", "priority"])
      .execute();
    return orgs.map((o) => ({
      id: o.id,
      slug: o.slug,
      is_default: o.is_default,
      admin_group: o.entra_admin_group_id ?? (o.is_default ? cfg.entra_admin_group_id : null),
      manager_group: o.entra_manager_group_id ?? (o.is_default ? cfg.entra_manager_group_id : null),
      prefix: nonEmpty(o.team_group_prefix ?? (o.is_default ? cfg.entra_team_group_prefix : null)),
      groups: groups
        .filter((g) => g.org_id === o.id)
        .map((g) => ({ group_id: g.group_id, priority: g.priority })),
    }));
  });
}

function nonEmpty(s: string | null): string | null {
  return s === null || s === "" ? null : s;
}

async function usersOrNone(graph: GraphClient, group_id: string): Promise<DirectoryUser[]> {
  try {
    return await graph.groupMemberUsers(group_id);
  } catch (e) {
    if (e instanceof AppError && e.kind === "not_found") {
      return [];
    }
    throw e;
  }
}

async function readOrg(graph: GraphClient, org: OrgInfo): Promise<OrgSnap> {
  const wanted = new Set([
    ...org.groups.map((g) => g.group_id),
    ...[org.admin_group, org.manager_group].filter((g) => g !== null),
  ]);
  const group_users = new Map<string, DirectoryUser[]>();
  for (const id of wanted) {
    group_users.set(id, await usersOrNone(graph, id));
  }
  const groups = org.prefix === null ? [] : await graph.groupsWithPrefix(org.prefix);
  const teams = await mapLimit(groups, READ_CONCURRENCY, async (group) => ({
    group,
    member_groups: await graph.groupMemberGroups(group.id),
    users: await usersOrNone(graph, group.id),
    owners: await graph.groupOwnerUsers(group.id),
  }));
  return { org, group_users, teams };
}

function platformGroups(stores: Stores): { role: PlatformSnap["role"]; group_id: string }[] {
  const c = stores.config;
  const all: [PlatformSnap["role"], string | null][] = [
    ["superuser", c.entra_platform_superuser_group_id],
    ["operator", c.entra_platform_operator_group_id],
    ["analyst", c.entra_platform_analyst_group_id],
  ];
  return all.flatMap(([role, group_id]) => (group_id === null ? [] : [{ role, group_id }]));
}

// ---- writing ----------------------------------------------------------------------------------------

type Persons = Map<string, Uuid>;

/** Upserts every enabled user of the snapshot (a disabled user is the deactivation pass's business). */
async function upsertUsers(
  tx: Tx,
  org: Uuid,
  users: Iterable<DirectoryUser>,
  persons: Persons,
  now: Date,
): Promise<number> {
  let changed = 0;
  for (const u of users) {
    if (!u.account_enabled || persons.has(u.oid)) {
      continue;
    }
    const r = await upsertIdentity(
      tx,
      org,
      {
        provider: ENTRA_PROVIDER_ID,
        subject: u.oid,
        email: u.email,
        display_name: u.display_name,
        trusted: true,
        authoritative: true,
      },
      true,
      now,
    );
    persons.set(u.oid, r.person_id);
    changed += r.changed ? 1 : 0;
  }
  return changed;
}

async function applyTeams(
  tx: Tx,
  snap: OrgSnap,
  persons: Persons,
  report: SyncReport,
  log: Stores["log"],
): Promise<void> {
  const org = snap.org.id;
  const existing = await tx
    .selectFrom("teams")
    .select(["id", "name", "idp_group_id", "source", "parent_source", "parent_team_id"])
    .where("org_id", "=", org)
    .execute();
  const entra = existing.filter(
    (t) => t.source === "entra" && t.idp_group_id !== null && !t.idp_group_id.startsWith("dev:"),
  );
  const byGroup = new Map(entra.map((t) => [t.idp_group_id ?? "", t]));
  const teamOf = new Map<string, Uuid>();
  const changed = new Set<Uuid>();
  for (const t of snap.teams) {
    const name = t.group.display_name.slice(snap.org.prefix?.length ?? 0);
    const have = byGroup.get(t.group.id);
    if (have === undefined) {
      const id = newId();
      await tx
        .insertInto("teams")
        .values({ id, org_id: org, name, idp_group_id: t.group.id, source: "entra" })
        .execute();
      teamOf.set(t.group.id, id);
      changed.add(id);
    } else {
      teamOf.set(t.group.id, have.id);
      if (have.name !== name) {
        await tx.updateTable("teams").set({ name }).where("id", "=", have.id).execute();
        changed.add(have.id);
      }
    }
  }
  // parents (D47, G13): admin-set parents are fixed edges and are never written
  const candidates = new Map<string, string[]>();
  for (const t of snap.teams) {
    const parent = teamOf.get(t.group.id);
    for (const child_group of t.member_groups) {
      const child = teamOf.get(child_group);
      if (child !== undefined && parent !== undefined) {
        candidates.set(child, [...(candidates.get(child) ?? []), parent]);
      }
    }
  }
  const fixed = new Map<string, string | null>(
    existing.filter((t) => t.parent_source === "admin").map((t) => [t.id, t.parent_team_id]),
  );
  const tracked = snap.teams.flatMap((t) => {
    const id = teamOf.get(t.group.id);
    return id === undefined ? [] : [{ id, name: t.group.display_name }];
  });
  const result = computeParents({ teams: tracked, candidates, fixed });
  for (const id of [...result.multiple, ...result.cycle]) {
    log.warn(
      { org_id: org, team_id: id, cycle: result.cycle.includes(id) },
      "team has several parents or a parent cycle",
    );
  }
  const current = new Map(existing.map((t) => [t.id, t.parent_team_id]));
  for (const [id, parent] of result.parents) {
    if ((current.get(id) ?? null) !== parent) {
      await tx
        .updateTable("teams")
        .set({ parent_team_id: parent })
        .where("id", "=", id)
        .where("parent_source", "=", "entra")
        .execute();
      changed.add(id);
    }
  }
  report.teams += changed.size;
  // members and managers of every Entra team; a team whose group is gone keeps its row and loses its members
  const live = new Set(snap.teams.map((t) => t.group.id));
  for (const t of entra) {
    if (!live.has(t.idp_group_id ?? "")) {
      const gone = await tx.deleteFrom("team_members").where("team_id", "=", t.id).executeTakeFirst();
      const goneManagers = await tx
        .deleteFrom("team_managers")
        .where("team_id", "=", t.id)
        .where("source", "=", "entra")
        .executeTakeFirst();
      report.memberships += Number(gone.numDeletedRows) + Number(goneManagers.numDeletedRows);
    }
  }
  for (const t of snap.teams) {
    const team_id = teamOf.get(t.group.id);
    if (team_id === undefined) {
      continue;
    }
    report.memberships += await replaceSet(
      tx,
      "team_members",
      { team_id, org_id: org },
      people(t.users, persons),
    );
    report.memberships += await replaceSet(
      tx,
      "team_managers",
      { team_id, org_id: org },
      people(t.owners, persons),
      "entra",
    );
  }
}

function people(users: readonly DirectoryUser[], persons: Persons): Set<Uuid> {
  return new Set(
    users.flatMap((u) => (u.account_enabled && persons.has(u.oid) ? [persons.get(u.oid) ?? ""] : [])),
  );
}

/** Makes the rows of `table` for one team equal `desired` (only `source` rows for managers); returns rows changed. */
async function replaceSet(
  tx: Tx,
  table: "team_members" | "team_managers",
  key: { team_id: Uuid; org_id: Uuid },
  desired: Set<Uuid>,
  source?: "entra",
): Promise<number> {
  let q = tx.selectFrom(table).select("person_id").where("team_id", "=", key.team_id);
  if (source !== undefined && table === "team_managers") {
    q = q.where(sql<boolean>`source = ${source}`);
  }
  const have = new Set((await q.execute()).map((r) => r.person_id));
  let changed = 0;
  for (const person_id of have) {
    if (!desired.has(person_id)) {
      let d = tx.deleteFrom(table).where("team_id", "=", key.team_id).where("person_id", "=", person_id);
      if (source !== undefined && table === "team_managers") {
        d = d.where(sql<boolean>`source = ${source}`);
      }
      await d.execute();
      changed += 1;
    }
  }
  for (const person_id of desired) {
    if (!have.has(person_id)) {
      if (table === "team_managers") {
        await tx
          .insertInto("team_managers")
          .values({ org_id: key.org_id, team_id: key.team_id, person_id, source: "entra" })
          .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
          .execute();
      } else {
        await tx
          .insertInto("team_members")
          .values({ org_id: key.org_id, team_id: key.team_id, person_id })
          .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
          .execute();
      }
      changed += 1;
    }
  }
  return changed;
}

/** Memberships and roles of one org (G34 item 4); returns the best group priority per person for the home org. */
async function applyMemberships(
  tx: Tx,
  snap: OrgSnap,
  persons: Persons,
  report: SyncReport,
): Promise<Map<Uuid, number>> {
  const { org } = snap;
  const priority = new Map<Uuid, number>();
  const member = new Set<Uuid>();
  for (const g of org.groups) {
    for (const p of people(snap.group_users.get(g.group_id) ?? [], persons)) {
      member.add(p);
      priority.set(p, Math.min(priority.get(p) ?? g.priority, g.priority));
    }
  }
  if (org.is_default) {
    // the default org also holds everyone discovered through its admin, manager and team groups
    for (const id of [org.admin_group, org.manager_group]) {
      for (const p of people(id === null ? [] : (snap.group_users.get(id) ?? []), persons)) {
        member.add(p);
      }
    }
    for (const t of snap.teams) {
      for (const p of people(t.users, persons)) {
        member.add(p);
      }
    }
  }
  const admins = people(
    org.admin_group === null ? [] : (snap.group_users.get(org.admin_group) ?? []),
    persons,
  );
  const managers = people(
    org.manager_group === null ? [] : (snap.group_users.get(org.manager_group) ?? []),
    persons,
  );
  const roleFor = (p: Uuid): Role => (admins.has(p) ? "admin" : managers.has(p) ? "manager" : "member");
  for (const p of member) {
    if (await ensureMembership(tx, org.id, p, roleFor(p), "entra")) {
      report.memberships += 1;
    }
  }
  const rows = await tx
    .selectFrom("org_memberships")
    .select(["person_id", "role", "role_source"])
    .where("org_id", "=", org.id)
    .where("role_source", "=", "entra")
    .execute();
  for (const r of rows) {
    if (member.has(r.person_id)) {
      continue;
    }
    if (org.is_default) {
      // the default org is the fallback: kept while the person is enabled (deactivation removes it); only the role follows the groups
      if (await ensureMembership(tx, org.id, r.person_id, roleFor(r.person_id), "entra")) {
        report.memberships += 1;
      }
    } else {
      await tx
        .deleteFrom("org_memberships")
        .where("org_id", "=", org.id)
        .where("person_id", "=", r.person_id)
        .execute();
      report.memberships += 1;
    }
  }
  return priority;
}

/** Everyone who signed in with Entra and belongs to no org yet is a member of the default org (G35 item 1). */
async function applyDefaultFallback(tx: Tx, org: OrgInfo, report: SyncReport): Promise<void> {
  const loose = await tx
    .selectFrom("person_identities as i")
    .innerJoin("people as p", "p.id", "i.person_id")
    .select("p.id")
    .where("i.provider", "=", ENTRA_PROVIDER_ID)
    .where("p.active", "=", true)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom("org_memberships as m").select("m.person_id").whereRef("m.person_id", "=", "p.id"),
        ),
      ),
    )
    .execute();
  for (const p of loose) {
    if (await ensureMembership(tx, org.id, p.id, "member", "entra")) {
      report.memberships += 1;
    }
  }
}

async function applyHomes(
  tx: Tx,
  priorities: Map<Uuid, Map<Uuid, number>>,
  touched: Iterable<Uuid>,
  default_org: Uuid,
  report: SyncReport,
): Promise<void> {
  for (const person of new Set([...touched, ...priorities.keys()])) {
    const best = [...(priorities.get(person) ?? new Map<Uuid, number>())].sort(
      (a, b) => a[1] - b[1] || a[0].localeCompare(b[0]),
    )[0];
    if (best !== undefined && (await setHome(tx, person, best[0]))) {
      report.memberships += 1;
    }
    if (await ensureHome(tx, person, default_org)) {
      report.memberships += 1;
    }
  }
}

async function applyPlatform(tx: Tx, snaps: PlatformSnap[], persons: Persons, now: Date): Promise<void> {
  for (const s of snaps) {
    const wanted = people(s.users, persons);
    const have = await tx
      .selectFrom("platform_role_grants")
      .select(["id", "person_id"])
      .where("role", "=", s.role)
      .where("source", "=", "entra")
      .execute();
    for (const g of have) {
      if (!wanted.has(g.person_id)) {
        await tx.deleteFrom("platform_role_grants").where("id", "=", g.id).execute();
        await audit.record(tx, null, null, "platform.revoke", g.person_id, { role: s.role, source: "entra" });
      }
    }
    for (const p of wanted) {
      if (!have.some((g) => g.person_id === p)) {
        await tx
          .insertInto("platform_role_grants")
          .values({
            id: newId(),
            person_id: p,
            role: s.role,
            org_ids: null,
            source: "entra",
            created_at: now,
          })
          .execute();
        await audit.record(tx, null, null, "platform.grant", p, { role: s.role, source: "entra" });
      }
    }
  }
}

/** IDN-007, IDN-039, G36 item 8: deactivate disabled or missing Entra people and revoke their credentials. */
async function applyDeactivation(
  tx: Tx,
  disabled: ReadonlySet<string>,
  now: Date,
  report: SyncReport,
): Promise<void> {
  if (disabled.size === 0) {
    return;
  }
  const rows = await tx
    .selectFrom("person_identities as i")
    .innerJoin("people as p", "p.id", "i.person_id")
    .select(["p.id", "i.subject"])
    .where("i.provider", "=", ENTRA_PROVIDER_ID)
    .where("p.active", "=", true)
    .where("i.subject", "in", [...disabled])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("org_memberships as m")
            .innerJoin("orgs as o", "o.id", "m.org_id")
            .select("m.person_id")
            .whereRef("m.person_id", "=", "p.id")
            .where("o.directory_source", "=", "manual"),
        ),
      ),
    )
    .execute();
  for (const p of rows) {
    const home = await tx
      .selectFrom("org_memberships")
      .select("org_id")
      .where("person_id", "=", p.id)
      .where("is_home", "=", true)
      .executeTakeFirst();
    await tx
      .updateTable("people")
      .set({ active: false, deactivated_at: sql`COALESCE(deactivated_at, ${now})` })
      .where("id", "=", p.id)
      .execute();
    const sessions = await tx
      .updateTable("web_sessions")
      .set({ revoked_at: now })
      .where("person_id", "=", p.id)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    const tokens = await tx
      .updateTable("oauth_tokens")
      .set({ revoked_at: now })
      .where("person_id", "=", p.id)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    const keys = await tx
      .updateTable("api_keys")
      .set({ revoked_at: now })
      .where("person_id", "=", p.id)
      .where("principal_type", "=", "personal")
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    await tx
      .deleteFrom("org_memberships")
      .where("person_id", "=", p.id)
      .where("org_id", "in", (eb) =>
        eb.selectFrom("orgs").select("id").where("directory_source", "=", "entra"),
      )
      .execute();
    await audit.record(tx, home?.org_id ?? null, null, "person.deactivated", p.id, {
      sessions: Number(sessions.numUpdatedRows),
      oauth_tokens: Number(tokens.numUpdatedRows),
      personal_keys: Number(keys.numUpdatedRows),
    });
    report.deactivated += 1;
  }
}

/** Which active Entra people Graph reports as disabled or missing; `seen` are the users the group reads returned. */
async function readDisabled(
  stores: Stores,
  graph: GraphClient,
  seen: Map<string, DirectoryUser>,
): Promise<Set<string>> {
  const known = await withPlatform(stores, (tx) =>
    tx
      .selectFrom("person_identities as i")
      .innerJoin("people as p", "p.id", "i.person_id")
      .select("i.subject")
      .where("i.provider", "=", ENTRA_PROVIDER_ID)
      .where("p.active", "=", true)
      .execute(),
  );
  const disabled = new Set<string>();
  const unseen: string[] = [];
  for (const { subject } of known) {
    const u = seen.get(subject);
    if (u === undefined) {
      unseen.push(subject);
    } else if (!u.account_enabled) {
      disabled.add(subject);
    }
  }
  await mapLimit(unseen, READ_CONCURRENCY, async (oid) => {
    try {
      if (!(await graph.user(oid)).account_enabled) {
        disabled.add(oid);
      }
    } catch (e) {
      if (e instanceof AppError && e.kind === "not_found") {
        disabled.add(oid);
        return;
      }
      throw e;
    }
  });
  return disabled;
}

function collect(snaps: OrgSnap[], platform: PlatformSnap[]): Map<string, DirectoryUser> {
  const seen = new Map<string, DirectoryUser>();
  const add = (users: readonly DirectoryUser[]): void => {
    for (const u of users) {
      seen.set(u.oid, u);
    }
  };
  for (const s of snaps) {
    for (const users of s.group_users.values()) {
      add(users);
    }
    for (const t of s.teams) {
      add(t.users);
      add(t.owners);
    }
  }
  for (const p of platform) {
    add(p.users);
  }
  return seen;
}

function sum(a: SyncReport, b: SyncReport): SyncReport {
  return {
    people: a.people + b.people,
    teams: a.teams + b.teams,
    memberships: a.memberships + b.memberships,
    deactivated: a.deactivated + b.deactivated,
  };
}

function asJson(r: SyncReport): JsonValue {
  return { people: r.people, teams: r.teams, memberships: r.memberships, deactivated: r.deactivated };
}

/** Applies the snapshots of orgs in one go; the caller holds the transaction. */
async function applyOrgs(
  stores: Stores,
  tx: Tx,
  snaps: OrgSnap[],
  now: Date,
  persons: Persons,
): Promise<{ total: SyncReport; priorities: Map<Uuid, Map<Uuid, number>>; touched: Set<Uuid> }> {
  let total = { ...ZERO };
  const priorities = new Map<Uuid, Map<Uuid, number>>();
  const touched = new Set<Uuid>();
  for (const snap of snaps) {
    const report = { ...ZERO };
    const users: DirectoryUser[] = [
      ...[...snap.group_users.values()].flat(),
      ...snap.teams.flatMap((t) => [...t.users, ...t.owners]),
    ];
    report.people += await upsertUsers(tx, snap.org.id, users, persons, now);
    await applyTeams(tx, snap, persons, report, stores.log);
    const best = await applyMemberships(tx, snap, persons, report);
    if (snap.org.is_default) {
      await applyDefaultFallback(tx, snap.org, report);
    }
    for (const [p, pr] of best) {
      priorities.set(p, (priorities.get(p) ?? new Map<Uuid, number>()).set(snap.org.id, pr));
    }
    for (const p of persons.values()) {
      touched.add(p);
    }
    await audit.record(tx, snap.org.id, null, "directory.sync", "org", asJson(report));
    total = sum(total, report);
  }
  return { total, priorities, touched };
}

/** Syncs one `entra` org (T47 calls it after a mapping change); a `manual` org is skipped. Takes no lock. */
export async function syncOrg(stores: Stores, graph: GraphClient, org_id: Uuid): Promise<SyncReport> {
  const [org] = await loadEntraOrgs(stores, org_id);
  if (org === undefined) {
    return { ...ZERO };
  }
  const snap = await readOrg(graph, org);
  const now = stores.clock.now();
  const default_org = stores.config.default_org_id;
  return withPlatform(stores, async (tx) => {
    const persons: Persons = new Map();
    const { total, priorities, touched } = await applyOrgs(stores, tx, [snap], now, persons);
    await applyHomes(tx, priorities, touched, default_org, total);
    return total;
  });
}

export interface LockPool {
  connect(): Promise<{
    query(sql: string, params: string[]): Promise<{ rows: { ok?: boolean }[] }>;
    release(err?: Error | boolean): void;
  }>;
}

/**
 * Holds the Postgres advisory lock on a dedicated connection while `fn` runs; null when another replica holds it. If the
 * unlock fails, the connection is destroyed (T10-R6): a session lock must never stay on a pooled connection.
 */
export async function withLock<T>(pool: LockPool, fn: () => Promise<T>): Promise<T | null> {
  const conn = await pool.connect();
  let broken: Error | boolean | undefined;
  try {
    const got = await conn.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [LOCK_KEY]);
    if (got.rows[0]?.ok !== true) {
      return null;
    }
    try {
      return await fn();
    } finally {
      try {
        await conn.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
      } catch (e) {
        broken = e instanceof Error ? e : true;
      }
    }
  } finally {
    conn.release(broken);
  }
}

/**
 * The full sync: every `entra` org, platform grants and deactivation. One replica at a time (the lock); a Graph
 * failure aborts the run before anything is written (IDN-006).
 */
export async function syncAll(stores: Stores, graph: GraphClient): Promise<SyncReport> {
  const run = await withLock(stores.pool, async () => {
    const orgs = await loadEntraOrgs(stores);
    const snaps: OrgSnap[] = [];
    for (const o of orgs) {
      snaps.push(await readOrg(graph, o));
    }
    const platform: PlatformSnap[] = [];
    for (const g of platformGroups(stores)) {
      platform.push({ role: g.role, users: await usersOrNone(graph, g.group_id) });
    }
    const disabled = await readDisabled(stores, graph, collect(snaps, platform));
    const now = stores.clock.now();
    const default_org = stores.config.default_org_id;
    return withPlatform(stores, async (tx) => {
      await tx.deleteFrom("web_sessions").where("expires_at", "<=", now).execute(); // T10-R8
      const persons: Persons = new Map();
      const deactivation = { ...ZERO };
      await applyDeactivation(tx, disabled, now, deactivation);
      const { total, priorities, touched } = await applyOrgs(stores, tx, snaps, now, persons);
      await upsertUsers(
        tx,
        default_org,
        platform.flatMap((p) => p.users),
        persons,
        now,
      );
      await applyPlatform(tx, platform, persons, now);
      await applyHomes(tx, priorities, touched, default_org, total);
      return sum(total, deactivation);
    });
  });
  if (run === null) {
    stores.log.info({ org_id: "platform" }, "directory sync skipped: another replica holds the lock");
    return { ...ZERO };
  }
  return run;
}

/**
 * Re-reads one person's groups at sign-in (task step 7): memberships and role per `entra` org, the home org, the
 * person's Entra teams and their platform grants. Teams that do not exist yet are created by the next `syncAll`.
 */
export async function syncUserGroups(
  stores: Stores,
  graph: GraphClient,
  person_id: Uuid,
  oid: string,
): Promise<void> {
  const groups = new Set(await graph.transitiveGroupIds(oid));
  // the default org last: it is the fallback for a person who belongs to no other org
  const orgs = (await loadEntraOrgs(stores)).sort((a, b) => Number(a.is_default) - Number(b.is_default));
  const default_org = stores.config.default_org_id;
  const now = stores.clock.now();
  await withPlatform(stores, async (tx) => {
    const best = new Map<Uuid, number>();
    for (const org of orgs) {
      const matched = org.groups.filter((g) => groups.has(g.group_id));
      if (matched.length > 0) {
        best.set(org.id, Math.min(...matched.map((g) => g.priority)));
        await ensureMembership(
          tx,
          org.id,
          person_id,
          roleOf(groups, org.admin_group, org.manager_group),
          "entra",
        );
      } else if (!org.is_default) {
        await tx
          .deleteFrom("org_memberships")
          .where("org_id", "=", org.id)
          .where("person_id", "=", person_id)
          .where("role_source", "=", "entra")
          .execute();
      } else {
        // the default org is the fallback: the person keeps it (when they belong to nothing else); only the role follows the groups
        const other = await tx
          .selectFrom("org_memberships")
          .select("org_id")
          .where("person_id", "=", person_id)
          .where("org_id", "<>", org.id)
          .limit(1)
          .executeTakeFirst();
        const own = await tx
          .selectFrom("org_memberships")
          .select("org_id")
          .where("person_id", "=", person_id)
          .where("org_id", "=", org.id)
          .executeTakeFirst();
        if (own !== undefined || other === undefined) {
          await ensureMembership(
            tx,
            org.id,
            person_id,
            roleOf(groups, org.admin_group, org.manager_group),
            "entra",
          );
        }
      }
    }
    const first = [...best].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))[0];
    if (first !== undefined) {
      await setHome(tx, person_id, first[0]);
    }
    await ensureHome(tx, person_id, default_org);
    const member_of = new Set(
      (
        await tx.selectFrom("org_memberships").select("org_id").where("person_id", "=", person_id).execute()
      ).map((m) => m.org_id),
    );
    const teams = await tx
      .selectFrom("teams")
      .select(["id", "org_id", "idp_group_id"])
      .where("source", "=", "entra")
      .where("idp_group_id", "is not", null)
      .where(sql<boolean>`idp_group_id NOT LIKE ${DEV_GROUP}`)
      .execute();
    for (const t of teams) {
      const want = member_of.has(t.org_id) && groups.has(t.idp_group_id ?? "");
      if (want) {
        await tx
          .insertInto("team_members")
          .values({ org_id: t.org_id, team_id: t.id, person_id })
          .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
          .execute();
      } else {
        await tx
          .deleteFrom("team_members")
          .where("team_id", "=", t.id)
          .where("person_id", "=", person_id)
          .execute();
      }
    }
    const grants = platformGroups(stores);
    for (const g of grants) {
      const has = await tx
        .selectFrom("platform_role_grants")
        .select("id")
        .where("person_id", "=", person_id)
        .where("role", "=", g.role)
        .where("source", "=", "entra")
        .executeTakeFirst();
      if (groups.has(g.group_id) && has === undefined) {
        await tx
          .insertInto("platform_role_grants")
          .values({ id: newId(), person_id, role: g.role, org_ids: null, source: "entra", created_at: now })
          .execute();
        await audit.record(tx, null, null, "platform.grant", person_id, { role: g.role, source: "entra" });
      } else if (!groups.has(g.group_id) && has !== undefined) {
        await tx.deleteFrom("platform_role_grants").where("id", "=", has.id).execute();
        await audit.record(tx, null, null, "platform.revoke", person_id, { role: g.role, source: "entra" });
      }
    }
  });
}

// ---- the loop ---------------------------------------------------------------------------------------

/** Hourly (D54). */
export const SYNC_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Runs `syncAll` now and then every hour from a `setTimeout` chain whose timer is `unref()`ed. Returns the function
 * that stops it. Without a Graph client (no `ENTRA_*`) it logs once and does nothing.
 */
export function startSyncLoop(
  stores: Stores,
  graph: GraphClient | null,
  interval_ms = SYNC_INTERVAL_MS,
): () => void {
  if (graph === null) {
    stores.log.info({ org_id: "platform" }, "directory sync disabled: ENTRA_* is not set");
    return () => undefined;
  }
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async (): Promise<void> => {
    try {
      const r = await syncAll(stores, graph);
      stores.log.info({ org_id: "platform", ...r }, "directory sync done");
    } catch (e) {
      stores.log.warn(
        { org_id: "platform", reason: e instanceof Error ? e.name : "unknown" },
        "directory sync failed",
      );
    }
    if (!stopped) {
      timer = setTimeout(() => void tick(), interval_ms);
      timer.unref();
    }
  };
  timer = setTimeout(() => void tick(), 0);
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
