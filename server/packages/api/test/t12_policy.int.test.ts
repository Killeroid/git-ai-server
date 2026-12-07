// T12 integration tests: the per-person policy against a migrated database (team_managers, sub-teams, memberships,
// the per_person_views setting), with the principals made by the real `resolveWeb`.
// Implements PRV-005, PRV-006, ORG-009 (partly: policy), ORG-010, D41 (transcripts).
import {
  AppError,
  db,
  directory,
  newId,
  policy,
  resolveWeb,
  settings,
  type Principal,
  type Uuid,
} from "@gitai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScratch, type Scratch } from "./support.js";
import { openWindow, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

let scratch: Scratch;
let orgA: Uuid;
let orgB: Uuid;
let slugA = "";
const slugB = "globex-t12p";

interface World {
  admin: Person;
  carol: Person; // manager of team x; member of team w
  lone: Person; // manager with no managed team
  alice: Person; // team x
  bob: Person; // team y, a sub-team of x
  dave: Person; // team z
  wen: Person; // team w (carol is only a member of w)
  none: Person; // member of org A, no team
  fred: Person; // member of org B only
}
let w: World;

async function principal(
  p: Person,
  slug: string | null = slugA,
  stores = scratch.stores,
): Promise<Principal> {
  return resolveWeb(stores, { gitai_session: p.cookie }, slug === null ? {} : { "x-gitai-org": slug });
}

async function setFlag(on: boolean): Promise<void> {
  await db.withOrg(scratch.stores, orgA, (tx) => settings.set(tx, orgA, "per_person_views", on, w.admin.id));
}

function canView(p: Principal, subject: Person, org: Uuid = orgA): Promise<boolean> {
  return db.withOrg(scratch.stores, org, (tx) => policy.canViewPerson(tx, org, p, subject.id));
}

function viewable(p: Principal, org: Uuid = orgA): Promise<policy.Viewable> {
  return db.withOrg(scratch.stores, org, (tx) => policy.viewablePeople(tx, org, p));
}

beforeAll(async () => {
  scratch = await createScratch();
  orgA = scratch.config.default_org_id;
  orgB = await scratch.insertOrg(slugB);
  slugA =
    (await scratch.owner.query<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA])).rows[0]
      ?.slug ?? "";
  const s = scratch.stores;
  const member = (label: string, teams: string[]): Promise<Person> =>
    signIn(s, { email: uniqueEmail(label), orgs: [{ slug: slugA, role: "member", teams }] });
  const alice = await member("alice", ["x"]);
  const bob = await member("bob", ["y"]);
  const dave = await member("dave", ["z"]);
  const wen = await member("wen", ["w"]);
  const none = await member("none", []);
  w = {
    admin: await signIn(s, { email: uniqueEmail("admin"), orgs: [{ slug: slugA, role: "admin" }] }),
    carol: await signIn(s, {
      email: uniqueEmail("carol"),
      orgs: [{ slug: slugA, role: "manager", teams: ["w"], manages: ["x"] }],
      parent_teams: { y: "x" },
    }),
    lone: await signIn(s, { email: uniqueEmail("lone"), orgs: [{ slug: slugA, role: "manager" }] }),
    alice,
    bob,
    dave,
    wen,
    none,
    fred: await signIn(s, { email: uniqueEmail("fred"), orgs: [{ slug: slugB, role: "member" }] }),
  };
  await openWindow(scratch, w.admin.id, orgA);
});

afterAll(async () => {
  await scratch.drop();
});

