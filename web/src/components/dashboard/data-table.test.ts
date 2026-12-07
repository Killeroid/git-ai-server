import { describe, expect, it } from "vitest";
import { toRuns, countKinds } from "./AttributionDiff";
import { csvCell, toCsv } from "./DataTable";
import { orderTeams } from "./TeamPicker";

describe("CSV (DSH-031)", () => {
  it("quotes cells and neutralises a leading formula character", () => {
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("-5")).toBe("'-5");
    expect(csvCell(-5)).toBe("-5"); // a number is not a formula
    expect(csvCell(null)).toBe("");
    expect(csvCell(1.5)).toBe("1.5");
  });

  it("writes the header and one line per row, null as an empty cell", () => {
    const csv = toCsv(
      [
        { header: "PR", value: (r: { n: number; c: number | null }) => r.n },
        { header: "Cost", value: (r) => r.c },
      ],
      [
        { n: 1, c: 2.5 },
        { n: 2, c: null },
      ],
    );
    expect(csv).toBe("PR,Cost\r\n1,2.5\r\n2,");
  });
});

describe("attribution runs (DSH-020)", () => {
  it("joins consecutive lines of one kind and session, and counts kinds", () => {
    const l = (line: number, kind: "ai" | "human" | "untracked", key: string | null) => ({
      line,
      kind,
      session_key: key,
      agent: null,
      model: null,
    });
    const lines = [l(1, "ai", "K"), l(2, "ai", "K"), l(3, "human", null), l(5, "ai", "K")];
    expect(toRuns(lines).map((r) => [r.kind, r.from, r.to])).toEqual([
      ["ai", 1, 2],
      ["human", 3, 3],
      ["ai", 5, 5],
    ]);
    expect(countKinds(lines)).toEqual({ ai: 3, human: 1, untracked: 0 });
  });
});

describe("team picker order (PRV-009)", () => {
  it("lists a small team under its parent and marks it as a child", () => {
    const t = (id: string, parent: boolean, eff: string) => ({
      id,
      name: id,
      parent_team_id: null,
      member_count: 1,
      effective_team_id: eff,
      reported_as_parent: parent,
    });
    const order = orderTeams([t("a", false, "a"), t("b", true, "a"), t("c", false, "c")]);
    expect(order.map((o) => [o.team.id, o.child])).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
    ]);
  });
});
