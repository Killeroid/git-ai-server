import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_REFSPECS, GitError, Mirror, gitIn } from "./index.js";
import { mirrorOf } from "./test-support/mirrors.js";
import { FixtureRepo, cleanupFixtures, tempDir } from "./test-support/repo.js";

// Each test runs real git subprocesses; give them headroom when the whole workspace runs in parallel.
vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupFixtures);

async function rejection(p: Promise<unknown>): Promise<GitError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GitError) return e;
    throw e;
  }
  return expect.unreachable("expected the promise to reject");
}

/** main: A, B; side (from A): C, D; main: merge M of side (parents B, D). */
function mergeHistory(): { repo: FixtureRepo; a: string; b: string; c: string; d: string; m: string } {
  const repo = FixtureRepo.init();
  const a = repo.commit({ "a.txt": "a\n" }, "A");
  repo.branch("side");
  repo.checkout("main");
  const b = repo.commit({ "b.txt": "b\n" }, "B");
  repo.checkout("side");
  const c = repo.commit({ "c.txt": "c\n" }, "C");
  const d = repo.commit({ "d.txt": "d\n" }, "D");
  repo.checkout("main");
  const m = repo.merge("side");
  return { repo, a, b, c, d, m };
}

describe("mirror lifecycle", () => {
  // REC-008
  it("open_or_clone_and_fetch", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "a.txt": "x\n" }, "A");
    repo.setRef("refs/pull/1/head", sha);
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.resolve("refs/heads/main")).toBe(sha);
    expect(await mirror.resolve("refs/pull/1/head")).toBe(sha);
    const config = readFileSync(join(mirror.path, "config"), "utf8");
    expect(config).not.toContain("file://");
    expect(config).not.toContain("url");
    expect(config).toContain("auto = 256");
  });

  it("open_missing_returns_none", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x\n" }, "A");
    const root = tempDir("gitops-mirrors-");
    const id = randomUUID();
    expect(Mirror.open(root, id)).toBeNull();
    const mirror = await Mirror.openOrClone(root, id, repo.url);
    expect(Mirror.open(root, id)?.path).toBe(mirror.path);
    expect(mirror.path).toBe(join(root, `${id}.git`));
  });

  it("open_or_clone_failed_first_fetch_leaves_no_directory", async () => {
    const root = tempDir("gitops-mirrors-");
    const id = randomUUID();
    await rejection(Mirror.openOrClone(root, id, "file:///nonexistent/gitops/remote.git"));
    expect(Mirror.open(root, id)).toBeNull();
    expect(readdirSync(root)).toEqual([]);
  });

  it("open_or_clone_rejects_path_like_repo_id", async () => {
    const root = tempDir("gitops-mirrors-");
    const err = await rejection(Mirror.openOrClone(root, "../escape", "file:///x"));
    expect(err.code).toBe("parse");
  });

  it("fetch_redacts_token_in_errors", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    const err = await rejection(
      mirror.fetch("https://x-access-token:SECRET@127.0.0.1:1/x.git", [...DEFAULT_REFSPECS]),
    );
    expect(err.code).toBe("command");
    expect(err.message).toContain("x-access-token:***@");
    expect(err.message).not.toContain("SECRET");
    expect(err.stderr).not.toContain("SECRET");
    expect(err.args.join(" ")).not.toContain("SECRET");
  });

  it("fetch_is_idempotent", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    const refs = (): Promise<string> => mirror.git(["for-each-ref"]);
    await mirror.fetch(repo.url, [...DEFAULT_REFSPECS]);
    const first = await refs();
    await mirror.fetch(repo.url, [...DEFAULT_REFSPECS]);
    expect(await refs()).toBe(first);
  });

  it("fetch_prunes_deleted_branches_and_never_stores_the_url", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x\n" }, "A");
    repo.branch("gone");
    repo.checkout("main");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.resolve("refs/heads/gone")).not.toBeNull();
    repo.git(["branch", "-q", "-D", "gone"]);
    await mirror.fetch(repo.url, [...DEFAULT_REFSPECS]);
    expect(await mirror.resolve("refs/heads/gone")).toBeNull();
    expect(readFileSync(join(mirror.path, "config"), "utf8")).not.toContain("file://");
    expect(existsSync(join(mirror.path, "FETCH_HEAD"))).toBe(false);
  });

  it("concurrent_fetch_serialized", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    repo.commit({ "b.txt": "y\n" }, "B");
    await Promise.all([
      mirror.fetch(repo.url, [...DEFAULT_REFSPECS]),
      mirror.fetch(repo.url, [...DEFAULT_REFSPECS]),
      mirror.fetch(repo.url, [...DEFAULT_REFSPECS]),
    ]);
    expect(await mirror.resolve("refs/heads/main")).toBe(repo.head());
  });

  it("concurrent_open_or_clone_creates_one_complete_mirror", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "a.txt": "x\n" }, "A");
    const root = tempDir("gitops-mirrors-");
    const id = randomUUID();
    const [m1, m2] = await Promise.all([
      Mirror.openOrClone(root, id, repo.url),
      Mirror.openOrClone(root, id, repo.url),
    ]);
    expect(m1.path).toBe(m2.path);
    expect(await m2.resolve("refs/heads/main")).toBe(sha);
    expect(readdirSync(root)).toEqual([`${id}.git`]);
  });
});

