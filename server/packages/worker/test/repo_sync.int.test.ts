// T23 integration tests: the `repo_sync` job, bare mirrors, `ensureFresh` and repo alias URLs. Postgres from the test
// stack; GitHub is an in-process `node:http` server, the remotes are bare repos made with the git CLI (argument
// arrays) in temp directories, one of them served over (dumb, authenticated) HTTP to prove the token never reaches disk.
// Implements ORG-004, GH-010, GH-011, GH-012, GH-013, GH-014, GH-043.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import { AppError, newId, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { GitError, Mirror } from "@gitai/gitops";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubClient } from "../src/github/index.js";
import { handler } from "../src/jobs/repo_sync.js";
import type { JobCtx, JobOutcome } from "../src/jobs/types.js";
import {
  ensureFresh,
  fetchNow,
  MirrorLockLostError,
  resolveRepoUrl,
  resolveRepoUrlAny,
  ZERO_SHA,
} from "../src/mirrors.js";
import { createTestEnv, eventually, type TestEnv } from "./support.js";

const NOW = new Date("2026-12-02T10:00:00.000Z");
const DAY_MS = 86_400_000;
const TOKEN = "ghs_SECRETTOKEN0123456789";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

// ---- git helpers (argument arrays only; their own identity, never the global config) ------------------------------

const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "T23 Test",
  GIT_AUTHOR_EMAIL: "t23@example.test",
  GIT_COMMITTER_NAME: "T23 Test",
  GIT_COMMITTER_EMAIL: "t23@example.test",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A bare remote `<root>/<full_name>.git` plus a work clone to make commits with. */
class TestRemote {
  readonly bare: string;
  readonly #work: string;
  #n = 0;

  constructor(root: string, full_name: string, opts: { empty?: boolean } = {}) {
    this.bare = join(root, `${full_name}.git`);
    mkdirSync(this.bare, { recursive: true });
    git(this.bare, ["init", "--quiet", "--bare", "--initial-branch=main"]);
    this.#work = tempDir("t23-work-");
    git(this.#work, ["init", "--quiet", "--initial-branch=main"]);
    if (opts.empty !== true) {
      this.commit();
    }
  }

  /** A new commit on main, pushed to the bare remote; returns its sha. */
  commit(): string {
    this.#n += 1;
    git(this.#work, ["commit", "--quiet", "--allow-empty", "-m", `commit ${String(this.#n)}`]);
    git(this.#work, ["push", "--quiet", "--force", this.bare, "main"]);
    git(this.bare, ["update-server-info"]);
    return this.head();
  }

  head(): string {
    return git(this.#work, ["rev-parse", "HEAD"]);
  }

  /** A branch at the current head of the work clone, pushed to the bare remote. */
  pushBranch(name: string): string {
    git(this.#work, ["push", "--quiet", "--force", this.bare, `HEAD:refs/heads/${name}`]);
    git(this.bare, ["update-server-info"]);
    return this.head();
  }

  deleteBranch(name: string): void {
    git(this.bare, ["update-ref", "-d", `refs/heads/${name}`]);
    git(this.bare, ["update-server-info"]);
  }

  /** Forget the newest commit of main and push a different one over it (a force push); returns the new head. */
  rewriteHead(): string {
    git(this.#work, ["reset", "--quiet", "--hard", "HEAD~1"]);
    return this.commit();
  }

  /** `refs/pull/<n>/head` as GitHub exposes it. */
  pullHead(n: number, sha: string): void {
    git(this.bare, ["update-ref", `refs/pull/${String(n)}/head`, sha]);
    git(this.bare, ["update-server-info"]);
  }
}

// ---- fake GitHub (REST) ---------------------------------------------------------------------------------------------

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

class FakeGithub {
  readonly seen: string[] = [];
  readonly repos = new Map<number, Reply>();
  readonly forks = new Map<string, Reply>();
  readonly #server: Server;
  base = "";

  constructor(clock: TestClock) {
    this.#server = createServer((req, res) => {
      const url = req.url ?? "";
      this.seen.push(`${req.method ?? ""} ${url}`);
      let reply: Reply = { status: 404, body: { message: "Not Found" } };
      const repo = /^\/repositories\/(\d+)$/.exec(url);
      const fork = /^\/repos\/(.+)\/forks(\?.*)?$/.exec(url);
      const forkPage = /[?&]page=(\d+)/.exec(url)?.[1];
      if (req.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url)) {
        reply = {
          status: 201,
          body: { token: TOKEN, expires_at: new Date(clock.now().getTime() + 3_600_000).toISOString() },
        };
      } else if (repo?.[1] !== undefined) {
        reply = this.repos.get(Number(repo[1])) ?? reply;
      } else if (fork?.[1] !== undefined) {
        reply = this.forks.get(forkPage === undefined ? fork[1] : `${fork[1]}?page=${forkPage}`) ?? {
          status: 200,
          body: [],
        };
      }
      res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, "127.0.0.1", resolve);
    });
    const addr = this.#server.address();
    this.base = addr !== null && typeof addr === "object" ? `http://127.0.0.1:${String(addr.port)}` : "";
  }

  stop(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }

  /** What GitHub's `GET /repositories/{id}` answers. */
  setRepo(id: number, full_name: string, extra: Record<string, unknown> = {}): void {
    this.repos.set(id, {
      status: 200,
      body: { id, full_name, default_branch: "main", private: true, archived: false, fork: false, ...extra },
    });
  }
}

/** Static file server over `root` for git's dumb HTTP protocol, demanding Basic credentials (like the real remote). */
class DumbGitServer {
  readonly authorizations: string[] = [];
  mode: "serve" | "not_found" = "serve";
  /** Called with the function that answers an authenticated request: call it later to delay or never. */
  hold: ((serve: () => void) => void) | null = null;
  port = 0;
  readonly #server: Server;
  base = "";

  constructor(private readonly root: string) {
    this.#server = createServer((req, res) => {
      if (this.mode === "not_found") {
        res.writeHead(404).end();
        return;
      }
      const auth = req.headers.authorization;
      if (auth === undefined) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
        return;
      }
      this.authorizations.push(auth);
      const serve = (): void => {
        const path = join(this.root, decodeURIComponent((req.url ?? "").split("?")[0] ?? ""));
        if (!path.startsWith(this.root + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end(readFileSync(path));
      };
      if (this.hold === null) {
        serve();
      } else {
        this.hold(serve);
      }
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, "127.0.0.1", resolve);
    });
    const addr = this.#server.address();
    this.port = addr !== null && typeof addr === "object" ? addr.port : 0;
    this.base = `127.0.0.1:${String(this.port)}`;
  }

