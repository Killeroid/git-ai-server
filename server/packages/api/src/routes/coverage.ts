// Owned by T31 (09 section 4.2): `GET /v1/coverage` (commit coverage for the org, teams, repos and, under the per-person
// policy, people) and `GET /v1/clients` (client health). Session only (the `webPrincipal` resolver). Coverage is
// (tracked + bot) / (tracked + bot + untracked) over landed commits in the window; `pending` is reported apart and
// `merge` and `automation` commits are left out (SPECS ATT-027, 09 section 10 D1). A team below `min_team_size` is never
// shown on its own: its counts go to the nearest ancestor that is large enough, or only to the org totals (PRV-009).
// Per-person rows go through `policy.*` and every read of someone else is audit-logged (PRV-005, D63). Keep `routes`
// and `onStartup` exported.
import {
  AppError,
  audit,
  db,
  policy,
  settings,
  toSafeInt,
  type Principal,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, webPrincipal } from "../route.js";

const DAY_MS = 24 * 3600 * 1000;
const MAX_WINDOW_DAYS = 400;
const DEFAULT_WINDOW_DAYS = 30;
const ACTIVE_DAYS = 7;
const STALE_DAYS = 3;
const TOP_VERSIONS = 5;
const MULTI_TEAM_NOTE = "multi-team-authors-counted-per-team";

// ---- shapes ------------------------------------------------------------------------------------------

/** 09 section 4.4 `CoverageRow`; `person` extends its `scope` union (T31 hand-off). */
interface CoverageRow {
  scope: "org" | "team" | "repo" | "person";
  id: string;
  name: string;
  tracked: number;
  bot: number;
  untracked: number;
  pending: number;
  coverage: number;
}

interface Counts {
  tracked: number;
  bot: number;
  untracked: number;
  pending: number;
}

interface ClientGroup {
  installs: number;
  active_7d: number;
  stale: number;
  notes_stale: number;
  versions: Map<string, number>;
}

interface ClientRow {
  key: string;
  label: string;
  installs: number;
  active_7d: number;
  stale: number;
  notes_stale: number;
  versions: { version: string; installs: number }[];
}

/** `ClientHealth` (T31 task file; not yet in 09 section 4.4). */
interface ClientHealth {
  group_by: "os" | "team" | "version";
  rows: ClientRow[];
}

interface PersonInstalls {
  installs: {
    install_id: string;
    git_ai_version: string | null;
    os: string | null;
    last_seen_at: string | null;
    last_metrics_at: string | null;
    last_notes_at: string | null;
  }[];
}

const coverageQuery = z.object({
  scope: z.enum(["org", "team", "repo", "person"]).default("org"),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  team_id: z.uuid().optional(),
  person_id: z.uuid().optional(),
});

const clientsQuery = z.object({
  group_by: z.enum(["os", "team", "version"]).default("os"),
  person_id: z.uuid().optional(),
});

// ---- small-team rollup (PRV-009) ---------------------------------------------------------------------

interface TeamInfo {
  id: Uuid;
  name: string;
  parent_team_id: Uuid | null;
  members: number;
}

/** Teams with their member counts; only people with an `org_memberships` row of the org count (not pending or removed). */
async function loadTeams(tx: Tx, org_id: Uuid): Promise<TeamInfo[]> {
  const rows = await tx
    .selectFrom("teams as t")
    .leftJoin("team_members as m", (j) =>
      j.onRef("m.team_id", "=", "t.id").onRef("m.org_id", "=", "t.org_id"),
    )
    .leftJoin("org_memberships as om", (j) =>
      j.onRef("om.person_id", "=", "m.person_id").onRef("om.org_id", "=", "t.org_id"),
    )
    .select(["t.id", "t.name", "t.parent_team_id"])
    .select((eb) => eb.fn.count<string>("om.person_id").as("members"))
    .where("t.org_id", "=", org_id)
    .groupBy(["t.id", "t.name", "t.parent_team_id"])
    .execute();
  return rows.map((r) => ({ ...r, members: toSafeInt(r.members) }));
}

