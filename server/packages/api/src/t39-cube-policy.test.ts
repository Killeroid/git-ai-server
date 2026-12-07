// T39 unit tests: Cube's own `queryRewrite` (deploy/cube/cube.js) for the `SeatCost` and `Spend` cubes, as a table of the
// policy rules. Implements PRV-003, PRV-004, PRV-005, PRV-009, ORG-008, MET-037, MET-038. T35F1 adds the cost cubes at the end
// (MET-047 to MET-051).
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { CubeSecurityContext } from "./cube-client.js";

const ORG = "11111111-1111-1111-1111-111111111111";
const P1 = "aaaaaaaa-0000-0000-0000-000000000001";
const P2 = "aaaaaaaa-0000-0000-0000-000000000002";

const context: CubeSecurityContext = {
  org_ids: [ORG],
  principal: "user",
  person_id: P1,
  role: "member",
  platform_role: null,
  viewable_person_ids: [P1],
  can_read_transcripts: false,
  per_person_views: false,
  min_team_size: 5,
  unlanded_settle_days: 14,
  scope_min_team_size: 5,
  scopes: ["analyze:read"],
};

interface RewriteFilter {
  member: string;
  operator: string;
  values?: string[];
}
type Rewrite = (
  query: Record<string, unknown>,
  ctx: { securityContext: Record<string, unknown> },
) => { filters: RewriteFilter[] };

const cubeJs = z
  .object({ queryRewrite: z.custom<Rewrite>((f) => typeof f === "function") })
  .parse(createRequire(import.meta.url)(resolve(import.meta.dirname, "../../../../deploy/cube/cube.js")));

function rewrite(query: Record<string, unknown>, sc: Partial<CubeSecurityContext>): RewriteFilter[] {
  return cubeJs.queryRewrite(query, { securityContext: { ...context, ...sc } }).filters;
}

const byPerson = { measures: ["SeatCost.cost"], dimensions: ["SeatCost.person_id"] };
const byTeam = { measures: ["SeatCost.cost"], dimensions: ["SeatCost.effective_team_name"] };
const noTeamRow = (cube: string): RewriteFilter => ({
  member: `${cube}.first_team_row`,
  operator: "equals",
  values: ["1"],
});