  stop(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }
}

/** Every file under `dir` as text (latin1), to look for a token anywhere in a mirror. */
function allFiles(dir: string): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...allFiles(path));
    } else {
      out.push({ path, text: readFileSync(path, "latin1") });
    }
  }
  return out;
}

// ---- the test world ----------------------------------------------------------------------------------------------

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let fake: FakeGithub;
let mirrors_root: string;
let remotes_root: string;
let template: string;

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  fake = new FakeGithub(clock);
  await fake.start();
  remotes_root = tempDir("t23-remotes-");
  mirrors_root = tempDir("t23-mirrors-");
});

afterAll(async () => {
  await fake.stop();
  await env.drop();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  await env.reset();
  await env.owner.deleteFrom("git_installations").execute();
  clock.set(NOW);
  fake.seen.length = 0;
  fake.repos.clear();
  fake.forks.clear();
  template = `file://${remotes_root}/{full_name}.git`;
  rmSync(mirrors_root, { recursive: true, force: true });
  mkdirSync(mirrors_root);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

let installationCounter = 7000;
async function newInstallation(org: Uuid): Promise<Uuid> {
  const id = newId();
  installationCounter += 1;
  await env.owner
    .insertInto("git_installations")
    .values({
      id,
      org_id: org,
      provider: "github",
      external_id: String(installationCounter),
      account_login: "acme",
    })
    .execute();
  return id;
}

interface SeedRepo {
  org: Uuid;
  full_name: string;
  external_id: number;
  installation_id?: Uuid | null;
  last_fetched_at?: Date | null;
  landed_tip_sha?: string | null;
  active?: boolean;
}

/** The unique url_key and url_normalized of `full_name` the way T22 writes them. */
function keysOf(full_name: string): { url_normalized: string; url_key: string } {
  const url_normalized = normalizeRepoUrl(`https://github.com/${full_name}`);
  if (url_normalized === null) {
    throw AppError.internal(`cannot normalize ${full_name}`);
  }
  return { url_normalized, url_key: urlKey(url_normalized) };
}

async function seedRepo(o: SeedRepo): Promise<Uuid> {
  const id = newId();
  const installation_id = o.installation_id === undefined ? await newInstallation(o.org) : o.installation_id;
  await env.owner
    .insertInto("repos")
    .values({
      id,
      org_id: o.org,
      installation_id,
      provider: "github",
      external_id: String(o.external_id),
      full_name: o.full_name,
      ...keysOf(o.full_name),
      last_fetched_at: o.last_fetched_at ?? null,
      active: o.active ?? true,
    })
    .execute();
  if (o.landed_tip_sha !== undefined) {
    await env.owner
      .updateTable("repos")
      .set({ landed_tip_sha: o.landed_tip_sha })
      .where("id", "=", id)
      .execute();
  }
  return id;
}

function ctxFor(
  org: Uuid | null,
  opts: { github?: GithubClient; signal?: AbortSignal; attempt?: number } = {},
): JobCtx {
  const github =
    opts.github ??
    new GithubClient({
      app_id: "12345",
      private_key_pem: PEM,
      api_base_url: fake.base,
      graphql_url: `${fake.base}/graphql`,
      git_url_template: template,
      clock,
    });
  return {
    stores,
    job: { id: newId(), org_id: org, kind: "repo_sync" },
    attempt: opts.attempt ?? 0,
    deadline_passed: false,
    github,
    mirrors_root,
    log: stores.log,
    signal: opts.signal ?? new AbortController().signal,
  };
}

function runSync(org: Uuid, repo: Uuid, ctx: JobCtx = ctxFor(org)): Promise<JobOutcome> {
  return handler.run(ctx, { repo_id: repo });
}

async function repoRow(id: Uuid) {
  return env.owner.selectFrom("repos").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function jobsOf(org: Uuid, kind: string) {
  return env.owner
    .selectFrom("jobs")
    .selectAll()
    .where("org_id", "=", org)
    .where("kind", "=", kind)
    .orderBy("created_at")
    .execute();
}

function payloadField(payload: unknown, key: string): unknown {
  return isRecord(payload) ? payload[key] : undefined;
}

async function aliasesOf(repo: Uuid) {
  return env.owner.selectFrom("repo_aliases").selectAll().where("repo_id", "=", repo).execute();
}

/** An org with one repo `acme/alpha` (id 1001) whose remote has one commit, and GitHub answering for it. */
async function alphaWorld(extra: Partial<SeedRepo> = {}) {
  const org = await newOrg("t23");
  const remote = new TestRemote(remotes_root, `acme/alpha-${org.slice(-6)}`);
  const full_name = `acme/alpha-${org.slice(-6)}`;
  fake.setRepo(1001, full_name);
  const repo = await seedRepo({ org, full_name, external_id: 1001, ...extra });
  return { org, remote, repo, full_name };
}

describe("repo_sync (needs Postgres)", () => {
  // GH-010, GH-012
  it("first_sync_clones_and_enqueues_backfill", async () => {
    const { org, remote, repo } = await alphaWorld();
    const outcome = await runSync(org, repo);
    expect(outcome).toEqual({ kind: "done" });

    const row = await repoRow(repo);
    const mirror = join(mirrors_root, `${repo}.git`);
    expect(statSync(mirror).isDirectory()).toBe(true);
    expect(git(mirror, ["rev-parse", "refs/heads/main"])).toBe(remote.head());
    expect(row.mirror_path).toBe(mirror);
    expect(row.last_fetched_at).toEqual(NOW);
    expect(row.default_branch).toBe("main");

    const scans = await jobsOf(org, "landed_scan");
    expect(scans).toHaveLength(1);
    expect(scans[0]?.payload).toEqual({
      repo_id: repo,
      before_sha: ZERO_SHA,
      after_sha: remote.head(),
      push_id: null,
    });
    expect(scans[0]?.dedupe_key).toBe(`landed:${repo}:${remote.head()}`);

    const backfills = await jobsOf(org, "github_backfill");
    expect(backfills).toHaveLength(1);
    const since = new Date(String(payloadField(backfills[0]?.payload, "since")));
    expect(Math.abs(since.getTime() - (NOW.getTime() - 540 * DAY_MS))).toBeLessThan(60_000);
    expect(backfills[0]?.priority).toBe(-10);
    expect(backfills[0]?.dedupe_key).toBe(`backfill:${repo}`);
  });

  // GH-010
  it("second_sync_fetches_not_clones", async () => {
    const { org, remote, repo } = await alphaWorld();
    await runSync(org, repo);
    const mirror = join(mirrors_root, `${repo}.git`);
    const inode = statSync(join(mirror, "HEAD")).ino;

    clock.set(new Date(NOW.getTime() + 3_600_000));
    const next = remote.commit();
    expect(await runSync(org, repo)).toEqual({ kind: "done" });

    expect(statSync(join(mirror, "HEAD")).ino).toBe(inode);
    expect(git(mirror, ["rev-parse", "refs/heads/main"])).toBe(next);
    expect((await repoRow(repo)).last_fetched_at).toEqual(new Date(NOW.getTime() + 3_600_000));
  });

  // GH-043
  it("second_sync_enqueues_incremental_backfill", async () => {
    const { org, remote, repo } = await alphaWorld();
    await runSync(org, repo);
    await env.owner.updateTable("jobs").set({ status: "done" }).where("org_id", "=", org).execute();
    await env.owner
      .updateTable("repos")
      .set({ landed_tip_sha: remote.head() })
      .where("id", "=", repo)
      .execute();

    const later = new Date(NOW.getTime() + DAY_MS);
    clock.set(later);
    await runSync(org, repo);

    const queued = await env.owner
      .selectFrom("jobs")
      .selectAll()
      .where("org_id", "=", org)
      .where("status", "=", "queued")
      .execute();
    expect(queued.map((j) => j.kind)).toEqual(["github_backfill"]);
    const since = new Date(String(payloadField(queued[0]?.payload, "since")));
    expect(since.getTime()).toBe(later.getTime() - 2 * DAY_MS);
    expect(queued[0]?.priority).toBe(-10);
  });

  // GH-043
  it("later_sync_scans_from_the_landed_tip_when_the_head_moved", async () => {
    const world = await alphaWorld();
    const old = world.remote.head();
    await runSync(world.org, world.repo);
    await env.owner.updateTable("jobs").set({ status: "done" }).where("org_id", "=", world.org).execute();
    await env.owner.updateTable("repos").set({ landed_tip_sha: old }).where("id", "=", world.repo).execute();
    const head = world.remote.commit();

    await runSync(world.org, world.repo);
    const queuedScans = (await jobsOf(world.org, "landed_scan")).filter((j) => j.status === "queued");
    expect(queuedScans).toHaveLength(1);
    expect(queuedScans[0]?.payload).toEqual({
      repo_id: world.repo,
      before_sha: old,
      after_sha: head,
      push_id: null,
    });
  });

  it("running_twice_changes_nothing_but_last_fetched_at", async () => {
    const { org, repo } = await alphaWorld();
    await runSync(org, repo);
    const before = await repoRow(repo);
    const jobsBefore = await env.owner
      .selectFrom("jobs")
      .select(["id", "kind"])
      .where("org_id", "=", org)
      .execute();
    const aliasesBefore = await aliasesOf(repo);

    clock.set(new Date(NOW.getTime() + 60_000));
    expect(await runSync(org, repo)).toEqual({ kind: "done" });

    const after = await repoRow(repo);
    expect({ ...after, last_fetched_at: null, updated_at: null }).toEqual({
      ...before,
      last_fetched_at: null,
      updated_at: null,
    });
    expect(after.last_fetched_at).toEqual(new Date(NOW.getTime() + 60_000));
    const jobsAfter = await env.owner
      .selectFrom("jobs")
      .select(["id", "kind"])
      .where("org_id", "=", org)
      .execute();
    expect(jobsAfter).toEqual(jobsBefore);
    expect(await aliasesOf(repo)).toEqual(aliasesBefore);
  });

  // GH-010 (every PR head is fetched)
  it("pull_request_heads_are_fetched", async () => {
    const { org, remote, repo } = await alphaWorld();
    const pr = remote.commit();
    remote.pullHead(7, pr);
    await runSync(org, repo);
    expect(git(join(mirrors_root, `${repo}.git`), ["rev-parse", "refs/pull/7/head"])).toBe(pr);
  });

  it("gc_disabled", async () => {
    const { org, repo } = await alphaWorld();
    await runSync(org, repo);
    expect(git(join(mirrors_root, `${repo}.git`), ["config", "gc.auto"])).toBe("0");
    expect(git(join(mirrors_root, `${repo}.git`), ["config", "fetch.prune"])).toBe("true");
  });

  it("empty_repo_is_done_without_a_scan", async () => {
    const org = await newOrg("t23");
    const full_name = `acme/empty-${org.slice(-6)}`;
    new TestRemote(remotes_root, full_name, { empty: true });
    fake.setRepo(1001, full_name);
    const repo = await seedRepo({ org, full_name, external_id: 1001 });
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    expect(await jobsOf(org, "landed_scan")).toHaveLength(0);
    expect(await jobsOf(org, "github_backfill")).toHaveLength(0);
    expect((await repoRow(repo)).last_fetched_at).toEqual(NOW);
  });

  // GH-012
  it("archived_repo_is_synced_and_recorded", async () => {
    const world = await alphaWorld();
    fake.setRepo(1001, world.full_name, { archived: true, private: false, default_branch: "main" });
    await runSync(world.org, world.repo);
    const row = await repoRow(world.repo);
    expect(row.archived).toBe(true);
    expect(row.private).toBe(false);
    expect(row.mirror_path).not.toBeNull();
  });

  it("inactive_repo_is_skipped", async () => {
    const { org, repo } = await alphaWorld({ active: false });
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    expect(fake.seen).toEqual([]);
    expect((await repoRow(repo)).mirror_path).toBeNull();
  });

  it("not_found_deactivates", async () => {
    const { org, repo } = await alphaWorld();
    fake.repos.set(1001, { status: 404, body: { message: "Not Found" } });
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    const row = await repoRow(repo);
    expect(row.active).toBe(false);
    expect(row.mirror_path).toBeNull();
  });

  it("github_rate_limit_retries", async () => {
    const { org, repo } = await alphaWorld();
    const reset = Math.floor(NOW.getTime() / 1000) + 120;
    fake.repos.set(1001, {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      body: { message: "rate limited" },
    });
    const outcome = await runSync(org, repo);
    expect(outcome).toMatchObject({ kind: "retry", reason: "github rate limit" });
    expect(outcome.kind === "retry" ? outcome.after_ms : 0).toBe(120_000);
    expect((await repoRow(repo)).active).toBe(true);
  });

  it("a_repo_without_installation_fails_without_retry", async () => {
    const { org, repo } = await alphaWorld({ installation_id: null });
    expect(await runSync(org, repo)).toMatchObject({ kind: "fail" });
    expect(fake.seen).toEqual([]);
  });

  it("a_stack_without_a_github_app_fails_without_retry", async () => {
    const { org, repo } = await alphaWorld();
    const noApp = new GithubClient({
      app_id: "",
      private_key_pem: "",
      api_base_url: fake.base,
      graphql_url: `${fake.base}/graphql`,
      git_url_template: template,
      clock,
    });
    expect(await runSync(org, repo, ctxFor(org, { github: noApp }))).toMatchObject({ kind: "fail" });
  });

  it("an_invalid_payload_fails", async () => {
    const { org } = await alphaWorld();
    expect(await handler.run(ctxFor(org), { repo_id: "not-a-uuid" })).toMatchObject({ kind: "fail" });
    expect(await handler.run(ctxFor(org), {})).toMatchObject({ kind: "fail" });
  });

  it("a_deployment_level_job_fails", async () => {
    const { repo } = await alphaWorld();
    expect(await handler.run(ctxFor(null), { repo_id: repo })).toMatchObject({ kind: "fail" });
  });

  it("a_git_failure_retries_with_backoff", async () => {
    const org = await newOrg("t23");
    fake.setRepo(1001, "acme/ghost");
    const repo = await seedRepo({ org, full_name: "acme/ghost", external_id: 1001 });
    const outcome = await runSync(org, repo); // no remote at remotes_root/acme/ghost.git
    expect(outcome).toMatchObject({ kind: "retry", after_ms: 30_000 });
    expect((await repoRow(repo)).active).toBe(true);
    expect((await repoRow(repo)).last_fetched_at).toBeNull();
    expect(readdirSync(mirrors_root)).toEqual([]); // no half-made mirror
  });

  it("an_aborted_job_retries_without_calling_github", async () => {
    const { org, repo } = await alphaWorld();
    const abort = new AbortController();
    abort.abort();
    const outcome = await runSync(org, repo, ctxFor(org, { signal: abort.signal }));
    expect(outcome).toMatchObject({ kind: "retry" });
    expect(fake.seen).toEqual([]);
  });

  // GH-013
  it("rename_creates_redirect_alias", async () => {
    const org = await newOrg("t23");
    const oldName = `acme/old-${org.slice(-6)}`;
    const newName = `acme/new-${org.slice(-6)}`;
    new TestRemote(remotes_root, newName);
    fake.setRepo(1001, newName);
    const repo = await seedRepo({ org, full_name: oldName, external_id: 1001 });

    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    const row = await repoRow(repo);
    expect(row.full_name).toBe(newName);
    expect(row.url_key).toBe(keysOf(newName).url_key);
    expect(row.url_normalized).toBe(keysOf(newName).url_normalized);
    expect(await aliasesOf(repo)).toMatchObject([
      { url_key: keysOf(oldName).url_key, source: "redirect", org_id: org },
    ]);
    expect(await resolveRepoUrl(stores, org, `https://github.com/${oldName}`)).toBe(repo);
    expect(await resolveRepoUrl(stores, org, `https://github.com/${newName}`)).toBe(repo);
  });

  it("a_case_only_rename_makes_no_alias", async () => {
    const org = await newOrg("t23");
    const lower = `acme/case-${org.slice(-6)}`;
    const mixed = `Acme/Case-${org.slice(-6)}`;
    new TestRemote(remotes_root, mixed);
    fake.setRepo(1001, mixed);
    const repo = await seedRepo({ org, full_name: lower, external_id: 1001 });
    await runSync(org, repo);
    expect((await repoRow(repo)).full_name).toBe(mixed);
    expect(await aliasesOf(repo)).toEqual([]);
  });

  // GH-013 + a deleted and recreated repo (T22-R2): the new owner of a name takes the url_key of a stale row
  it("rename_onto_a_stale_name_frees_the_key", async () => {
    const orgA = await newOrg("t23a");
    const orgB = await newOrg("t23b");
    const suffix = orgA.slice(-6);
    const stale = `acme/reborn-${suffix}`;
    const fresh = `acme/gone-${suffix}`;
    new TestRemote(remotes_root, stale);
    fake.setRepo(1001, stale); // GitHub says repo 1001 is now called `stale`
    const repo = await seedRepo({ org: orgA, full_name: fresh, external_id: 1001 });
    const old = await seedRepo({ org: orgB, full_name: stale, external_id: 2002 }); // an older repo held the name

    expect(await runSync(orgA, repo)).toEqual({ kind: "done" });
    const row = await repoRow(repo);
    expect(row.url_key).toBe(keysOf(stale).url_key);
    const oldRow = await repoRow(old);
    expect(oldRow.url_key).toBe(`${keysOf(stale).url_key}#replaced-2002`);
    expect(oldRow.url_normalized).toBe(`${keysOf(stale).url_normalized}#replaced-2002`);
    expect(oldRow.org_id).toBe(orgB);
    expect(await resolveRepoUrlAny(stores, `https://github.com/${stale}`)).toEqual({
      repo_id: repo,
      org_id: orgA,
    });
  });

  // GH-013, GH-014
  it("forks_create_aliases", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    fake.forks.set(full_name, {
      status: 200,
      body: [{ full_name: `alice/alpha-${suffix}` }, { full_name: `bob/alpha-${suffix}` }],
    });
    await runSync(org, repo);

    const aliases = await aliasesOf(repo);
    expect(aliases.map((a) => [a.url_key, a.source, a.org_id]).sort()).toEqual(
      [
        [keysOf(`alice/alpha-${suffix}`).url_key, "fork", org],
        [keysOf(`bob/alpha-${suffix}`).url_key, "fork", org],
      ].sort(),
    );
    expect(await resolveRepoUrl(stores, org, `https://github.com/Alice/alpha-${suffix}.git`)).toBe(repo);
    // the repo's own URL resolves with no alias, in any case
    expect(await resolveRepoUrl(stores, org, `https://github.com/ACME/Alpha-${suffix}`)).toBe(repo);
    expect(await resolveRepoUrl(stores, org, "https://github.com/nobody/nothing")).toBeNull();
    expect(await resolveRepoUrl(stores, org, "not a url at all")).toBeNull();
  });

  // GH-013
  it("aliases_not_duplicated", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    fake.forks.set(full_name, { status: 200, body: [{ full_name: `alice/alpha-${suffix}` }] });
    await runSync(org, repo);
    await runSync(org, repo);
    expect(await aliasesOf(repo)).toHaveLength(1);
  });

  it("a_fork_alias_of_another_repo_in_the_same_org_moves_to_this_repo", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    const other = await seedRepo({ org, full_name: `acme/beta-${suffix}`, external_id: 1002 });
    const key = keysOf(`alice/alpha-${suffix}`).url_key;
    await env.owner
      .insertInto("repo_aliases")
      .values({ org_id: org, url_key: key, repo_id: other, source: "redirect" })
      .execute();
    fake.forks.set(full_name, { status: 200, body: [{ full_name: `alice/alpha-${suffix}` }] });
    await runSync(org, repo);
    expect(await aliasesOf(repo)).toMatchObject([{ url_key: key, source: "fork", org_id: org }]);
    expect(await aliasesOf(other)).toEqual([]);
  });

  it("manual_alias_not_overwritten", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    const beta = await seedRepo({ org, full_name: `acme/beta-${suffix}`, external_id: 1002 });
    const key = keysOf(`alice/alpha-${suffix}`).url_key;
    await env.owner
      .insertInto("repo_aliases")
      .values({ org_id: org, url_key: key, repo_id: beta, source: "manual" })
      .execute();
    fake.forks.set(full_name, { status: 200, body: [{ full_name: `alice/alpha-${suffix}` }] });
    await runSync(org, repo);
    expect(await aliasesOf(repo)).toEqual([]);
    expect(await aliasesOf(beta)).toMatchObject([{ url_key: key, source: "manual" }]);
  });

  // G36 item 11: an alias of another org is never taken over
  it("a_fork_alias_owned_by_another_org_is_left_alone", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    const orgB = await newOrg("t23b");
    const theirs = await seedRepo({ org: orgB, full_name: `other/gamma-${suffix}`, external_id: 1003 });
    const key = keysOf(`alice/alpha-${suffix}`).url_key;
    await env.owner
      .insertInto("repo_aliases")
      .values({ org_id: orgB, url_key: key, repo_id: theirs, source: "fork" })
      .execute();
    fake.forks.set(full_name, { status: 200, body: [{ full_name: `alice/alpha-${suffix}` }] });
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    expect(await aliasesOf(repo)).toEqual([]);
    expect(await aliasesOf(theirs)).toMatchObject([{ url_key: key, org_id: orgB, repo_id: theirs }]);
  });

  it("a_fork_that_is_itself_a_repo_gets_no_alias", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    const own = await seedRepo({ org, full_name: `acme/fork-${suffix}`, external_id: 1004 });
    fake.forks.set(full_name, { status: 200, body: [{ full_name: `acme/fork-${suffix}` }] });
    await runSync(org, repo);
    expect(await aliasesOf(repo)).toEqual([]);
    expect(await resolveRepoUrl(stores, org, `https://github.com/acme/fork-${suffix}`)).toBe(own);
  });

  // ORG-004
  it("resolve_repo_url_any_across_orgs", async () => {
    const orgA = await newOrg("t23a");
    const orgB = await newOrg("t23b");
    const suffix = orgA.slice(-6);
    const alpha = await seedRepo({ org: orgA, full_name: `acme/alpha-${suffix}`, external_id: 1001 });
    const gamma = await seedRepo({ org: orgB, full_name: `acme/gamma-${suffix}`, external_id: 1003 });
    await env.owner
      .insertInto("repo_aliases")
      .values({
        org_id: orgB,
        url_key: keysOf(`bob/gamma-${suffix}`).url_key,
        repo_id: gamma,
        source: "fork",
      })
      .execute();

    expect(await resolveRepoUrlAny(stores, `https://github.com/acme/alpha-${suffix}`)).toEqual({
      repo_id: alpha,
      org_id: orgA,
    });
    expect(await resolveRepoUrlAny(stores, `https://github.com/ACME/Gamma-${suffix}.git`)).toEqual({
      repo_id: gamma,
      org_id: orgB,
    });
    expect(await resolveRepoUrlAny(stores, `https://github.com/bob/gamma-${suffix}`)).toEqual({
      repo_id: gamma,
      org_id: orgB,
    });
    expect(await resolveRepoUrlAny(stores, "https://github.com/nobody/nothing")).toBeNull();
    expect(await resolveRepoUrlAny(stores, "::: not a url")).toBeNull();

    // the per-org form never sees the other org's repos
    expect(await resolveRepoUrl(stores, orgA, `https://github.com/acme/gamma-${suffix}`)).toBeNull();
    expect(await resolveRepoUrl(stores, orgB, `https://github.com/acme/gamma-${suffix}`)).toBe(gamma);
    expect(await resolveRepoUrl(stores, orgB, `https://github.com/bob/gamma-${suffix}`)).toBe(gamma);
  });

  it("a_job_of_another_org_cannot_sync_or_open_the_repo", async () => {
    const { org, repo } = await alphaWorld();
    const other = await newOrg("t23other");
    expect(await runSync(other, repo)).toEqual({ kind: "done" });
    expect(fake.seen).toEqual([]);
    expect(readdirSync(mirrors_root)).toEqual([]);
    await expect(ensureFresh(ctxFor(other), repo, null, 60_000)).rejects.toMatchObject({ kind: "not_found" });
    await expect(fetchNow(ctxFor(other), repo)).rejects.toMatchObject({ kind: "not_found" });
    // the owning org still works
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
  });

  it("repo_sync_declares_a_timeout_below_the_stale_window", () => {
    expect(handler.kind).toBe("repo_sync");
    expect(handler.timeout_ms).toBe(30 * 60_000);
    expect(handler.timeout_ms ?? 0).toBeLessThan(35 * 60_000);
  });

  it("landed_tip_sha_is_a_nullable_text_column", async () => {
    const col = await sql<{ data_type: string; is_nullable: string }>`
      SELECT data_type, is_nullable FROM information_schema.columns
      WHERE table_name = 'repos' AND column_name = 'landed_tip_sha'`.execute(env.owner);
    expect(col.rows).toEqual([{ data_type: "text", is_nullable: "YES" }]);
  });
});

