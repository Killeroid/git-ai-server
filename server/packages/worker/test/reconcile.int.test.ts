// T33 integration tests: `reconcile_merge` and `reconcile_sync` against Postgres of the test stack, real mirrors of bare
// repos in temp directories (fetched through `ensureFresh`, the GitHub token call answered by a stub `fetch`), real
// sandboxes, and a fake runner in place of the git-ai binary. The fake "uploads" a note by inserting the rows T14's
// ingest would write. Implements REC-002 to REC-006, REC-009, REC-012, REC-014 to REC-018, REC-020, ATT-003, FUN-001.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import type { RunOutput, RunSpec } from "@gitai/compat";
import {
  AppError,
  Secret,
  createLogger,
  newId,
  type JobOutcome,
  type Stores,
  type TestClock,
  type Uuid,
} from "@gitai/core";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GithubClient } from "../src/github/index.js";
import { reconcileMerge } from "../src/jobs/reconcile_merge.js";
import { reconcileSync } from "../src/jobs/reconcile_sync.js";
import type { JobCtx, JobHandler } from "../src/jobs/types.js";
import { ensureFresh } from "../src/mirrors.js";
import type { CiRunner, ReconcileDeps } from "../src/reconcile/index.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let root: string;
let remotes_root: string;
let mirrors_root: string;
let github: GithubClient;

beforeAll(async () => {
  env = await createTestEnv();
  root = mkdtempSync(join(tmpdir(), "t33-int-"));
  // the worker's service key (09 section 10 B2): the sandbox hands it to git-ai; the fake runner never uses it
  stores = {
    ...env.stores,
    config: {
      ...env.stores.config,
      gitai_service_api_key: new Secret("gai_T33intServiceKey000000000000000000000"),
    },
  };
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  remotes_root = join(root, "remotes");
  mirrors_root = join(root, "mirrors");
  mkdirSync(remotes_root);
  const tokenReply: typeof fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ token: "ghs_T33TOKEN", expires_at: "2099-01-01T00:00:00Z" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
  github = new GithubClient({
    app_id: "33",
    private_key_pem: PEM,
    api_base_url: "http://github.invalid",
    graphql_url: "http://github.invalid/graphql",
    git_url_template: `file://${remotes_root}/{full_name}.git`,
    fetch: tokenReply,
    clock,
  });
});

afterAll(async () => {
  await env.drop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  clock.set(NOW);
});

// ---- git -----------------------------------------------------------------------------------------------------------

const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@acme.test",
  GIT_COMMITTER_EMAIL: "dev@acme.test",
};

/** A work repo pushing to the bare remote `<remotes_root>/<full_name>.git`. */
class TestRepo {
  readonly work: string;
  readonly bare: string;

  constructor(full_name: string) {
    this.bare = join(remotes_root, `${full_name}.git`);
    mkdirSync(dirname(this.bare), { recursive: true });
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", this.bare], { env: GIT_ENV });
    this.work = mkdtempSync(join(root, "work-"));
    this.git(["init", "--quiet", "--initial-branch=main"]);
  }

  git(args: string[]): string {
    // a unique committer per repo keeps two tests from making the same SHA
    return execFileSync("git", args, {
      cwd: this.work,
      env: { ...GIT_ENV, GIT_COMMITTER_NAME: `Dev ${this.bare}` },
      encoding: "utf8",
    }).trim();
  }

  commit(files: Record<string, string>, message: string): string {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.work, path)), { recursive: true });
      writeFileSync(join(this.work, path), content);
    }
    this.git(["add", "-A"]);
    this.git(["commit", "--quiet", "-m", message]);
    return this.git(["rev-parse", "HEAD"]);
  }

  push(local: string, remote: string): void {
    this.git(["push", "--quiet", "--force", this.bare, `${local}:${remote}`]);
  }
}

function lines(n: number, prefix: string): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1)}\n`).join("");
}

// ---- rows ----------------------------------------------------------------------------------------------------------

let counter = 33_000;

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

async function newRepo(org: Uuid): Promise<{ id: Uuid; full_name: string; repo: TestRepo }> {
  const full_name = `acme/t33-${newId().slice(-8)}`;
  const installation = newId();
  counter += 1;
  await env.owner
    .insertInto("git_installations")
    .values({
      id: installation,
      org_id: org,
      provider: "github",
      external_id: String(counter),
      account_login: "acme",
    })
    .execute();
  const id = newId();
  await env.owner
    .insertInto("repos")
    .values({
      id,
      org_id: org,
      installation_id: installation,
      provider: "github",
      external_id: String(counter),
      full_name,
      url_normalized: `https://github.com/${full_name}`,
      url_key: `https://github.com/${full_name}`.toLowerCase(),
    })
    .execute();
  return { id, full_name, repo: new TestRepo(full_name) };
}