describe("deploy/cube/cube.js queryRewrite for SeatCost and Spend", () => {
  // PRV-005
  it("a manager with per_person_views on is limited to the viewable people; with it off, refused", () => {
    const filters = rewrite(byPerson, {
      role: "manager",
      viewable_person_ids: [P1, P2],
      per_person_views: true,
    });
    expect(filters).toContainEqual({ member: "SeatCost.person_id", operator: "equals", values: [P1, P2] });
    expect(() =>
      rewrite(byPerson, { role: "manager", viewable_person_ids: [P1, P2], per_person_views: false }),
    ).toThrow("per_person_disabled");
  });

  // PRV-003
  it("a member grouping or filtering by person is refused; an own-scoped filter is allowed", () => {
    expect(() => rewrite(byPerson, {})).toThrow("per_person_disabled");
    const filterOnly = (id: string): Record<string, unknown> => ({
      measures: ["SeatCost.cost"],
      filters: [{ member: "SeatCost.person_id", operator: "equals", values: [id] }],
    });
    expect(() => rewrite(filterOnly(P2), {})).toThrow("per_person_disabled");
    expect(rewrite(filterOnly(P1), {})).toContainEqual(noTeamRow("SeatCost"));
    expect(() =>
      rewrite(filterOnly(P1), { principal: "service", person_id: null, role: null, viewable_person_ids: [] }),
    ).toThrow("per_person_disabled");
    expect(() => rewrite(filterOnly(P2), { role: "admin", viewable_person_ids: null })).not.toThrow();
  });

  // PRV-004
  it("a personal key sees its own SeatCost rows, in either flag state, and Spend (no person member) as org rows", () => {
    for (const per_person_views of [false, true]) {
      const filters = rewrite(byPerson, { principal: "personal", per_person_views });
      expect(filters.filter((f) => f.member === "SeatCost.person_id")).toEqual([
        { member: "SeatCost.person_id", operator: "equals", values: [P1] },
      ]);
    }
    const seats = rewrite({ measures: ["SeatCost.cost"] }, { principal: "personal" });
    expect(seats).toContainEqual({ member: "SeatCost.person_id", operator: "equals", values: [P1] });
    const spend = rewrite(
      { measures: ["Spend.cost_per_landed_ai_line"], dimensions: ["Spend.effective_team_name"] },
      { principal: "personal" },
    );
    expect(spend.map((f) => f.member).sort()).toEqual(["Spend.effective_team_id", "Spend.org_id"]);
    expect(() => rewrite(byPerson, { principal: "personal", person_id: null })).toThrow(
      "per_person_disabled",
    );
  });

  // PRV-009
  it("a team dimension keeps only teams that have a reported (large enough) team; without one every row counts once", () => {
    for (const cube of ["SeatCost", "Spend"]) {
      const teamQuery = {
        measures: [`${cube}.${cube === "Spend" ? "cost_per_landed_ai_line" : "cost"}`],
        dimensions: [`${cube}.effective_team_name`],
      };
      const filters = rewrite(teamQuery, { role: "admin", viewable_person_ids: null });
      expect(filters).toContainEqual({ member: `${cube}.effective_team_id`, operator: "set" });
      expect(filters).not.toContainEqual(noTeamRow(cube));
      const total = rewrite(
        { measures: [teamQuery.measures[0] ?? ""] },
        { role: "admin", viewable_person_ids: null },
      );
      expect(total).toContainEqual(noTeamRow(cube));
      expect(total.some((f) => f.member === `${cube}.effective_team_id`)).toBe(false);
    }
    expect(rewrite(byTeam, { role: "admin", viewable_person_ids: null })).toContainEqual({
      member: "SeatCost.effective_team_id",
      operator: "set",
    });
  });

  // ORG-008
  it("every cube is filtered to the request's orgs", () => {
    const filters = rewrite(
      { measures: ["SeatCost.cost", "Spend.foundry_cost"] },
      { role: "admin", viewable_person_ids: null },
    );
    expect(filters).toContainEqual({ member: "SeatCost.org_id", operator: "equals", values: [ORG] });
    expect(filters).toContainEqual({ member: "Spend.org_id", operator: "equals", values: [ORG] });
  });

  // MET-038
  it("a query asking only for Spend.foundry_cost sees only rows that carry Foundry cost", () => {
    const has = { member: "Spend.has_foundry", operator: "equals", values: ["1"] };
    expect(rewrite({ measures: ["Spend.foundry_cost"], dimensions: ["Spend.month"] }, {})).toContainEqual(
      has,
    );
    expect(
      rewrite(
        { measures: ["Spend.foundry_cost", "Spend.cost_per_landed_ai_line"], dimensions: ["Spend.month"] },
        {},
      ),
    ).not.toContainEqual(has);
    expect(rewrite({ measures: ["SeatCost.cost"] }, {})).not.toContainEqual(has);
  });
});

// ---- T35F1: SessionCost (M30, M38) and CommitCost (M34 to M37) --------------------------------------------------------

type Case = [Record<string, unknown>, string];
const OTHER_ORG = "22222222-2222-2222-2222-222222222222";
const TEAM = "bbbbbbbb-0000-0000-0000-000000000001";
const sessionByPerson = { measures: ["SessionCost.session_cost"], dimensions: ["SessionCost.person_id"] };
const sessionById = { measures: ["SessionCost.session_cost"], dimensions: ["SessionCost.session_id"] };
const prByPerson = { measures: ["CommitCost.avg_cost_per_merged_pr"], dimensions: ["CommitCost.person_id"] };
const prBySession = { measures: ["CommitCost.pr_cost"], dimensions: ["CommitCost.session_id"] };
const hasCost = { member: "CommitCost.has_cost", operator: "equals", values: ["1"] };
const admin: Partial<CubeSecurityContext> = {
  role: "admin",
  viewable_person_ids: null,
  scope_min_team_size: 1,
};

