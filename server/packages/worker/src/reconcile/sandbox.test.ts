// T33 unit tests: the sandbox (REC-008, NFR-017), the CLI invocation (REC-007, REC-013), CLI failures (NFR-017) and
// merge-method detection (REC-016). Temp git repos and a fake runner only: no database, no network.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { GitAiRunner, type RunOutput, type RunSpec } from "@gitai/compat";
import { createLogger, loadConfig, newId, type Config } from "@gitai/core";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ReconcileError,
  baseFromGraph,
  detectMergeMethod,
  expectedUploads,
  failureOutcome,
  flushAfterNoAuthorship,
  inSandbox,
  isFork,
  mergeArgs,
  redactText,
  runCi,
  type CiRunner,
  type MergeArgs,
} from "./index.js";
import { Sandbox, daemonSocketDir, resetSweep, stopDaemons, type SandboxCtx } from "./sandbox.js";

const KEY = "gai_T33unitServiceKey0000000000000000000000";
const REPO_URL = "https://github.com/acme/t33-unit";
const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@acme.test",
  GIT_COMMITTER_NAME: "Dev",
  GIT_COMMITTER_EMAIL: "dev@acme.test",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function configFor(env: Record<string, string>): Config {
  return loadConfig({
    APP_ENV: "test",
    PUBLIC_BASE_URL: "https://gitai.localtest.me",
    ORG_ID: "01920000-0000-7000-8000-000000000001",
    ORG_NAME: "Acme (test)",
    SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    DATABASE_URL: "postgres://gitai_app:gitai_app@localhost:5432/gitai",
    CLICKHOUSE_URL: "http://localhost:8123",
    CLICKHOUSE_USER: "gitai",
    CLICKHOUSE_PASSWORD: "gitai",
    CLICKHOUSE_PG_USER: "gitai_dict",
    CLICKHOUSE_PG_PASSWORD: "gitai_dict",
    BLOB_CONNECTION_STRING: "UseDevelopmentStorage=true",
    GITAI_SERVICE_API_KEY: KEY,
    ...env,
  });
}

/** Captures every spec and answers with canned output. */
class FakeRunner implements CiRunner {
  readonly specs: RunSpec[] = [];
  constructor(private readonly output: RunOutput) {}
  run(spec: RunSpec): Promise<RunOutput> {
    this.specs.push(spec);
    return Promise.resolve(this.output);
  }
}

const ok = (stdout: string): RunOutput => ({ status: 0, stdout, stderr: "", timed_out: false });

let root: string;
let work: string;
let mirror: Mirror;
let logged: string[];
let ctx: SandboxCtx;
/** main: base; feature: base, c1, c2, c3 (three commits on another file). */
let base: string;
let feature: string[];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "t33-unit-"));
  work = join(root, "work");
  git(root, ["init", "--quiet", "--initial-branch=main", work]);
  writeFileSync(join(work, "base.txt"), "base\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "--quiet", "-m", "base"]);
  base = git(work, ["rev-parse", "HEAD"]);
  git(work, ["checkout", "--quiet", "-b", "feature"]);
  feature = [];
  for (const n of [1, 2, 3]) {
    writeFileSync(join(work, `f${String(n)}.txt`), `feature ${String(n)}\n`);
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", `c${String(n)}`]);
    feature.push(git(work, ["rev-parse", "HEAD"]));
  }
  git(work, ["update-ref", "refs/pull/7/head", "feature"]);
  mirror = await Mirror.openOrClone(join(root, "mirrors"), newId(), `file://${work}`);
  logged = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logged.push(chunk.toString("utf8"));
      done();
    },
  });
  ctx = {
    job: { id: newId(), org_id: newId(), kind: "reconcile_merge" },
    mirrors_root: join(root, "mirrors"),
    log: createLogger("t33-unit", "info", sink),
    stores: { config: configFor({}) },
  };
}, 120_000); // a dozen git processes: slow on a loaded machine

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function newSandbox(): Promise<Sandbox> {
  return Sandbox.create({ ...ctx, job: { ...ctx.job, id: newId() } }, mirror, REPO_URL);
}