/** The nearest ancestor of `team` with at least `min` members, or null (cycle safe). */
function qualifyingAncestor(team: TeamInfo, byId: Map<Uuid, TeamInfo>, min: number): TeamInfo | null {
  const seen = new Set<Uuid>([team.id]);
  let next = team.parent_team_id;
  while (next !== null && !seen.has(next)) {
    seen.add(next);
    const t = byId.get(next);
    if (t === undefined) {
      return null;
    }
    if (t.members >= min) {
      return t;
    }
    next = t.parent_team_id;
  }
  return null;
}

/** Every team with at least `min` members, with its own data plus that of the small teams rolled into it. */
function rollUp<T>(
  teams: TeamInfo[],
  data: Map<Uuid, T>,
  min: number,
  empty: () => T,
  add: (into: T, from: T) => void,
): { team: TeamInfo; data: T }[] {
  const byId = new Map(teams.map((t) => [t.id, t]));
  const out = new Map<Uuid, T>();
  for (const t of teams) {
    if (t.members >= min) {
      const mine = empty();
      const own = data.get(t.id);
      if (own !== undefined) {
        add(mine, own);
      }
      out.set(t.id, mine);
    }
  }
  for (const t of teams) {
    const own = data.get(t.id);
    if (t.members < min && own !== undefined) {
      const target = qualifyingAncestor(t, byId, min);
      const into = target === null ? undefined : out.get(target.id);
      if (into !== undefined) {
        add(into, own);
      }
    }
  }
  return [...out.entries()]
    .flatMap(([id, d]) => {
      const team = byId.get(id);
      return team === undefined ? [] : [{ team, data: d }];
    })
    .sort((a, b) => a.team.name.localeCompare(b.team.name) || a.team.id.localeCompare(b.team.id));
}

// ---- coverage ----------------------------------------------------------------------------------------

function zeroCounts(): Counts {
  return { tracked: 0, bot: 0, untracked: 0, pending: 0 };
}

function addCounts(into: Counts, from: Counts): void {
  into.tracked += from.tracked;
  into.bot += from.bot;
  into.untracked += from.untracked;
  into.pending += from.pending;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function coverageRow(scope: CoverageRow["scope"], id: string, name: string, c: Counts): CoverageRow {
  const denominator = c.tracked + c.bot + c.untracked;
  return {
    scope,
    id,
    name,
    ...c,
    coverage: denominator === 0 ? 0 : round3((c.tracked + c.bot) / denominator),
  };
}

/** Landed commits of the org inside the window, without merge and automation commits (09 section 10 D1). */
function landedIn(tx: Tx, org_id: Uuid, w: Window) {
  return tx
    .selectFrom("repo_commits as rc")
    .where("rc.org_id", "=", org_id)
    .where("rc.landed", "=", true)
    .where("rc.tracking", "not in", ["merge", "automation"])
    .where("rc.landed_at", ">=", w.from)
    .where("rc.landed_at", "<", w.to);
}

/** `count(*)` is a bigint and arrives as a string (09 section 5.0). */
function addTracking(into: Counts, tracking: string, n: string): void {
  const count = toSafeInt(n);
  switch (tracking) {
    case "tracked":
      into.tracked += count;
      break;
    case "bot":
      into.bot += count;
      break;
    case "untracked":
      into.untracked += count;
      break;
    case "pending":
      into.pending += count;
      break;
  }
}

/** Counts per key from rows grouped by key and `tracking`. */
function tally(rows: { key: string; tracking: string; n: string }[]): Map<string, Counts> {
  const out = new Map<string, Counts>();
  for (const r of rows) {
    const c = out.get(r.key) ?? zeroCounts();
    addTracking(c, r.tracking, r.n);
    out.set(r.key, c);
  }
  return out;
}

interface Window {
  from: Date;
  to: Date;
}

function windowOf(q: { from?: string | undefined; to?: string | undefined }, now: Date): Window {
  const to = q.to === undefined ? now : new Date(q.to);
  const from =
    q.from === undefined ? new Date(to.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS) : new Date(q.from);
  if (!(from.getTime() < to.getTime())) {
    throw AppError.invalidRequest("from must be before to");
  }
  if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
    throw AppError.invalidRequest(`the window is at most ${String(MAX_WINDOW_DAYS)} days`);
  }
  return { from, to };
}