describe("revision walking", () => {
  // ATT-001
  it("rev_list_new_full_ancestry", async () => {
    const { repo, b, c, d, m } = mergeHistory();
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.revListNew(m, [b])).toEqual([c, d, m]);
  });

  it("rev_list_new_skips_unknown_tips_and_accepts_no_tips", async () => {
    const { repo, a, b, m } = mergeHistory();
    const { mirror } = await mirrorOf(repo);
    const unknown = "1".repeat(40);
    expect(await mirror.revListNew(b, [unknown])).toEqual([a, b]);
    expect(await mirror.revListNew(m, [])).toHaveLength(5);
  });

  // ATT-023
  it("rev_list_new_dropped_by_force_push", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "a\n" }, "A");
    const b = repo.commit({ "b.txt": "b\n" }, "B");
    const c = repo.commit({ "c.txt": "c\n" }, "C");
    const { mirror } = await mirrorOf(repo);
    repo.git(["reset", "-q", "--hard", b]);
    await mirror.fetch(repo.url, [...DEFAULT_REFSPECS]);
    expect(await mirror.resolve("refs/heads/main")).toBe(b);
    expect(await mirror.hasCommit(c)).toBe(true);
    expect(await mirror.revListNew(c, [b])).toEqual([c]);
    expect(await mirror.isAncestor(c, b)).toBe(false);
  });

  // ATT-001
  it("rev_list_before_date", async () => {
    const repo = FixtureRepo.init();
    const jan = repo.commit({ "a.txt": "1\n" }, "jan", { author_date: "2026-01-01T12:00:00Z" });
    const feb = repo.commit({ "a.txt": "2\n" }, "feb", { author_date: "2026-02-01T12:00:00Z" });
    const mar = repo.commit({ "a.txt": "3\n" }, "mar", { author_date: "2026-03-01T12:00:00Z" });
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.revListBefore(mar, new Date("2026-02-15T00:00:00Z"))).toBe(feb);
    expect(await mirror.revListBefore("refs/heads/main", new Date("2026-01-15T00:00:00Z"))).toBe(jan);
    expect(await mirror.revListBefore(mar, new Date("2025-12-01T00:00:00Z"))).toBeNull();
  });

  it("first_parent_chain_skips_side", async () => {
    const { repo, b, m } = mergeHistory();
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.firstParentChain(b, m)).toEqual([m]);
  });

  it("is_ancestor_and_merge_base", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "a.txt": "a\n" }, "A");
    repo.branch("side");
    repo.checkout("main");
    const b = repo.commit({ "b.txt": "b\n" }, "B");
    repo.checkout("side");
    const c = repo.commit({ "c.txt": "c\n" }, "C");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.isAncestor(a, b)).toBe(true);
    expect(await mirror.isAncestor(c, b)).toBe(false);
    expect(await mirror.mergeBase(b, c)).toBe(a);
    const err = await rejection(mirror.isAncestor("2".repeat(40), b));
    expect(err.code).toBe("command");
  });

  it("has_commit_and_resolve", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "a.txt": "a\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.hasCommit(a)).toBe(true);
    expect(await mirror.hasCommit("3".repeat(40))).toBe(false);
    expect(await mirror.resolve("refs/heads/main")).toBe(a);
    expect(await mirror.resolve("refs/heads/missing")).toBeNull();
    expect(await mirror.resolve("3".repeat(40))).toBeNull();
  });

  it("check_rev_rejects_option_like_revisions", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "a\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    for (const bad of ["--output=/tmp/x", "-n1", "main branch", "a\tb", ""]) {
      expect((await rejection(mirror.resolve(bad))).code).toBe("parse");
    }
    expect((await rejection(mirror.revListNew("--all", []))).code).toBe("parse");
    expect((await rejection(mirror.commitInfo("-1"))).code).toBe("parse");
    expect((await rejection(mirror.fileContent("--help", "a.txt"))).code).toBe("parse");
    expect((await rejection(mirror.fetch("--upload-pack=x", [...DEFAULT_REFSPECS]))).code).toBe("parse");
  });
});

