// T33 unit tests: the CLI's result line (REC-007).
import { describe, expect, it } from "vitest";
import { parseCiResult, type CiResult } from "./outcome.js";

const TABLE: [string, CiResult][] = [
  ["authorship rewritten successfully", { kind: "authorship_rewritten" }],
  ["authorship already exists", { kind: "already_exists" }],
  ["skipped simple merge (authorship preserved)", { kind: "skipped_simple_merge" }],
  ["fork notes preserved", { kind: "fork_notes_preserved" }],
  ["skipped fast-forward merge", { kind: "skipped_fast_forward" }],
  ["authorship rewritten successfully for 3 rebased commits", { kind: "sync_authorship_rewritten", n: 3 }],
  ["skipped non-rebase PR sync", { kind: "skipped_non_rebase_sync" }],
  ["skipped PR sync with existing authorship", { kind: "skipped_existing_sync_notes" }],
  ["no AI authorship to track (pre-git-ai commits or human-only code)", { kind: "no_authorship_available" }],
];

describe("parseCiResult", () => {
  it("parse_ci_result_all_variants: every result line with both prefixes, garbage is null (REC-007)", () => {
    for (const prefix of ["Local CI (merge): ", "Local CI (sync): "]) {
      for (const [text, expected] of TABLE) {
        expect(parseCiResult(`${prefix}${text}\n`)).toEqual(expected);
      }
    }
    expect(parseCiResult("Local CI (sync): authorship rewritten successfully for 3 rebased commits")).toEqual(
      {
        kind: "sync_authorship_rewritten",
        n: 3,
      },
    );
    expect(parseCiResult("garbage")).toBeNull();
    expect(parseCiResult("")).toBeNull();
    expect(parseCiResult("Local CI (merge): something new")).toBeNull();
    expect(parseCiResult("authorship rewritten successfully")).toBeNull();
  });

  it("reads the result line after the CLI's progress lines", () => {
    const stdout = [
      "Working repository is in /tmp/x/repo",
      "Fetching authorship history",
      "Fetched authorship history",
      "Detected squash merge: 2 original commit(s) → 1 merge commit",
      "Skipping authorship push (--skip-push). Done.",
      "Local CI (merge): authorship rewritten successfully",
      "",
    ].join("\n");
    expect(parseCiResult(stdout)).toEqual({ kind: "authorship_rewritten" });
  });
});