async function orgRows(tx: Tx, org_id: Uuid, w: Window): Promise<CoverageRow[]> {
  const rows = await landedIn(tx, org_id, w)
    .select(["rc.tracking"])
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .groupBy("rc.tracking")
    .execute();
  const total = zeroCounts();
  for (const r of rows) {
    addTracking(total, r.tracking, r.n);
  }
  const found = await tx.selectFrom("orgs").select("name").where("id", "=", org_id).executeTakeFirst();
  return [coverageRow("org", org_id, found?.name ?? "", total)];
}

async function repoRows(tx: Tx, org_id: Uuid, w: Window): Promise<CoverageRow[]> {
  const rows = await landedIn(tx, org_id, w)
    .innerJoin("repos as r", (j) => j.onRef("r.id", "=", "rc.repo_id").onRef("r.org_id", "=", "rc.org_id"))
    .select(["r.id as key", "r.full_name", "rc.tracking"])
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .groupBy(["r.id", "r.full_name", "rc.tracking"])
    .execute();
  const names = new Map(rows.map((r) => [r.key, r.full_name]));
  return [...tally(rows)]
    .map(([id, c]) => coverageRow("repo", id, names.get(id) ?? "", c))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

async function teamRows(tx: Tx, org_id: Uuid, w: Window): Promise<CoverageRow[]> {
  const rows = await landedIn(tx, org_id, w)
    .innerJoin("team_members as tm", (j) =>
      j.onRef("tm.person_id", "=", "rc.author_person_id").onRef("tm.org_id", "=", "rc.org_id"),
    )
    .select(["tm.team_id as key", "rc.tracking"])
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .groupBy(["tm.team_id", "rc.tracking"])
    .execute();
  const min = await settings.value(tx, org_id, "min_team_size", z.number().int());
  const rolled = rollUp(await loadTeams(tx, org_id), tally(rows), min, zeroCounts, addCounts);
  return rolled.map((r) => coverageRow("team", r.team.id, r.team.name, r.data));
}

/** The person `person_id` or the members of `team_id`, once the caller is known to be allowed to see them all. */
async function personSubjects(
  tx: Tx,
  org_id: Uuid,
  p: Extract<Principal, { kind: "user" }>,
  q: { team_id?: string | undefined; person_id?: string | undefined },
): Promise<Uuid[]> {
  if (q.person_id !== undefined) {
    if (!(await policy.canViewPerson(tx, org_id, p, q.person_id))) {
      throw policy.denial(p, org_id, AppError.perPersonDisabled());
    }
    return [q.person_id];
  }
  if (q.team_id === undefined) {
    throw AppError.invalidRequest("scope=person needs person_id or team_id");
  }
  const viewable = await policy.viewablePeople(tx, org_id, p);
  const team = await tx
    .selectFrom("teams")
    .select("id")
    .where("org_id", "=", org_id)
    .where("id", "=", q.team_id)
    .executeTakeFirst();
  if (team === undefined) {
    // only callers who may see everyone learn that a team does not exist: team ids cannot be probed
    throw viewable.kind === "all"
      ? AppError.notFound("team not found")
      : policy.denial(p, org_id, AppError.perPersonDisabled());
  }
  const members = await tx
    .selectFrom("team_members")
    .select("person_id")
    .where("org_id", "=", org_id)
    .where("team_id", "=", q.team_id)
    .execute();
  const subjects = members.map((m) => m.person_id);
  if (viewable.kind === "only") {
    const allowed = new Set(viewable.person_ids);
    if (!subjects.every((s) => allowed.has(s))) {
      throw policy.denial(p, org_id, AppError.perPersonDisabled());
    }
  }
  return subjects;
}

async function personRows(
  tx: Tx,
  org_id: Uuid,
  caller: Uuid,
  subjects: Uuid[],
  w: Window,
): Promise<CoverageRow[]> {
  if (subjects.length === 0) {
    return [];
  }
  const rows = await landedIn(tx, org_id, w)
    .where("rc.author_person_id", "in", subjects)
    .select(["rc.author_person_id", "rc.tracking"])
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .groupBy(["rc.author_person_id", "rc.tracking"])
    .execute();
  const byPerson = tally(
    rows.flatMap((r) =>
      r.author_person_id === null ? [] : [{ key: r.author_person_id, tracking: r.tracking, n: r.n }],
    ),
  );
  const people = await tx
    .selectFrom("people")
    .select(["id", "display_name"])
    .where("id", "in", subjects)
    .execute();
  const names = new Map(people.map((x) => [x.id, x.display_name]));
  for (const s of subjects) {
    if (s !== caller) {
      await audit.record(tx, org_id, caller, "view_person", `coverage:${s}`, {});
    }
  }
  return subjects
    .map((s) => coverageRow("person", s, names.get(s) ?? "", byPerson.get(s) ?? zeroCounts()))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

// ---- clients -----------------------------------------------------------------------------------------

function emptyGroup(): ClientGroup {
  return { installs: 0, active_7d: 0, stale: 0, notes_stale: 0, versions: new Map() };
}

function addGroup(into: ClientGroup, from: ClientGroup): void {
  into.installs += from.installs;
  into.active_7d += from.active_7d;
  into.stale += from.stale;
  into.notes_stale += from.notes_stale;
  for (const [v, n] of from.versions) {
    into.versions.set(v, (into.versions.get(v) ?? 0) + n);
  }
}

function clientRow(key: string, label: string, g: ClientGroup): ClientRow {
  const versions = [...g.versions.entries()]
    .map(([version, installs]) => ({ version, installs }))
    .sort((a, b) => b.installs - a.installs || a.version.localeCompare(b.version))
    .slice(0, TOP_VERSIONS);
  return {
    key,
    label,
    installs: g.installs,
    active_7d: g.active_7d,
    stale: g.stale,
    notes_stale: g.notes_stale,
    versions,
  };
}

interface RawClientStats {
  git_ai_version: string | null;
  installs: string;
  active_7d: string;
  stale: string;
  notes_stale: string;
}

function statsGroup(r: RawClientStats): ClientGroup {
  const installs = toSafeInt(r.installs);
  return {
    installs,
    active_7d: toSafeInt(r.active_7d),
    stale: toSafeInt(r.stale),
    notes_stale: toSafeInt(r.notes_stale),
    versions: new Map([[r.git_ai_version ?? "unknown", installs]]),
  };
}

/** Install groups by `os` or `version`, or (for `team`) by team, folding per-person aggregates into teams. */
async function clientGroups(
  tx: Tx,
  org_id: Uuid,
  group_by: ClientHealth["group_by"],
  now: Date,
): Promise<Map<string, ClientGroup>> {
  const seen7 = new Date(now.getTime() - ACTIVE_DAYS * DAY_MS);
  const seen3 = new Date(now.getTime() - STALE_DAYS * DAY_MS);
  const base = tx.selectFrom("client_installs as ci").where("ci.org_id", "=", org_id);
  const stats = (b: typeof base) =>
    b
      .select(["ci.git_ai_version"])
      .select((eb) => [
        eb.fn.countAll<string>().as("installs"),
        eb.fn.countAll<string>().filterWhere("ci.last_seen_at", ">=", seen7).as("active_7d"),
        eb.fn
          .countAll<string>()
          .filterWhere((e) => e.or([e("ci.last_seen_at", "is", null), e("ci.last_seen_at", "<", seen3)]))
          .as("stale"),
        eb.fn
          .countAll<string>()
          .filterWhere((e) =>
            e.and([
              e("ci.last_seen_at", ">=", seen7),
              e.or([e("ci.last_notes_at", "is", null), e("ci.last_notes_at", "<", seen3)]),
            ]),
          )
          .as("notes_stale"),
      ])
      .groupBy("ci.git_ai_version");
  const groups = new Map<string, ClientGroup>();
  const put = (key: string, g: ClientGroup): void => {
    const into = groups.get(key) ?? emptyGroup();
    addGroup(into, g);
    groups.set(key, into);
  };
  if (group_by === "team") {
    const perPerson = await stats(base).select("ci.person_id").groupBy("ci.person_id").execute();
    const members = await tx
      .selectFrom("team_members")
      .select(["team_id", "person_id"])
      .where("org_id", "=", org_id)
      .execute();
    const teamsOf = new Map<Uuid, Uuid[]>();
    for (const m of members) {
      teamsOf.set(m.person_id, [...(teamsOf.get(m.person_id) ?? []), m.team_id]);
    }
    for (const r of perPerson) {
      for (const team of r.person_id === null ? [] : (teamsOf.get(r.person_id) ?? [])) {
        put(team, statsGroup(r));
      }
    }
    return groups;
  }
  for (const r of await stats(base).select("ci.os").groupBy("ci.os").execute()) {
    put(group_by === "os" ? (r.os ?? "unknown") : (r.git_ai_version ?? "unknown"), statsGroup(r));
  }
  return groups;
}

async function clientHealth(
  tx: Tx,
  org_id: Uuid,
  group_by: ClientHealth["group_by"],
  now: Date,
): Promise<ClientHealth> {
  const groups = await clientGroups(tx, org_id, group_by, now);
  if (group_by !== "team") {
    const rows = [...groups.entries()]
      .map(([key, g]) => clientRow(key, key, g))
      .sort((a, b) => b.installs - a.installs || a.key.localeCompare(b.key));
    return { group_by, rows };
  }
  const min = await settings.value(tx, org_id, "min_team_size", z.number().int());
  const rows = rollUp(await loadTeams(tx, org_id), groups, min, emptyGroup, addGroup)
    .filter((r) => r.data.installs > 0)
    .map((r) => clientRow(r.team.id, r.team.name, r.data))
    .sort((a, b) => b.installs - a.installs || a.label.localeCompare(b.label));
  return { group_by, rows };
}

async function personInstalls(tx: Tx, org_id: Uuid, person_id: Uuid): Promise<PersonInstalls> {
  const rows = await tx
    .selectFrom("client_installs")
    .select(["install_id", "git_ai_version", "os", "last_seen_at", "last_metrics_at", "last_notes_at"])
    .where("org_id", "=", org_id)
    .where("person_id", "=", person_id)
    .orderBy("last_seen_at", "desc")
    .orderBy("install_id")
    .execute();
  const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
  return {
    installs: rows.map((r) => ({
      install_id: r.install_id,
      git_ai_version: r.git_ai_version,
      os: r.os,
      last_seen_at: iso(r.last_seen_at),
      last_metrics_at: iso(r.last_metrics_at),
      last_notes_at: iso(r.last_notes_at),
    })),
  };
}

// ---- routes ------------------------------------------------------------------------------------------

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "GET",
    url: "/v1/coverage",
    errorShape: "api",
    schema: { query: coverageQuery },
    handler: async (ctx, { query }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const w = windowOf(query, ctx.stores.clock.now());
      const body = await db.withOrg(
        ctx.stores,
        o.org_id,
        async (tx): Promise<CoverageRow[]> => {
          switch (query.scope) {
            case "org":
              return orgRows(tx, o.org_id, w);
            case "repo":
              return repoRows(tx, o.org_id, w);
            case "team":
              return teamRows(tx, o.org_id, w);
            case "person": {
              if (p.kind !== "user") {
                throw AppError.forbidden("sign in to read per-person coverage");
              }
              const subjects = await personSubjects(tx, o.org_id, p, query);
              return personRows(tx, o.org_id, p.person_id, subjects, w);
            }
          }
        },
        { isolation: "repeatable read" },
      );
      return {
        status: 200,
        body,
        headers: query.scope === "team" ? { "x-coverage-note": MULTI_TEAM_NOTE } : {},
      };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/clients",
    errorShape: "api",
    schema: { query: clientsQuery },
    handler: async (ctx, { query }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const now = ctx.stores.clock.now();
      const person_id = query.person_id;
      const body = await db.withOrg(
        ctx.stores,
        o.org_id,
        async (tx): Promise<ClientHealth | PersonInstalls> => {
          if (person_id === undefined) {
            return clientHealth(tx, o.org_id, query.group_by, now);
          }
          if (p.kind !== "user" || !(await policy.canViewPerson(tx, o.org_id, p, person_id))) {
            throw policy.denial(p, o.org_id, AppError.perPersonDisabled());
          }
          if (person_id !== p.person_id) {
            await audit.record(tx, o.org_id, p.person_id, "view_person", `clients:${person_id}`, {});
          }
          return personInstalls(tx, o.org_id, person_id);
        },
        { isolation: "repeatable read" },
      );
      return {
        status: 200,
        body,
        headers:
          query.group_by === "team" && person_id === undefined ? { "x-coverage-note": MULTI_TEAM_NOTE } : {},
      };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