describe("commit metadata and files", () => {
  it("commit_info_trailers", async () => {
    const repo = FixtureRepo.init();
    const a = repo.commit({ "a.txt": "a\n" }, "first");
    const sha = repo.commit(
      { "a.txt": "b\n" },
      "Subject line\n\nA body paragraph.\n\nCo-authored-by: Claude <noreply@anthropic.com>",
      { author_date: "2026-01-02T03:04:05Z", author: { name: "Ann Author", email: "ann@example.com" } },
    );
    const { mirror } = await mirrorOf(repo);
    const info = await mirror.commitInfo(sha);
    expect(info.sha).toBe(sha);
    expect(info.parents).toEqual([a]);
    expect(info.subject).toBe("Subject line");
    expect(info.author_name).toBe("Ann Author");
    expect(info.author_email).toBe("ann@example.com");
    expect(info.committer_email).toBe("fixture@example.com");
    expect(info.authored_at.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(info.committed_at.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(info.trailers).toEqual([["Co-authored-by", "Claude <noreply@anthropic.com>"]]);
    expect((await mirror.commitInfo(a)).parents).toEqual([]);
    expect((await mirror.commitInfo(a)).trailers).toEqual([]);
  });

  it("commit_info_merge_has_two_parents_and_many_trailers", async () => {
    const { repo, b, d, m } = mergeHistory();
    repo.checkout("main");
    const t = repo.commit({ "t.txt": "t\n" }, "T\n\nSigned-off-by: A <a@x.io>\nCo-authored-by: B <b@x.io>");
    const { mirror } = await mirrorOf(repo);
    expect((await mirror.commitInfo(m)).parents).toEqual([b, d]);
    expect((await mirror.commitInfo(t)).trailers).toEqual([
      ["Signed-off-by", "A <a@x.io>"],
      ["Co-authored-by", "B <b@x.io>"],
    ]);
  });

  // ATT-015
  it("file_content_present_and_missing", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "a.txt": "x\ny\n", "bin.dat": Buffer.from([0, 255, 1, 2]) }, "A");
    const { mirror } = await mirrorOf(repo);
    expect(await mirror.fileContent(sha, "a.txt")).toEqual(Buffer.from("x\ny\n"));
    expect(await mirror.fileContent(sha, "bin.dat")).toEqual(Buffer.from([0, 255, 1, 2]));
    expect(await mirror.fileContent(sha, "nope.txt")).toBeNull();
  });

  it("file_content_missing_revision_is_error", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    expect((await rejection(mirror.fileContent("4".repeat(40), "a.txt"))).code).toBe("command");
  });

  it("git_escape_hatch_runs_in_the_mirror", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "a.txt": "x\n" }, "A");
    const { mirror } = await mirrorOf(repo);
    expect((await mirror.git(["rev-parse", "refs/heads/main"])).trim()).toBe(sha);
  });
});

describe("worktreeClone", () => {
  // REC-008
  it("worktree_clone_sets_origin", async () => {
    const repo = FixtureRepo.init();
    const sha = repo.commit({ "a.txt": "x\n" }, "A");
    repo.setRef("refs/pull/1/head", sha);
    const { mirror } = await mirrorOf(repo);
    const dest = join(tempDir("gitops-clone-"), "work");
    await mirror.worktreeClone(dest, "https://github.com/acme/alpha");
    const git = (args: string[]): Promise<string> => gitIn(dest, args, 30_000);
    expect((await git(["remote"])).trim()).toBe("origin");
    expect((await git(["remote", "get-url", "origin"])).trim()).toBe("https://github.com/acme/alpha");
    expect((await git(["rev-parse", "refs/remotes/origin/pr/1"])).trim()).toBe(sha);
    expect((await git(["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(sha);
    expect(readFileSync(join(dest, ".git", "config"), "utf8")).not.toContain(mirror.path);
  });
});
