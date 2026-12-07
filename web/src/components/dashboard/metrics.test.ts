import { describe, expect, it } from "vitest";
import {
  DEFINITIONS,
  aiShareQuery,
  clipToYear,
  defaultRange,
  funnelQuery,
  parseRange,
  spendQueries,
  type Scope,
} from "@/lib/metrics";

const scope: Scope = { from: "2026-09-08", to: "2026-12-06" };

describe("cube queries (T35 members, T35F1 guards)", () => {
  // DSH-014
  it("filters a team page with scope_team_id contains and never equals", () => {
    const q = aiShareQuery({ ...scope, teamId: "t1" });
    expect(q.filters).toContainEqual({
      member: "Commits.scope_team_id",
      operator: "contains",
      values: ["t1"],
    });
    expect(JSON.stringify(q)).not.toContain('"operator":"equals","values":["t1"]');
  });

  // PRV-008: the person filter is added only when the scope has a person
  it("adds the person only when asked", () => {
    expect(JSON.stringify(aiShareQuery(scope))).not.toContain("author_person_id");
    expect(JSON.stringify(aiShareQuery({ ...scope, personId: "p1" }))).toContain("Commits.author_person_id");
  });

  // T35F1 F2: whole-day ranges and a coarse grain on the guarded Funnel.week
  it("asks the Funnel with whole days and a year grain, clipped to one calendar year", () => {
    const q = funnelQuery({ from: "2025-11-01", to: "2026-03-01" });
    const t = q.timeDimensions?.[0];
    expect(t?.dimension).toBe("Funnel.week");
    expect(t?.granularity).toBe("year");
    expect(t?.dateRange).toEqual(["2026-01-01", "2026-03-01"]);
    expect(clipToYear({ from: "2026-02-01", to: "2026-03-01" })).toEqual(["2026-02-01", "2026-03-01"]);
  });

  // MET-044 Q5
  it("queries seat, foundry and cost per line separately", () => {
    const q = spendQueries({ ...scope, teamId: "t1" });
    expect(q.seat.measures).toEqual(["SeatCost.cost"]);
    expect(q.foundry.measures).toEqual(["Spend.foundry_cost"]);
    expect(q.perLine.measures).toEqual(["Spend.cost_per_landed_ai_line"]);
    expect(q.perLine.filters).toContainEqual({
      member: "Spend.effective_team_id",
      operator: "equals",
      values: ["t1"],
    });
  });
});

describe("date range", () => {
  it("defaults to the last 90 days in UTC", () => {
    expect(defaultRange(Date.UTC(2026, 11, 6, 15))).toEqual({ from: "2026-09-08", to: "2026-12-06" });
  });
  it("accepts only whole-day ranges in order", () => {
    expect(parseRange('{"from":"2026-01-01","to":"2026-02-01"}')).toEqual({
      from: "2026-01-01",
      to: "2026-02-01",
    });
    expect(parseRange('{"from":"2026-02-01","to":"2026-01-01"}')).toBeNull();
    expect(parseRange("nonsense")).toBeNull();
  });
});

describe("DEFINITIONS", () => {
  // MET-001: every metric id the dashboards show has a one-line definition
  it("covers the ids the pages use", () => {
    for (const id of [
      "M01",
      "M02",
      "M03",
      "M05",
      "M10",
      "M11",
      "M12",
      "M13",
      "M14",
      "M27",
      "M30",
      "M31",
      "M32",
      "M33",
      "M35",
      "M36",
      "M40",
      "M44",
    ]) {
      expect(DEFINITIONS[id]).toBeTruthy();
    }
  });
});