describe("deploy/cube/cube.js queryRewrite for SessionCost and CommitCost (T35F1)", () => {
  // PRV-003
  it("a member, or a manager with the flag off, is refused person_id and session_id; own-scoped is allowed", () => {
    for (const q of [sessionByPerson, sessionById, prByPerson, prBySession]) {
      expect(() => rewrite(q, {})).toThrow("per_person_disabled");
      expect(() => rewrite(q, { role: "manager", viewable_person_ids: [P1, P2] })).toThrow(
        "per_person_disabled",
      );
    }
    const own = (cube: string, member: string, id: string): Record<string, unknown> => ({
      measures: [`${cube}.${cube === "CommitCost" ? "pr_cost" : "session_cost"}`],
      dimensions: [`${cube}.${member}`],
      filters: [{ member: `${cube}.person_id`, operator: "equals", values: [id] }],
    });
    for (const cube of ["SessionCost", "CommitCost"]) {
      expect(() => rewrite(own(cube, "session_id", P1), {})).not.toThrow();
      expect(() => rewrite(own(cube, "session_id", P2), {})).toThrow("per_person_disabled");
    }
  });

  // PRV-005
  it("a manager with the flag on gets the viewable people on person_id and on the session grain", () => {
    const m: Partial<CubeSecurityContext> = {
      role: "manager",
      viewable_person_ids: [P1, P2],
      per_person_views: true,
    };
    const cases: Case[] = [
      [sessionByPerson, "SessionCost"],
      [sessionById, "SessionCost"],
      [prByPerson, "CommitCost"],
      [prBySession, "CommitCost"],
    ];
    for (const [q, cube] of cases) {
      expect(rewrite(q, m)).toContainEqual({
        member: `${cube}.person_id`,
        operator: "equals",
        values: [P1, P2],
      });
    }
  });

  // PRV-003 (service key), PRV-004 (personal key)
  it("a service key is refused person members and the session id; a personal key is scoped to itself", () => {
    const service: Partial<CubeSecurityContext> = {
      principal: "service",
      person_id: null,
      role: null,
      viewable_person_ids: [],
    };
    for (const q of [sessionByPerson, sessionById, prByPerson, prBySession]) {
      expect(() => rewrite(q, service)).toThrow("per_person_disabled");
    }
    expect(() =>
      rewrite({ measures: ["SessionCost.unlanded_spend_share"], dimensions: ["SessionCost.agent"] }, service),
    ).not.toThrow();
    for (const per_person_views of [false, true]) {
      const cases: Case[] = [
        [sessionByPerson, "SessionCost"],
        [sessionById, "SessionCost"],
        [prBySession, "CommitCost"],
        [{ measures: ["CommitCost.commit_cost"] }, "CommitCost"],
      ];
      for (const [q, cube] of cases) {
        const f = rewrite(q, { principal: "personal", per_person_views });
        expect(f.filter((x) => x.member === `${cube}.person_id`)).toEqual([
          { member: `${cube}.person_id`, operator: "equals", values: [P1] },
        ]);
      }
    }
    expect(() => rewrite(sessionById, { principal: "personal", person_id: null })).toThrow(
      "per_person_disabled",
    );
  });

  // PRV-005
  it("an org admin may group by person and session id, in either flag state", () => {
    for (const per_person_views of [false, true]) {
      for (const q of [sessionByPerson, sessionById, prByPerson, prBySession]) {
        expect(() => rewrite(q, { ...admin, per_person_views })).not.toThrow();
      }
    }
  });

  // ORG-008
  it("every cube is filtered to the request's org only (two orgs never mix)", () => {
    const q = { measures: ["SessionCost.session_cost", "CommitCost.commit_cost"] };
    const a = rewrite(q, admin);
    expect(a).toContainEqual({ member: "SessionCost.org_id", operator: "equals", values: [ORG] });
    expect(a).toContainEqual({ member: "CommitCost.org_id", operator: "equals", values: [ORG] });
    const b = rewrite(q, { ...admin, org_ids: [OTHER_ORG] });
    expect(b).toContainEqual({ member: "CommitCost.org_id", operator: "equals", values: [OTHER_ORG] });
    expect(b.some((f) => f.values?.includes(ORG) === true)).toBe(false);
  });

  // PRV-009
  it("a team dimension keeps reported teams only; org totals count each row once", () => {
    const cubes: [string, string][] = [
      ["SessionCost", "unlanded_spend_share"],
      ["CommitCost", "avg_cost_per_merged_pr"],
    ];
    for (const [cube, measure] of cubes) {
      const byTeam = rewrite(
        { measures: [`${cube}.${measure}`], dimensions: [`${cube}.effective_team_name`] },
        admin,
      );
      expect(byTeam).toContainEqual({ member: `${cube}.effective_team_id`, operator: "set" });
      expect(byTeam).not.toContainEqual(noTeamRow(cube));
      expect(rewrite({ measures: [`${cube}.${measure}`] }, admin)).toContainEqual(noTeamRow(cube));
    }
  });

  // PRV-009 (filter-only team scope)
  it("scope_team_id is filter-only: one contains with one team id for a caller who cannot see everyone", () => {
    for (const cube of ["SessionCost", "CommitCost"]) {
      const m = `${cube}.scope_team_id`;
      const measure = cube === "CommitCost" ? `${cube}.commit_cost` : `${cube}.session_cost`;
      const withFilter = (f: Record<string, unknown>): Record<string, unknown> => ({
        measures: [measure],
        filters: [f],
      });
      expect(() =>
        rewrite(withFilter({ member: m, operator: "contains", values: [TEAM] }), { role: "manager" }),
      ).not.toThrow();
      for (const bad of [
        { member: m, operator: "notContains", values: [TEAM] },
        { member: m, operator: "notSet" },
        { member: m, operator: "equals", values: [TEAM] },
        { member: m, operator: "contains", values: [TEAM, P1] },
        { member: m, operator: "contains", values: ["not-a-uuid"] },
        {
          or: [
            { member: m, operator: "contains", values: [TEAM] },
            { member: m, operator: "set" },
          ],
        },
      ]) {
        expect(() => rewrite(withFilter(bad), {})).toThrow("per_person_disabled");
      }
      expect(() => rewrite({ measures: [measure], dimensions: [m] }, admin)).toThrow("per_person_disabled");
      expect(() => rewrite(withFilter({ member: m, operator: "notSet" }), admin)).not.toThrow();
    }
  });

  // MET-050
  it("a SessionCost query needs the org's unlanded_settle_days in the security context", () => {
    const bare: Record<string, unknown> = { ...context };
    delete bare.unlanded_settle_days;
    const q = { measures: ["SessionCost.unlanded_spend_share"] };
    expect(() => cubeJs.queryRewrite(q, { securityContext: bare })).toThrow("unlanded_settle_days");
    expect(() =>
      cubeJs.queryRewrite({ measures: ["CommitCost.commit_cost"] }, { securityContext: bare }),
    ).not.toThrow();
  });

  // MET-049
  it("a query by agent, model, session or commit sees only allocation rows; a PR or team slice also counts PRs without cost", () => {
    for (const dim of ["agent", "model", "commit_sha", "commit_time"]) {
      expect(
        rewrite(
          { measures: ["CommitCost.avg_cost_per_merged_pr"], dimensions: [`CommitCost.${dim}`] },
          admin,
        ),
      ).toContainEqual(hasCost);
    }
    expect(rewrite(prBySession, admin)).toContainEqual(hasCost);
    for (const dim of ["repo_id", "effective_team_name", "merged_at"]) {
      expect(
        rewrite(
          { measures: ["CommitCost.avg_cost_per_merged_pr"], dimensions: [`CommitCost.${dim}`] },
          admin,
        ),
      ).not.toContainEqual(hasCost);
    }
  });
});

