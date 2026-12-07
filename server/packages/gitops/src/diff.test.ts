import { defaultIgnorePatterns, type IgnoreMatcher } from "@gitai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCombinedDiff, parseUnifiedDiff } from "./diff.js";
import { GitError } from "./errors.js";
import { DEFAULT_REFSPECS } from "./index.js";
import { mirrorOf } from "./test-support/mirrors.js";
import { FixtureRepo, cleanupFixtures, lines } from "./test-support/repo.js";

// Each test runs real git subprocesses; give them headroom when the whole workspace runs in parallel.
vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupFixtures);

// A fake matcher: the parser takes any IgnoreMatcher, so these tests need no native addon.
const fake: IgnoreMatcher = { isIgnored: (path) => path === "Cargo.lock" };
const none: IgnoreMatcher = { isIgnored: () => false };

const hdr = (path: string, extra = ""): string =>
  `diff --git a/${path} b/${path}\n${extra}index 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;

describe("parseUnifiedDiff (ATT-015)", () => {
  it("parses added line numbers from hunk headers", () => {
    const text = `${hdr("a.txt")}@@ -2,0 +3,2 @@\n+x\n+y\n@@ -5 +7 @@\n-old\n+new\n@@ -9,2 +10,0 @@\n-gone\n-gone2\n`;
    expect(parseUnifiedDiff(text, none)).toEqual([{ path: "a.txt", lines: [3, 4, 7] }]);
  });

  it("results are sorted by path and files without added lines are omitted", () => {
    const text = `${hdr("z.txt")}@@ -0,0 +1 @@\n+z\n${hdr("b.txt")}@@ -0,0 +1 @@\n+b\n${hdr("only-del.txt")}@@ -1 +0,0 @@\n-x\n`;
    expect(parseUnifiedDiff(text, none).map((f) => f.path)).toEqual(["b.txt", "z.txt"]);
  });

  it("a content line starting with +++ is body, not a header", () => {
    const text = `${hdr("a.txt")}@@ -0,0 +1,3 @@\n+++ b/evil.txt\n++\n+ok\n`;
    expect(parseUnifiedDiff(text, none)).toEqual([{ path: "a.txt", lines: [1, 2, 3] }]);
  });

  it("unquotes C-quoted paths (octal bytes, escapes) and decodes UTF-8", () => {
    const text = `diff --git "a/d\\303\\274\\t\\"q\\"\\\\.txt" "b/d\\303\\274\\t\\"q\\"\\\\.txt"\nindex 1..2 100644\n--- "a/d\\303\\274\\t\\"q\\"\\\\.txt"\n+++ "b/d\\303\\274\\t\\"q\\"\\\\.txt"\n@@ -0,0 +1 @@\n+x\n`;
    expect(parseUnifiedDiff(text, none)).toEqual([{ path: 'dü\t"q"\\.txt', lines: [1] }]);
  });

  it("strips the trailing tab git adds after paths with spaces", () => {
    const text = `diff --git a/dir with space/x.txt b/dir with space/x.txt\nindex 1..2 100644\n--- a/dir with space/x.txt\t\n+++ b/dir with space/x.txt\t\n@@ -0,0 +1 @@\n+x\n`;
    expect(parseUnifiedDiff(text, none)).toEqual([{ path: "dir with space/x.txt", lines: [1] }]);
  });

  it("skips deleted files, binary files, symlinks and gitlinks", () => {
    const text = [
      "diff --git a/del.txt b/del.txt\ndeleted file mode 100644\nindex 1..0000000\n--- a/del.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
      "diff --git a/img.png b/img.png\nnew file mode 100644\nindex 0000000..1\nBinary files /dev/null and b/img.png differ\n",
      "diff --git a/link b/link\nnew file mode 120000\nindex 0000000..1\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n",
      "diff --git a/sub b/sub\nindex 1..2 160000\n--- a/sub\n+++ b/sub\n@@ -1 +1 @@\n-Subproject commit aaa\n+Subproject commit bbb\n",
      "diff --git a/mode b/mode\nold mode 100644\nnew mode 120000\n--- a/mode\n+++ b/mode\n@@ -1 +1 @@\n-x\n+y\n",
      hdr("real.txt") + "@@ -0,0 +1 @@\n+kept\n",
    ].join("");
    expect(parseUnifiedDiff(text, none)).toEqual([{ path: "real.txt", lines: [1] }]);
  });

  it("drops files the matcher ignores", () => {
    const text = `${hdr("Cargo.lock")}@@ -0,0 +1 @@\n+x\n${hdr("src/x.rs")}@@ -0,0 +1 @@\n+y\n`;
    expect(parseUnifiedDiff(text, fake)).toEqual([{ path: "src/x.rs", lines: [1] }]);
  });

  it("handles no-trailing-newline markers and CRLF content", () => {
    const text = `${hdr("a.txt")}@@ -1 +1,2 @@\n-old\n\\ No newline at end of file\n+new\r\n+last\n\\ No newline at end of file\n`;
    expect(parseUnifiedDiff(text, none)).toEqual([{ path: "a.txt", lines: [1, 2] }]);
  });

  it("rejects a hunk whose line counts do not match its header", () => {
    const short = `${hdr("a.txt")}@@ -0,0 +1,3 @@\n+x\n${hdr("b.txt")}@@ -0,0 +1 @@\n+b\n`;
    expect(() => parseUnifiedDiff(short, none)).toThrow(GitError);
    const extra = `${hdr("a.txt")}@@ -0,0 +1 @@\n+x\n+y\n`;
    expect(() => parseUnifiedDiff(extra, none)).toThrow(/parse error/);
    try {
      parseUnifiedDiff(extra, none);
    } catch (e) {
      expect(e).toMatchObject({ code: "parse" });
    }
  });
});

describe("parseCombinedDiff (ATT-015)", () => {
  const cc = (body: string): string =>
    `diff --cc f.txt\nindex aaa,bbb..ccc\n--- a/f.txt\n+++ b/f.txt\n${body}`;

  it("keeps only lines that are new versus every parent", () => {
    const text = cc("@@@ -3,1 -3,1 +3,3 @@@\n  keep\n+ onlyother\n++resolved\n- gone\n -gone2\n");
    expect(parseCombinedDiff(text, none)).toEqual([{ path: "f.txt", lines: [5] }]);
  });

  it("handles three parents (all three prefix characters must be +)", () => {
    const text = cc("@@@@ -1 -1 -1 +1,2 @@@@\n+++x\n++ y\n");
    expect(parseCombinedDiff(text, none)).toEqual([{ path: "f.txt", lines: [1] }]);
  });

  it("applies the ignore matcher and skips deleted files", () => {
    const ignored =
      "diff --cc Cargo.lock\nindex a,b..c\n--- a/Cargo.lock\n+++ b/Cargo.lock\n@@@ -1 -1 +1 @@@\n++x\n";
    const deleted =
      "diff --cc gone.txt\nindex a,b..c\n--- a/gone.txt\n+++ /dev/null\n@@@ -1 -1 +0,0 @@@\n--x\n";
    expect(parseCombinedDiff(ignored + deleted, fake)).toEqual([]);
  });

  it("rejects a result line count that does not match the hunk header", () => {
    expect(() => parseCombinedDiff(cc("@@@ -1 -1 +1,2 @@@\n++x\n"), none)).toThrow(GitError);
  });
});

describe("addedLines against real git (ATT-015)", () => {
  const ignore = defaultIgnorePatterns();

  it("added_lines_basic", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": lines(5) }, "A");
    const b = repo.commit({ "a.txt": "line1\nline2\nnew1\nnew2\nline3\nline4\nchanged5\n" }, "B");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(b, ignore)).toEqual([{ path: "a.txt", lines: [3, 4, 7] }]);
  });

  it("added_lines_root_commit", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "a.txt": lines(3) }, "A");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(a, ignore)).toEqual([{ path: "a.txt", lines: [1, 2, 3] }]);
  });

  it("added_lines_rename_no_change", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": lines(10) }, "A");
    repo.mv("a.txt", "b.txt");
    const b = repo.commitStaged("rename");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(b, ignore)).toEqual([]);
  });

  it("added_lines_rename_with_edit", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": lines(10) }, "A");
    repo.mv("a.txt", "b.txt");
    repo.write({ "b.txt": lines(10).replace("line2\n", "edited\n") });
    const b = repo.commitStaged("rename and edit");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(b, ignore)).toEqual([{ path: "b.txt", lines: [2] }]);
  });

  it("added_lines_ignores_lockfiles", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "Cargo.lock": "# lock\n", "src/x.rs": "fn x() {}\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(a, ignore)).toEqual([{ path: "src/x.rs", lines: [1] }]);
    expect(await mirror.addedLines(a, [])).toEqual([
      { path: "Cargo.lock", lines: [1] },
      { path: "src/x.rs", lines: [1] },
    ]);
  });

  it("added_lines_binary_skipped", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]) }, "A");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(a, ignore)).toEqual([]);
  });

  it("added_lines_space_and_unicode_path", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit(
      { "dir with space/ü.txt": "x\n", 'q"uote.txt': "y\n", "tab\there.txt": "z\n" },
      "A",
    );
    const { mirror } = await mirrorOf(repo);
    expect((await mirror.addedLines(a, ignore)).map((f) => f.path)).toEqual([
      "dir with space/ü.txt",
      'q"uote.txt',
      "tab\there.txt",
    ]);
  });

  it("added_lines_crlf_no_trailing_newline_and_deleted_files", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "gone.txt": "x\n", "c.txt": "a\r\nb\r\n" }, "A");
    const b = repo.commit({ "gone.txt": null, "c.txt": "a\r\nb\r\nc\r\nd", "n.txt": "no newline" }, "B");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(b, ignore)).toEqual([
      { path: "c.txt", lines: [3, 4] },
      { path: "n.txt", lines: [1] },
    ]);
  });

  it("added_lines_symlink_and_gitlink_add_nothing", async () => {
    const repo = FixtureRepo.init();
    repo.symlink("target.txt", "link");
    repo.write({ "real.txt": "x\n" });
    repo.git(["update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},sub`]);
    const a = repo.commitStaged("A");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(a, ignore)).toEqual([{ path: "real.txt", lines: [1] }]);
  });

  it("added_lines_for_merge_commit_is_against_first_parent", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "a\n" }, "A");
    repo.branch("side");
    repo.checkout("main");
    repo.commit({ "b.txt": "b\n" }, "B");
    repo.checkout("side");
    repo.commit({ "c.txt": "c\n" }, "C");
    repo.checkout("main");
    const m = repo.merge("side");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.addedLines(m, ignore)).toEqual([{ path: "c.txt", lines: [1] }]);
  });
});