/** A stub `git-ai` that prints the names and values of its environment as JSON. */
function envStub(): string {
  const path = join(root, `env-stub-${newId()}`);
  writeFileSync(path, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.env));\n");
  chmodSync(path, 0o755);
  return path;
}

async function effectiveEnv(sandbox: Sandbox): Promise<Record<string, string>> {
  const out = await new GitAiRunner({ bin: envStub() }).run(sandbox.spec(["ci", "local", "merge"], 30_000));
  expect(out.status).toBe(0);
  const parsed: unknown = JSON.parse(out.stdout);
  if (typeof parsed !== "object" || parsed === null) {
    throw new ReconcileError("the env stub printed no object", false, out.stderr);
  }
  // macOS adds __CF_USER_TEXT_ENCODING to every process it starts (not the runner); the Linux worker never sees it
  const osAdded = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];
  return Object.fromEntries(
    Object.entries(parsed)
      .filter(([k]) => !osAdded.includes(k))
      .map(([k, v]) => [k, String(v)]),
  );
}

describe("Sandbox", () => {
  it("config_json_written: the sandbox HOME holds exactly the git-ai config (REC-008)", async () => {
    const sandbox = await newSandbox();
    const written: unknown = JSON.parse(readFileSync(join(sandbox.home, ".git-ai", "config.json"), "utf8"));
    expect(written).toEqual({
      api_base_url: "https://gitai.localtest.me",
      notes_backend: { kind: "http" },
      disable_auto_updates: true,
      disable_version_checks: true,
    });
    await sandbox.cleanup(false);
  });

  it("sandbox_origin_is_repo_url: origin is the canonical URL, the only remote, without a token (REC-008)", async () => {
    const sandbox = await newSandbox();
    expect(sandbox.root).toBe(join(root, "sandboxes", sandbox.root.split("/").at(-1) ?? ""));
    expect(git(sandbox.repo, ["remote"])).toBe("origin");
    const url = git(sandbox.repo, ["remote", "get-url", "origin"]);
    expect(url).toBe(REPO_URL);
    expect(url).not.toContain(mirror.path);
    expect(url).not.toContain("x-access-token");
    expect(git(sandbox.repo, ["config", "user.email"])).toBe("reconcile@gitai.invalid");
    await sandbox.cleanup(false);
  });

  it("the CLI's fetches from origin reach the mirror through the sandbox HOME, without a token", async () => {
    const sandbox = await newSandbox();
    // with the sandbox HOME (as git-ai runs git), `origin` resolves to the mirror path
    const out = execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], {
      cwd: sandbox.repo,
      env: { PATH: GIT_ENV.PATH, HOME: sandbox.home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
    });
    expect(out.split("\t")[0]).toBe(base);
    await sandbox.cleanup(false);
  });

  it("env_is_minimal: the git-ai process sees only HOME, GIT_AI_API_KEY, GIT_TERMINAL_PROMPT, PATH, LANG (NFR-017)", async () => {
    const sandbox = await newSandbox();
    const spec = sandbox.spec(["ci", "local", "merge"], 600_000);
    expect(spec.env).toEqual([["GIT_AI_API_KEY", KEY]]);
    expect(spec.home).toBe(join(sandbox.root, "home"));
    expect(spec.cwd).toBe(join(sandbox.root, "repo"));
    const env = await effectiveEnv(sandbox);
    const expected = ["GIT_AI_API_KEY", "GIT_TERMINAL_PROMPT", "HOME", "LANG", "PATH"];
    if (process.env.SSL_CERT_FILE !== undefined) {
      expected.push("SSL_CERT_FILE");
    }
    expect(Object.keys(env).sort()).toEqual(expected.sort());
    await sandbox.cleanup(false);
  });

  it("sandbox_env_is_isolated: exactly the allowed keys, and HOME is the sandbox's own (NFR-017, REC-008)", async () => {
    const sandbox = await newSandbox();
    const env = await effectiveEnv(sandbox);
    const allowed = new Set([
      "HOME",
      "GIT_AI_API_KEY",
      "GIT_TERMINAL_PROMPT",
      "PATH",
      "LANG",
      "SSL_CERT_FILE",
    ]);
    expect(Object.keys(env).filter((k) => !allowed.has(k))).toEqual([]);
    expect(env.HOME).toBe(sandbox.home);
    expect(env.HOME?.startsWith(`${sandbox.root}/`)).toBe(true);
    expect(env.GIT_AI_API_KEY).toBe(KEY);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.LANG).toBe("C.UTF-8");
    await sandbox.cleanup(false);
  });

  it("prepare fetches the PR head and base from the mirror and checks out the wanted commit", async () => {
    const sandbox = await newSandbox();
    const head = feature[2] ?? "";
    const missing = await sandbox.prepare(mirror, 7, "main", [base, head, "0".repeat(40)], head);
    expect(missing).toEqual(["0".repeat(40)]);
    expect(await sandbox.prepare(mirror, 7, "main", [base, head], head)).toEqual([]);
    expect(git(sandbox.repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(sandbox.repo, ["rev-parse", "refs/remotes/origin/pull/7/head"])).toBe(head);
    await sandbox.cleanup(false);
  });

  it("cleanup removes the sandbox; a failed job keeps it under APP_ENV=test only (REC-008 AC3)", async () => {
    const removed = await newSandbox();
    await removed.cleanup(false);
    expect(existsSync(removed.root)).toBe(false);
    const kept = await newSandbox();
    await kept.cleanup(true);
    expect(existsSync(kept.root)).toBe(true);
    rmSync(kept.root, { recursive: true, force: true });
    const prodCtx = {
      ...ctx,
      job: { ...ctx.job, id: newId() },
      stores: { config: configFor({ APP_ENV: "dev" }) },
    };
    const prod = await Sandbox.create(prodCtx, mirror, REPO_URL);
    await prod.cleanup(true);
    expect(existsSync(prod.root)).toBe(false);
  });
});