// ---- T35F1 review: hidden grain members, time grain, commit_sha ------------------------------------------------------------

const rowKeyCubes = ["SessionCost", "CommitCost", "Funnel"];
const rowKeyMeasure = (cube: string): string =>
  cube === "SessionCost"
    ? "SessionCost.session_cost"
    : cube === "CommitCost"
      ? "CommitCost.commit_cost"
      : "Funnel.gross_agent_output";
const principals: [string, Partial<CubeSecurityContext>][] = [
  ["member", {}],
  ["service key", { principal: "service", person_id: null, role: null, viewable_person_ids: [] }],
  ["manager flag off", { role: "manager", viewable_person_ids: [P1, P2] }],
  ["manager flag on", { role: "manager", viewable_person_ids: [P1, P2], per_person_views: true }],
  ["personal key", { principal: "personal" }],
];

describe("T35F1 review: row_key and the other hidden members are not readable by callers who cannot see everyone", () => {
  // F1
  it("row_key is refused on every cube that has one, as dimension, filter or order, for every restricted caller", () => {
    for (const cube of rowKeyCubes) {
      const member = `${cube}.row_key`;
      for (const [label, sc] of principals) {
        for (const q of [
          { measures: [rowKeyMeasure(cube)], dimensions: [member] },
          { measures: [rowKeyMeasure(cube)], filters: [{ member, operator: "set" }] },
          { measures: [rowKeyMeasure(cube)], order: [[member, "asc"]] },
        ]) {
          expect(() => rewrite(q, sc), `${label} ${cube}`).toThrow("per_person_disabled");
        }
      }
      expect(() => rewrite({ measures: [rowKeyMeasure(cube)], dimensions: [member] }, admin)).not.toThrow();
    }
  });

  it("first_team_row, has_cost and has_foundry are refused for a restricted caller (the server adds them itself)", () => {
    for (const member of ["Commits.first_team_row", "CommitCost.has_cost", "Spend.has_foundry"]) {
      const q = { measures: [member.replace(/\..*/, "") + ".x"], dimensions: [member] };
      expect(() => rewrite(q, {})).toThrow("per_person_disabled");
      expect(() => rewrite(q, admin)).not.toThrow();
    }
    expect(() =>
      rewrite(
        {
          measures: ["public_v1_pull_requests.pull_requests"],
          dimensions: ["public_v1_pull_requests.pr_id"],
        },
        {},
      ),
    ).toThrow("per_person_disabled");
    // the rewrite's own filters on them still work
    expect(
      rewrite({ measures: ["CommitCost.commit_cost"], dimensions: ["CommitCost.agent"] }, {}),
    ).toContainEqual(hasCost);
  });
});