describe("ensureFresh and fetchNow (needs Postgres)", () => {
  async function mirrored() {
    const world = await alphaWorld();
    const ctx = ctxFor(world.org);
    await fetchNow(ctx, world.repo);
    return { ...world, ctx };
  }

  it("clones_when_there_is_no_mirror_yet", async () => {
    const world = await alphaWorld();
    const mirror = await ensureFresh(ctxFor(world.org), world.repo, world.remote.head(), 60_000);
    expect(mirror.path).toBe(join(mirrors_root, `${world.repo}.git`));
    expect(await mirror.hasCommit(world.remote.head())).toBe(true);
    expect(git(mirror.path, ["config", "gc.auto"])).toBe("0");
    expect((await repoRow(world.repo)).mirror_path).toBe(mirror.path);
  });

  it("ensure_fresh_fetches_missing_sha", async () => {
    const { org, repo, remote, ctx } = await mirrored();
    const spy = vi.spyOn(ctx.github, "cloneUrl");
    const next = remote.commit();
    const mirror = await ensureFresh(ctx, repo, next, 3_600_000); // fresh by age, but the commit is missing
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await mirror.hasCommit(next)).toBe(true);
    await expect(ensureFresh(ctxFor(org), repo, "1".repeat(40), 3_600_000)).rejects.toMatchObject({
      kind: "not_found",
    });
    await expect(ensureFresh(ctxFor(org), repo, "1".repeat(40), 3_600_000)).rejects.toBeInstanceOf(AppError);
  });

  it("ensure_fresh_honours_the_freshness_window", async () => {
    const { repo, remote, ctx } = await mirrored();
    const spy = vi.spyOn(ctx.github, "cloneUrl");
    remote.commit();
    clock.set(new Date(NOW.getTime() + 30_000));
    await ensureFresh(ctx, repo, null, 60_000);
    expect(spy).not.toHaveBeenCalled(); // 30 s old, window 60 s
    clock.set(new Date(NOW.getTime() + 61_000));
    const mirror = await ensureFresh(ctx, repo, null, 60_000);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(git(mirror.path, ["rev-parse", "refs/heads/main"])).toBe(remote.head());
    expect((await repoRow(repo)).last_fetched_at).toEqual(new Date(NOW.getTime() + 61_000));
  });

  it("ensure_fresh_does_not_fetch_for_a_present_commit_inside_the_window", async () => {
    const { repo, remote, ctx } = await mirrored();
    const spy = vi.spyOn(ctx.github, "cloneUrl");
    await ensureFresh(ctx, repo, remote.head(), 60_000);
    expect(spy).not.toHaveBeenCalled();
  });

  it("fetch_now_always_fetches", async () => {
    const { repo, ctx } = await mirrored();
    const spy = vi.spyOn(ctx.github, "cloneUrl");
    await fetchNow(ctx, repo);
    await fetchNow(ctx, repo);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("two_concurrent_callers_produce_one_fetch", async () => {
    const { repo, remote, ctx } = await mirrored();
    const spy = vi.spyOn(ctx.github, "cloneUrl");
    clock.set(new Date(NOW.getTime() + 600_000)); // stale for a 60 s window
    const next = remote.commit();
    const callers = await Promise.all(
      [0, 1, 2, 3].map(() => ensureFresh(ctxFor(ctx.job.org_id, { github: ctx.github }), repo, next, 60_000)),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    for (const mirror of callers) {
      expect(await mirror.hasCommit(next)).toBe(true);
    }
  });
});

describe("credentials and fetch failures (needs Postgres, local git over HTTP)", () => {
  let server: DumbGitServer;
  beforeAll(async () => {
    server = new DumbGitServer(remotes_root);
    await server.start();
  });
  afterAll(async () => {
    await server.stop();
  });
  beforeEach(() => {
    server.mode = "serve";
    server.authorizations.length = 0;
    template = `http://x-access-token:{token}@${server.base}/{full_name}.git`;
  });

  it("no_token_in_config", async () => {
    const { org, repo, remote } = await alphaWorld();
    remote.pullHead(3, remote.commit());
    expect(await runSync(org, repo)).toEqual({ kind: "done" });

    // the token really was used for the fetch ...
    const basic = server.authorizations.map((a) =>
      Buffer.from(a.replace(/^basic /i, ""), "base64").toString(),
    );
    expect(basic.length).toBeGreaterThan(0);
    expect(basic.every((c) => c === `x-access-token:${TOKEN}`)).toBe(true);

    // ... and is nowhere in the mirror: not in the config, not in any other file
    const mirror = join(mirrors_root, `${repo}.git`);
    expect(() => git(mirror, ["config", "--get-regexp", "remote"])).toThrow(); // exit 1: no remote at all
    expect(git(mirror, ["config", "--list", "--local"])).not.toMatch(/x-access-token|ghs_/);
    for (const file of allFiles(mirror)) {
      expect(file.text, file.path).not.toContain(TOKEN);
      expect(file.text, file.path).not.toContain("x-access-token");
    }
    expect(git(mirror, ["rev-parse", "refs/heads/main"])).toBe(remote.head());
  });

  it("repository_not_found_is_retried_twice_then_deactivates_and_audits", async () => {
    const { org, repo } = await alphaWorld();
    server.mode = "not_found";
    for (const attempt of [0, 1]) {
      const outcome = await runSync(org, repo, ctxFor(org, { attempt }));
      expect(outcome.kind).toBe("retry"); // GitHub confirmed the repo: a git 404 may be transient
      expect((await repoRow(repo)).active).toBe(true);
    }
    expect(await runSync(org, repo, ctxFor(org, { attempt: 2 }))).toEqual({ kind: "done" });
    expect((await repoRow(repo)).active).toBe(false);
    const audit = await env.owner
      .selectFrom("audit_log")
      .selectAll()
      .where("org_id", "=", org)
      .where("action", "=", "repo_inaccessible")
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.target).toBe(repo);
    expect(JSON.stringify(audit[0]?.details)).not.toContain(TOKEN);
  });

  // T23-R6: a template that puts the token in the path keeps it in the URL: nothing may print it
  it("a_token_in_the_path_never_reaches_a_message_or_a_log", async () => {
    const { org, repo } = await alphaWorld();
    template = `http://127.0.0.1:${String(server.port)}/{token}/{full_name}.git`;
    server.mode = "not_found";
    const warn = vi.spyOn(stores.log, "warn");
    const error = await fetchNow(ctxFor(org), repo).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GitError);
    if (error instanceof GitError) {
      expect([error.message, error.stderr, ...error.args].join("\n")).not.toContain(TOKEN);
      expect(error.message).toContain("***");
    }
    const outcome = await runSync(org, repo, ctxFor(org, { attempt: 0 }));
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  // T23-R3: argv is world-readable on a multi-user host
  it("the_token_is_not_in_the_argv_of_a_running_fetch", async () => {
    const { org, repo } = await alphaWorld();
    const gate: { release: (() => void) | null } = { release: null };
    server.hold = (serve) => {
      gate.release = serve;
    };
    const running = runSync(org, repo);
    await eventually(() => Promise.resolve(gate.release));
    const lines = execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes(`127.0.0.1:${String(server.port)}`));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain("x-access-token");
    }
    server.hold = null;
    gate.release?.();
    expect(await running).toEqual({ kind: "done" });
  });

  // T23-R3: ctx.signal reaches git; the lock is free again afterwards
  it("aborting_the_job_kills_the_fetch_and_frees_the_lock", async () => {
    const { org, repo } = await alphaWorld();
    const state = { held: false };
    server.hold = () => {
      state.held = true; // never answers
    };
    const abort = new AbortController();
    const running = runSync(org, repo, ctxFor(org, { signal: abort.signal }));
    await eventually(() => Promise.resolve(state.held));
    abort.abort();
    expect(await running).toMatchObject({ kind: "retry", reason: "aborted" });
    const open = await sql<{
      n: string;
    }>`SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.execute(
      env.owner,
    );
    expect(open.rows[0]?.n).toBe("0");
    server.hold = null;
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
  });

  // T23-R1: Postgres drops the lock connection while git runs
  it("losing_the_lock_connection_mid_fetch_retries_and_the_process_survives", async () => {
    const { org, repo, remote } = await alphaWorld();
    const gate: { release: (() => void) | null } = { release: null };
    server.hold = (serve) => {
      gate.release = serve;
    };
    const running = runSync(org, repo);
    await eventually(() => Promise.resolve(gate.release));
    const holder = await sql<{ pid: number }>`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.execute(env.owner);
    expect(holder.rows).toHaveLength(1);
    await sql`SELECT pg_terminate_backend(${holder.rows[0]?.pid ?? 0})`.execute(env.owner);
    await eventually(async () => {
      const left =
        await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.execute(
          env.owner,
        );
      return left.rows.length === 0;
    });
    server.hold = null;
    gate.release?.();

    const outcome = await running;
    expect(outcome).toMatchObject({ kind: "retry" });
    expect(outcome.kind === "retry" ? outcome.reason : "").toContain("lost");
    // the fetch itself finished and the mirror is whole
    const mirror = join(mirrors_root, `${repo}.git`);
    expect(git(mirror, ["rev-parse", "refs/heads/main"])).toBe(remote.head());
    // the worker keeps working: the pool replaced the dead connection
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    await expect(ensureFresh(ctxFor(org), repo, remote.head(), 3_600_000)).resolves.toBeDefined();
    expect(MirrorLockLostError.name).toBe("MirrorLockLostError");
  });
});