/** A note as T14's ingest stores it (one version per call). */
async function putNote(org: Uuid, sha: string, source: "client" | "server_reconcile"): Promise<void> {
  const existing = await env.owner
    .selectFrom("notes")
    .select("current_version")
    .where("org_id", "=", org)
    .where("commit_sha", "=", sha)
    .executeTakeFirst();
  const version = (existing?.current_version ?? 0) + 1;
  const content = `note ${sha} v${String(version)}`;
  const hash = `${sha.slice(0, 32)}${version.toString(16).padStart(32, "0")}`;
  if (existing === undefined) {
    await env.owner
      .insertInto("notes")
      .values({
        org_id: org,
        commit_sha: sha,
        current_version: version,
        content,
        content_sha256: hash,
        parse_status: "ok",
      })
      .execute();
  } else {
    await env.owner
      .updateTable("notes")
      .set({ current_version: version, content, content_sha256: hash })
      .where("org_id", "=", org)
      .where("commit_sha", "=", sha)
      .execute();
  }
  await env.owner
    .insertInto("note_versions")
    .values({
      org_id: org,
      commit_sha: sha,
      version,
      content,
      content_sha256: hash,
      principal_type: source === "client" ? "user" : "service",
      source,
      created_at: clock.now(),
    })
    .execute();
}

async function track(org: Uuid, repo_id: Uuid, sha: string, tracking: string): Promise<void> {
  await env.owner
    .insertInto("repo_commits")
    .values({ org_id: org, repo_id, commit_sha: sha, tracking })
    .onConflict((oc) => oc.columns(["org_id", "repo_id", "commit_sha"]).doUpdateSet({ tracking }))
    .execute();
}

interface Scenario {
  org: Uuid;
  repo_id: Uuid;
  repo: TestRepo;
  pr_id: Uuid;
  number: number;
  base: string;
  /** The default-branch tip the merge was pushed onto. */
  base_before: string;
  c1: string;
  c2: string;
  merge: string;
  /** The commits the merge created on main (oldest first). */
  created: string[];
}

type Method = "squash" | "rebase" | "merge";

/** A repo with `base` on main and a PR at c1 (40 AI lines), c2 (10 human lines), pushed to `refs/pull/<n>/head`. */
async function withPr(org: Uuid, state: "open" | "merged") {
  const { id: repo_id, repo } = await newRepo(org);
  const base = repo.commit({ "README.md": "base\n" }, "base");
  repo.push("main", "refs/heads/main");
  repo.git(["checkout", "--quiet", "-b", "feature"]);
  const c1 = repo.commit({ "src/app.py": lines(40, "ai") }, "c1");
  const c2 = repo.commit({ "src/util.py": lines(10, "human") }, "c2");
  counter += 1;
  const number = counter;
  repo.push("feature", `refs/pull/${String(number)}/head`);
  repo.git(["checkout", "--quiet", "main"]);
  const pr_id = newId();
  await env.owner
    .insertInto("pull_requests")
    .values({
      id: pr_id,
      org_id: org,
      repo_id,
      number,
      external_id: `pr-${pr_id}`,
      base_ref: "main",
      head_ref: "feature",
      head_sha: c2,
      base_sha: base,
      head_repo_full_name: null,
      state,
      opened_at: new Date(NOW.getTime() - 2 * HOUR_MS),
    })
    .execute();
  await env.owner
    .insertInto("pr_commits")
    .values([
      { org_id: org, pr_id, commit_sha: c1, position: 0 },
      { org_id: org, pr_id, commit_sha: c2, position: 1 },
    ])
    .execute();
  return { repo_id, repo, pr_id, number, base, c1, c2 };
}

async function noteBoth(org: Uuid, repo_id: Uuid, shas: string[]): Promise<void> {
  for (const sha of shas) {
    await putNote(org, sha, "client");
    await track(org, repo_id, sha, "tracked");
  }
}

/**
 * The PR merged into `main` the way GitHub does it, pushed, and recorded as T25 would: `pull_requests` (merged, with
 * the merge commit) and the merge `pushes` row. Both PR commits have client notes unless `notes` is false.
 */