describe("runCi", () => {
  const squash: MergeArgs = {
    merge_commit_sha: "a".repeat(40),
    base_ref: "main",
    head_ref: "feature",
    head_sha: "b".repeat(40),
    base_sha: "c".repeat(40),
    fork_clone_url: null,
  };

  it("merge_args_complete: the merge invocation carries every required flag and --skip-push (REC-007)", async () => {
    const sandbox = await newSandbox();
    const runner = new FakeRunner(ok("Local CI (merge): authorship rewritten successfully\n"));
    expect(await runCi(ctx, runner, sandbox, mergeArgs(squash))).toEqual({ kind: "authorship_rewritten" });
    const args = runner.specs[0]?.args ?? [];
    expect(args.slice(0, 3)).toEqual(["ci", "local", "merge"]);
    for (const flag of [
      "--merge-commit-sha",
      "--base-ref",
      "--head-ref",
      "--head-sha",
      "--base-sha",
      "--skip-push",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args[args.indexOf("--merge-commit-sha") + 1]).toBe(squash.merge_commit_sha);
    expect(args[args.indexOf("--base-sha") + 1]).toBe(squash.base_sha);
    expect(args).not.toContain("--skip-fetch-notes");
    expect(args).not.toContain("--fork-clone-url");
    expect(runner.specs[0]?.timeout_ms).toBe(600_000);
    await sandbox.cleanup(false);
  });

  it("fork_pr_passes_fork_clone_url: a PR from another repo adds --fork-clone-url, never logged with its token (REC-013)", async () => {
    expect(isFork("alice/beta", "acme/beta")).toBe(true);
    expect(isFork("acme/beta", "acme/beta")).toBe(false);
    expect(isFork(null, "acme/beta")).toBe(false);
    const sandbox = await newSandbox();
    const runner = new FakeRunner(ok("Local CI (merge): fork notes preserved\n"));
    const url = "https://x-access-token:ghs_SECRET123@github.com/alice/beta.git";
    logged.length = 0;
    await runCi(ctx, runner, sandbox, mergeArgs({ ...squash, fork_clone_url: url }));
    const args = runner.specs[0]?.args ?? [];
    expect(args[args.indexOf("--fork-clone-url") + 1]).toBe(url);
    const log = logged.join("");
    expect(log).toContain("--fork-clone-url");
    expect(log).not.toContain("ghs_SECRET123");
    expect(log).not.toContain("x-access-token");
    expect(log).not.toContain(KEY);
    await sandbox.cleanup(false);
  });

  it("timeout_retries: a timed-out run is retried, not done, and fails with the stderr tail on the fourth run (NFR-017)", async () => {
    const sandbox = await newSandbox();
    const runner = new FakeRunner({ status: -1, stdout: "", stderr: "killed", timed_out: true });
    const error = await runCi(ctx, runner, sandbox, mergeArgs(squash)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReconcileError);
    if (!(error instanceof ReconcileError)) {
      return;
    }
    expect(failureOutcome(error, 0)).toEqual({ kind: "retry", after_ms: 300_000, reason: error.message });
    expect(failureOutcome(error, 2).kind).toBe("retry");
    expect(failureOutcome(error, 3)).toEqual({ kind: "fail", reason: `${error.message}: killed` });
    await sandbox.cleanup(false);
  });

  it("a non-zero exit retries; output without a result fails at once", async () => {
    const sandbox = await newSandbox();
    const exit = await runCi(
      ctx,
      new FakeRunner({ status: 1, stdout: "", stderr: "boom", timed_out: false }),
      sandbox,
      ["ci"],
    ).catch((e: unknown) => e);
    expect(exit instanceof ReconcileError && failureOutcome(exit, 0).kind).toBe("retry");
    const garbage = await runCi(ctx, new FakeRunner(ok("something else\n")), sandbox, ["ci"]).catch(
      (e: unknown) => e,
    );
    expect(garbage instanceof ReconcileError && failureOutcome(garbage, 0)).toEqual({
      kind: "fail",
      reason: "unrecognised ci output",
    });
    await sandbox.cleanup(false);
  });
});

describe("detectMergeMethod", () => {
  it("merge_method_detection: merge commit, squash, rebase of 3 commits, fast-forward (REC-016)", async () => {
    const tip = feature[2] ?? "";
    // (a) git merge --no-ff
    git(work, ["checkout", "--quiet", "-B", "case-a", base]);
    git(work, ["merge", "--quiet", "--no-ff", "-m", "merge", "feature"]);
    const a = git(work, ["rev-parse", "HEAD"]);
    // (b) git merge --squash and a commit
    git(work, ["checkout", "--quiet", "-B", "case-b", base]);
    git(work, ["merge", "--quiet", "--squash", "feature"]);
    git(work, ["commit", "--quiet", "-m", "squash"]);
    const b = git(work, ["rev-parse", "HEAD"]);
    // (c) the three commits cherry-picked onto a base that moved on
    git(work, ["checkout", "--quiet", "-B", "case-c", base]);
    writeFileSync(join(work, "other.txt"), "unrelated\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", "unrelated"]);
    const c_before = git(work, ["rev-parse", "HEAD"]);
    git(work, ["cherry-pick", "--allow-empty", ...feature]);
    const c = git(work, ["rev-parse", "HEAD"]);
    // (d) fast-forward
    git(work, ["checkout", "--quiet", "-B", "case-d", tip]);
    git(work, ["checkout", "--quiet", "feature"]);
    await mirror.fetch(`file://${work}`, ["+refs/heads/*:refs/heads/*"]);

    expect(await detectMergeMethod(mirror, a, tip, base)).toMatchObject({ method: "merge", new_commits: [] });
    expect(await detectMergeMethod(mirror, b, tip, base)).toEqual({
      method: "squash",
      new_commits: [b],
      brought_in: [b],
    });
    const rebased = await detectMergeMethod(mirror, c, tip, c_before);
    expect(rebased.method).toBe("rebase");
    expect(rebased.new_commits).toHaveLength(3);
    expect(rebased.new_commits.at(-1)).toBe(c);
    expect(await detectMergeMethod(mirror, tip, tip, base)).toMatchObject({
      method: "rebase",
      new_commits: [],
    });
    // what the PR landed when GitHub listed no commits: the commits the merge brought in
    expect((await detectMergeMethod(mirror, a, tip, base)).brought_in).toEqual(feature);
    expect((await detectMergeMethod(mirror, tip, tip, base)).brought_in).toEqual(feature);

    // a lost merge push: the graph gives the tip before the merge for a merge commit and a squash, not a rebase
    expect(await baseFromGraph(mirror, a, tip, feature)).toBe(base);
    expect(await baseFromGraph(mirror, b, tip, feature)).toBe(base);
    expect(await baseFromGraph(mirror, c, tip, feature)).toBeNull();
    expect(await baseFromGraph(mirror, tip, tip, feature)).toBeNull();
  });
});