describe("mirror hygiene (needs Postgres)", () => {
  // T23-R5: --prune and kept objects (T24 un-lands dropped commits from them)
  it("a_branch_deleted_on_the_remote_disappears_and_a_force_pushed_away_commit_stays", async () => {
    const { org, repo, remote } = await alphaWorld();
    remote.pushBranch("feature");
    await runSync(org, repo);
    const mirror = join(mirrors_root, `${repo}.git`);
    expect(git(mirror, ["rev-parse", "--verify", "refs/heads/feature"])).toBe(remote.head());

    const dropped = remote.commit(); // a commit the mirror gets, then the remote forgets
    clock.set(new Date(NOW.getTime() + 30_000));
    await runSync(org, repo);
    expect(await Mirror.open(mirrors_root, repo)?.hasCommit(dropped)).toBe(true);

    remote.deleteBranch("feature");
    const replacement = remote.rewriteHead();
    clock.set(new Date(NOW.getTime() + 60_000));
    await runSync(org, repo);

    expect(() => git(mirror, ["rev-parse", "--verify", "refs/heads/feature"])).toThrow(); // pruned
    expect(git(mirror, ["rev-parse", "refs/heads/main"])).toBe(replacement);
    const opened = Mirror.open(mirrors_root, repo);
    expect(await opened?.hasCommit(dropped)).toBe(true); // the dropped commit is still an object of the mirror
    expect(git(mirror, ["config", "gc.auto"])).toBe("0");
  });

  // T23-R2: fetches pin a pool connection each; the pool has 20
  it("more_repos_than_pool_connections_all_get_a_mirror", async () => {
    const org = await newOrg("t23pool");
    const repos: Uuid[] = [];
    for (let i = 0; i < 25; i++) {
      const full_name = `acme/pool${String(i)}-${org.slice(-6)}`;
      new TestRemote(remotes_root, full_name);
      repos.push(await seedRepo({ org, full_name, external_id: 5000 + i }));
    }
    const github = ctxFor(org).github;
    const mirrors = await Promise.all(
      repos.map((id) => ensureFresh(ctxFor(org, { github }), id, null, 60_000)),
    );
    expect(mirrors).toHaveLength(25);
    for (const m of mirrors) {
      expect(await m.resolve("refs/heads/main")).not.toBeNull();
    }
  }, 120_000);

  it("many_callers_on_one_repo_share_one_fetch_and_none_times_out", async () => {
    const { org, repo } = await alphaWorld();
    const ctx = ctxFor(org);
    const spy = vi.spyOn(ctx.github, "cloneUrl");
    const mirrors = await Promise.all(
      Array.from({ length: 30 }, () => ensureFresh(ctxFor(org, { github: ctx.github }), repo, null, 60_000)),
    );
    expect(mirrors).toHaveLength(30);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("the first sync marker (needs Postgres)", () => {
  // T23-R4
  it("ensure_fresh_before_the_first_repo_sync_still_gives_the_long_backfill", async () => {
    const { org, repo, remote } = await alphaWorld();
    await ensureFresh(ctxFor(org), repo, remote.head(), 60_000); // T24 on an early push, say
    expect((await repoRow(repo)).last_fetched_at).toEqual(NOW);
    expect((await repoRow(repo)).initial_sync_at).toBeNull();

    clock.set(new Date(NOW.getTime() + 60_000));
    await runSync(org, repo);
    const backfills = await jobsOf(org, "github_backfill");
    const since = new Date(String(payloadField(backfills[0]?.payload, "since")));
    expect(Math.abs(since.getTime() - (NOW.getTime() + 60_000 - 540 * DAY_MS))).toBeLessThan(60_000);
    expect((await jobsOf(org, "landed_scan"))[0]?.payload).toMatchObject({ before_sha: ZERO_SHA });
    expect((await repoRow(repo)).initial_sync_at).toEqual(new Date(NOW.getTime() + 60_000));
  });

  it("a_crash_between_fetch_and_enqueue_retries_as_a_first_sync", async () => {
    const { org, repo } = await alphaWorld();
    // an unusable setting makes the enqueue transaction fail after the fetch succeeded
    await env.owner
      .insertInto("settings")
      .values({ org_id: org, key: "github_backfill_days", value: JSON.stringify("many") })
      .execute();
    await expect(runSync(org, repo)).rejects.toBeInstanceOf(AppError);
    const crashed = await repoRow(repo);
    expect(crashed.last_fetched_at).toEqual(NOW); // the mirror was fetched ...
    expect(crashed.initial_sync_at).toBeNull(); // ... but no first sync is recorded
    expect(await jobsOf(org, "github_backfill")).toHaveLength(0);

    await env.owner
      .updateTable("settings")
      .set({ value: JSON.stringify(100) })
      .where("org_id", "=", org)
      .execute();
    expect(await runSync(org, repo)).toEqual({ kind: "done" });
    const since = new Date(String(payloadField((await jobsOf(org, "github_backfill"))[0]?.payload, "since")));
    expect(Math.abs(since.getTime() - (NOW.getTime() - 100 * DAY_MS))).toBeLessThan(60_000);
    expect((await repoRow(repo)).initial_sync_at).not.toBeNull();
  });

  it("forks_are_read_page_by_page_and_stop_at_the_cap", async () => {
    const { org, repo, full_name } = await alphaWorld();
    const suffix = org.slice(-6);
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ full_name: `u${String(from + i)}/f-${suffix}` }));
    // 3 pages of 1000: the third must never be asked for (cap 2000)
    fake.forks.set(full_name, {
      status: 200,
      headers: { link: `<${fake.base}/repos/${full_name}/forks?page=2>; rel="next"` },
      body: page(0, 1000),
    });
    fake.forks.set(`${full_name}?page=2`, {
      status: 200,
      headers: { link: `<${fake.base}/repos/${full_name}/forks?page=3>; rel="next"` },
      body: page(1000, 1000),
    });
    fake.forks.set(`${full_name}?page=3`, { status: 200, body: page(2000, 1000) });
    await runSync(org, repo);
    expect((await aliasesOf(repo)).length).toBe(2000);
    expect(fake.seen.some((l) => l.includes("page=3"))).toBe(false);
  });
});
