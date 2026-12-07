import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, rm, rename } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { ignoreMatcher } from "@gitai/compat";
import type { Uuid } from "@gitai/core";
import { blameRanges, parseBlame } from "./blame.js";
import { parseCombinedDiff, parseUnifiedDiff } from "./diff.js";
import { GitError } from "./errors.js";
import {
  BLAME_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  type RunOptions,
  checkRev,
  run,
  runStatus,
} from "./runner.js";
import { type BlameLine, type CommitInfo, EMPTY_TREE, type FileLines } from "./types.js";

/**
 * Optional extras of `openOrClone` and `fetch` (T07F1). With `auth`, pass a URL **without** credentials: the token goes
 * to the git child through its environment as an `http.extraheader` (`/proc/<pid>/environ` is private, argv is not).
 * `signal` kills the git child and rejects with `GitError` code `timeout`.
 */
export interface FetchOptions {
  auth?: { token: string };
  signal?: AbortSignal;
}

function runOptions(opts: FetchOptions): RunOptions {
  const env =
    opts.auth === undefined
      ? {}
      : {
          env: {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.extraheader",
            GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${opts.auth.token}`).toString("base64")}`,
          },
        };
  return { ...env, ...(opts.signal === undefined ? {} : { signal: opts.signal }) };
}

/** What a mirror fetches (T23 passes this to `fetch`). */
export const DEFAULT_REFSPECS: readonly string[] = [
  "+refs/heads/*:refs/heads/*",
  "+refs/tags/*:refs/tags/*",
  "+refs/pull/*/head:refs/pull/*/head",
];

const BLAME_RANGES_PER_COMMAND = 100;
const COMMIT_FORMAT =
  "%H%x00%P%x00%an%x00%ae%x00%ce%x00%aI%x00%cI%x00%s%x00%(trailers:unfold=true,separator=%x1f)";
const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "-U0",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