describe("expectedUploads", () => {
  const noted = { has_note: true };
  const bare = { has_note: false };
  it("waits only for new commits whose source commit has a note (REC-009, REC-006)", () => {
    expect(expectedUploads("squash", [noted, bare], ["s"])).toEqual(["s"]);
    expect(expectedUploads("squash", [bare, bare], ["s"])).toEqual([]);
    expect(expectedUploads("rebase", [noted, bare, noted], ["r1", "r2", "r3"])).toEqual(["r1", "r3"]);
    expect(expectedUploads("rebase", [noted, noted], ["r1", "r2", "r3"])).toEqual(["r1", "r2", "r3"]);
    expect(expectedUploads("rebase", [noted, bare], ["r1", "r2", "r3"])).toEqual([]);
  });
});

describe("flushAfterNoAuthorship (merge and sync paths)", () => {
  it("runs git-ai await; a failed or timed-out await retries, then fails on the fourth run", async () => {
    const sandbox = await newSandbox();
    const fine = new FakeRunner(ok("unused"));
    expect(await flushAfterNoAuthorship({ ...ctx, attempt: 0 }, fine, sandbox)).toBeNull();
    expect(fine.specs.map((s) => s.args.join(" "))).toEqual(["await --timeout 120"]);
    const failed = new FakeRunner({ status: 1, stdout: "", stderr: "no daemon", timed_out: false });
    expect(await flushAfterNoAuthorship({ ...ctx, attempt: 0 }, failed, sandbox)).toEqual({
      kind: "retry",
      after_ms: 120_000,
      reason: "git-ai await failed",
    });
    const timedOut = new FakeRunner({ status: -1, stdout: "", stderr: "", timed_out: true });
    expect(await flushAfterNoAuthorship({ ...ctx, attempt: 3 }, timedOut, sandbox)).toEqual({
      kind: "fail",
      reason: "git-ai await failed after no_authorship_available",
    });
    await sandbox.cleanup(false);
  });
});

