import { afterEach, describe, expect, it, vi } from "vitest";
import { blameRanges, parseBlame } from "./blame.js";
import { GitError } from "./errors.js";
import { mirrorOf } from "./test-support/mirrors.js";
import { FixtureRepo, cleanupFixtures, lines } from "./test-support/repo.js";

// Each test runs real git subprocesses; give them headroom when the whole workspace runs in parallel.
vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupFixtures);

describe("blame helpers", () => {
  it("blameRanges sorts, de-duplicates and groups contiguous lines", () => {
    expect(blameRanges([5, 3, 4, 3, 9, 1])).toEqual([
      [1, 1],
      [3, 5],
      [9, 9],
    ]);
    expect(blameRanges([])).toEqual([]);
  });

  it("parseBlame reads --line-porcelain blocks, including a non-ASCII filename and tab content", () => {
    const sha = "a".repeat(40);
    const text =
      `${sha} 4 7 2\nauthor X\nsummary s\nboundary\nfilename dü/o.txt\n\tfirst\n` +
      `${sha} 5 8\nauthor X\nfilename dü/o.txt\n\t\tindented \t content\n`;
    expect(parseBlame(text)).toEqual([
      { final_line: 7, orig_commit: sha, orig_line: 4, orig_path: "dü/o.txt" },
      { final_line: 8, orig_commit: sha, orig_line: 5, orig_path: "dü/o.txt" },
    ]);
  });

  it("parseBlame rejects output that is not porcelain", () => {
    expect(() => parseBlame("not a header\n\tx\n")).toThrow(GitError);
  });
});

describe("blame against real git (ATT-025, FUN-002)", () => {
  it("blame_basic", async () => {
    const repo = FixtureRepo.init();
    const c1 = repo.commit({ "f.txt": "one\n" }, "1");
    const c2 = repo.commit({ "f.txt": "one\ntwo\n" }, "2");
    const c3 = repo.commit({ "f.txt": "one\ntwo\nthree\n" }, "3");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.blame(c3, "f.txt", [1, 2, 3])).toEqual([
      { final_line: 1, orig_commit: c1, orig_line: 1, orig_path: "f.txt" },
      { final_line: 2, orig_commit: c2, orig_line: 2, orig_path: "f.txt" },
      { final_line: 3, orig_commit: c3, orig_line: 3, orig_path: "f.txt" },
    ]);
  });

  it("blame_reports_origin_numbering_not_final_numbering", async () => {
    const repo = FixtureRepo.init();
    const c1 = repo.commit({ "f.txt": "keep\n" }, "1");
    repo.commit({ "f.txt": "top\nkeep\n" }, "2");
    const { mirror } = await mirrorOf(repo);
    const [line] = await mirror.blame(repo.head(), "f.txt", [2]);
    expect(line).toEqual({ final_line: 2, orig_commit: c1, orig_line: 1, orig_path: "f.txt" });
  });

  it("blame_detects_move", async () => {
    const repo = FixtureRepo.init();
    const fn = [
      "fn compute_total_amount(items: &[Item]) -> u64 {",
      "    items.iter().map(|i| i.amount).sum()",
      "}",
      "",
    ].join("\n");
    const x = repo.commit({ "a.rs": `// header\n${fn}// footer\n` }, "X adds f()");
    repo.commit({ "a.rs": "// header\n// footer\n", "b.rs": fn }, "Y moves f()");
    const { mirror } = await mirrorOf(repo);
    const result = await mirror.blame(repo.head(), "b.rs", [1, 2, 3]);
    expect(result).toEqual([
      { final_line: 1, orig_commit: x, orig_line: 2, orig_path: "a.rs" },
      { final_line: 2, orig_commit: x, orig_line: 3, orig_path: "a.rs" },
      { final_line: 3, orig_commit: x, orig_line: 4, orig_path: "a.rs" },
    ]);
  });

  it("blame_chunks_many_ranges", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "big.txt": lines(600) }, "big");
    const { mirror } = await mirrorOf(repo);
    const wanted = Array.from({ length: 250 }, (_, i) => (i + 1) * 2);
    const result = await mirror.blame(sha, "big.txt", wanted);
    expect(result).toHaveLength(250);
    expect(result.map((l) => l.final_line)).toEqual(wanted);
    expect(result.every((l) => l.orig_commit === sha)).toBe(true);
  });

  it("blame_accepts_unsorted_duplicate_lines_and_empty_input", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "f.txt": lines(5) }, "1");
    const { mirror } = await mirrorOf(repo);
    const result = await mirror.blame(sha, "f.txt", [4, 2, 2, 3, 4]);
    expect(result.map((l) => l.final_line)).toEqual([2, 3, 4]);
    expect(await mirror.blame(sha, "f.txt", [])).toEqual([]);
  });

  it("blame_past_end_of_file_is_a_git_error", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "f.txt": lines(3) }, "1");
    const { mirror } = await mirrorOf(repo);
    await expect(mirror.blame(sha, "f.txt", [10])).rejects.toMatchObject({ code: "command" });
  });

  it("blame_path_with_space_unicode_and_leading_dash", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "d d/ü.txt": "x\n", "-weird.txt": "y\n" }, "1");
    const { mirror } = await mirrorOf(repo);
    expect((await mirror.blame(sha, "d d/ü.txt", [1]))[0]?.orig_path).toBe("d d/ü.txt");
    expect((await mirror.blame(sha, "-weird.txt", [1]))[0]?.orig_path).toBe("-weird.txt");
  });
});
