import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const created: string[] = [];

/** A fresh temp directory, removed by `cleanupFixtures()` (call it in `afterEach`). */
export function tempDir(prefix = "gitops-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function cleanupFixtures(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface CommitOpts {
  author_date?: string;
  committer_date?: string;
  author?: { name: string; email: string };
}

/** Files to write: a string or Buffer is the content, `null` deletes the file. */
export type Files = Record<string, string | Buffer | null>;

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  LANG: "C.UTF-8",
};

/** A throwaway repository driven by the real git CLI, with its own user config (never the global one). */
export class FixtureRepo {
  private constructor(readonly dir: string) {}

  static init(): FixtureRepo {
    const repo = new FixtureRepo(tempDir("gitops-repo-"));
    repo.git(["init", "-q", "-b", "main"]);
    repo.git(["config", "user.name", "Fixture User"]);
    repo.git(["config", "user.email", "fixture@example.com"]);
    repo.git(["config", "commit.gpgsign", "false"]);
    repo.git(["config", "core.autocrlf", "false"]);
    return repo;
  }

  get url(): string {
    return `file://${this.dir}`;
  }

  git(args: string[], env: Record<string, string> = {}): string {
    return execFileSync("git", args, {
      cwd: this.dir,
      env: { ...BASE_ENV, ...env },
      encoding: "utf8",
    }).trim();
  }

  write(files: Files): void {
    for (const [path, content] of Object.entries(files)) {
      const full = join(this.dir, path);
      if (content === null) {
        rmSync(full, { force: true });
        continue;
      }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  }

  symlink(target: string, path: string): void {
    symlinkSync(target, join(this.dir, path));
  }

  commit(files: Files, message: string, opts: CommitOpts = {}): string {
    this.write(files);
    return this.commitStaged(message, opts);
  }

  commitStaged(message: string, opts: CommitOpts = {}): string {
    const env: Record<string, string> = {};
    const committer_date = opts.committer_date ?? opts.author_date;
    if (opts.author_date) env.GIT_AUTHOR_DATE = opts.author_date;
    if (committer_date) env.GIT_COMMITTER_DATE = committer_date;
    if (opts.author) {
      env.GIT_AUTHOR_NAME = opts.author.name;
      env.GIT_AUTHOR_EMAIL = opts.author.email;
    }
    this.git(["add", "-A"]);
    this.git(["commit", "-q", "--allow-empty", "--no-verify", "-m", message], env);
    return this.head();
  }

  head(): string {
    return this.git(["rev-parse", "HEAD"]);
  }

  branch(name: string, from = "HEAD"): void {
    this.git(["switch", "-q", "-c", name, from]);
  }

  checkout(name: string): void {
    this.git(["switch", "-q", name]);
  }

  /** `git merge --no-ff`; returns the merge commit. The merge must be clean. */
  merge(branch: string): string {
    this.git(["merge", "-q", "--no-ff", "-m", `merge ${branch}`, branch]);
    return this.head();
  }

  /** Merge that conflicts; `resolution` is written and committed as the merge commit. */
  mergeResolving(branch: string, resolution: Files): string {
    try {
      this.git(["merge", "-q", "--no-ff", "-m", `merge ${branch}`, branch]);
    } catch {
      // the conflict is expected: the resolution below completes the merge
    }
    this.write(resolution);
    this.git(["add", "-A"]);
    this.git(["commit", "-q", "--no-verify", "--no-edit"]);
    return this.head();
  }

  mv(from: string, to: string): void {
    mkdirSync(dirname(join(this.dir, to)), { recursive: true });
    this.git(["mv", from, to]);
  }

  setRef(ref: string, sha: string): void {
    this.git(["update-ref", ref, sha]);
  }
}

/** `n` lines `<prefix>1` ... `<prefix>n`, newline terminated. */
export function lines(n: number, prefix = "line"): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1)}\n`).join("");
}