describe("baseFromGraph on a rebase whose patches changed", () => {
  it("a rebased parent is recognised by author, date and subject when patch-ids differ (lost push, D5)", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `L${String(i + 1)}\n`);
    const write = (edits: Record<number, string>): void => {
      writeFileSync(join(work, "ctx.txt"), lines.map((l, i) => edits[i + 1] ?? l).join(""));
    };
    git(work, ["checkout", "--quiet", "-B", "pid-base", base]);
    write({});
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", "ctx"]);
    const b0 = git(work, ["rev-parse", "HEAD"]);
    git(work, ["checkout", "--quiet", "-B", "pid-feature", b0]);
    write({ 5: "feature line 5\n" });
    git(work, ["commit", "--quiet", "-am", "edit line 5"]);
    const pa = git(work, ["rev-parse", "HEAD"]);
    writeFileSync(join(work, "other-file.txt"), "second\n");
    git(work, ["add", "-A"]);
    git(work, ["commit", "--quiet", "-m", "second commit"]);
    const pb = git(work, ["rev-parse", "HEAD"]);
    // main moved two lines below the first hunk: the rebased hunk keeps applying, its context (and patch-id) changes
    git(work, ["checkout", "--quiet", "-B", "pid-main", b0]);
    write({ 7: "main line 7\n" });
    git(work, ["commit", "--quiet", "-am", "main moves"]);
    git(work, ["cherry-pick", pa, pb]);
    const tip = git(work, ["rev-parse", "HEAD"]);
    const rebasedFirst = git(work, ["rev-parse", "HEAD^"]);
    git(work, ["checkout", "--quiet", "feature"]);
    await mirror.fetch(`file://${work}`, ["+refs/heads/*:refs/heads/*"]);

    // git alone does not see the copy (patch-ids differ), so without the PR's commits it would look like a squash
    expect(await baseFromGraph(mirror, tip, pb, [])).toBe(rebasedFirst);
    // with them, the kept author, date and subject mark it as rebased: keep waiting for the push
    expect(await baseFromGraph(mirror, tip, pb, [pa, pb])).toBeNull();
  });
});