async function merged(method: Method, opts: { notes?: boolean; push?: boolean } = {}): Promise<Scenario> {
  const org = await newOrg("t33");
  const p = await withPr(org, "merged");
  const { repo } = p;
  let base_before = p.base;
  if (method === "squash") {
    repo.git(["merge", "--quiet", "--squash", "feature"]);
    repo.git(["commit", "--quiet", "-m", "squash"]);
  } else if (method === "rebase") {
    base_before = repo.commit({ "other.txt": "unrelated\n" }, "unrelated");
    repo.git(["cherry-pick", p.c1, p.c2]);
  } else {
    repo.git(["merge", "--quiet", "--no-ff", "-m", "merge", "feature"]);
  }
  const merge = repo.git(["rev-parse", "HEAD"]);
  repo.push("main", "refs/heads/main");
  const created =
    method === "merge" ? [] : repo.git(["rev-list", "--reverse", merge, `^${base_before}`]).split("\n");
  await env.owner
    .updateTable("pull_requests")
    .set({ merge_commit_sha: merge, merged_at: NOW })
    .where("id", "=", p.pr_id)
    .execute();
  if (opts.push !== false) {
    await recordPush(org, p.repo_id, base_before, merge);
  }
  if (opts.notes !== false) {
    await noteBoth(org, p.repo_id, [p.c1, p.c2]);
  }
  return { org, ...p, base_before, merge, created };
}

async function recordPush(org: Uuid, repo_id: Uuid, before: string, after: string): Promise<void> {
  await env.owner
    .insertInto("pushes")
    .values({
      id: newId(),
      org_id: org,
      repo_id,
      delivery_id: `t33-${newId()}`,
      ref: "refs/heads/main",
      before_sha: before,
      after_sha: after,
      pushed_at: NOW,
    })
    .execute();
}

async function jobsOf(org: Uuid, kind: string): Promise<{ dedupe_key: string | null }[]> {
  return env.owner
    .selectFrom("jobs")
    .select("dedupe_key")
    .where("org_id", "=", org)
    .where("kind", "=", kind)
    .orderBy("dedupe_key")
    .execute();
}

/** Every row the merge job writes, for comparing two runs (REC-020). */
async function mergeRows(s: Scenario): Promise<unknown> {
  return {
    pr: await env.owner
      .selectFrom("pull_requests")
      .select(["merge_method", "updated_at"])
      .where("id", "=", s.pr_id)
      .executeTakeFirst(),
    landed: await env.owner
      .selectFrom("pr_landed_commits")
      .select(["commit_sha", "updated_at"])
      .where("pr_id", "=", s.pr_id)
      .orderBy("commit_sha")
      .execute(),
    commits: await env.owner
      .selectFrom("repo_commits")
      .selectAll()
      .where("repo_id", "=", s.repo_id)
      .orderBy("commit_sha")
      .execute(),
    versions: await env.owner
      .selectFrom("note_versions")
      .select(["commit_sha", "version"])
      .where("org_id", "=", s.org)
      .orderBy("commit_sha")
      .orderBy("version")
      .execute(),
  };
}

// ---- runner and context ---------------------------------------------------------------------------------------------

/**
 * Stands in for the git-ai binary: answers `ci local merge|sync` with `result`, and (when `upload` is set) stores a
 * `server_reconcile` note for each of those SHAs, as the daemon's upload through T14 would.
 */
class FakeRunner implements CiRunner {
  readonly specs: RunSpec[] = [];
  constructor(
    private readonly org: Uuid,
    private readonly result: RunOutput,
    private readonly upload: string[] = [],
    /** What `git-ai await` answers. */
    private readonly awaited: RunOutput = { status: 0, stdout: "", stderr: "", timed_out: false },
  ) {}

  async run(spec: RunSpec): Promise<RunOutput> {
    this.specs.push(spec);
    if (spec.args[0] === "await") {
      return this.awaited;
    }
    if (spec.args[0] !== "ci") {
      return { status: 0, stdout: "", stderr: "", timed_out: false };
    }
    for (const sha of this.upload) {
      const has = await env.owner
        .selectFrom("notes")
        .select("commit_sha")
        .where("org_id", "=", this.org)
        .where("commit_sha", "=", sha)
        .executeTakeFirst();
      if (has === undefined) {
        await putNote(this.org, sha, "server_reconcile");
      }
    }
    return this.result;
  }