// One promise chain per mirror path: two fetches of one mirror never run at once. Reads take no lock.
const locks = new Map<string, Promise<void>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const result = (locks.get(key) ?? Promise.resolve()).then(fn);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  try {
    return await result;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function exists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function mirrorPath(root: string, repo_id: Uuid): string {
  if (!/^[A-Za-z0-9_-]+$/.test(repo_id)) throw GitError.parse(`invalid repo id ${JSON.stringify(repo_id)}`);
  return resolvePath(root, `${repo_id}.git`);
}

/** A bare mirror of one repository at `<root>/<repo_id>.git` (09 section 5.5; T07 task file). */
export class Mirror {
  private constructor(readonly path: string) {}

  /** Opens the mirror, creating it with a first fetch if missing. A half-made mirror is never visible. */
  static async openOrClone(
    root: string,
    repo_id: Uuid,
    remote_url: string,
    opts: FetchOptions = {},
  ): Promise<Mirror> {
    const path = mirrorPath(root, repo_id);
    if (exists(path)) return new Mirror(path);
    checkRev(remote_url, "remote url");
    await mkdir(root, { recursive: true });
    return withLock(path, async () => {
      if (exists(path)) return new Mirror(path);
      const building = `${path}.tmp-${randomUUID()}`;
      try {
        await run(root, ["init", "--quiet", "--bare", building]);
        await run(building, ["config", "gc.auto", "256"]);
        await run(building, ["config", "core.logAllRefUpdates", "false"]);
        await new Mirror(building).fetchUnlocked(remote_url, DEFAULT_REFSPECS, opts);
        await rename(building, path);
      } catch (error) {
        await rm(building, { recursive: true, force: true });
        throw error;
      }
      return new Mirror(path);
    });
  }

  /** No network: the mirror if it exists on disk, else `null`. */
  static open(root: string, repo_id: Uuid): Mirror | null {
    const path = mirrorPath(root, repo_id);
    return exists(path) ? new Mirror(path) : null;
  }

  /** The URL (which may carry a token) is passed on the command line only, never stored in git config. */
  fetch(remote_url: string, refspecs: readonly string[], opts: FetchOptions = {}): Promise<void> {
    return withLock(this.path, () => this.fetchUnlocked(remote_url, refspecs, opts));
  }

  private async fetchUnlocked(
    remote_url: string,
    refspecs: readonly string[],
    opts: FetchOptions,
  ): Promise<void> {
    checkRev(remote_url, "remote url");
    for (const spec of refspecs) checkRev(spec, "refspec");
    await run(
      this.path,
      ["fetch", "--prune", "--force", "--no-tags", "--no-write-fetch-head", "--", remote_url, ...refspecs],
      FETCH_TIMEOUT_MS,
      undefined,
      runOptions(opts),
    );
  }

  /** Commits reachable from `after` and from none of `exclude_tips`, oldest first. Unknown tips are skipped. */
  async revListNew(after: string, exclude_tips: string[]): Promise<string[]> {
    checkRev(after);
    const known: string[] = [];
    for (const tip of exclude_tips) if ((await this.resolve(tip)) !== null) known.push(tip);
    const not = known.length > 0 ? ["--not", ...known] : [];
    return this.lines(["rev-list", "--reverse", "--topo-order", after, ...not]);
  }

  /** The newest first-parent commit of `rev` committed before `before`, or `null`. */
  async revListBefore(rev: string, before: Date): Promise<string | null> {
    checkRev(rev);
    const [sha] = await this.lines([
      "rev-list",
      "-1",
      "--first-parent",
      `--before=${before.toISOString()}`,
      rev,
    ]);
    return sha ?? null;
  }

  firstParentChain(from: string, to: string): Promise<string[]> {
    checkRev(from);
    checkRev(to);
    return this.lines(["rev-list", "--reverse", "--first-parent", `${from}..${to}`]);
  }

  async commitInfo(sha: string): Promise<CommitInfo> {
    checkRev(sha);
    const out = await this.text(["show", "-s", `--format=${COMMIT_FORMAT}`, sha, "--"]);
    const f = out.replace(/\n+$/, "").split("\0");
    const [H, P, an, ae, ce, aI, cI, s, trailers] = f;
    if (f.length !== 9 || H === undefined || P === undefined || an === undefined || ae === undefined) {
      throw GitError.parse(`unexpected commit format for ${sha}`);
    }
    const authored_at = new Date(aI ?? "");
    const committed_at = new Date(cI ?? "");
    if (Number.isNaN(authored_at.getTime()) || Number.isNaN(committed_at.getTime())) {
      throw GitError.parse(`unreadable commit date for ${sha}`);
    }
    const pairs: [string, string][] = [];
    for (const entry of (trailers ?? "").split("\x1f")) {
      const at = entry.indexOf(": ");
      if (at > 0) pairs.push([entry.slice(0, at).trim(), entry.slice(at + 2).trim()]);
    }
    return {
      sha: H,
      parents: P === "" ? [] : P.split(" "),
      author_name: an,
      author_email: ae,
      committer_email: ce ?? "",
      authored_at,
      committed_at,
      subject: s ?? "",
      trailers: pairs,
    };
  }

  /** Added lines of `sha` against its first parent (the empty tree for a root commit). */
  async addedLines(sha: string, ignore: string[]): Promise<FileLines[]> {
    const matcher = ignoreMatcher(ignore);
    const { parents } = await this.commitInfo(sha);
    return parseUnifiedDiff(await this.diff(parents[0] ?? EMPTY_TREE, sha), matcher);
  }

  /** Lines of a merge commit that are new versus every parent (conflict resolution), from `diff-tree --cc`. */
  async combinedAddedLines(sha: string, ignore: string[]): Promise<FileLines[]> {
    const matcher = ignoreMatcher(ignore);
    const { parents } = await this.commitInfo(sha);
    if (parents.length < 2) throw GitError.parse("not a merge commit");
    const out = await this.text(["diff-tree", "--cc", ...DIFF_FLAGS, "--no-commit-id", "-p", sha, "--"]);
    return parseCombinedDiff(out, matcher);
  }

  /** Lines a PR adds: the diff from `merge-base(base, head)` to `head`, numbered in `head`. */
  async netAddedLines(base: string, head: string, ignore: string[]): Promise<FileLines[]> {
    const matcher = ignoreMatcher(ignore);
    return parseUnifiedDiff(await this.diff(await this.mergeBase(base, head), head), matcher);
  }

  /** `blame -M -C` of the given lines of `path` at `rev`; `orig_line` is numbered in `orig_commit`. */
  async blame(rev: string, path: string, lines: number[]): Promise<BlameLine[]> {
    checkRev(rev);
    const ranges = blameRanges(lines);
    const found: BlameLine[] = [];
    for (let i = 0; i < ranges.length; i += BLAME_RANGES_PER_COMMAND) {
      const flags = ranges
        .slice(i, i + BLAME_RANGES_PER_COMMAND)
        .flatMap(([a, b]) => ["-L", `${String(a)},${String(b)}`]);
      const out = await run(
        this.path,
        ["blame", "-M", "-C", "--line-porcelain", ...flags, rev, "--", path],
        BLAME_TIMEOUT_MS,
      );
      found.push(...parseBlame(out.toString("utf8")));
    }
    return found.sort((a, b) => a.final_line - b.final_line);
  }

  /** Raw bytes of `path` at `rev`; `null` when the path is missing but the revision exists. */
  async fileContent(rev: string, path: string): Promise<Buffer | null> {
    checkRev(rev);
    const spec = `${rev}:${path}`;
    const probe = await runStatus(this.path, ["cat-file", "-e", spec], DEFAULT_TIMEOUT_MS);
    if (probe.status !== 0) {
      if ((await this.resolve(rev)) === null)
        throw GitError.command(["cat-file", "-e", spec], probe.status, probe.stderr);
      return null;
    }
    return run(this.path, ["show", "--no-textconv", spec]);
  }

  async mergeBase(a: string, b: string): Promise<string> {
    checkRev(a);
    checkRev(b);
    return (await this.text(["merge-base", a, b])).trim();
  }

  async isAncestor(a: string, b: string): Promise<boolean> {
    checkRev(a);
    checkRev(b);
    const result = await runStatus(this.path, ["merge-base", "--is-ancestor", a, b], DEFAULT_TIMEOUT_MS);
    if (result.status > 1)
      throw GitError.command(["merge-base", "--is-ancestor", a, b], result.status, result.stderr);
    return result.status === 0;
  }

  async hasCommit(sha: string): Promise<boolean> {
    checkRev(sha);
    return (
      (await runStatus(this.path, ["cat-file", "-e", `${sha}^{commit}`], DEFAULT_TIMEOUT_MS)).status === 0
    );
  }

  /** The commit `rev` names, or `null` when it does not exist. */
  async resolve(rev: string): Promise<string | null> {
    checkRev(rev);
    const result = await runStatus(
      this.path,
      ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`],
      DEFAULT_TIMEOUT_MS,
    );
    const sha = result.stdout.toString("utf8").trim();
    return result.status === 0 && sha !== "" ? sha : null;
  }

  /**
   * A throwaway clone for the git-ai CLI: objects come from this mirror, the only remote is `origin` and it
   * points at `origin_url` (pass a URL without a token). PR heads are at `refs/remotes/origin/pr/<n>`.
   */
  async worktreeClone(dest: string, origin_url: string): Promise<void> {
    checkRev(origin_url, "origin url");
    const target = resolvePath(dest);
    try {
      await run(this.path, ["clone", "--quiet", "--no-checkout", "--", this.path, target]);
      await run(target, ["remote", "set-url", "origin", origin_url]);
      await run(
        target,
        ["fetch", "--quiet", "--no-tags", "--", this.path, "+refs/pull/*/head:refs/remotes/origin/pr/*"],
        FETCH_TIMEOUT_MS,
      );
      const head = await runStatus(
        target,
        ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"],
        DEFAULT_TIMEOUT_MS,
      );
      if (head.status === 0) await run(target, ["checkout", "--quiet", "--detach", "origin/HEAD"]);
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
  }

  /** Escape hatch (09 section 10 D7): `git <args>` in the mirror, UTF-8 stdout. */
  git(args: string[]): Promise<string> {
    return this.text(args);
  }

  private async text(args: string[]): Promise<string> {
    return (await run(this.path, args)).toString("utf8");
  }

  private async lines(args: string[]): Promise<string[]> {
    return (await this.text(args)).split("\n").filter((l) => l !== "");
  }

  private diff(a: string, b: string): Promise<string> {
    checkRev(a);
    checkRev(b);
    return this.text(["diff", ...DIFF_FLAGS, "--find-renames", a, b, "--"]);
  }
}
