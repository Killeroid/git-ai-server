// T24 unit tests for the pure parts of the attribution module (no database).
import { describe, expect, it } from "vitest";
import { originsFromRanges, sloc } from "./attribution.js";

describe("sloc", () => {
  it("sloc_rule (ATT-019): blank and comment-only lines are not source lines", () => {
    const lines = ["", "// c", "let x=1;"];
    expect(lines.filter((l) => sloc(l))).toEqual(["let x=1;"]);
  });

  it("sloc_rule (ATT-019): every comment prefix, after trimming", () => {
    for (const line of ["   ", "\t", "# py", "-- sql", "/* c", " * doc", "*/", "<!-- html -->", "  // x"]) {
      expect(sloc(line), JSON.stringify(line)).toBe(false);
    }
    for (const line of ["x = 1 # trailing", "a--", "  return 0;", "<div>", "f(/* inline */)"]) {
      expect(sloc(line), JSON.stringify(line)).toBe(true);
    }
  });
});

describe("originsFromRanges", () => {
  const sessions = new Map([
    ["s_1", { agent: "claude", model: "m1" }],
    ["s_2", { agent: "cursor", model: null }],
  ]);
  const ai = (session_key: string, agent: string, model: string) => ({
    kind: "ai",
    session_key,
    agent,
    model,
  });

  it("ranges_classify_lines (ATT-016): inside a range is AI, outside human; overlaps take the lowest start", async () => {
    const got = await originsFromRanges(
      [
        { path: "a.rs", lines: [1, 2, 4, 5, 9] },
        { path: "b.rs", lines: [1] },
      ],
      [
        { file_path: "a.rs", session_key: "s_2", start_line: 4, end_line: 9 },
        { file_path: "a.rs", session_key: "s_1", start_line: 1, end_line: 4 },
        { file_path: "c.rs", session_key: "s_1", start_line: 1, end_line: 1 },
      ],
      sessions,
    );
    expect(got).toEqual([
      { path: "a.rs", line: 1, origin: ai("s_1", "claude", "m1") },
      { path: "a.rs", line: 2, origin: ai("s_1", "claude", "m1") },
      { path: "a.rs", line: 4, origin: ai("s_1", "claude", "m1") },
      { path: "a.rs", line: 5, origin: ai("s_2", "cursor", "") },
      { path: "a.rs", line: 9, origin: ai("s_2", "cursor", "") },
      { path: "b.rs", line: 1, origin: { kind: "human" } },
    ]);
  });

  it("large_commit_stays_responsive (review note T24-R7, 09 section 10.8 TS8): 200k lines, 5k ranges", async () => {
    // Load-independent: no wall-clock threshold. (1) the loop yields to the event loop about every 5 000 lines,
    // counted as setImmediate ticks that ran while the function was working; (2) the cost is linear: doubling
    // lines and ranges must not quadruple the best-of-three time.
    const input = (scale: number) => ({
      lines: Array.from({ length: 100_000 * scale }, (_, i) => i + 1),
      ranges: Array.from({ length: 2_500 * scale }, (_, i) => ({
        file_path: "big.ts",
        session_key: i % 2 === 0 ? "s_1" : "s_2",
        start_line: i * 40 + 1,
        end_line: i * 40 + 20,
      })),
    });
    const best = async (scale: number): Promise<number> => {
      const { lines, ranges } = input(scale);
      let fastest = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        await originsFromRanges([{ path: "big.ts", lines }], ranges, sessions);
        fastest = Math.min(fastest, performance.now() - start);
      }
      return fastest;
    };

    const { lines, ranges } = input(2);
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      ticks += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const got = await originsFromRanges([{ path: "big.ts", lines }], ranges, sessions);
    running = false;
    expect(got).toHaveLength(200_000);
    expect(got.filter((l) => l.origin.kind === "ai")).toHaveLength(100_000);
    expect(ticks).toBeGreaterThanOrEqual(30); // 200 000 lines / 5 000 per turn = 40 yields

    const small = await best(1);
    const large = await best(2);
    expect(large / small).toBeLessThan(3.5); // linear is about 2, quadratic about 4
  });
});