  ci(): RunSpec[] {
    return this.specs.filter((s) => s.args[0] === "ci");
  }
}

const said = (line: string): RunOutput => ({
  status: 0,
  stdout: `progress\n${line}\n`,
  stderr: "",
  timed_out: false,
});

function deps(runner: CiRunner): ReconcileDeps {
  return { runner: () => runner, verify_poll_ms: 20, verify_timeout_ms: 300 };
}

function ctxFor(org: Uuid, kind: JobHandler["kind"], over: Partial<JobCtx> = {}): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root,
    log: stores.log,
    signal: new AbortController().signal,
    ...over,
  };
}

async function runMerge(s: Scenario, runner: CiRunner, over: Partial<JobCtx> = {}): Promise<JobOutcome> {
  return reconcileMerge(deps(runner)).run(ctxFor(s.org, "reconcile_merge", over), { pr_id: s.pr_id });
}

function sandboxes(): string[] {
  const dir = join(root, "sandboxes");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function refsOf(repo_id: Uuid): string {
  const mirror = Mirror.open(mirrors_root, repo_id);
  if (mirror === null) {
    throw AppError.internal("no mirror");
  }
  return execFileSync("git", ["for-each-ref"], { cwd: mirror.path, env: GIT_ENV, encoding: "utf8" });
}

// ---- reconcile_merge -----------------------------------------------------------------------------------------------

describe("reconcile_merge", () => {
  it("landed_commits_enqueue_attribution_fact: a squash records the squash commit, queues its facts once (REC-014, REC-016, ATT-003)", async () => {
    const s = await merged("squash");
    expect(s.created).toEqual([s.merge]);
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });

    const pr = await env.owner
      .selectFrom("pull_requests")
      .selectAll()
      .where("id", "=", s.pr_id)
      .executeTakeFirstOrThrow();
    expect(pr.merge_method).toBe("squash");
    const landed = await env.owner
      .selectFrom("pr_landed_commits")
      .select("commit_sha")
      .where("pr_id", "=", s.pr_id)
      .execute();
    expect(landed.map((r) => r.commit_sha)).toEqual([s.merge]);
    const row = await env.owner
      .selectFrom("repo_commits")
      .selectAll()
      .where("repo_id", "=", s.repo_id)
      .where("commit_sha", "=", s.merge)
      .executeTakeFirstOrThrow();
    expect([row.created_by_platform, row.landed, row.tracking]).toEqual([true, false, "pending"]);
    expect(await jobsOf(s.org, "attribution_fact")).toEqual([{ dedupe_key: `attr:${s.repo_id}:${s.merge}` }]);
    expect(await jobsOf(s.org, "pr_final")).toEqual([{ dedupe_key: `final:${s.pr_id}` }]);

    // REC-007: one CLI run with the merge's flags; --base-sha is the main tip before the merge
    const [ci] = runner.ci();
    expect(ci?.args.slice(0, 3)).toEqual(["ci", "local", "merge"]);
    expect(ci?.args[ci.args.indexOf("--merge-commit-sha") + 1]).toBe(s.merge);
    expect(ci?.args[ci.args.indexOf("--head-sha") + 1]).toBe(s.c2);
    expect(ci?.args[ci.args.indexOf("--base-sha") + 1]).toBe(s.base_before);
    expect(ci?.args).toContain("--skip-push");
    expect(runner.specs.map((x) => x.args.join(" "))).toEqual([
      "daemon start",
      ci?.args.join(" "),
      "await --timeout 120",
      "daemon shutdown",
    ]);

    // running again adds no job (the dedupe keys) and changes no row (REC-020)
    const before = await mergeRows(s);
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    expect(await jobsOf(s.org, "attribution_fact")).toHaveLength(1);
    expect(await mergeRows(s)).toEqual(before);
  });

  it("sandbox_removed_and_mirror_unchanged: the sandbox is gone after the run and the mirror's refs are untouched (REC-008)", async () => {
    const s = await merged("squash");
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    const refs = refsOf(s.repo_id);
    const job_id = newId();
    expect(
      await runMerge(s, runner, { job: { id: job_id, org_id: s.org, kind: "reconcile_merge" } }),
    ).toEqual({
      kind: "done",
    });
    // the run used its own sandbox under {MIRROR_ROOT}/../sandboxes/{job_id} and removed it
    expect(runner.ci().at(-1)?.cwd).toBe(join(root, "sandboxes", job_id, "repo"));
    expect(runner.ci().at(-1)?.home).toBe(join(root, "sandboxes", job_id, "home"));
    expect(sandboxes()).not.toContain(job_id);
    expect(existsSync(join(root, "sandboxes", job_id))).toBe(false);
    expect(refsOf(s.repo_id)).toBe(refs);
  });

  it("a rebase merge records the rewritten commits as created by the platform (REC-015, REC-016)", async () => {
    const s = await merged("rebase");
    expect(s.created).toHaveLength(2);
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    const pr = await env.owner
      .selectFrom("pull_requests")
      .select("merge_method")
      .where("id", "=", s.pr_id)
      .executeTakeFirstOrThrow();
    expect(pr.merge_method).toBe("rebase");
    const landed = await env.owner
      .selectFrom("pr_landed_commits")
      .select("commit_sha")
      .where("pr_id", "=", s.pr_id)
      .execute();
    expect(landed.map((r) => r.commit_sha).sort()).toEqual([...s.created].sort());
    const platform = await env.owner
      .selectFrom("repo_commits")
      .select("commit_sha")
      .where("repo_id", "=", s.repo_id)
      .where("created_by_platform", "=", true)
      .execute();
    expect(platform.map((r) => r.commit_sha).sort()).toEqual([...s.created].sort());
    expect(await jobsOf(s.org, "attribution_fact")).toHaveLength(2);
  });

  it("a merge commit runs no CLI and lands the PR's own commits (REC-012, REC-016, ATT-003)", async () => {
    const s = await merged("merge");
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): skipped simple merge (authorship preserved)"),
    );
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    expect(runner.specs).toEqual([]);
    const pr = await env.owner
      .selectFrom("pull_requests")
      .select("merge_method")
      .where("id", "=", s.pr_id)
      .executeTakeFirstOrThrow();
    expect(pr.merge_method).toBe("merge");
    const landed = await env.owner
      .selectFrom("pr_landed_commits")
      .select("commit_sha")
      .where("pr_id", "=", s.pr_id)
      .execute();
    expect(landed.map((r) => r.commit_sha).sort()).toEqual([s.c1, s.c2].sort());
    const platform = await env.owner
      .selectFrom("repo_commits")
      .select("commit_sha")
      .where("repo_id", "=", s.repo_id)
      .where("created_by_platform", "=", true)
      .execute();
    expect(platform).toEqual([]);
    expect(await jobsOf(s.org, "pr_final")).toEqual([{ dedupe_key: `final:${s.pr_id}` }]);
    expect(sandboxes()).toEqual([]);
  });

  it("parks on the first pending source commit with the merge-time deadline, then proceeds past it (REC-003, REC-005)", async () => {
    const s = await merged("squash", { notes: false });
    await putNote(s.org, s.c1, "client");
    await track(s.org, s.repo_id, s.c1, "tracked");
    await track(s.org, s.repo_id, s.c2, "pending");
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    clock.set(new Date(NOW.getTime() + 2 * HOUR_MS)); // a wake later does not move the deadline
    expect(await runMerge(s, runner)).toEqual({
      kind: "park",
      waiting_on: `note:${s.c2}`,
      deadline: new Date(NOW.getTime() + 24 * HOUR_MS),
    });
    expect(runner.specs).toEqual([]);
    expect(await jobsOf(s.org, "pr_final")).toEqual([]);
    // the sweep re-queued it with deadline_passed: pending counts as untracked and the CLI runs
    expect(await runMerge(s, runner, { deadline_passed: true })).toEqual({ kind: "done" });
    expect(runner.ci()).toHaveLength(1);
  });

  it("a note arriving for the pending commit lets the woken job run (REC-004)", async () => {
    const s = await merged("squash", { notes: false });
    await track(s.org, s.repo_id, s.c1, "pending");
    await track(s.org, s.repo_id, s.c2, "pending");
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    expect(await runMerge(s, runner)).toMatchObject({ kind: "park", waiting_on: `note:${s.c1}` });
    await putNote(s.org, s.c1, "client");
    expect(await runMerge(s, runner)).toMatchObject({ kind: "park", waiting_on: `note:${s.c2}` });
    await putNote(s.org, s.c2, "client");
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    expect(runner.ci()).toHaveLength(1);
  });

  it("all source commits untracked: no CLI, the new commit stays pending (REC-006)", async () => {
    const s = await merged("squash", { notes: false });
    await track(s.org, s.repo_id, s.c1, "untracked");
    await track(s.org, s.repo_id, s.c2, "untracked");
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    expect(runner.specs).toEqual([]);
    const row = await env.owner
      .selectFrom("repo_commits")
      .select(["tracking", "created_by_platform"])
      .where("repo_id", "=", s.repo_id)
      .where("commit_sha", "=", s.merge)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ tracking: "pending", created_by_platform: true });
    expect(await jobsOf(s.org, "pr_final")).toEqual([{ dedupe_key: `final:${s.pr_id}` }]);
  });

  it("a rebase merge waits for its push, then fails before the queue's max_attempts (09 section 10 D5)", async () => {
    const s = await merged("rebase", { push: false });
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    expect(await runMerge(s, runner)).toEqual({
      kind: "retry",
      after_ms: 60_000,
      reason: "merge push not recorded",
    });
    expect(await runMerge(s, runner, { attempt: 7 })).toMatchObject({ kind: "retry" });
    // max_attempts is 10: the job's own bound (8) is reached first, so it fails with its reason
    expect(await runMerge(s, runner, { attempt: 8 })).toEqual({
      kind: "fail",
      reason: "merge push not recorded",
    });
    expect(runner.specs).toEqual([]);
  });

  it("a lost push delivery: squash and merge-commit merges take the tip before the merge from the graph (D5)", async () => {
    const squash = await merged("squash", { push: false });
    const runner = new FakeRunner(
      squash.org,
      said("Local CI (merge): authorship rewritten successfully"),
      squash.created,
    );
    expect(await runMerge(squash, runner)).toEqual({ kind: "done" });
    const [ci] = runner.ci();
    expect(ci?.args[ci.args.indexOf("--base-sha") + 1]).toBe(squash.base_before);
    const landed = await env.owner
      .selectFrom("pr_landed_commits")
      .select("commit_sha")
      .where("pr_id", "=", squash.pr_id)
      .execute();
    expect(landed.map((r) => r.commit_sha)).toEqual([squash.merge]);

    const merge = await merged("merge", { push: false });
    expect(await runMerge(merge, new FakeRunner(merge.org, said("unused")))).toEqual({ kind: "done" });
    const pr = await env.owner
      .selectFrom("pull_requests")
      .select("merge_method")
      .where("id", "=", merge.pr_id)
      .executeTakeFirstOrThrow();
    expect(pr.merge_method).toBe("merge");
  });

  it("a merge commit whose PR commits GitHub never listed lands the commits it brought in (ATT-003)", async () => {
    const s = await merged("merge");
    await env.owner.deleteFrom("pr_commits").where("pr_id", "=", s.pr_id).execute();
    expect(await runMerge(s, new FakeRunner(s.org, said("unused")))).toEqual({ kind: "done" });
    const landed = await env.owner
      .selectFrom("pr_landed_commits")
      .select("commit_sha")
      .where("pr_id", "=", s.pr_id)
      .execute();
    expect(landed.map((r) => r.commit_sha).sort()).toEqual([s.c1, s.c2].sort());
  });

  it("a rebase whose second source commit is untracked waits only for the first new commit's note (REC-006, REC-009)", async () => {
    const s = await merged("rebase", { notes: false });
    await putNote(s.org, s.c1, "client");
    await track(s.org, s.repo_id, s.c1, "tracked");
    await track(s.org, s.repo_id, s.c2, "untracked");
    const [first, second] = s.created;
    // the CLI writes a note only where it had one to carry over
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      first === undefined ? [] : [first],
    );
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    const notes = await env.owner
      .selectFrom("notes")
      .select("commit_sha")
      .where("commit_sha", "in", s.created)
      .execute();
    expect(notes.map((r) => r.commit_sha)).toEqual([first]);
    expect(second).toBeDefined();
  });

  it("a failing fork run leaves no token or key in last_error or the logs", async () => {
    const s = await merged("merge");
    await env.owner
      .updateTable("pull_requests")
      .set({ head_repo_full_name: "alice/t33-fork" })
      .where("id", "=", s.pr_id)
      .execute();
    const token = `ghs_${"Tok3n".repeat(8)}`;
    const key = `gai_${"K3y0".repeat(10)}`;
    const stderr = `fatal: unable to access 'https://x-access-token:${token}@github.com/alice/t33-fork.git/': 403\nkey ${key}\n`;
    const runner = new FakeRunner(s.org, { status: 1, stdout: "", stderr, timed_out: false });
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString("utf8"));
        done();
      },
    });
    const outcome = await runMerge(s, runner, { attempt: 3, log: createLogger("t33-int", "debug", sink) });
    expect(outcome.kind).toBe("fail");
    const reason = outcome.kind === "fail" ? outcome.reason : "";
    expect(reason).toContain("git-ai ci exited with status 1");
    const ci = runner.ci()[0]?.args ?? [];
    expect(ci).toContain("--fork-clone-url");
    for (const secret of [token, key, "x-access-token", "ghs_T33TOKEN"]) {
      expect(reason).not.toContain(secret);
      expect(lines.join("")).not.toContain(secret);
    }
    // the kept sandbox of the failed job (APP_ENV=test)
    for (const dir of sandboxes()) {
      rmSync(join(root, "sandboxes", dir), { recursive: true, force: true });
    }
  });

  it("notes that never reach the server retry, then fail naming the SHAs (REC-009)", async () => {
    const s = await merged("squash");
    const runner = new FakeRunner(s.org, said("Local CI (merge): authorship rewritten successfully"));
    expect(await runMerge(s, runner)).toEqual({
      kind: "retry",
      after_ms: 120_000,
      reason: "notes not uploaded",
    });
    expect(await runMerge(s, runner, { attempt: 3 })).toEqual({
      kind: "fail",
      reason: `notes not uploaded: ${s.merge}`,
    });
    expect(await jobsOf(s.org, "pr_final")).toEqual([]);
    // a failed job keeps its sandbox under APP_ENV=test (for debugging); the retry above removed its own
    const kept = sandboxes();
    expect(kept).toHaveLength(1);
    for (const dir of kept) {
      rmSync(join(root, "sandboxes", dir), { recursive: true, force: true });
    }
  });

  it("after no_authorship_available the daemon still gets to upload; a failing await retries (REC-009)", async () => {
    const s = await merged("rebase");
    const none = said("Local CI (merge): no AI authorship to track (pre-git-ai commits or human-only code)");
    const ok = new FakeRunner(s.org, none);
    expect(await runMerge(s, ok)).toEqual({ kind: "done" });
    expect(ok.specs.map((x) => x.args[0])).toEqual(["daemon", "ci", "await", "daemon"]);

    const failing = new FakeRunner(s.org, none, [], {
      status: 1,
      stdout: "",
      stderr: "daemon gone",
      timed_out: false,
    });
    expect(await runMerge(s, failing)).toEqual({
      kind: "retry",
      after_ms: 120_000,
      reason: "git-ai await failed",
    });
    expect(await runMerge(s, failing, { attempt: 3 })).toEqual({
      kind: "fail",
      reason: "git-ai await failed after no_authorship_available",
    });
    const timedOut = new FakeRunner(s.org, none, [], { status: -1, stdout: "", stderr: "", timed_out: true });
    expect(await runMerge(s, timedOut)).toMatchObject({ kind: "retry", reason: "git-ai await failed" });
    for (const dir of sandboxes()) {
      rmSync(join(root, "sandboxes", dir), { recursive: true, force: true }); // the failed job's kept sandbox
    }
  });

  it("a CLI timeout is retried, not done (NFR-017, REC-008 AC2)", async () => {
    const s = await merged("squash");
    const runner = new FakeRunner(s.org, { status: -1, stdout: "", stderr: "", timed_out: true });
    expect(await runMerge(s, runner)).toMatchObject({ kind: "retry", after_ms: 300_000 });
    expect(runner.specs.map((x) => x.args[0])).toEqual(["daemon", "ci", "daemon"]);
    expect(sandboxes()).toEqual([]);
  });

  it("a PR that is not merged, or not in the job's org, changes nothing", async () => {
    const s = await merged("squash");
    const runner = new FakeRunner(
      s.org,
      said("Local CI (merge): authorship rewritten successfully"),
      s.created,
    );
    const other = await newOrg("t33-other");
    expect(
      await reconcileMerge(deps(runner)).run(ctxFor(other, "reconcile_merge"), { pr_id: s.pr_id }),
    ).toEqual({
      kind: "done",
    });
    await env.owner.updateTable("pull_requests").set({ state: "open" }).where("id", "=", s.pr_id).execute();
    expect(await runMerge(s, runner)).toEqual({ kind: "done" });
    expect(runner.specs).toEqual([]);
    const pr = await env.owner
      .selectFrom("pull_requests")
      .select("merge_method")
      .where("id", "=", s.pr_id)
      .executeTakeFirstOrThrow();
    expect(pr.merge_method).toBeNull();
    expect(await jobsOf(other, "pr_final")).toEqual([]);
  });
});