describe("combinedAddedLines against real git (ATT-015)", () => {
  it("combined_clean_merge_empty", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": lines(5), "b.txt": "b\n" }, "A");
    repo.branch("side");
    repo.checkout("main");
    repo.commit({ "b.txt": "b\nmain\n" }, "B");
    repo.checkout("side");
    repo.commit({ "a.txt": lines(5).replace("line5", "side5") }, "C");
    repo.checkout("main");
    const m = repo.merge("side");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.combinedAddedLines(m, [])).toEqual([]);
  });

  it("combined_conflict_resolution", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "f.txt": "1\n2\n3\n4\n5\n", "g.txt": "g\n" }, "A");
    repo.branch("side");
    repo.checkout("main");
    repo.commit({ "f.txt": "1\n2\nmain\n4\n5\n" }, "B");
    repo.checkout("side");
    repo.commit({ "f.txt": "1\n2\nside\n4\n5\n", "g.txt": "g\nextra\n" }, "C");
    repo.checkout("main");
    const m = repo.mergeResolving("side", { "f.txt": "1\n2\nresolved\n4\n5\n" });
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.combinedAddedLines(m, [])).toEqual([{ path: "f.txt", lines: [3] }]);
  });

  it("combined_resolution_in_ignored_file_is_dropped", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "Cargo.lock": "1\n2\n3\n" }, "A");
    repo.branch("side");
    repo.checkout("main");
    repo.commit({ "Cargo.lock": "1\nmain\n3\n" }, "B");
    repo.checkout("side");
    repo.commit({ "Cargo.lock": "1\nside\n3\n" }, "C");
    repo.checkout("main");
    const m = repo.mergeResolving("side", { "Cargo.lock": "1\nresolved\n3\n" });
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.combinedAddedLines(m, defaultIgnorePatterns())).toEqual([]);
    expect(await mirror.combinedAddedLines(m, [])).toEqual([{ path: "Cargo.lock", lines: [2] }]);
  });

  it("combined_rejects_non_merge", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "a.txt": "a\n" }, "A");
    const b = repo.commit({ "a.txt": "a\nb\n" }, "B");
    const { mirror } = await mirrorOf(repo);
    for (const sha of [a, b]) {
      await expect(mirror.combinedAddedLines(sha, [])).rejects.toMatchObject({
        code: "parse",
        message: "parse error: not a merge commit",
      });
    }
  });
});