describe("redactText", () => {
  it("removes URL credentials, gai_ keys, GitHub tokens and authorization headers", () => {
    const key = `gai_${"A1b2".repeat(10)}`;
    const text = [
      "fatal: unable to access 'https://x-access-token:ghs_abcdefghijklmnopqrstu@github.com/a/b.git/'",
      `key ${key} used, ${key}_suffix and ${key}MORE longer`,
      "ghp_ABCDEFGHIJKLMNOPQRSTUVWX and github_pat_11AAAAAAA0abcdefghijklmnopqrstuv",
      "gho_ABCDEFGHIJKLMNOPQRST ghu_ABCDEFGHIJKLMNOPQRST ghr_ABCDEFGHIJKLMNOPQRST",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46Z2hzX3h4eA==",
    ].join("\n");
    const clean = redactText(text);
    for (const secret of [
      "x-access-token",
      "ghs_abc",
      key,
      "A1b2A1b2",
      "ghp_ABC",
      "github_pat_11",
      "gho_ABC",
      "ghu_ABC",
      "ghr_ABC",
      "eyJhbGciOiJIUzI1NiJ9",
      "eC1hY2Nlc3MtdG9rZW46",
    ]) {
      expect(clean).not.toContain(secret);
    }
    expect(clean).toContain("https://***@github.com/a/b.git/");
    expect(clean).toContain("Authorization: Bearer ***");
  });
});

/** A long-running process whose environment carries the sandbox HOME and a key, like a daemon that would not stop. */
function fakeDaemon(home: string): ChildProcess {
  const child = spawn("sleep", ["600"], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_AI_API_KEY: KEY },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  // the pid file the real daemon writes next to its lock (upstream `write_pid_metadata`)
  const dir = join(home, ".git-ai", "internal", "daemon");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "daemon.pid.json"),
    JSON.stringify({ pid: child.pid, started_at_ns: (performance.timeOrigin + performance.now()) * 1e6 }),
  );
  return child;
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number | undefined): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}