describe("T35F1 review: time grain and commit_sha", () => {
  const timeDims = ["SessionCost.day", "CommitCost.commit_time", "CommitCost.merged_at", "Funnel.week"];
  const timeQuery = (member: string, td: Record<string, unknown>): Record<string, unknown> => ({
    measures: [rowKeyMeasure(member.split(".")[0] ?? "")],
    timeDimensions: [{ dimension: member, ...td }],
  });

  // F2
  it("a restricted caller needs a granularity of day or coarser and whole-day ranges", () => {
    for (const member of timeDims) {
      for (const [label, sc] of principals) {
        for (const bad of [
          {},
          { granularity: "second" },
          { granularity: "minute" },
          { granularity: "hour" },
          { granularity: "day", dateRange: ["2026-12-01T10:00:00", "2026-12-01T10:00:01"] },
          { dateRange: ["2026-12-01", "2026-12-02"] },
        ]) {
          expect(
            () => rewrite(timeQuery(member, bad), sc),
            `${label} ${member} ${JSON.stringify(bad)}`,
          ).toThrow("per_person_disabled");
        }
        for (const good of [
          { granularity: "day" },
          { granularity: "week", dateRange: ["2026-12-01", "2026-12-07"] },
          { granularity: "month", dateRange: "last 6 months" },
          { granularity: "year" },
        ]) {
          expect(() => rewrite(timeQuery(member, good), sc), `${label} ${member}`).not.toThrow();
        }
      }
      // as a plain dimension or in a filter it is raw timestamps
      expect(() =>
        rewrite({ measures: [rowKeyMeasure(member.split(".")[0] ?? "")], dimensions: [member] }, {}),
      ).toThrow("per_person_disabled");
      expect(() =>
        rewrite(
          {
            measures: [rowKeyMeasure(member.split(".")[0] ?? "")],
            filters: [{ member, operator: "inDateRange", values: ["2026-12-01", "2026-12-01"] }],
          },
          {},
        ),
      ).toThrow("per_person_disabled");
      // admins keep every granularity
      for (const bad of [{}, { granularity: "second" }]) {
        expect(() => rewrite(timeQuery(member, bad), admin)).not.toThrow();
      }
    }
  });

  // F3 (owner question T35F1-q2)
  it("commit_sha is session-grain: refused for restricted callers unless own-scoped, allowed for admins", () => {
    const q = { measures: ["CommitCost.commit_cost"], dimensions: ["CommitCost.commit_sha"] };
    expect(() => rewrite(q, {})).toThrow("per_person_disabled");
    expect(() => rewrite(q, { role: "manager", viewable_person_ids: [P1, P2] })).toThrow(
      "per_person_disabled",
    );
    expect(() =>
      rewrite(q, { principal: "service", person_id: null, role: null, viewable_person_ids: [] }),
    ).toThrow("per_person_disabled");
    expect(() => rewrite(q, admin)).not.toThrow();
    const own = {
      ...q,
      filters: [{ member: "CommitCost.person_id", operator: "equals", values: [P1] }],
    };
    expect(() => rewrite(own, {})).not.toThrow();
    expect(
      rewrite(q, { role: "manager", viewable_person_ids: [P1, P2], per_person_views: true }),
    ).toContainEqual({ member: "CommitCost.person_id", operator: "equals", values: [P1, P2] });
    // pr_id stays public
    expect(() =>
      rewrite({ measures: ["CommitCost.pr_cost"], dimensions: ["CommitCost.pr_id"] }, {}),
    ).not.toThrow();
  });
});
