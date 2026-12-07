// T34 unit tests: the pure parts of `pr_snapshot` and `pr_final` (FUN-002 to FUN-009) with fake origins. The jobs
// themselves run in tests/e2e/test_T34_funnel.py against real repositories and the stack's stores.
import { describe, expect, it } from "vitest";
import type { ClassifiedLine, LineOrigin } from "../attribution.js";
import { computeFinal, stillSettled } from "./pr_final.js";
import { countOrigins } from "./pr_snapshot.js";

const ai = (session_key: string): LineOrigin => ({
  kind: "ai",
  session_key,
  agent: "claude",
  model: "sonnet",
});

/** `n` classified lines of one origin (the fake classify function: origins are given, not blamed). */
function lines(n: number, origin: LineOrigin): ClassifiedLine[] {
  return Array.from({ length: n }, (_, i) => ({ path: "src/a.py", line: i + 1, origin }));
}

const peaks = (...entries: [string, number][]) =>
  entries.map(([session_key, ai_lines]) => ({ session_key, agent: "claude", model: "sonnet", ai_lines }));

describe("pr_snapshot counting", () => {
  it("aggregate_counts (FUN-002, FUN-003)", () => {
    const counts = countOrigins([
      ...lines(3, ai("s1")),
      ...lines(2, ai("s2")),
      ...lines(4, { kind: "human" }),
      ...lines(1, { kind: "untracked" }),
    ]);
    expect(counts.sessions).toEqual([
      { session_key: "s1", agent: "claude", model: "sonnet", ai_lines: 3 },
      { session_key: "s2", agent: "claude", model: "sonnet", ai_lines: 2 },
    ]);
    expect(counts.human_lines).toBe(4);
    expect(counts.untracked_lines).toBe(1);
  });

  it("counts nothing for an empty diff", () => {
    expect(countOrigins([])).toEqual({ sessions: [], human_lines: 0, untracked_lines: 0 });
  });
});

describe("pr_final computation", () => {
  const landed = (sessions: [string, number][], human_lines = 0, untracked_lines = 0) => ({
    sessions: peaks(...sessions),
    human_lines,
    untracked_lines,
  });

  it("rejected_never_negative (FUN-007)", () => {
    const r = computeFinal({ peaks: peaks(["s1", 10]), last_ai_human_lines: 10 }, landed([["s1", 12]]));
    expect(r.rows[0]).toMatchObject({
      session_key: "s1",
      peak_ai_lines: 12,
      landed_ai_lines: 12,
      rejected_ai_lines: 0,
    });
  });

  it("scripted PR: peak 100, landed 70, rejected 30 (FUN-004, FUN-005)", () => {
    const r = computeFinal({ peaks: peaks(["s1", 100]), last_ai_human_lines: 70 }, landed([["s1", 70]]));
    expect(r.rows[0]).toMatchObject({ peak_ai_lines: 100, landed_ai_lines: 70, rejected_ai_lines: 30 });
    expect(r.ai_share_landed).toBe(1);
    expect(r.ai_share_peak).toBe(1);
  });

  it("a session seen only in the landed lines has peak = landed (FUN-005)", () => {
    const r = computeFinal({ peaks: [], last_ai_human_lines: 0 }, landed([["s9", 8]]));
    expect(r.rows[0]).toMatchObject({ session_key: "s9", peak_ai_lines: 8, rejected_ai_lines: 0 });
  });

  it("closed_unmerged (FUN-006, FUN-009 AC3)", () => {
    const r = computeFinal({ peaks: peaks(["s1", 50]), last_ai_human_lines: 50 }, null);
    expect(r.rows).toEqual([
      {
        session_key: "s1",
        agent: "claude",
        model: "sonnet",
        peak_ai_lines: 50,
        landed_ai_lines: 0,
        rejected_ai_lines: 50,
        landed_human_lines: 0,
      },
      {
        session_key: "",
        agent: "",
        model: "",
        peak_ai_lines: 0,
        landed_ai_lines: 0,
        rejected_ai_lines: 0,
        landed_human_lines: 0,
      },
    ]);
    expect(r.ai_share_landed).toBeNull();
    expect(r.landed_lines).toBe(0);
    expect(r.landed_ai_lines).toBe(0);
  });

  it("ai_share_excludes_untracked (FUN-009 AC1, AC2)", () => {
    const r = computeFinal(
      { peaks: peaks(["s1", 70]), last_ai_human_lines: 100 },
      landed([["s1", 70]], 30, 10),
    );
    expect(r.ai_share_landed).toBe(0.7);
    expect(r.landed_lines).toBe(110);
    expect(r.landed_ai_lines).toBe(70);
    expect(r.rows.at(-1)).toMatchObject({ session_key: "", landed_human_lines: 30 });
  });

  it("ai_share_landed is null when only untracked lines landed (FUN-009)", () => {
    const r = computeFinal({ peaks: [], last_ai_human_lines: 0 }, landed([], 0, 5));
    expect(r.ai_share_landed).toBeNull();
    expect(r.landed_lines).toBe(5);
  });

  it("ai_share_peak never exceeds 1 and is null with no tracked lines (FUN-009)", () => {
    expect(computeFinal({ peaks: peaks(["s1", 100]), last_ai_human_lines: 70 }, null).ai_share_peak).toBe(1);
    expect(computeFinal({ peaks: peaks(["s1", 20]), last_ai_human_lines: 25 }, null).ai_share_peak).toBe(0.8);
    expect(computeFinal({ peaks: [], last_ai_human_lines: 0 }, null).ai_share_peak).toBeNull();
  });
});

describe("pr_final reopen race (G29, FUN-008)", () => {
  it("skips the write once the PR is open again or gone", () => {
    expect(stillSettled({ state: "closed" }, { state: "closed" })).toBe(true);
    expect(stillSettled({ state: "open" }, { state: "closed" })).toBe(false);
    expect(stillSettled(undefined, { state: "merged" })).toBe(false);
  });
});
