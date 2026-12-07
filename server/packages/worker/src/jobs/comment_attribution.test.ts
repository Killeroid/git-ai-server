// T28 unit tests: revision and line selection, `unknown` cases and the untracked re-check, over a real temp git repo
// (argument arrays only) and a fake classifier. Implements ATT-025, ATT-026.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@gitai/core";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClassifiedLine, LineOrigin } from "../attribution.js";
import { attributeComment, type CommentLine, type PrBase } from "./comment_attribution.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const HOUR = 3_600_000;
const MAIN: PrBase = { base_ref: "main", base_sha: null, merged: false };

let root: string;
let mirror: Mirror;
let merged: Mirror;
let c0: string;
let c1: string;
let base: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "t28-unit-"));
  const work = join(root, "work");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T28",
    GIT_AUTHOR_EMAIL: "t28@acme.test",
    GIT_COMMITTER_NAME: "T28",
    GIT_COMMITTER_EMAIL: "t28@acme.test",
  };
  const git = (args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", work], { env });
  writeFileSync(join(work, "a.txt"), "1\n2\n3\n4\n5\n");
  writeFileSync(join(work, "r_old.txt"), "o1\no2\no3\n");
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", "c0"]);
  c0 = git(["rev-parse", "HEAD"]);
  git(["checkout", "--quiet", "-b", "feature"]);
  writeFileSync(join(work, "a.txt"), "1\n2\n3\n4\n5\nsix\nseven\n");
  git(["mv", "r_old.txt", "r_new.txt"]);
  git(["commit", "--quiet", "-am", "c1"]);
  c1 = git(["rev-parse", "HEAD"]);
  base = c0;
  mirror = await Mirror.openOrClone(join(root, "mirrors"), newId(), `file://${work}`);
  // `mirror` holds refs/heads/main (= c0) and refs/heads/feature (= c1)
  git(["checkout", "--quiet", "main"]);
  git(["merge", "--quiet", "--ff-only", "feature"]);
  // `merged` is the same repository after the pull request was merged: refs/heads/main = c1
  merged = await Mirror.openOrClone(join(root, "mirrors"), newId(), `file://${work}`);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Call {
  rev: string;
  files: { path: string; lines: number[] }[];
}

function fake(origin: LineOrigin): {
  calls: Call[];
  classify: (m: Mirror, rev: string, files: Call["files"]) => Promise<ClassifiedLine[]>;
} {
  const calls: Call[] = [];
  return {
    calls,
    classify: (_m, rev, files) => {
      calls.push({ rev, files });
      return Promise.resolve(files.flatMap((f) => f.lines.map((line) => ({ path: f.path, line, origin }))));
    },
  };
}

function row(over: Partial<CommentLine>): CommentLine {
  return {
    path: "a.txt",
    commit_id: c1,
    line: 5,
    original_line: null,
    original_commit_id: null,
    side: "RIGHT",
    github_created_at: new Date(NOW.getTime() - 100 * HOUR),
    ...over,
  };
}

const ai: LineOrigin = { kind: "ai", session_key: "s_abc", agent: "claude", model: "m" };

describe("comment_attribution", () => {
  it("right_side_uses_commit_id", async () => {
    const f = fake(ai);
    const r = await attributeComment({ attempt: 0, now: NOW }, row({}), MAIN, () => Promise.resolve(mirror), {
      classify: f.classify,
    });
    expect(f.calls).toEqual([{ rev: c1, files: [{ path: "a.txt", lines: [5] }] }]);
    expect(r.target).toEqual({ origin_commit: c0, kind: "ai", session_key: "s_abc" });
    expect(r.outcome).toEqual({ kind: "done" });
  });

  it("left_side_uses_merge_base", async () => {
    const f = fake({ kind: "human" });
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: 3 }),
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(f.calls).toEqual([{ rev: base, files: [{ path: "a.txt", lines: [3] }] }]);
    expect(r.target).toEqual({ origin_commit: c0, kind: "human", session_key: null });
  });

  // ATT-025
  it("outdated_uses_original_commit", async () => {
    const f = fake(ai);
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ line: null, original_line: 4, original_commit_id: c0 }),
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(f.calls).toEqual([{ rev: c0, files: [{ path: "a.txt", lines: [4] }] }]);
    expect(r.target.kind).toBe("ai");
  });

  it("file_level_is_unknown", async () => {
    const f = fake(ai);
    let fetched = false;
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ line: null, original_line: null }),
      MAIN,
      () => {
        fetched = true;
        return Promise.resolve(mirror);
      },
      { classify: f.classify },
    );
    expect(r.target).toEqual({ origin_commit: null, kind: "unknown", session_key: null });
    expect(f.calls).toEqual([]);
    expect(fetched).toBe(false);
    expect(r.outcome).toEqual({ kind: "done" });
  });

  it("missing_path_is_unknown", async () => {
    const f = fake(ai);
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ path: "nope.txt" }),
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(r.target).toEqual({ origin_commit: null, kind: "unknown", session_key: null });
    expect(f.calls).toEqual([]);
  });

  it("line_past_end_is_unknown", async () => {
    const f = fake(ai);
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ line: 99 }),
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(r.target.kind).toBe("unknown");
  });

  // ATT-026
  it("untracked_recent_retries", async () => {
    const f = fake({ kind: "untracked" });
    const recent = row({ github_created_at: new Date(NOW.getTime() - HOUR) });
    const first = await attributeComment(
      { attempt: 0, now: NOW },
      recent,
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(first.target.kind).toBe("untracked");
    expect(first.outcome).toEqual({
      kind: "retry",
      after_ms: 14_400_000,
      reason: "origin commit untracked; re-checking",
      planned: true,
    });
    const last = await attributeComment(
      { attempt: 9, now: NOW },
      recent,
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(last.target.kind).toBe("untracked");
    expect(last.outcome).toEqual({ kind: "done" });
  });

  it("untracked_old_keeps_final_value", async () => {
    const f = fake({ kind: "untracked" });
    const r = await attributeComment({ attempt: 0, now: NOW }, row({}), MAIN, () => Promise.resolve(mirror), {
      classify: f.classify,
    });
    expect(r.target.kind).toBe("untracked");
    expect(r.outcome).toEqual({ kind: "done" });
  });

  it("rerun_gives_same_target", async () => {
    const f = fake(ai);
    const run = () =>
      attributeComment({ attempt: 0, now: NOW }, row({}), MAIN, () => Promise.resolve(mirror), {
        classify: f.classify,
      });
    expect(await run()).toEqual(await run());
  });

  // ATT-025: GitHub numbers the left side in the file at the base of the PR, never in the head version
  it("left_after_merge_uses_base_sha_not_the_base_branch_tip", async () => {
    // refs/heads/main is c1 now: merge-base(main, c1) would be c1 itself, the head version
    const f = fake({ kind: "human" });
    const pr: PrBase = { base_ref: "main", base_sha: c0, merged: true };
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: 3 }),
      pr,
      () => Promise.resolve(merged),
      { classify: f.classify },
    );
    expect(f.calls).toEqual([{ rev: c0, files: [{ path: "a.txt", lines: [3] }] }]);
    expect(r.target.origin_commit).toBe(c0);
  });

  it("left_merged_without_base_sha_uses_first_parent", async () => {
    const f = fake({ kind: "human" });
    const pr: PrBase = { base_ref: "main", base_sha: null, merged: true };
    await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: 3 }),
      pr,
      () => Promise.resolve(merged),
      {
        classify: f.classify,
      },
    );
    expect(f.calls[0]?.rev).toBe(`${c1}^1`);
  });

  it("left_base_branch_already_holding_the_commit_uses_first_parent", async () => {
    const f = fake({ kind: "human" });
    await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: 3 }),
      MAIN,
      () => Promise.resolve(merged),
      {
        classify: f.classify,
      },
    );
    expect(f.calls[0]?.rev).toBe(`${c1}^1`);
  });

  it("left_outdated_blames_the_base_side_of_the_original_commit", async () => {
    const f = fake({ kind: "human" });
    const pr: PrBase = { base_ref: "main", base_sha: c0, merged: false };
    await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: null, original_line: 2, original_commit_id: c1 }),
      pr,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(f.calls).toEqual([{ rev: c0, files: [{ path: "a.txt", lines: [2] }] }]);
  });

  it("left_outdated_without_original_line_is_unknown", async () => {
    const f = fake(ai);
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: null, original_line: null }),
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(r.target.kind).toBe("unknown");
    expect(f.calls).toEqual([]);
  });

  it("outdated_without_original_commit_tries_commit_id", async () => {
    const f = fake(ai);
    await attributeComment(
      { attempt: 0, now: NOW },
      row({ line: null, original_line: 4, original_commit_id: null }),
      MAIN,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(f.calls).toEqual([{ rev: c1, files: [{ path: "a.txt", lines: [4] }] }]);
  });

  it("left_on_a_renamed_file_is_unknown_unless_the_path_exists_at_the_base", async () => {
    const pr: PrBase = { base_ref: "main", base_sha: c0, merged: false };
    const f = fake(ai);
    const newPath = await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: 2, path: "r_new.txt" }),
      pr,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(newPath.target.kind).toBe("unknown");
    expect(f.calls).toEqual([]);
    const oldPath = await attributeComment(
      { attempt: 0, now: NOW },
      row({ side: "LEFT", line: 2, path: "r_old.txt" }),
      pr,
      () => Promise.resolve(mirror),
      { classify: f.classify },
    );
    expect(oldPath.target.origin_commit).toBe(c0);
    expect(f.calls).toEqual([{ rev: c0, files: [{ path: "r_old.txt", lines: [2] }] }]);
  });

  it("commit_id_that_is_not_a_sha_is_unknown_without_touching_git", async () => {
    const f = fake(ai);
    let fetched = false;
    const r = await attributeComment(
      { attempt: 0, now: NOW },
      row({ commit_id: "--output=x" }),
      MAIN,
      () => {
        fetched = true;
        return Promise.resolve(mirror);
      },
      { classify: f.classify },
    );
    expect(r.target.kind).toBe("unknown");
    expect(fetched).toBe(false);
  });

  it("empty_session_key_is_stored_as_null", async () => {
    const f = fake({ kind: "ai", session_key: "", agent: "bot", model: "" });
    const r = await attributeComment({ attempt: 0, now: NOW }, row({}), MAIN, () => Promise.resolve(mirror), {
      classify: f.classify,
    });
    expect(r.target).toEqual({ origin_commit: c0, kind: "ai", session_key: null });
  });

  // ATT-026 boundaries: 48 h window and attempt 9
  it("untracked_boundaries", async () => {
    const f = fake({ kind: "untracked" });
    const at = (hours: number, attempt: number) =>
      attributeComment(
        { attempt, now: NOW },
        row({ github_created_at: new Date(NOW.getTime() - hours * HOUR) }),
        MAIN,
        () => Promise.resolve(mirror),
        { classify: f.classify },
      );
    const planned = {
      kind: "retry",
      after_ms: 14_400_000,
      reason: "origin commit untracked; re-checking",
      planned: true,
    };
    expect((await at(47, 0)).outcome).toEqual(planned);
    expect((await at(47, 8)).outcome).toEqual(planned);
    expect((await at(47, 9)).outcome).toEqual({ kind: "done" });
    expect((await at(49, 0)).outcome).toEqual({ kind: "done" });
  });
});
