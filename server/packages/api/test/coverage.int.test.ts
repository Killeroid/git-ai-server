// T31 integration tests: GET /v1/coverage and GET /v1/clients against a migrated database, seeded with SQL.
// Implements ATT-027 (org_coverage_counts, zero_denominator), ATT-028 (repo_coverage_row, coverage_requires_session,
// window_filters_by_landed_at), ATT-029 (person_scope_denied_when_flag_off, own_person_allowed,
// manager_person_view_audited, small_team_rolls_up), ATT-030 (clients_default_group_by_os, clients_group_by_version),
// PRV-009 (small_team_rolls_up, orphan_small_team_omitted, clients_group_by_team_rolls_up), PRV-005
// (admin_person_scope_flag_off), ORG-009 (analyst_person_scope), ORG-003 (other_org_rows_hidden), ATT-022 (merge
// commits excluded in org_coverage_counts).
import { db, newId, settings, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { routes } from "../src/routes/coverage.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { openWindow, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

let scratch: Scratch;
let app: FastifyInstance;
let appNoPlatform: FastifyInstance;

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

interface TestOrg {
  id: Uuid;
  slug: string;
  admin: Person;
}

beforeAll(async () => {
  scratch = await createScratch();
  app = await createApp(createAppState(scratch.stores));
  routes(app);
  await app.ready();
  const none = {
    ...scratch.stores,
    config: { ...scratch.stores.config, platform_data_access: "none" as const },
  };
  appNoPlatform = await createApp(createAppState(none));
  routes(appNoPlatform);
  await appNoPlatform.ready();
});

afterAll(async () => {
  await app.close();
  await appNoPlatform.close();
  await scratch.drop();
});

const coverageRow = z.object({
  scope: z.string(),
  id: z.string(),
  name: z.string(),
  tracked: z.number(),
  bot: z.number(),
  untracked: z.number(),
  pending: z.number(),
  coverage: z.number(),
});
const coverageRows = z.array(coverageRow);

const clientRows = z.object({
  group_by: z.string(),
  rows: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      installs: z.number(),
      active_7d: z.number(),
      stale: z.number(),
      notes_stale: z.number(),
      versions: z.array(z.object({ version: z.string(), installs: z.number() })),
    }),
  ),
});

let counter = 0;
function unique(label: string): string {
  counter += 1;
  return `${label}${String(counter)}`;
}

/** A fresh org with its own admin: every test reads only its own data. */
async function freshOrg(): Promise<TestOrg> {
  const slug = unique("o");
  const id = await scratch.insertOrg(slug);
  const admin = await signIn(scratch.stores, {
    email: uniqueEmail("admin"),
    orgs: [{ slug, role: "admin" }],
  });
  await openWindow(scratch, admin.id, id); // PRV2: an admin reads other people only inside an access window
  return { id, slug, admin };
}

function person(o: TestOrg, role: "member" | "manager" | "admin" = "member"): Promise<Person> {
  return signIn(scratch.stores, { email: uniqueEmail("p"), orgs: [{ slug: o.slug, role }] });
}

async function team(o: TestOrg, name: string, parent: Uuid | null = null): Promise<Uuid> {
  const id = newId();
  await scratch.owner.query(
    "INSERT INTO teams (id, org_id, name, idp_group_id, parent_team_id, source) VALUES ($1, $2, $3, $4, $5, 'manual')",
    [id, o.id, name, `t:${name}`, parent],
  );
  return id;
}

async function addMember(o: TestOrg, teamId: Uuid, personId: Uuid): Promise<void> {
  await scratch.owner.query("INSERT INTO team_members (org_id, team_id, person_id) VALUES ($1, $2, $3)", [
    o.id,
    teamId,
    personId,
  ]);
}

/** `n` people (rows of `people` only, no sign-in) in the team. */
async function fillers(o: TestOrg, teamId: Uuid, n: number): Promise<Uuid[]> {
  const ids: Uuid[] = [];
  for (let i = 0; i < n; i += 1) {
    const id = newId();
    await scratch.owner.query("INSERT INTO people (id, display_name, primary_email) VALUES ($1, $2, $3)", [
      id,
      `Filler ${String(i)}`,
      uniqueEmail("fill"),
    ]);
    await scratch.owner.query(
      "INSERT INTO org_memberships (org_id, person_id, role, role_source) VALUES ($1, $2, 'member', 'manual')",
      [o.id, id],
    );
    await addMember(o, teamId, id);
    ids.push(id);
  }
  return ids;
}