// ---- reconcile_sync ------------------------------------------------------------------------------------------------

describe("reconcile_sync", () => {
  /** An open PR at c1, c2 with notes on both. */
  async function opened(): Promise<{ org: Uuid } & Awaited<ReturnType<typeof withPr>>> {
    const org = await newOrg("t33-sync");
    const p = await withPr(org, "open");
    await noteBoth(org, p.repo_id, [p.c1, p.c2]);
    return { org, ...p };
  }

  async function runSync(
    s: { org: Uuid; pr_id: Uuid },
    runner: CiRunner,
    previous: string,
    head: string,
  ): Promise<JobOutcome> {
    return reconcileSync(deps(runner)).run(ctxFor(s.org, "reconcile_sync"), {
      pr_id: s.pr_id,
      previous_head_sha: previous,
      head_sha: head,
    });
  }

  it("an ordinary push queues the snapshot without a sandbox or the note gate (REC-018 AC2, FUN-001)", async () => {
    const s = await opened();
    s.repo.git(["checkout", "--quiet", "feature"]);
    const c3 = s.repo.commit({ "src/more.py": "more\n" }, "c3");
    s.repo.push("feature", `refs/pull/${String(s.number)}/head`);
    await track(s.org, s.repo_id, c3, "pending"); // its note has not arrived: no parking for an ordinary push
    const runner = new FakeRunner(s.org, said("Local CI (sync): skipped fast-forward merge"));
    expect(await runSync(s, runner, s.c2, c3)).toEqual({ kind: "done" });
    expect(runner.specs).toEqual([]);
    expect(sandboxes()).toEqual([]);
    expect(await jobsOf(s.org, "pr_snapshot")).toEqual([{ dedupe_key: `snap:${s.pr_id}:${c3}` }]);
    // idempotent: a second run queues nothing new
    expect(await runSync(s, runner, s.c2, c3)).toEqual({ kind: "done" });
    expect(await jobsOf(s.org, "pr_snapshot")).toHaveLength(1);
  });

  it("a rebased head runs ci local sync, confirms the notes and queues the snapshot (REC-018 AC1, FUN-001)", async () => {
    const s = await opened();
    // main moves on; the PR is rebased onto it (same patches, new SHAs)
    s.repo.git(["checkout", "--quiet", "main"]);
    const main2 = s.repo.commit({ "other.txt": "unrelated\n" }, "main moves");
    s.repo.push("main", "refs/heads/main");
    s.repo.git(["checkout", "--quiet", "-B", "rebased", main2]);
    s.repo.git(["cherry-pick", s.c1, s.c2]);
    const head = s.repo.git(["rev-parse", "HEAD"]);
    const rewritten = s.repo.git(["rev-list", "--reverse", head, `^${main2}`]).split("\n");
    // the mirror saw the old head before the force-push (an earlier sync or snapshot fetched it)
    const runner = new FakeRunner(
      s.org,
      said("Local CI (sync): authorship rewritten successfully for 2 rebased commits"),
      rewritten,
    );
    await ensureFresh(ctxFor(s.org, "reconcile_sync"), s.repo_id, s.c2, 0);
    s.repo.push("rebased", `refs/pull/${String(s.number)}/head`);

    expect(await runSync(s, runner, s.c2, head)).toEqual({ kind: "done" });
    const [ci] = runner.ci();
    expect(ci?.args).toEqual([
      "ci",
      "local",
      "sync",
      "--previous-head-sha",
      s.c2,
      "--head-sha",
      head,
      "--base-ref",
      "main",
      "--base-sha",
      main2,
      "--skip-push",
    ]);
    expect(await jobsOf(s.org, "pr_snapshot")).toEqual([{ dedupe_key: `snap:${s.pr_id}:${head}` }]);
    expect(sandboxes()).toEqual([]);
  });

  it("a previous head the mirror never saw: snapshot only", async () => {
    const s = await opened();
    const runner = new FakeRunner(s.org, said("Local CI (sync): skipped fast-forward merge"));
    expect(await runSync(s, runner, "f".repeat(40), s.c2)).toEqual({ kind: "done" });
    expect(runner.specs).toEqual([]);
    expect(await jobsOf(s.org, "pr_snapshot")).toEqual([{ dedupe_key: `snap:${s.pr_id}:${s.c2}` }]);
  });
});