describe("daemon cleanup", () => {
  it("a daemon that `git-ai daemon shutdown` did not stop is killed, never left with the key (NFR-017)", async () => {
    let daemon: ChildProcess | undefined;
    const runner = new FakeRunner({ status: 1, stdout: "", stderr: "shutdown failed", timed_out: false });
    const result = await inSandbox(
      { ...ctx, job: { ...ctx.job, id: newId() } },
      runner,
      mirror,
      REPO_URL,
      (sandbox) => {
        daemon = fakeDaemon(sandbox.home);
        return Promise.resolve({ outcome: { kind: "done" } as const });
      },
    );
    expect(result.outcome.kind).toBe("done");
    expect(runner.specs.map((s) => s.args.join(" "))).toEqual(["daemon start", "daemon shutdown"]);
    expect(daemon?.pid).toBeDefined();
    expect(await gone(daemon?.pid)).toBe(true);
  });

  it("the first sandbox after startup sweeps sandboxes older than an hour, their processes and sockets", async () => {
    const sandboxes = join(root, "sandboxes");
    const stale = join(sandboxes, newId());
    mkdirSync(join(stale, "home"), { recursive: true });
    const daemon = fakeDaemon(join(stale, "home"));
    const old = new Date(performance.timeOrigin + performance.now() - 2 * 3_600_000);
    utimesSync(stale, old, old);
    resetSweep();
    const sandbox = await newSandbox();
    expect(existsSync(stale)).toBe(false);
    expect(await gone(daemon.pid)).toBe(true);
    expect(existsSync(sandbox.root)).toBe(true);
    expect(statSync(sandboxes).mode & 0o777).toBe(0o700);
    await sandbox.cleanup(false);
  });

  it("the daemon socket directory is the pinned CLI's /tmp/git-ai-d-<hash> for the sandbox HOME", () => {
    expect(daemonSocketDir("/var/lib/gitai/sandboxes/x/home")).toMatch(/^\/tmp\/git-ai-d-[0-9a-f]{16}$/);
  });

  it("stops only the processes of its own HOME: job1 never touches job10 or another HOME", async () => {
    const parent = mkdtempSync(join(root, "kill-"));
    const mine = fakeDaemon(join(parent, "job1", "home"));
    const prefixed = fakeDaemon(join(parent, "job10", "home"));
    const other = fakeDaemon(join(parent, "elsewhere", "home"));
    expect(await stopDaemons(ctx, join(parent, "job1", "home"))).toBe(1);
    expect(await gone(mine.pid)).toBe(true);
    expect(alive(prefixed.pid)).toBe(true);
    expect(alive(other.pid)).toBe(true);
    // a pid file whose start time does not match (a reused pid) is never signalled
    const stale = join(parent, "stale", "home");
    const dir = join(stale, ".git-ai", "internal", "daemon");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "daemon.pid.json"), JSON.stringify({ pid: other.pid, started_at_ns: 1e15 }));
    expect(await stopDaemons(ctx, stale)).toBe(0);
    expect(alive(other.pid)).toBe(true);
    for (const home of ["job10", "elsewhere"]) {
      await stopDaemons(ctx, join(parent, home, "home"));
    }
    expect(await gone(prefixed.pid)).toBe(true);
    expect(await gone(other.pid)).toBe(true);
  });

  it("the sweep skips foreign entries and symlinks, and its errors never fail Sandbox.create", async () => {
    const sandboxes = join(root, "sandboxes");
    const old = new Date(performance.timeOrigin + performance.now() - 2 * 3_600_000);
    const foreign = join(sandboxes, "lost+found");
    mkdirSync(foreign, { recursive: true });
    utimesSync(foreign, old, old);
    const target = mkdtempSync(join(root, "link-target-"));
    const link = join(sandboxes, newId());
    symlinkSync(target, link);
    // an old job sandbox the worker cannot remove (a directory it may not read)
    const unreadable = join(sandboxes, newId());
    mkdirSync(join(unreadable, "home", "locked", "inner"), { recursive: true });
    chmodSync(join(unreadable, "home", "locked"), 0o000);
    utimesSync(unreadable, old, old);
    resetSweep();
    const sandbox = await newSandbox();
    expect(existsSync(sandbox.root)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(target)).toBe(true);
    if (process.getuid?.() !== 0) {
      // root could remove it; any other user gets EACCES, which is logged and does not fail the create
      expect(logged.join("")).toContain("stale reconcile sandbox not swept");
    }
    await sandbox.cleanup(false);
    chmodSync(join(unreadable, "home", "locked"), 0o700);
    rmSync(unreadable, { recursive: true, force: true });
    rmSync(link, { force: true });
    rmSync(foreign, { recursive: true, force: true });
  });
});