describe("person-level policy", () => {
  // PRV-005, PRV-006
  it("policy_matrix", async () => {
    const member = await principal(w.alice);
    const manager = await principal(w.carol);
    const lone = await principal(w.lone);
    const admin = await principal(w.admin);
    const su = await signIn(scratch.stores, {
      email: uniqueEmail("su"),
      orgs: [],
      platform_role: "superuser",
    });
    const analyst = await signIn(scratch.stores, {
      email: uniqueEmail("an"),
      orgs: [],
      platform_role: "analyst",
    });
    await openWindow(scratch, su.id, orgA);
    await openWindow(scratch, analyst.id, orgA);
    const operator = await signIn(scratch.stores, {
      email: uniqueEmail("op"),
      orgs: [],
      platform_role: "operator",
    });
    const superuser = await principal(su);
    const analystP = await principal(analyst);
    const adminBPerson = await signIn(scratch.stores, {
      email: uniqueEmail("ab"),
      orgs: [{ slug: slugB, role: "admin" }],
    });
    await openWindow(scratch, adminBPerson.id, orgB);
    const adminB = await principal(adminBPerson, slugB);

    for (const flag of [false, true]) {
      await setFlag(flag);
      // a person always sees their own data (PRV-006), in both flag states, in any role
      for (const [p, self] of [
        [member, w.alice],
        [manager, w.carol],
        [admin, w.admin],
        [lone, w.lone],
      ] as const) {
        expect(await canView(p, self), `${String(flag)} self`).toBe(true);
      }
      // a member sees nobody else
      expect(await canView(member, w.bob), `member/other flag=${String(flag)}`).toBe(false);
      expect(await canView(member, w.admin)).toBe(false);
      // an org admin and platform superuser or analyst see everyone in the org, in both states
      for (const p of [admin, superuser, analystP]) {
        for (const subject of [w.alice, w.bob, w.dave, w.wen, w.none, w.carol]) {
          expect(await canView(p, subject), `all flag=${String(flag)}`).toBe(true);
        }
        expect(await viewable(p)).toEqual({ kind: "all" });
      }
      // nobody sees a person who is not in the org (admin of A, person only in B)
      expect(await canView(admin, w.fred), `admin A / fred flag=${String(flag)}`).toBe(false);
      expect(await canView(superuser, w.fred)).toBe(false);
      expect(await canView(analystP, w.fred)).toBe(false);
      // an admin of B sees fred but nobody of A
      expect(await canView(adminB, w.fred, orgB)).toBe(true);
      expect(await canView(adminB, w.alice, orgB)).toBe(false);
      // asking about org B with an org A context: own data only
      expect(await canView(admin, w.alice, orgB)).toBe(false);
      expect(await viewable(admin, orgB)).toEqual({ kind: "only", person_ids: [w.admin.id] });

      if (flag) {
        // a manager sees their managed team and its sub-team, plus themself; not the unrelated or the member-only team
        expect(await canView(manager, w.alice)).toBe(true);
        expect(await canView(manager, w.bob)).toBe(true); // y is a sub-team of x
        expect(await canView(manager, w.dave)).toBe(false);
        expect(await canView(manager, w.wen)).toBe(false); // carol is only a member of w
        expect(await canView(manager, w.none)).toBe(false);
        expect(await canView(manager, w.admin)).toBe(false);
        expect(await viewable(manager)).toEqual({
          kind: "only",
          person_ids: [w.alice.id, w.bob.id, w.carol.id].sort(),
        });
        // a manager with no managed team sees only themself
        expect(await canView(lone, w.alice)).toBe(false);
        expect(await viewable(lone)).toEqual({ kind: "only", person_ids: [w.lone.id] });
      } else {
        // flag off: managers see only themselves
        for (const subject of [w.alice, w.bob, w.dave, w.wen]) {
          expect(await canView(manager, subject), "manager flag off").toBe(false);
        }
        expect(await viewable(manager)).toEqual({ kind: "only", person_ids: [w.carol.id] });
      }
      // an operator has no org data (and cannot even resolve an org context without a membership)
      await expect(principal(operator)).rejects.toMatchObject({ status: 403, code: "org_forbidden" });
    }
    await setFlag(false);
  });

  // PRV-005: sub-team traversal is cycle safe and follows `teams.parent_team_id` to any depth
  it("manager_scope_follows_sub_teams_and_survives_a_cycle", async () => {
    await setFlag(true);
    try {
      const manager = await principal(w.carol);
      const team = async (name: string): Promise<Uuid> =>
        (
          await scratch.owner.query<{ id: Uuid }>("SELECT id FROM teams WHERE org_id = $1 AND name = $2", [
            orgA,
            name,
          ])
        ).rows[0]?.id ?? "";
      const [x, y, z] = [await team("x"), await team("y"), await team("z")];
      // z becomes a grandchild of x through y
      await scratch.owner.query("UPDATE teams SET parent_team_id = $2 WHERE id = $1", [z, y]);
      expect(await canView(manager, w.dave)).toBe(true);
      // a cycle x -> y -> z -> x ends
      await scratch.owner.query("UPDATE teams SET parent_team_id = $2 WHERE id = $1", [x, z]);
      expect(await viewable(manager)).toEqual({
        kind: "only",
        person_ids: [w.alice.id, w.bob.id, w.carol.id, w.dave.id].sort(),
      });
      await scratch.owner.query("UPDATE teams SET parent_team_id = NULL WHERE id = ANY($1)", [[x, z]]);
      await scratch.owner.query("UPDATE teams SET parent_team_id = $2 WHERE id = $1", [y, x]);
      expect(await canView(manager, w.dave)).toBe(false);
    } finally {
      await setFlag(false);
    }
  });

  // PRV-005: managed teams of another org do not leak across orgs
  it("manager_scope_is_per_org", async () => {
    await setFlag(true);
    try {
      const both = await signIn(scratch.stores, {
        email: uniqueEmail("mgr2"),
        orgs: [
          { slug: slugA, role: "manager", manages: ["x"] },
          { slug: slugB, role: "manager" },
        ],
        home: slugA,
      });
      const inB = await principal(both, slugB);
      expect(await viewable(inB, orgB)).toEqual({ kind: "only", person_ids: [both.id] });
      expect(await canView(inB, w.alice, orgB)).toBe(false);
      const inA = await principal(both, slugA);
      expect(await canView(inA, w.alice)).toBe(true);
    } finally {
      await setFlag(false);
    }
  });

  // PRV-005, ORG-010: with PLATFORM_DATA_ACCESS=none a platform role never gets an org context
  it("platform_roles_without_data_access_see_only_themselves", async () => {
    const none = {
      ...scratch.stores,
      config: { ...scratch.stores.config, platform_data_access: "none" as const },
    };
    const analyst = await signIn(scratch.stores, {
      email: uniqueEmail("an"),
      orgs: [],
      platform_role: "analyst",
    });
    await expect(principal(analyst, slugA, none)).rejects.toMatchObject({
      status: 403,
      code: "org_forbidden",
    });
    // the same grant with no org context (what a route without the org header would hold)
    const bare = await principal(analyst, null, none);
    expect(bare).toMatchObject({ kind: "user", org: null });
    expect(await viewable(bare)).toEqual({ kind: "only", person_ids: [analyst.id] });
    expect(await canView(bare, w.alice)).toBe(false);
    expect(policy.canReadTranscript(bare, w.alice.id)).toBe(false);
    // an admin of the org keeps admin rights when the switch is off
    const admin = await principal(w.admin, slugA, none);
    expect(await viewable(admin)).toEqual({ kind: "all" });
  });

  // PRV-001: the flag is the org's setting; a locked deployment default applies (settings layering)
  it("per_person_enabled_reads_the_org_setting", async () => {
    await setFlag(false);
    expect(await db.withOrg(scratch.stores, orgA, (tx) => policy.perPersonEnabled(tx, orgA))).toBe(false);
    await setFlag(true);
    expect(await db.withOrg(scratch.stores, orgA, (tx) => policy.perPersonEnabled(tx, orgA))).toBe(true);
    // the other org keeps its own value
    expect(await db.withOrg(scratch.stores, orgB, (tx) => policy.perPersonEnabled(tx, orgB))).toBe(false);
    await setFlag(false);
  });
});