describe("netAddedLines against real git (FUN-002)", () => {
  it("net_added_lines_pr", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": lines(5) }, "A");
    repo.branch("pr");
    repo.checkout("main");
    repo.commit({ "other.txt": "main work\n", "a.txt": `top\n${lines(5)}` }, "main moved");
    const base = repo.commit({ "other.txt": "main work\nmore\n" }, "main moved again");
    repo.checkout("pr");
    repo.commit({ "a.txt": lines(5).replace("line3\n", "line3\npr1\npr2\n") }, "pr 1");
    const head = repo.commit({ "new.txt": "n1\nn2\n" }, "pr 2");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.netAddedLines(base, head, [])).toEqual([
      { path: "a.txt", lines: [4, 5] },
      { path: "new.txt", lines: [1, 2] },
    ]);
  });

  it("net_added_lines_surfaces_unrelated_histories_as_an_error", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "a.txt": "a\n" }, "A");
    repo.git(["switch", "-q", "--orphan", "other"]);
    const b = repo.commit({ "b.txt": "b\n" }, "B");
    const { mirror } = await mirrorOf(repo);
    await mirror.fetch(repo.url, [...DEFAULT_REFSPECS]);
    await expect(mirror.netAddedLines(a, b, [])).rejects.toBeInstanceOf(GitError);
  });
});
