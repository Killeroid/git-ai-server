// T29 integration tests for `production_mark` against Postgres and ClickHouse of the test stack. Remotes are bare repos
// built with the git CLI (argument arrays) and fetched through the real `ensureFresh` (the GitHub token call is answered
// by a stub `fetch`); landed commits are `repo_commits` rows and AI lines are `fact_landed_attribution` rows.
// Implements PRD-001, PRD-002, PRD-003, PRD-009, PRD-010.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AppError,
  ch,
  db,
  jobs,
  newId,
  type JsonValue,
  type Stores,
  type TestClock,
  type Uuid,
} from "@gitai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GithubClient } from "../src/github/index.js";
import { ensureFresh } from "../src/mirrors.js";
import { effectiveProvider, handler, limits } from "../src/jobs/production_mark.js";
import type { JobCtx, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const T1 = new Date("2026-11-20T10:00:00.000Z");
const T2 = new Date("2026-11-21T10:00:00.000Z");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let root: string;
let remotes_root: string;
let github: GithubClient;
let counter = 29_000;

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  root = mkdtempSync(join(tmpdir(), "t29-mark-"));
  remotes_root = join(root, "remotes");
  mkdirSync(remotes_root);
  const tokenReply: typeof fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ token: "ghs_T29TOKEN", expires_at: "2099-01-01T00:00:00Z" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
  github = new GithubClient({
    app_id: "29",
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

const BASE_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

class TestRepo {
  readonly work: string;
  readonly bare: string;
  #n = 0;

  constructor(readonly full_name: string) {
    this.bare = join(remotes_root, `${full_name}.git`);
    mkdirSync(dirname(this.bare), { recursive: true });
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", this.bare], { env: BASE_ENV });
    this.work = mkdtempSync(join(root, "work-"));
    this.git(["init", "--quiet", "--initial-branch=main"]);
  }

  git(args: string[]): string {
    return execFileSync("git", args, {
      cwd: this.work,
      env: {
        ...BASE_ENV,
        GIT_AUTHOR_NAME: "Dev",
        GIT_AUTHOR_EMAIL: "dev@acme.test",
        GIT_COMMITTER_NAME: `Dev ${this.bare}`,
        GIT_COMMITTER_EMAIL: "dev@acme.test",
        GIT_AUTHOR_DATE: "2026-11-01T09:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-01T09:00:00Z",
      },
      encoding: "utf8",
    }).trim();
  }

  commit(): string {
    this.#n += 1;
    writeFileSync(join(this.work, `f${String(this.#n)}.txt`), `${String(this.#n)}\n`);
    this.git(["add", "-A"]);
    this.git(["commit", "--quiet", "-m", `commit ${String(this.#n)}`]);
    return this.git(["rev-parse", "HEAD"]);
  }

  push(): void {
    this.git(["push", "--quiet", "--force", this.bare, "main:refs/heads/main"]);
  }
}

// ---- rows ----------------------------------------------------------------------------------------------------------

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

async function newRepo(org: Uuid, name = "alpha"): Promise<{ id: Uuid; git: TestRepo }> {
  const full_name = `acme/${name}-${newId().slice(-8)}`;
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
  return { id, git: new TestRepo(full_name) };
}

async function landed(
  org: Uuid,
  repo: Uuid,
  sha: string,
  landed = true,
  tracking: "tracked" | "pending" | "merge" | "automation" = "pending",
  landed_at: Date = NOW,
): Promise<void> {
  await env.owner
    .insertInto("repo_commits")
    .values({
      org_id: org,
      repo_id: repo,
      commit_sha: sha,
      landed,
      landed_at: landed ? landed_at : null,
      tracking,
    })
    .execute();
}

async function aiFact(org: Uuid, repo: Uuid, sha: string, lines: number): Promise<void> {
  await ch.insertRows(stores, "fact_landed_attribution", [
    {
      org_id: org,
      repo_id: repo,
      commit_sha: sha,
      landed_at: NOW.toISOString(),
      pr_id: null,
      commit_class: "tracked",
      author_person_id: null,
      origin_kind: "ai",
      session_key: "s_t29",
      agent: "claude",
      model: "",
      lines,
      sloc: lines,
      computed_at: NOW.toISOString(),
    },
  ]);
}

interface DeploymentOpts {
  provider?: "github_deployments" | "release_tag";
  environment?: string;
  succeeded_at?: Date | null;
  status?: string | null;
  is_production?: boolean;
}

/** A deployment of `sha` with one status row of the given state (default `success` at `succeeded_at`). */
async function deployment(
  org: Uuid,
  repo: Uuid,
  sha: string,
  at: Date,
  o: DeploymentOpts = {},
): Promise<Uuid> {
  const id = newId();
  counter += 1;
  await env.owner
    .insertInto("deployments")
    .values({
      id,
      org_id: org,
      repo_id: repo,
      provider: o.provider ?? "github_deployments",
      external_id: String(counter),
      sha,
      environment: o.environment ?? "production",
      is_production: o.is_production ?? true,
      created_at: at,
      succeeded_at: o.succeeded_at === undefined ? null : o.succeeded_at,
    })
    .execute();
  if (o.status !== null) {
    await env.owner
      .insertInto("deployment_statuses")
      .values({
        org_id: org,
        github_status_id: String(counter),
        deployment_id: id,
        state: o.status ?? "success",
        created_at: at,
      })
      .execute();
  }
  return id;
}

async function inProduction(repo: Uuid, sha: string): Promise<Date | null> {
  const row = await env.owner
    .selectFrom("repo_commits")
    .select("in_production_at")
    .where("repo_id", "=", repo)
    .where("commit_sha", "=", sha)
    .executeTakeFirstOrThrow();
  return row.in_production_at;
}

async function counts(id: Uuid): Promise<[number | null, number | null]> {
  const row = await env.owner
    .selectFrom("deployments")
    .select(["commits_released", "ai_lines_released", "succeeded_at"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return [row.commits_released, row.ai_lines_released];
}

function run(
  org: Uuid,
  repo_id: Uuid,
  deployment_id: Uuid,
  attempt = 0,
  signal = new AbortController().signal,
): Promise<JobOutcome> {
  return runRaw(org, { repo_id, deployment_id }, attempt, signal);
}

function ctxFor(org: Uuid | null, attempt: number, signal: AbortSignal): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind: "production_mark" },
    attempt,
    deadline_passed: false,
    github,
    mirrors_root: join(root, "mirrors"),
    log: stores.log,
    signal,
  };
}

function runRaw(
  org: Uuid | null,
  payload: JsonValue,
  attempt = 0,
  signal = new AbortController().signal,
): Promise<JobOutcome> {
  return handler.run(ctxFor(org, attempt, signal), payload);
}

/** Org, repo and three landed commits C1, C2, C3 on main; C1 carries 12 AI lines. */
async function scenario(): Promise<{ org: Uuid; repo: Uuid; git: TestRepo; c: [string, string, string] }> {
  const org = await newOrg("t29");
  const { id: repo, git } = await newRepo(org);
  const c: [string, string, string] = [git.commit(), git.commit(), git.commit()];
  git.push();
  for (const sha of c) {
    await landed(org, repo, sha);
  }
  await aiFact(org, repo, c[0], 12);
  return { org, repo, git, c };
}

// ---- tests ---------------------------------------------------------------------------------------------------------

describe("effectiveProvider", () => {
  it("effective_provider_repo_overrides_org", async () => {
    const org = await newOrg("t29-prov");
    const { id: repo } = await newRepo(org);
    const { id: other } = await newRepo(org, "other");
    await env.owner
      .insertInto("repo_production_config")
      .values([
        {
          id: newId(),
          org_id: org,
          repo_id: null,
          provider: "branch",
          params: JSON.stringify({ branch: "prod" }),
        },
        { id: newId(), org_id: org, repo_id: repo, provider: "release_tag", params: "{}" },
      ])
      .execute();
    const forRepo = await db.withOrg(stores, org, (tx) => effectiveProvider(tx, org, repo));
    expect(forRepo).toEqual({ provider: "release_tag", params: {} });
    const forOther = await db.withOrg(stores, org, (tx) => effectiveProvider(tx, org, other));
    expect(forOther).toEqual({ provider: "branch", params: { branch: "prod" } });
  });

  it("effective_provider_default_github", async () => {
    const org = await newOrg("t29-default");
    const { id: repo } = await newRepo(org);
    const got = await db.withOrg(stores, org, (tx) => effectiveProvider(tx, org, repo));
    expect(got).toEqual({ provider: "github_deployments", params: {} });
  });

  it("another org's configuration is never seen (ORG-001)", async () => {
    const a = await newOrg("t29-a");
    const b = await newOrg("t29-b");
    const { id: repoB } = await newRepo(b);
    await env.owner
      .insertInto("repo_production_config")
      .values({ id: newId(), org_id: a, repo_id: null, provider: "branch", params: "{}" })
      .execute();
    const got = await db.withOrg(stores, b, (tx) => effectiveProvider(tx, b, repoB));
    expect(got.provider).toBe("github_deployments");
  });
});

describe("production_mark job", () => {
  it("first deploy marks the released landed commits and counts them (PRD-009, PRD-010)", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[1], T1);
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toEqual(T1);
    expect(await inProduction(repo, c[1])).toEqual(T1);
    expect(await inProduction(repo, c[2])).toBeNull();
    expect(await counts(d)).toEqual([2, 12]);
    const row = await env.owner
      .selectFrom("deployments")
      .select("succeeded_at")
      .where("id", "=", d)
      .executeTakeFirstOrThrow();
    expect(row.succeeded_at).toEqual(T1);
  });

  it("a second deploy marks only what is new and keeps the first time (PRD-009)", async () => {
    const { org, repo, c } = await scenario();
    const first = await deployment(org, repo, c[1], T1);
    await run(org, repo, first);
    const second = await deployment(org, repo, c[2], T2);
    expect(await run(org, repo, second)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toEqual(T1);
    expect(await inProduction(repo, c[2])).toEqual(T2);
    expect(await counts(second)).toEqual([1, 0]);
    expect(await counts(first)).toEqual([2, 12]);
  });

  it("running twice changes nothing the second time (idempotency)", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[1], T1);
    await run(org, repo, d);
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toEqual(T1);
    expect(await counts(d)).toEqual([2, 12]);
  });

  it("a rollback to an older sha marks nothing new and records 0", async () => {
    const { org, repo, c } = await scenario();
    await run(org, repo, await deployment(org, repo, c[2], T1));
    const back = await deployment(org, repo, c[0], T2);
    await run(org, repo, back);
    expect(await inProduction(repo, c[0])).toEqual(T1);
    expect(await counts(back)).toEqual([0, 0]);
  });

  it("a staging deployment marks nothing and is not production (PRD-003)", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[1], T1, { environment: "staging", is_production: false });
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toBeNull();
    expect(await counts(d)).toEqual([null, null]);
  });

  it("the environment is recomputed from the setting, case-insensitively (PRD-003)", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[0], T1, { environment: "Production", is_production: false });
    await run(org, repo, d);
    expect(await inProduction(repo, c[0])).toEqual(T1);
    const row = await env.owner
      .selectFrom("deployments")
      .select("is_production")
      .where("id", "=", d)
      .executeTakeFirstOrThrow();
    expect(row.is_production).toBe(true);
  });

  it("a failed status never marks commits", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[1], T1, { status: "failure" });
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toBeNull();
    expect(await counts(d)).toEqual([null, null]);
  });

  it("a provider other than the configured one marks nothing (PRD-002)", async () => {
    const { org, repo, c } = await scenario();
    await env.owner
      .insertInto("repo_production_config")
      .values({ id: newId(), org_id: org, repo_id: repo, provider: "release_tag", params: "{}" })
      .execute();
    const d = await deployment(org, repo, c[1], T1);
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toBeNull();
  });

  it("another provider's deployment marks when it is the configured one (T38 reuse)", async () => {
    const { org, repo, c } = await scenario();
    await env.owner
      .insertInto("repo_production_config")
      .values({ id: newId(), org_id: org, repo_id: repo, provider: "release_tag", params: "{}" })
      .execute();
    const d = await deployment(org, repo, c[1], T1, {
      provider: "release_tag",
      succeeded_at: T1,
      status: null,
    });
    await run(org, repo, d);
    expect(await inProduction(repo, c[1])).toEqual(T1);
    expect(await counts(d)).toEqual([2, 12]);
  });

  it("commits that are not landed, or of another org, stay unmarked", async () => {
    const { org, repo, git, c } = await scenario();
    const extra = git.commit();
    git.push();
    await landed(org, repo, extra, false);
    const other = await newOrg("t29-other");
    await landed(other, repo, c[0]); // the same commit as another org's row: it must stay untouched
    const d = await deployment(org, repo, extra, T1);
    const outcome = await run(org, repo, d);
    expect(outcome).toEqual({ kind: "done" });
    expect(await inProduction(repo, extra)).toBeNull();
    const rows = await env.owner
      .selectFrom("repo_commits")
      .select(["org_id", "in_production_at"])
      .where("commit_sha", "=", c[0])
      .execute();
    expect(rows.find((r) => r.org_id === other)?.in_production_at ?? null).toBeNull();
    expect(rows.find((r) => r.org_id === org)?.in_production_at).toEqual(T1);
  });

  it("a commit without a repo_commits row yet marks the rest and retries, then gives up (landed scan behind)", async () => {
    const org = await newOrg("t29-behind");
    const { id: repo, git } = await newRepo(org);
    const [a, b] = [git.commit(), git.commit()];
    git.push();
    await landed(org, repo, a);
    const d = await deployment(org, repo, b, T1);
    expect(await run(org, repo, d)).toEqual({
      kind: "retry",
      after_ms: 600_000,
      reason: "landed scan behind",
    });
    expect(await inProduction(repo, a)).toEqual(T1);
    expect(await counts(d)).toEqual([1, 0]);
    await landed(org, repo, b);
    expect(await run(org, repo, d, 1)).toEqual({ kind: "done" });
    expect(await inProduction(repo, b)).toEqual(T1);
    expect(await counts(d)).toEqual([2, 0]);
    // the sixth retry is the last: a persistently missing commit ends in done
    const gone = await deployment(org, repo, git.commit(), T2);
    git.push();
    expect(await run(org, repo, gone, 6)).toEqual({ kind: "done" });
  });

  it("an unknown deployment retries, then fails at attempt 5", async () => {
    const { org, repo } = await scenario();
    const missing = newId();
    expect(await run(org, repo, missing)).toEqual({
      kind: "retry",
      after_ms: 30_000,
      reason: "deployment not found",
    });
    expect(await run(org, repo, missing, 5)).toEqual({ kind: "fail", reason: "deployment not found" });
  });

  it("a sha missing from the mirror retries, then fails at attempt 5", async () => {
    const { org, repo } = await scenario();
    const d = await deployment(org, repo, "f".repeat(40), T1);
    expect(await run(org, repo, d)).toEqual({
      kind: "retry",
      after_ms: 120_000,
      reason: "deployment sha not in mirror",
    });
    expect(await run(org, repo, d, 5)).toEqual({ kind: "fail", reason: "deployment sha not in mirror" });
  });

  it("an invalid payload fails", async () => {
    const outcome = await runRaw(await newOrg("t29-bad"), { repo_id: "nope" });
    expect(outcome.kind).toBe("fail");
  });

  it("a deployment of another org is not found (ORG-001)", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[1], T1);
    const stranger = await newOrg("t29-stranger");
    expect(await run(stranger, repo, d)).toEqual({
      kind: "retry",
      after_ms: 30_000,
      reason: "deployment not found",
    });
    expect(await inProduction(repo, c[0])).toBeNull();
  });
  it("many commits across chunk boundaries are all marked and counted (small chunk sizes)", async () => {
    const org = await newOrg("t29-many");
    const { id: repo, git } = await newRepo(org);
    const shas = Array.from({ length: 11 }, () => git.commit());
    git.push();
    for (const [i, sha] of shas.entries()) {
      await landed(org, repo, sha, true, "tracked");
      await aiFact(org, repo, sha, i + 1);
    }
    const saved = { ...limits };
    Object.assign(limits, { update: 3, facts: 2, page: 4 }); // 11 commits: 4 update chunks, 3 pages, 6 fact chunks
    try {
      const d = await deployment(org, repo, shas[10] ?? "", T1);
      expect(await run(org, repo, d)).toEqual({ kind: "done" });
      expect(await counts(d)).toEqual([11, 66]);
      for (const sha of shas) {
        expect(await inProduction(repo, sha)).toEqual(T1);
      }
    } finally {
      Object.assign(limits, saved);
    }
  });

  it("an unknown previous sha is skipped and everything reachable is released", async () => {
    const { org, repo, c } = await scenario();
    await deployment(org, repo, "a".repeat(40), T1, { succeeded_at: T1 });
    const d = await deployment(org, repo, c[1], T2);
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toEqual(T2);
    expect(await counts(d)).toEqual([2, 12]);
  });

  it("the recount repairs ai_lines_released when facts arrive late, and finishes at the bound", async () => {
    const org = await newOrg("t29-late");
    const { id: repo, git } = await newRepo(org);
    const [a, b] = [git.commit(), git.commit()];
    git.push();
    await landed(org, repo, a, true, "tracked");
    await landed(org, repo, b, true, "tracked");
    await aiFact(org, repo, a, 5);
    const d = await deployment(org, repo, b, T1);
    expect(await run(org, repo, d)).toEqual({
      kind: "retry",
      after_ms: 600_000,
      reason: "attribution facts behind",
    });
    expect(await counts(d)).toEqual([2, 5]);
    await aiFact(org, repo, b, 7);
    expect(await run(org, repo, d, 1)).toEqual({ kind: "done" });
    expect(await counts(d)).toEqual([2, 12]);
    await run(org, repo, d, 2); // a re-run of a finished deployment recomputes with `=`, never adds
    expect(await counts(d)).toEqual([2, 12]);
    // facts that never come: the best count is written and the job finishes
    const c2 = git.commit();
    git.push();
    await landed(org, repo, c2, true, "tracked");
    const later = await deployment(org, repo, c2, T2);
    expect(await run(org, repo, later, 8)).toEqual({ kind: "done" });
    expect(await counts(later)).toEqual([1, 0]);
  });

  it("an earlier unprocessed deployment is waited for, then this one counts only what is new (out of order)", async () => {
    const { org, repo, c } = await scenario();
    const a = await deployment(org, repo, c[1], T1, { succeeded_at: T1 });
    const b = await deployment(org, repo, c[2], T2);
    await db.withOrg(stores, org, async (tx) => {
      await jobs.enqueue(tx, org, jobs.newJob.productionMark(repo, a), NOW);
      await jobs.enqueue(tx, org, jobs.newJob.productionMark(repo, b), NOW);
    });
    // B runs while A (earlier, queued, not processed) is waiting
    expect(await run(org, repo, b)).toEqual({
      kind: "retry",
      after_ms: 120_000,
      reason: "an earlier production deployment is not processed yet",
    });
    expect(await inProduction(repo, c[2])).toBeNull();
    expect(await run(org, repo, a)).toEqual({ kind: "done" });
    expect(await run(org, repo, b)).toEqual({ kind: "done" });
    expect(await inProduction(repo, c[0])).toEqual(T1);
    expect(await inProduction(repo, c[2])).toEqual(T2);
    expect(await counts(a)).toEqual([2, 12]);
    expect(await counts(b)).toEqual([1, 0]);
  });

  it("the wait for an earlier deployment is bounded: at attempt 5 it proceeds", async () => {
    const { org, repo, c } = await scenario();
    const a = await deployment(org, repo, c[0], T1, { succeeded_at: T1 });
    const b = await deployment(org, repo, c[2], T2);
    await db.withOrg(stores, org, (tx) => jobs.enqueue(tx, org, jobs.newJob.productionMark(repo, a), NOW));
    expect(await run(org, repo, b, 5)).toEqual({ kind: "done" });
  });

  it("an abort between marking chunks leaves no commit marked and no count (atomic marking)", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[2], T1);
    // the mirror is fetched first, so only the marking loop reads the signal
    await ensureFresh(ctxFor(org, 0, new AbortController().signal), repo, c[2], 600_000);
    const controller = new AbortController();
    let reads = 0;
    Object.defineProperty(controller.signal, "aborted", {
      get() {
        reads += 1;
        return reads > 1; // the first chunk is marked, the second check aborts
      },
    });
    const saved = limits.update;
    limits.update = 1;
    try {
      const outcome = await run(org, repo, d, 0, controller.signal);
      expect(outcome.kind).toBe("retry");
    } finally {
      limits.update = saved;
    }
    for (const sha of c) {
      expect(await inProduction(repo, sha)).toBeNull();
    }
    expect(await counts(d)).toEqual([null, null]);
  });

  it("a malformed deployment sha fails instead of retrying", async () => {
    const { org, repo } = await scenario();
    const d = await deployment(org, repo, "not a sha", T1);
    expect(await run(org, repo, d)).toEqual({ kind: "fail", reason: "invalid deployment sha" });
  });
  it("two deployments with the same succeeded_at are totally ordered and never double count", async () => {
    const { org, repo, c } = await scenario();
    const a = await deployment(org, repo, c[1], T1, { succeeded_at: T1 });
    const b = await deployment(org, repo, c[2], T1, { succeeded_at: T1 });
    await db.withOrg(stores, org, async (tx) => {
      await jobs.enqueue(tx, org, jobs.newJob.productionMark(repo, a), NOW);
      await jobs.enqueue(tx, org, jobs.newJob.productionMark(repo, b), NOW);
    });
    // ids are time-ordered: a < b, so b waits for a although both succeeded at the same instant
    expect(await run(org, repo, b)).toMatchObject({ kind: "retry" });
    expect(await run(org, repo, a)).toEqual({ kind: "done" });
    expect(await run(org, repo, b)).toEqual({ kind: "done" });
    expect(await counts(a)).toEqual([2, 12]);
    expect(await counts(b)).toEqual([1, 0]);
    await run(org, repo, a);
    await run(org, repo, b);
    expect(await counts(a)).toEqual([2, 12]);
    expect(await counts(b)).toEqual([1, 0]);
    const owner = await env.owner
      .selectFrom("repo_commits")
      .select(["commit_sha", "in_production_deployment_id"])
      .where("repo_id", "=", repo)
      .execute();
    expect(new Map(owner.map((r) => [r.commit_sha, r.in_production_deployment_id]))).toEqual(
      new Map([
        [c[0], a],
        [c[1], a],
        [c[2], b],
      ]),
    );
  });

  it("a marked commit that is un-landed later is still counted and never waited for", async () => {
    const { org, repo, c } = await scenario();
    const d = await deployment(org, repo, c[1], T1);
    await run(org, repo, d);
    await env.owner
      .updateTable("repo_commits")
      .set({ landed: false, tracking: "tracked" })
      .where("repo_id", "=", repo)
      .where("commit_sha", "=", c[1])
      .execute();
    expect(await run(org, repo, d, 1)).toEqual({ kind: "done" });
    expect(await counts(d)).toEqual([2, 12]);
  });

  it("zero-line, merge, pending and automation commits are not waited for; a queued fact job is", async () => {
    const org = await newOrg("t29-wait");
    const { id: repo, git } = await newRepo(org);
    const old = new Date(NOW.getTime() - 3_600_000);
    const shas = [git.commit(), git.commit(), git.commit(), git.commit()];
    git.push();
    await landed(org, repo, shas[0] ?? "", true, "tracked", old); // pure deletion: tracked, no fact rows, old
    await landed(org, repo, shas[1] ?? "", true, "merge"); // fresh but a merge commit
    await landed(org, repo, shas[2] ?? "", true, "pending"); // fresh but pending
    await landed(org, repo, shas[3] ?? "", true, "automation"); // fresh but automation
    const d = await deployment(org, repo, shas[3] ?? "", T1);
    expect(await run(org, repo, d)).toEqual({ kind: "done" });
    expect(await counts(d)).toEqual([4, 0]);
    // a fact job queued for the old zero-line commit makes it expected; a finished one does not
    await db.withOrg(stores, org, (tx) =>
      jobs.enqueue(tx, org, jobs.newJob.attributionFact(repo, shas[0] ?? ""), NOW),
    );
    expect(await run(org, repo, d, 1)).toEqual({
      kind: "retry",
      after_ms: 600_000,
      reason: "attribution facts behind",
    });
    await env.owner
      .updateTable("jobs")
      .set({ status: "done" })
      .where("kind", "=", "attribution_fact")
      .execute();
    expect(await run(org, repo, d, 2)).toEqual({ kind: "done" });
  });

  it("another org's facts for the same repo and sha are neither counted nor taken as the commit's own", async () => {
    const org = await newOrg("t29-scope");
    const other = await newOrg("t29-scope-other");
    const { id: repo, git } = await newRepo(org);
    const sha = git.commit();
    git.push();
    await landed(org, repo, sha, true, "tracked");
    await aiFact(other, repo, sha, 99);
    const d = await deployment(org, repo, sha, T1);
    expect(await run(org, repo, d)).toEqual({
      kind: "retry",
      after_ms: 600_000,
      reason: "attribution facts behind",
    });
    expect(await counts(d)).toEqual([1, 0]);
  });
});