describe("transcript policy with resolved principals", () => {
  // D41, D63
  it("transcript_policy", async () => {
    const admin = await principal(w.admin);
    const member = await principal(w.alice);
    const manager = await principal(w.carol);
    const suPerson = await signIn(scratch.stores, {
      email: uniqueEmail("su"),
      orgs: [],
      platform_role: "superuser",
    });
    await openWindow(scratch, suPerson.id, orgA);
    const su = await principal(suPerson);
    const analyst = await principal(
      await signIn(scratch.stores, { email: uniqueEmail("an"), orgs: [], platform_role: "analyst" }),
    );
    expect(policy.canReadTranscript(member, w.alice.id)).toBe(true); // the owner
    expect(policy.canReadTranscript(admin, w.alice.id)).toBe(true);
    expect(policy.canReadTranscript(su, w.alice.id)).toBe(true);
    expect(policy.canReadTranscript(analyst, w.alice.id)).toBe(false);
    expect(policy.canReadTranscript(manager, w.alice.id)).toBe(false);
    expect(policy.canReadTranscript(member, w.bob.id)).toBe(false);
    expect(policy.canReadTranscript(member, null)).toBe(false);
    // a transcript owner who no longer exists in the org is still decided by the same rule
    expect(policy.canReadTranscript(admin, newId())).toBe(true);
  });
});

describe("helpers", () => {
  it("a deactivated person cannot become a principal", async () => {
    const p = await signIn(scratch.stores, {
      email: uniqueEmail("gone"),
      orgs: [{ slug: slugA, role: "member" }],
    });
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [p.id]);
    await expect(principal(p)).rejects.toBeInstanceOf(AppError);
    expect(await directory.sessionPerson(scratch.stores, p.cookie, scratch.stores.clock.now())).toBeNull();
  });
});
