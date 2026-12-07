// T33 unit tests: the gate on source notes (REC-003, REC-005, REC-006).
import { describe, expect, it } from "vitest";
import { classifySources, type SourceRow } from "./pending.js";

const row = (commit_sha: string, has_note: boolean, tracking: string | null): SourceRow => ({
  commit_sha,
  has_note,
  tracking,
});

describe("classifySources", () => {
  it("pending_gate: notes, pending, untracked and bot commits (REC-003, REC-006)", () => {
    expect(classifySources([row("a", true, "tracked"), row("b", true, "pending")], false)).toEqual({
      kind: "ready",
    });
    expect(classifySources([row("a", true, "tracked"), row("b", false, "pending")], false)).toEqual({
      kind: "any_pending",
      first_pending_sha: "b",
    });
    expect(classifySources([row("a", false, "untracked"), row("b", false, "untracked")], false)).toEqual({
      kind: "all_untracked",
    });
    // a bot commit without a note counts as tracked
    expect(classifySources([row("a", false, "bot")], false)).toEqual({ kind: "ready" });
    expect(classifySources([row("a", false, "bot"), row("b", false, "untracked")], false)).toEqual({
      kind: "ready",
    });
  });

  it("no repo_commits row is pending; the first pending commit is reported; mixes are ready", () => {
    expect(classifySources([row("a", false, null), row("b", false, "pending")], false)).toEqual({
      kind: "any_pending",
      first_pending_sha: "a",
    });
    expect(classifySources([row("a", true, "tracked"), row("b", false, "untracked")], false)).toEqual({
      kind: "ready",
    });
    expect(classifySources([], false)).toEqual({ kind: "ready" });
  });

  it("past the deadline pending counts as untracked (REC-005)", () => {
    expect(classifySources([row("a", true, "tracked"), row("b", false, "pending")], true)).toEqual({
      kind: "ready",
    });
    expect(classifySources([row("a", false, "pending"), row("b", false, null)], true)).toEqual({
      kind: "all_untracked",
    });
    expect(classifySources([row("a", false, "pending"), row("b", false, "bot")], true)).toEqual({
      kind: "ready",
    });
  });
});