async function repo(o: TestOrg, full: string): Promise<Uuid> {
  const id = newId();
  await scratch.owner.query(
    `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key)
     VALUES ($1, $2, 'github', $3, $4, $5, $5)`,
    [id, o.id, `ext-${id}`, full, `https://github.com/${full}-${id}`],
  );
  return id;
}

interface CommitOpts {
  landed?: boolean;
  landed_at?: Date | null;
  author?: Uuid | null;
}

async function commits(
  o: TestOrg,
  repoId: Uuid,
  tracking: string,
  n: number,
  opts: CommitOpts = {},
): Promise<void> {
  const landedAt =
    opts.landed_at === undefined ? new Date(scratch.stores.clock.now().getTime() - HOUR) : opts.landed_at;
  for (let i = 0; i < n; i += 1) {
    await scratch.owner.query(
      `INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_person_id, landed, landed_at, tracking)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        o.id,
        repoId,
        newId().replaceAll("-", "").padEnd(40, "0"),
        opts.author ?? null,
        opts.landed ?? true,
        landedAt,
        tracking,
      ],
    );
  }
}

async function install(
  o: TestOrg,
  os: string | null,
  version: string | null,
  opts: { person?: Uuid | null; seen_ago_ms?: number | null; notes_ago_ms?: number | null } = {},
): Promise<void> {
  const now = scratch.stores.clock.now().getTime();
  const seen = opts.seen_ago_ms === undefined ? HOUR : opts.seen_ago_ms;
  const notes = opts.notes_ago_ms === undefined ? HOUR : opts.notes_ago_ms;
  await scratch.owner.query(
    `INSERT INTO client_installs (org_id, install_id, person_id, git_ai_version, os, last_seen_at, last_metrics_at, last_notes_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`,
    [
      o.id,
      newId(),
      opts.person ?? null,
      version,
      os,
      seen === null ? null : new Date(now - seen),
      notes === null ? null : new Date(now - notes),
    ],
  );
}

async function setFlag(o: TestOrg, on: boolean): Promise<void> {
  await db.withOrg(scratch.stores, o.id, (tx) => settings.set(tx, o.id, "per_person_views", on, o.admin.id));
}

async function setMinTeam(o: TestOrg, n: number): Promise<void> {
  await db.withOrg(scratch.stores, o.id, (tx) => settings.set(tx, o.id, "min_team_size", n, o.admin.id));
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function get(o: TestOrg, who: Person | null, url: string, target: FastifyInstance = app): Promise<Res> {
  return target.inject({
    method: "GET",
    url,
    headers: who === null ? {} : { cookie: `gitai_session=${who.cookie}`, "x-gitai-org": o.slug },
  });
}

async function auditCount(o: TestOrg, action: string): Promise<number> {
  const r = await scratch.owner.query<{ n: string }>(
    "SELECT count(*) AS n FROM audit_log WHERE org_id = $1 AND action = $2",
    [o.id, action],
  );
  return Number(r.rows[0]?.n ?? 0);
}

async function seedAtt027(o: TestOrg, repoId: Uuid): Promise<void> {
  await commits(o, repoId, "tracked", 6);
  await commits(o, repoId, "bot", 1);
  await commits(o, repoId, "untracked", 3);
  await commits(o, repoId, "pending", 2);
  await commits(o, repoId, "merge", 4);
  await commits(o, repoId, "automation", 5);
}

function errorCode(res: Res): string {
  return z.object({ error: z.object({ code: z.string() }) }).parse(res.json()).error.code;
}

describe("GET /v1/coverage", () => {
  // ATT-027, ATT-022
  it("org_coverage_counts", async () => {
    const o = await freshOrg();
    await seedAtt027(o, await repo(o, "acme/alpha"));
    const res = await get(o, o.admin, "/v1/coverage");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    const rows = coverageRows.parse(res.json());
    expect(rows).toEqual([
      {
        scope: "org",
        id: o.id,
        name: o.slug,
        tracked: 6,
        bot: 1,
        untracked: 3,
        pending: 2,
        coverage: 0.7,
      },
    ]);
  });

  // ATT-028
  it("repo_coverage_row", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    await seedAtt027(o, r);
    const res = await get(o, o.admin, "/v1/coverage?scope=repo");
    expect(res.statusCode).toBe(200);
    expect(coverageRows.parse(res.json())).toEqual([
      {
        scope: "repo",
        id: r,
        name: "acme/alpha",
        tracked: 6,
        bot: 1,
        untracked: 3,
        pending: 2,
        coverage: 0.7,
      },
    ]);
  });

  // ATT-028
  it("coverage_requires_session", async () => {
    const o = await freshOrg();
    const res = await get(o, null, "/v1/coverage");
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe("unauthenticated");
    const clients = await get(o, null, "/v1/clients");
    expect(clients.statusCode).toBe(401);
  });

  // ATT-027
  it("window_filters_by_landed_at", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const now = scratch.stores.clock.now().getTime();
    await commits(o, r, "tracked", 2); // inside the default window
    await commits(o, r, "tracked", 3, { landed_at: new Date(now - 60 * DAY) }); // before it
    await commits(o, r, "tracked", 4, { landed: false }); // not landed
    await commits(o, r, "untracked", 1, { landed_at: new Date(now + DAY) }); // after `to`
    const rows = coverageRows.parse((await get(o, o.admin, "/v1/coverage")).json());
    expect(rows[0]).toMatchObject({ tracked: 2, untracked: 0, coverage: 1 });
    const from = new Date(now - 90 * DAY).toISOString();
    const to = new Date(now).toISOString();
    const wide = coverageRows.parse(
      (
        await get(o, o.admin, `/v1/coverage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
      ).json(),
    );
    expect(wide[0]).toMatchObject({ tracked: 5 });
  });

  it("invalid_window_is_400", async () => {
    const o = await freshOrg();
    const now = scratch.stores.clock.now().getTime();
    const iso = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
    for (const q of [
      `from=${iso(now)}&to=${iso(now - DAY)}`,
      `from=${iso(now - 401 * DAY)}&to=${iso(now)}`,
      "from=yesterday",
      "scope=galaxy",
    ]) {
      const res = await get(o, o.admin, `/v1/coverage?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(errorCode(res)).toBe("invalid_request");
    }
  });

  // PRV-009, ATT-029
  it("small_team_rolls_up", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const parent = await team(o, "P");
    const small = await team(o, "A", parent);
    const [pMember] = await fillers(o, parent, 10);
    const smallMembers = await fillers(o, small, 3);
    await commits(o, r, "tracked", 2, { author: pMember ?? null });
    await commits(o, r, "tracked", 1, { author: smallMembers[0] ?? null });
    await commits(o, r, "untracked", 1, { author: smallMembers[1] ?? null });

    const teams = async (): Promise<z.infer<typeof coverageRows>> =>
      coverageRows.parse((await get(o, o.admin, "/v1/coverage?scope=team")).json());
    let rows = await teams();
    expect(rows.map((x) => x.name)).toEqual(["P"]);
    expect(rows[0]).toMatchObject({ scope: "team", id: parent, tracked: 3, untracked: 1, coverage: 0.75 });

    await setFlag(o, true);
    rows = await teams();
    expect(rows.map((x) => x.name)).toEqual(["P"]); // the flag never shows a small team

    await setMinTeam(o, 2);
    rows = await teams();
    expect(rows.map((x) => x.name).sort()).toEqual(["A", "P"]);
    expect(rows.find((x) => x.name === "A")).toMatchObject({ tracked: 1, untracked: 1, coverage: 0.5 });
    expect(rows.find((x) => x.name === "P")).toMatchObject({ tracked: 2, untracked: 0 });
  });

  // PRV-009
  it("orphan_small_team_omitted", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const lone = await team(o, "Lone");
    const members = await fillers(o, lone, 3);
    await commits(o, r, "tracked", 4, { author: members[0] ?? null });
    const teamsRes = await get(o, o.admin, "/v1/coverage?scope=team");
    expect(teamsRes.statusCode).toBe(200);
    expect(coverageRows.parse(teamsRes.json())).toEqual([]);
    const orgRows = coverageRows.parse((await get(o, o.admin, "/v1/coverage?scope=org")).json());
    expect(orgRows[0]).toMatchObject({ tracked: 4 });
  });

  it("team_scope_survives_a_parent_cycle", async () => {
    const o = await freshOrg();
    const a = await team(o, "A");
    const b = await team(o, "B", a);
    await scratch.owner.query("UPDATE teams SET parent_team_id = $2 WHERE id = $1", [a, b]);
    await fillers(o, a, 2);
    await fillers(o, b, 2);
    const res = await get(o, o.admin, "/v1/coverage?scope=team");
    expect(res.statusCode).toBe(200);
    expect(coverageRows.parse(res.json())).toEqual([]);
  });

  it("multi_team_author_counted_per_team", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const t1 = await team(o, "T1");
    const t2 = await team(o, "T2");
    const [a] = await fillers(o, t1, 5);
    await fillers(o, t2, 4);
    if (a !== undefined) {
      await addMember(o, t2, a);
    }
    await commits(o, r, "tracked", 2, { author: a ?? null });
    const res = await get(o, o.admin, "/v1/coverage?scope=team");
    expect(res.headers["x-coverage-note"]).toBe("multi-team-authors-counted-per-team");
    const rows = coverageRows.parse(res.json());
    expect(rows.map((x) => [x.name, x.tracked])).toEqual([
      ["T1", 2],
      ["T2", 2],
    ]);
  });

  // ATT-029, PRV-005
  it("person_scope_denied_when_flag_off", async () => {
    const o = await freshOrg();
    const t = await team(o, "X");
    const alice = await person(o);
    const bob = await person(o);
    const carol = await person(o, "manager");
    await addMember(o, t, alice.id);
    await addMember(o, t, bob.id);
    await scratch.owner.query(
      "INSERT INTO team_managers (org_id, team_id, person_id, source) VALUES ($1, $2, $3, 'manual')",
      [o.id, t, carol.id],
    );
    for (const who of [alice, carol]) {
      const res = await get(o, who, `/v1/coverage?scope=person&team_id=${t}`);
      expect(res.statusCode).toBe(403);
      expect(errorCode(res)).toBe("per_person_disabled");
    }
    const other = await get(o, alice, `/v1/coverage?scope=person&person_id=${bob.id}`);
    expect(other.statusCode).toBe(403);
    expect(errorCode(other)).toBe("per_person_disabled");
    expect(await auditCount(o, "view_person")).toBe(0);
  });

  // PRV-006
  it("own_person_allowed", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const alice = await person(o);
    await commits(o, r, "tracked", 2, { author: alice.id });
    await commits(o, r, "untracked", 2, { author: alice.id });
    const res = await get(o, alice, `/v1/coverage?scope=person&person_id=${alice.id}`);
    expect(res.statusCode).toBe(200);
    const rows = coverageRows.parse(res.json());
    expect(rows).toEqual([
      {
        scope: "person",
        id: alice.id,
        name: alice.email.split("@")[0] ?? "",
        tracked: 2,
        bot: 0,
        untracked: 2,
        pending: 0,
        coverage: 0.5,
      },
    ]);
    expect(await auditCount(o, "view_person")).toBe(0);
  });

  it("person_scope_needs_a_subject", async () => {
    const o = await freshOrg();
    const res = await get(o, o.admin, "/v1/coverage?scope=person");
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe("invalid_request");
  });

  // ATT-029, PRV-005
  it("manager_person_view_audited", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const t = await team(o, "X");
    const alice = await person(o);
    const bob = await person(o);
    const carol = await person(o, "manager");
    const dave = await person(o, "manager"); // a member of the team but no team_managers row
    for (const p of [alice, bob, dave]) {
      await addMember(o, t, p.id);
    }
    await scratch.owner.query(
      "INSERT INTO team_managers (org_id, team_id, person_id, source) VALUES ($1, $2, $3, 'manual')",
      [o.id, t, carol.id],
    );
    await commits(o, r, "tracked", 1, { author: alice.id });
    await commits(o, r, "untracked", 1, { author: bob.id });
    await setFlag(o, true);

    const denied = await get(o, dave, `/v1/coverage?scope=person&team_id=${t}`);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe("per_person_disabled");
    expect(await auditCount(o, "view_person")).toBe(0);

    const res = await get(o, carol, `/v1/coverage?scope=person&team_id=${t}`);
    expect(res.statusCode).toBe(200);
    const rows = coverageRows.parse(res.json());
    expect(rows.map((x) => x.id).sort()).toEqual([alice.id, bob.id, dave.id].sort());
    expect(rows.find((x) => x.id === alice.id)).toMatchObject({ tracked: 1, coverage: 1 });
    expect(rows.find((x) => x.id === bob.id)).toMatchObject({ untracked: 1, coverage: 0 });
    expect(await auditCount(o, "view_person")).toBe(3);
    const targets = await scratch.owner.query<{ target: string; actor_person_id: string }>(
      "SELECT target, actor_person_id FROM audit_log WHERE org_id = $1 AND action = 'view_person'",
      [o.id],
    );
    expect(targets.rows.map((x) => x.target).sort()).toEqual(
      [alice.id, bob.id, dave.id].map((id) => `coverage:${id}`).sort(),
    );
    expect(new Set(targets.rows.map((x) => x.actor_person_id))).toEqual(new Set([carol.id]));
  });

  // PRV-009: pending or removed people (no org_memberships row) do not count toward min_team_size
  it("team_size_counts_only_org_members", async () => {
    const o = await freshOrg();
    const r = await repo(o, "acme/alpha");
    const t = await team(o, "T");
    const members = await fillers(o, t, 3);
    for (let i = 0; i < 3; i += 1) {
      const id = newId();
      await scratch.owner.query("INSERT INTO people (id, display_name, primary_email) VALUES ($1, $2, $3)", [
        id,
        "Pending",
        uniqueEmail("pend"),
      ]);
      await addMember(o, t, id); // in the team, but with no membership of the org
    }
    await commits(o, r, "tracked", 1, { author: members[0] ?? null });
    const rows = coverageRows.parse((await get(o, o.admin, "/v1/coverage?scope=team")).json());
    expect(rows).toEqual([]); // 3 counted members < 5, although the team holds 6 people
    await setMinTeam(o, 3);
    expect(
      coverageRows.parse((await get(o, o.admin, "/v1/coverage?scope=team")).json()).map((x) => x.name),
    ).toEqual(["T"]);
  });

  // PRV-005: team ids cannot be probed by callers who may not see everyone
  it("unknown_team_answers_like_a_denied_one", async () => {
    const o = await freshOrg();
    const alice = await person(o);
    const url = `/v1/coverage?scope=person&team_id=${newId()}`;
    const member = await get(o, alice, url);
    expect(member.statusCode).toBe(403);
    expect(errorCode(member)).toBe("per_person_disabled");
    const admin = await get(o, o.admin, url);
    expect(admin.statusCode).toBe(404);
  });

  // IDN: a pending person gets nothing
  it("pending_person_gets_403_pending_approval", async () => {
    const o = await freshOrg();
    const pending = await signIn(scratch.stores, {
      email: uniqueEmail("pend"),
      orgs: [],
      pending_org: o.slug,
    });
    for (const url of ["/v1/coverage", "/v1/clients"]) {
      const res = await get(o, pending, url);
      expect(res.statusCode, url).toBe(403);
      expect(errorCode(res)).toBe("pending_approval");
    }
  });

  // PRV-005
  it("admin_person_scope_flag_off", async () => {
    const o = await freshOrg();
    const t = await team(o, "X");
    const alice = await person(o);
    const bob = await person(o);
    await addMember(o, t, alice.id);
    await addMember(o, t, bob.id);
    const res = await get(o, o.admin, `/v1/coverage?scope=person&team_id=${t}`);
    expect(res.statusCode).toBe(200);
    expect(
      coverageRows
        .parse(res.json())
        .map((x) => x.id)
        .sort(),
    ).toEqual([alice.id, bob.id].sort());
    expect(await auditCount(o, "view_person")).toBe(2);
  });

  // ORG-009
  it("analyst_person_scope", async () => {
    const o = await freshOrg();
    const t = await team(o, "X");
    const alice = await person(o);
    await addMember(o, t, alice.id);
    const analyst = await signIn(scratch.stores, {
      email: uniqueEmail("an"),
      orgs: [],
      platform_role: "analyst",
    });
    await openWindow(scratch, analyst.id, o.id); // PRV2
    const res = await get(o, analyst, `/v1/coverage?scope=person&team_id=${t}`);
    expect(res.statusCode).toBe(200);
    expect(coverageRows.parse(res.json()).map((x) => x.id)).toEqual([alice.id]);
    expect(await auditCount(o, "view_person")).toBe(1);

    const none = await get(o, analyst, `/v1/coverage?scope=person&team_id=${t}`, appNoPlatform);
    expect(none.statusCode).toBe(403);
    expect(await auditCount(o, "view_person")).toBe(1);
  });

  // ORG-003
  it("other_org_rows_hidden", async () => {
    const a = await freshOrg();
    const b = await freshOrg();
    const ra = await repo(a, "acme/alpha");
    const rb = await repo(b, "globex/secret");
    await commits(a, ra, "tracked", 2);
    await commits(b, rb, "tracked", 7);
    const tb = await team(b, "B");
    const [m] = await fillers(b, tb, 6);
    await commits(b, rb, "tracked", 1, { author: m ?? null });
    await install(b, "linux", "1.0.0");
    for (const scope of ["org", "repo", "team"]) {
      const text = (await get(a, a.admin, `/v1/coverage?scope=${scope}`)).body;
      expect(text, scope).not.toContain("globex/secret");
      expect(text, scope).not.toContain(rb);
      expect(text, scope).not.toContain(tb);
    }
    expect(coverageRows.parse((await get(a, a.admin, "/v1/coverage")).json())[0]).toMatchObject({
      tracked: 2,
    });
    expect(clientRows.parse((await get(a, a.admin, "/v1/clients")).json()).rows).toEqual([]);
    // an admin of A has no access to org B
    const cross = await get(b, a.admin, "/v1/coverage");
    expect(cross.statusCode).toBe(403);
  });

  // ATT-027
  it("zero_denominator", async () => {
    const o = await freshOrg();
    const res = await get(o, o.admin, "/v1/coverage");
    expect(res.statusCode).toBe(200);
    expect(coverageRows.parse(res.json())).toEqual([
      {
        scope: "org",
        id: o.id,
        name: o.slug,
        tracked: 0,
        bot: 0,
        untracked: 0,
        pending: 0,
        coverage: 0,
      },
    ]);
  });

  // T31 e2e idempotent reads, at the integration level
  it("reads_are_idempotent_and_write_nothing", async () => {
    const o = await freshOrg();
    await seedAtt027(o, await repo(o, "acme/alpha"));
    const count = async (): Promise<string> =>
      JSON.stringify(
        (
          await scratch.owner.query(
            "SELECT (SELECT count(*) FROM audit_log) AS a, (SELECT count(*) FROM repo_commits) AS c",
          )
        ).rows,
      );
    const before = await count();
    const first = await get(o, o.admin, "/v1/coverage?scope=repo");
    const second = await get(o, o.admin, "/v1/coverage?scope=repo");
    expect(second.body).toBe(first.body);
    expect(await count()).toBe(before);
  });
});

describe("GET /v1/clients", () => {
  // ATT-030
  it("clients_default_group_by_os", async () => {
    const o = await freshOrg();
    const p = await person(o);
    for (let i = 0; i < 3; i += 1) {
      await install(o, "macos", "1.7.6", { person: p.id });
    }
    await install(o, "windows", "1.7.6");
    await install(o, "windows", "1.7.5");
    const res = await get(o, o.admin, "/v1/clients");
    expect(res.statusCode).toBe(200);
    const body = clientRows.parse(res.json());
    expect(body.group_by).toBe("os");
    expect(body.rows.map((r) => [r.key, r.installs])).toEqual([
      ["macos", 3],
      ["windows", 2],
    ]);
    expect(res.body).not.toContain(p.id);
    expect(res.body).not.toContain("person");
  });

  // ATT-030
  it("clients_group_by_version", async () => {
    const o = await freshOrg();
    for (let i = 0; i < 3; i += 1) {
      await install(o, "macos", "1.7.6");
    }
    await install(o, "macos", "1.7.5");
    const body = clientRows.parse((await get(o, o.admin, "/v1/clients?group_by=version")).json());
    expect(body.rows.map((r) => [r.key, r.installs])).toEqual([
      ["1.7.6", 3],
      ["1.7.5", 1],
    ]);
  });

  it("clients_health_counts_and_top_versions", async () => {
    const o = await freshOrg();
    await install(o, "macos", "1.0"); // fresh
    await install(o, "macos", "1.0", { seen_ago_ms: 4 * DAY, notes_ago_ms: 4 * DAY }); // stale, seen within 7 days
    await install(o, "macos", "1.1", { seen_ago_ms: HOUR, notes_ago_ms: 5 * DAY }); // notes stale
    await install(o, "macos", "1.2", { seen_ago_ms: 10 * DAY, notes_ago_ms: 10 * DAY }); // gone
    await install(o, "macos", "1.3");
    await install(o, "macos", "1.4");
    await install(o, "macos", "1.5");
    const body = clientRows.parse((await get(o, o.admin, "/v1/clients?group_by=os")).json());
    const [mac] = body.rows;
    expect(mac).toMatchObject({ key: "macos", installs: 7, active_7d: 6, stale: 2, notes_stale: 2 });
    expect(mac?.versions).toHaveLength(5);
    expect(mac?.versions[0]).toEqual({ version: "1.0", installs: 2 });
  });

  // PRV-009
  it("clients_group_by_team_rolls_up", async () => {
    const o = await freshOrg();
    const parent = await team(o, "P");
    const small = await team(o, "A", parent);
    const orphan = await team(o, "Lone");
    const pIds = await fillers(o, parent, 5);
    const aIds = await fillers(o, small, 2);
    const lIds = await fillers(o, orphan, 2);
    await install(o, "macos", "1.0", { person: pIds[0] ?? null });
    await install(o, "macos", "1.0", { person: aIds[0] ?? null });
    await install(o, "linux", "1.1", { person: aIds[1] ?? null });
    await install(o, "linux", "1.1", { person: lIds[0] ?? null });
    await install(o, "linux", "1.1"); // no person
    const res = await get(o, o.admin, "/v1/clients?group_by=team");
    const body = clientRows.parse(res.json());
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ key: parent, label: "P", installs: 3 });
    expect(body.rows[0]?.versions).toEqual([
      { version: "1.0", installs: 2 },
      { version: "1.1", installs: 1 },
    ]);
    expect(res.body).not.toContain(aIds[0]);
    expect(res.headers["x-coverage-note"]).toBe("multi-team-authors-counted-per-team");
  });

  it("clients_person_view_is_policy_checked", async () => {
    const o = await freshOrg();
    const alice = await person(o);
    const bob = await person(o);
    await install(o, "macos", "1.0", { person: alice.id });
    const own = await get(o, alice, `/v1/clients?person_id=${alice.id}`);
    expect(own.statusCode).toBe(200);
    expect(
      z
        .object({ installs: z.array(z.object({ install_id: z.string(), os: z.string().nullable() })) })
        .parse(own.json()).installs,
    ).toHaveLength(1);
    expect(await auditCount(o, "view_person")).toBe(0);

    const denied = await get(o, bob, `/v1/clients?person_id=${alice.id}`);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe("per_person_disabled");

    const admin = await get(o, o.admin, `/v1/clients?person_id=${alice.id}`);
    expect(admin.statusCode).toBe(200);
    expect(await auditCount(o, "view_person")).toBe(1);
  });
});
