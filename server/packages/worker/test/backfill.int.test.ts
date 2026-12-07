// T26 integration tests: the `github_backfill` job. Postgres from the test stack; GitHub (REST and GraphQL) is an
// in-process `node:http` server that counts hits per path. Implements GH-024, GH-025, GH-026 (the row equality is
// the e2e test), GH-027, MET-046.
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import { AppError, db, jobs, newId, toJsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubClient, normalize } from "../src/github/index.js";
import { handler } from "../src/jobs/github_backfill.js";
import type { JobCtx, JobHandler, JobOutcome } from "../src/jobs/types.js";
import {
  createTestEnv,
  enqueueFor,
  eventually,
  handlersWith,
  jobRow,
  startRuntime,
  type Started,
  type TestEnv,
} from "./support.js";

const NOW = new Date("2026-12-02T10:00:00.000Z");
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const TOKEN = "ghs_BACKFILLSECRET0123456789";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

type Rec = Record<string, unknown>;

function isRecord(x: unknown): x is Rec {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const daysAgo = (d: number): string => new Date(NOW.getTime() - d * DAY_MS).toISOString();
const sinceDays = (d: number): Date => new Date(NOW.getTime() - d * DAY_MS);
const sha = (n: number, name: string): string =>
  createHash("sha1")
    .update(`t26-${String(n)}-${name}`)
    .digest("hex");

// ---- the fake GitHub ------------------------------------------------------------------------------------------------

interface FakePr {
  number: number;
  state: "open" | "closed";
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  merged_at?: string | null;
  draft?: boolean;
  author?: number;
  merge_commit_sha?: string | null;
  head_repo?: string;
  title?: string;
  reviews?: Rec[];
  comments?: Rec[];
  threads?: Rec[];
  timeline?: Rec[];
}

interface FakeDeployment {
  id: number;
  sha: string;
  environment: string;
  created_at: string;
  statuses: Rec[];
}

interface FakeRepo {
  prs: FakePr[];
  page_size: number;
  thread_page_size: number;
  checks: Map<string, Rec[]>;
  deployments: FakeDeployment[];
}

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Close the connection without answering (a network error). */
  destroy?: boolean;
}

function prJson(full_name: string, p: FakePr, detail: boolean): Rec {
  const n = p.number;
  const merged = (p.merged_at ?? null) !== null;
  return {
    id: 5_000_000 + n,
    number: n,
    title: p.title ?? `Secret title ${String(n)}`,
    state: p.state,
    created_at: p.created_at,
    updated_at: p.updated_at,
    closed_at: p.closed_at ?? null,
    merged_at: p.merged_at ?? null,
    merge_commit_sha: p.merge_commit_sha ?? null,
    draft: p.draft ?? false,
    user: { id: p.author ?? 501, login: "alice" },
    labels: [],
    head: { ref: `feature-${String(n)}`, sha: sha(n, "head"), repo: { full_name: p.head_repo ?? full_name } },
    base: { ref: "main", sha: sha(n, "base"), repo: { full_name } },
    // the list endpoint lacks these (the job must read the full object)
    ...(detail ? { additions: 10 + n, deletions: 2, changed_files: 3, merged } : {}),
  };
}

function commitJson(n: number, name: string, parent: string | null): Rec {
  return {
    sha: sha(n, name),
    commit: {
      author: { email: "Alice@Acme.example", date: "2026-11-19T09:00:00Z" },
      committer: { email: "alice@acme.example", date: "2026-11-19T09:00:00Z" },
      message: `Commit ${name}\n\nbody`,
    },
    parents: parent === null ? [] : [{ sha: sha(n, parent) }],
  };
}

function review(id: number, state: string, at: string, user = 777): Rec {
  return {
    id,
    user: { id: user },
    state,
    commit_id: "c".repeat(40),
    body: "review body",
    submitted_at: at,
  };
}

function comment(id: number, n: number, at: string, extra: Rec = {}): Rec {
  return {
    id,
    pull_request_review_id: null,
    user: { id: 777 },
    path: "src/app.ts",
    commit_id: sha(n, "head"),
    original_commit_id: sha(n, "head"),
    line: 12,
    original_line: 12,
    side: "RIGHT",
    body: "Why not a constant?",
    created_at: at,
    updated_at: at,
    ...extra,
  };
}

function threadNode(id: string, resolved: boolean, comment_ids: number[]): Rec {
  return {
    id,
    isResolved: resolved,
    path: "src/app.ts",
    line: 12,
    diffSide: "RIGHT",
    resolvedBy: resolved ? { databaseId: 777 } : null,
    comments: { nodes: comment_ids.map((databaseId) => ({ databaseId, createdAt: daysAgo(3) })) },
  };
}

class FakeGithub {
  readonly hits: string[] = [];
  readonly repos = new Map<string, FakeRepo>();
  readonly #fails: { re: RegExp; reply: Reply; left: number }[] = [];
  readonly #extra: { re: RegExp; headers: Record<string, string> }[] = [];
  /** Called with the URL of every request before it is answered. */
  onRequest: ((url: string) => void) | null = null;
  remaining = "4000";
  readonly #server: Server;
  base = "";

  constructor(private readonly clock: TestClock) {
    this.#server = createServer((req, res) => {
      void this.#handle(req).then((reply) => {
        if (reply.destroy === true) {
          req.socket.destroy();
          return;
        }
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
        res.end(JSON.stringify(reply.body ?? {}));
      });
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

  reset(): void {
    this.hits.length = 0;
    this.repos.clear();
    this.#fails.length = 0;
    this.#extra.length = 0;
    this.onRequest = null;
    this.remaining = "4000";
  }

  /** Answers requests whose `METHOD path?query` matches `re` with `reply` (`times` times, default forever). */
  fail(re: RegExp, reply: Reply, times = Number.POSITIVE_INFINITY): void {
    this.#fails.push({ re, reply, left: times });
  }

  /** Adds headers to the normal answer of matching requests. */
  withHeaders(re: RegExp, headers: Record<string, string>): void {
    this.#extra.push({ re, headers });
  }

  /** Number of requests whose `METHOD path?query` matches `re`. */
  count(re: RegExp): number {
    return this.hits.filter((h) => re.test(h)).length;
  }

  async #handle(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url ?? "/", "http://fake");
    const key = `${req.method ?? ""} ${url.pathname}${url.search}`;
    this.hits.push(key);
    this.onRequest?.(key);
    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
    }
    for (const f of this.#fails) {
      if (f.left > 0 && f.re.test(key)) {
        f.left -= 1;
        return f.reply;
      }
    }
    const reply = this.#answer(req.method ?? "", url, body);
    const extra = this.#extra.filter((e) => e.re.test(key)).flatMap((e) => Object.entries(e.headers));
    return {
      ...reply,
      headers: {
        "x-ratelimit-remaining": this.remaining,
        "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1000) + 3600),
        ...(reply.headers ?? {}),
        ...Object.fromEntries(extra),
      },
    };
  }

  #answer(method: string, url: URL, body: string): Reply {
    const path = url.pathname;
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      return {
        status: 201,
        body: { token: TOKEN, expires_at: new Date(this.clock.now().getTime() + 3_600_000).toISOString() },
      };
    }
    if (method === "POST" && path === "/graphql") {
      return this.#graphql(body);
    }
    const m = /^\/repos\/([^/]+\/[^/]+)\/(.*)$/.exec(path);
    const full_name = m?.[1];
    const rest = m?.[2];
    const repo = full_name === undefined ? undefined : this.repos.get(full_name);
    if (full_name === undefined || rest === undefined || repo === undefined) {
      return { status: 404, body: { message: "Not Found" } };
    }
    if (rest === "pulls") {
      const sorted = [...repo.prs].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return this.#page(
        url,
        sorted.map((p) => prJson(full_name, p, false)),
        repo.page_size,
      );
    }
    const pr = /^pulls\/(\d+)(?:\/(commits|reviews|comments))?$/.exec(rest);
    const issue = /^issues\/(\d+)\/timeline$/.exec(rest);
    const found = repo.prs.find((p) => p.number === Number(pr?.[1] ?? issue?.[1]));
    if ((pr !== null || issue !== null) && found === undefined) {
      return { status: 404, body: { message: "Not Found" } };
    }
    if (found !== undefined && pr !== null) {
      switch (pr[2]) {
        case undefined:
          return { status: 200, body: prJson(full_name, found, true) };
        case "commits":
          return {
            status: 200,
            body: [commitJson(found.number, "c1", null), commitJson(found.number, "c2", "c1")],
          };
        case "reviews":
          return this.#page(url, found.reviews ?? [], 100);
        default:
          return this.#page(url, found.comments ?? [], 100);
      }
    }
    if (found !== undefined && issue !== null) {
      return this.#page(url, found.timeline ?? [], 100);
    }
    const check = /^commits\/([0-9a-f]+)\/check-runs$/.exec(rest);
    if (check?.[1] !== undefined) {
      const runs = repo.checks.get(check[1]);
      if (runs === undefined) {
        return { status: 404, body: { message: "Not Found" } };
      }
      const page = this.#page(url, runs, repo.page_size);
      return { ...page, body: { total_count: runs.length, check_runs: page.body } };
    }
    if (rest === "deployments") {
      const sorted = [...repo.deployments].sort((a, b) => b.created_at.localeCompare(a.created_at));
      return this.#page(
        url,
        sorted.map((d) => ({
          id: d.id,
          sha: d.sha,
          ref: "main",
          environment: d.environment,
          creator: { id: 501 },
          created_at: d.created_at,
        })),
        repo.page_size,
      );
    }
    const statuses = /^deployments\/(\d+)\/statuses$/.exec(rest);
    if (statuses?.[1] !== undefined) {
      const dep = repo.deployments.find((d) => d.id === Number(statuses[1]));
      return dep === undefined
        ? { status: 404, body: { message: "Not Found" } }
        : this.#page(url, dep.statuses, 100);
    }
    return { status: 404, body: { message: "Not Found" } };
  }

  /** `items` cut into pages of `size` (`?page=N`), with the `Link` header GitHub sends. */
  #page(url: URL, items: unknown[], size: number): Reply {
    const page = Number(url.searchParams.get("page") ?? "1");
    const slice = items.slice((page - 1) * size, page * size);
    const headers: Record<string, string> = {};
    if (page * size < items.length) {
      const next = new URL(url.toString());
      next.searchParams.set("page", String(page + 1));
      headers.link = `<${this.base}${next.pathname}${next.search}>; rel="next"`;
    }
    return { status: 200, headers, body: slice };
  }

  #graphql(body: string): Reply {
    const parsed: unknown = JSON.parse(body);
    const vars = isRecord(parsed) && isRecord(parsed.variables) ? parsed.variables : {};
    const repo = this.repos.get(`${String(vars.owner)}/${String(vars.name)}`);
    const pr = repo?.prs.find((p) => p.number === vars.number);
    if (repo === undefined || pr === undefined) {
      return { status: 200, body: { data: { repository: null }, errors: [{ message: "not found" }] } };
    }
    const nodes = pr.threads ?? [];
    const from = typeof vars.cursor === "string" ? Number(vars.cursor.slice(1)) : 0;
    const to = from + repo.thread_page_size;
    return {
      status: 200,
      body: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: to < nodes.length, endCursor: `c${String(to)}` },
                nodes: nodes.slice(from, to),
              },
            },
          },
        },
      },
    };
  }
}

// ---- the test world ------------------------------------------------------------------------------------------------

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let fake: FakeGithub;
const started: Started[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  fake = new FakeGithub(clock);
  await fake.start();
});

afterAll(async () => {
  await fake.stop();
  await env.drop();
});

beforeEach(async () => {
  await env.reset();
  await env.owner.deleteFrom("git_installations").execute();
  clock.set(NOW);
  fake.reset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(started.splice(0).map((s) => s.stop()));
});

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

let installationCounter = 8000;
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

let repoCounter = 9000;
interface World {
  org: Uuid;
  repo: Uuid;
  full_name: string;
  fr: FakeRepo;
}

/** An org with one repo whose GitHub side is the returned `fr` (edit it before running the job). */
async function world(opts: { installation?: boolean; active?: boolean } = {}): Promise<World> {
  const org = await newOrg("t26");
  repoCounter += 1;
  const full_name = `acme/alpha-${String(repoCounter)}`;
  const url_normalized = normalizeRepoUrl(`https://github.com/${full_name}`);
  if (url_normalized === null) {
    throw AppError.internal("cannot normalize");
  }
  const repo = newId();
  await env.owner
    .insertInto("repos")
    .values({
      id: repo,
      org_id: org,
      installation_id: opts.installation === false ? null : await newInstallation(org),
      provider: "github",
      external_id: String(repoCounter),
      full_name,
      url_normalized,
      url_key: urlKey(url_normalized),
      active: opts.active ?? true,
    })
    .execute();
  const fr: FakeRepo = { prs: [], page_size: 100, thread_page_size: 100, checks: new Map(), deployments: [] };
  fake.repos.set(full_name, fr);
  return { org, repo, full_name, fr };
}

function github(): GithubClient {
  return new GithubClient({
    app_id: "12345",
    private_key_pem: PEM,
    api_base_url: fake.base,
    graphql_url: `${fake.base}/graphql`,
    git_url_template: "file:///nowhere/{full_name}.git",
    clock,
  });
}

function ctxFor(
  org: Uuid | null,
  opts: { signal?: AbortSignal; attempt?: number; log?: Stores["log"]; github?: GithubClient } = {},
): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind: "github_backfill" },
    attempt: opts.attempt ?? 0,
    deadline_passed: false,
    github: opts.github ?? github(),
    mirrors_root: "/nonexistent",
    log: opts.log ?? stores.log,
    signal: opts.signal ?? new AbortController().signal,
  };
}

function run(w: World, since: Date = sinceDays(540), ctx: JobCtx = ctxFor(w.org)): Promise<JobOutcome> {
  return handler.run(ctx, { repo_id: w.repo, since: since.toISOString() });
}

function expectRetry(o: JobOutcome): { after_ms: number; reason: string; planned?: boolean } {
  if (o.kind !== "retry") {
    throw AppError.internal(`expected retry, got ${o.kind}`);
  }
  return o;
}

async function count(table: string, org: Uuid): Promise<number> {
  const r = await sql<{
    n: string;
  }>`SELECT count(*) AS n FROM ${sql.table(table)} WHERE org_id = ${org}`.execute(env.owner);
  return Number(r.rows[0]?.n ?? "0");
}

async function progressOf(w: World) {
  return env.owner.selectFrom("backfill_progress").selectAll().where("repo_id", "=", w.repo).execute();
}

async function jobsOf(org: Uuid, kind?: string) {
  let q = env.owner.selectFrom("jobs").selectAll().where("org_id", "=", org);
  if (kind !== undefined) {
    q = q.where("kind", "=", kind);
  }
  return q.execute();
}

/** Every normalized row of the org as comparable text (no ids, no ingestion timestamps). */
async function snapshot(org: Uuid): Promise<string> {
  const q = async (table: string, cols: string): Promise<string> => {
    const r = await sql<Rec>`SELECT * FROM ${sql.table(table)} WHERE org_id = ${org}`.execute(env.owner);
    const rows = r.rows.map((row) =>
      JSON.stringify(Object.fromEntries(cols.split(",").map((c) => [c, row[c]]))),
    );
    return `${table}\n${rows.sort().join("\n")}`;
  };
  return [
    await q(
      "pull_requests",
      "number,state,title,additions,deletions,changed_files,head_sha,gh_updated_at,ready_for_review_at,first_review_at,approved_at,first_commit_at,head_repo_full_name",
    ),
    await q("pr_commits", "commit_sha,position"),
    await q("pr_reviews", "github_review_id,state,submitted_at"),
    await q("pr_review_comments", "github_comment_id,thread_id,path,line,body"),
    await q(
      "pr_review_threads",
      "github_thread_id,resolved,resolved_by_github_user_id,resolved_at,path,line,side",
    ),
    await q("pr_events", "action,occurred_at,actor_github_user_id"),
    await q("check_runs", "github_check_run_id,head_sha,name,status,conclusion"),
    await q("deployments", "external_id,sha,environment,is_production,status,succeeded_at"),
    await q("deployment_statuses", "github_status_id,state"),
  ].join("\n");
}

const merged = (n: number, updated: number): FakePr => ({
  number: n,
  state: "closed",
  created_at: daysAgo(updated + 2),
  updated_at: daysAgo(updated),
  closed_at: daysAgo(updated),
  merged_at: daysAgo(updated),
  merge_commit_sha: sha(n, "merge"),
});
const closedUnmerged = (n: number, updated: number): FakePr => ({
  number: n,
  state: "closed",
  created_at: daysAgo(updated + 2),
  updated_at: daysAgo(updated),
  closed_at: daysAgo(updated),
});
const open = (n: number, updated: number): FakePr => ({
  number: n,
  state: "open",
  created_at: daysAgo(updated + 2),
  updated_at: daysAgo(updated),
});

/** The three PRs of the first task test: merged, closed and open, the open one with a resolved thread. */
function threePrs(w: World): void {
  const one = merged(1, 10);
  one.reviews = [review(9001, "APPROVED", daysAgo(11)), review(9002, "PENDING", daysAgo(11))];
  one.comments = [comment(7001, 1, daysAgo(11)), comment(7002, 1, daysAgo(11), { in_reply_to_id: 7001 })];
  one.threads = [threadNode("PRRT_one", true, [7001, 7002])];
  one.timeline = [
    { event: "closed", actor: { id: 501 }, created_at: daysAgo(10) },
    { event: "merged", actor: { id: 501 }, created_at: daysAgo(10) },
    { event: "commented", actor: { id: 501 }, created_at: daysAgo(11) },
  ];
  const two = closedUnmerged(2, 20);
  two.timeline = [{ event: "closed", actor: { id: 501 }, created_at: daysAgo(20) }];
  const three = open(3, 1);
  three.timeline = [{ event: "ready_for_review", actor: { id: 501 }, created_at: daysAgo(1) }];
  w.fr.prs.push(one, two, three);
  w.fr.checks.set(sha(1, "head"), [
    { id: 8001, head_sha: sha(1, "head"), name: "build", status: "completed", conclusion: "success" },
  ]);
  w.fr.checks.set(sha(1, "merge"), [
    { id: 8002, head_sha: sha(1, "merge"), name: "deploy", status: "completed", conclusion: "success" },
  ]);
  w.fr.checks.set(sha(3, "head"), [
    { id: 8003, head_sha: sha(3, "head"), name: "build", status: "in_progress", conclusion: null },
  ]);
  w.fr.page_size = 2; // the PR list is split over two pages
}

// ---- GH-025: the import ----------------------------------------------------------------------------------------------

describe("the import", () => {
  it("backfill_imports_prs_reviews_comments_threads_checks (GH-025, GH-024)", async () => {
    const w = await world();
    threePrs(w);
    const outcome = await run(w);
    expect(outcome).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
    expect(await count("pr_commits", w.org)).toBe(6);
    expect(await count("pr_reviews", w.org)).toBe(1); // the pending review is not stored
    expect(await count("pr_review_comments", w.org)).toBe(2);
    expect(await count("pr_review_threads", w.org)).toBe(1);
    expect(await count("check_runs", w.org)).toBe(3);
    // the list lacks additions: the full object was read
    const pr1 = await env.owner
      .selectFrom("pull_requests")
      .selectAll()
      .where("repo_id", "=", w.repo)
      .where("number", "=", 1)
      .executeTakeFirstOrThrow();
    expect(pr1.additions).toBe(11);
    expect(pr1.state).toBe("merged");
    expect(pr1.first_review_at?.toISOString()).toBe(daysAgo(11));
    expect(pr1.approved_at?.toISOString()).toBe(daysAgo(11));
    const actions = (
      await env.owner.selectFrom("pr_events").select("action").where("org_id", "=", w.org).execute()
    )
      .map((e) => e.action)
      .sort();
    expect(actions).toEqual(["closed", "closed", "opened", "opened", "opened", "ready_for_review"]);
    const progress = await progressOf(w);
    expect(progress).toHaveLength(1);
    expect(progress[0]?.stage).toBe("done");
    expect(progress[0]?.prs_done).toBe(3);
    expect(progress[0]?.finished_at?.toISOString()).toBe(NOW.toISOString());
    expect(w.fr.page_size).toBe(2);
    expect(fake.count(/^GET \/repos\/[^/]+\/[^/]+\/pulls\?/)).toBe(2);
  });

  it("costs 6 REST calls and 1 GraphQL call for an open PR and 7 and 1 for a merged one (sizing for I6, GH-027)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1), merged(2, 2));
    w.fr.checks.set(sha(2, "merge"), []);
    await run(w);
    const rest = (n: number) =>
      fake.count(
        new RegExp(
          `^GET /repos/[^/]+/[^/]+/(pulls/${String(n)}|issues/${String(n)}/|commits/(${sha(n, "head")}|${sha(n, "merge")})/)`,
        ),
      );
    expect(rest(1)).toBe(5 + 1); // detail, commits, reviews, comments, timeline, one check-run page
    expect(rest(2)).toBe(5 + 2); // and the check-run page of the merge commit
    expect(fake.count(/^POST \/graphql/)).toBe(2);
  });

  it("a review thread keeps its resolution and links its comments (GH-025)", async () => {
    const w = await world();
    threePrs(w);
    await run(w);
    const thread = await env.owner
      .selectFrom("pr_review_threads")
      .selectAll()
      .where("org_id", "=", w.org)
      .executeTakeFirstOrThrow();
    expect(thread.github_thread_id).toBe("PRRT_one");
    expect(thread.resolved).toBe(true);
    expect(thread.resolved_by_github_user_id).toBe("777");
    expect(thread.resolved_at).toBeNull(); // GraphQL does not say when
    expect([thread.path, thread.line, thread.side]).toEqual(["src/app.ts", 12, "RIGHT"]);
    const comments = await env.owner
      .selectFrom("pr_review_comments")
      .select("thread_id")
      .where("org_id", "=", w.org)
      .execute();
    expect(comments.map((c) => c.thread_id)).toEqual(["PRRT_one", "PRRT_one"]);
  });

  it("review threads are read page by page (GH-025)", async () => {
    const w = await world();
    const pr = open(1, 2);
    pr.comments = [comment(7001, 1, daysAgo(3)), comment(7002, 1, daysAgo(3)), comment(7003, 1, daysAgo(3))];
    pr.threads = [
      threadNode("PRRT_a", false, [7001]),
      threadNode("PRRT_b", true, [7002]),
      threadNode("PRRT_c", false, [7003]),
    ];
    w.fr.prs.push(pr);
    w.fr.thread_page_size = 2;
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pr_review_threads", w.org)).toBe(3);
    expect(fake.count(/^POST \/graphql/)).toBe(2);
  });

  it("timeline events become pr_events and the opening time decides ready_for_review_at (GH-025)", async () => {
    const w = await world();
    const readyLater = open(1, 5);
    readyLater.draft = false;
    readyLater.created_at = daysAgo(8);
    readyLater.timeline = [
      { event: "labeled", actor: { id: 501 }, created_at: daysAgo(7), label: { name: "bug" } },
      {
        event: "review_requested",
        actor: { id: 501 },
        created_at: daysAgo(7),
        requested_reviewer: { login: "bob" },
      },
      { event: "ready_for_review", actor: { id: 501 }, created_at: daysAgo(6) },
      { event: "convert_to_draft", actor: { id: 501 }, created_at: daysAgo(5) },
      { event: "closed", actor: { id: 501 }, created_at: daysAgo(4) },
      { event: "reopened", actor: { id: 501 }, created_at: daysAgo(3) },
      { event: "assigned", actor: { id: 501 }, created_at: daysAgo(3) },
    ];
    const openedReady = open(2, 4);
    openedReady.created_at = daysAgo(9);
    openedReady.timeline = [{ event: "convert_to_draft", actor: { id: 501 }, created_at: daysAgo(8) }];
    w.fr.prs.push(readyLater, openedReady);
    await run(w);
    const events = await env.owner
      .selectFrom("pull_requests")
      .innerJoin("pr_events", "pr_events.pr_id", "pull_requests.id")
      .select([
        "pull_requests.number",
        "pr_events.action",
        "pr_events.occurred_at",
        "pr_events.actor_github_user_id",
      ])
      .where("pull_requests.repo_id", "=", w.repo)
      .execute();
    const of = (n: number) =>
      events
        .filter((e) => e.number === n)
        .map((e) => `${e.action}@${e.occurred_at.toISOString()}`)
        .sort();
    expect(of(1)).toEqual(
      [
        `opened@${daysAgo(8)}`,
        `labeled@${daysAgo(7)}`,
        `review_requested@${daysAgo(7)}`,
        `ready_for_review@${daysAgo(6)}`,
        `converted_to_draft@${daysAgo(5)}`,
        `closed@${daysAgo(4)}`,
        `reopened@${daysAgo(3)}`,
      ].sort(),
    );
    expect(events.find((e) => e.action === "opened")?.actor_github_user_id).toBe("501");
    const ready = await env.owner
      .selectFrom("pull_requests")
      .select(["number", "ready_for_review_at"])
      .where("repo_id", "=", w.repo)
      .execute();
    // PR 1 was opened as a draft and made ready 6 days ago; PR 2 was opened ready (it was converted to a draft later)
    expect(ready.find((r) => r.number === 1)?.ready_for_review_at?.toISOString()).toBe(daysAgo(6));
    expect(ready.find((r) => r.number === 2)?.ready_for_review_at?.toISOString()).toBe(daysAgo(9));
  });

  it("a PR from a fork is imported and its invisible check runs are skipped silently (GH-025)", async () => {
    const w = await world();
    const pr = open(1, 2);
    pr.head_repo = "mallory/alpha";
    w.fr.prs.push(pr); // no check runs registered: GitHub answers 404 for the fork's head
    expect(await run(w)).toEqual({ kind: "done" });
    const row = await env.owner
      .selectFrom("pull_requests")
      .select("head_repo_full_name")
      .where("repo_id", "=", w.repo)
      .executeTakeFirstOrThrow();
    expect(row.head_repo_full_name).toBe("mallory/alpha");
  });

  it("check runs are read page by page for the head and the merge commit (GH-025)", async () => {
    const w = await world();
    w.fr.prs.push(merged(1, 3));
    w.fr.page_size = 1;
    w.fr.checks.set(sha(1, "head"), [
      { id: 8101, head_sha: sha(1, "head"), name: "a", status: "completed", conclusion: "success" },
      { id: 8102, head_sha: sha(1, "head"), name: "b", status: "completed", conclusion: "failure" },
    ]);
    w.fr.checks.set(sha(1, "merge"), [
      { id: 8103, head_sha: sha(1, "merge"), name: "c", status: "completed", conclusion: "success" },
    ]);
    await run(w);
    expect(await count("check_runs", w.org)).toBe(3);
  });
});

// ---- MET-046: the window ------------------------------------------------------------------------------------------------

describe("the window", () => {
  it("backfill_stops_at_since (MET-046)", async () => {
    const w = await world();
    w.fr.prs.push(merged(1, 510), merged(2, 570)); // 17 and 19 months old
    expect(await run(w, sinceDays(540))).toEqual({ kind: "done" });
    const numbers = (
      await env.owner.selectFrom("pull_requests").select("number").where("repo_id", "=", w.repo).execute()
    ).map((r) => r.number);
    expect(numbers).toEqual([1]);
    expect(fake.count(/\/pulls\/2/)).toBe(0); // the 19 month old PR cost no call but the list page
  });

  it("stops at the first PR older than since, even when a later page holds more (GH-025)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1), open(2, 100), open(3, 200));
    w.fr.page_size = 1;
    await run(w, sinceDays(50));
    expect(fake.count(/^GET \/repos\/[^/]+\/[^/]+\/pulls\?/)).toBe(2);
    expect(await count("pull_requests", w.org)).toBe(1);
  });

  it("a 2 day catch-up finds a review no webhook delivered (GH-025, GH-043)", async () => {
    const w = await world();
    const recent = open(1, 1);
    recent.reviews = [review(9001, "COMMENTED", daysAgo(1))];
    w.fr.prs.push(recent, open(2, 30));
    await run(w, sinceDays(2));
    expect(await count("pr_reviews", w.org)).toBe(1);
    expect(await count("pull_requests", w.org)).toBe(1);
  });
});

// ---- GH-027: rate limits and resuming ------------------------------------------------------------------------------------

describe("rate limits", () => {
  it("backfill_resumes_after_rate_limit (GH-027)", async () => {
    const w = await world();
    threePrs(w);
    const page2 = /^GET \/repos\/[^/]+\/[^/]+\/pulls\?.*page=2/;
    fake.fail(page2, {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1000) + 600),
      },
      body: { message: "rate limit" },
    });
    const first = expectRetry(await run(w));
    expect(first.after_ms).toBe(600_000);
    const progress = await progressOf(w);
    expect(progress[0]?.stage).toBe("pulls");
    expect(progress[0]?.next_url).toContain("page=2");
    expect(await count("pull_requests", w.org)).toBe(2); // page 1 is in
    const page1Hits = fake.count(/^GET \/repos\/[^/]+\/[^/]+\/pulls\?(?!.*page=2)/);

    fake.reset();
    w.fr.page_size = 2;
    fake.repos.set(w.full_name, w.fr);
    expect(await run(w)).toEqual({ kind: "done" });
    expect(page1Hits).toBe(1);
    expect(fake.count(/^GET \/repos\/[^/]+\/[^/]+\/pulls\?(?!.*page=2)/)).toBe(0); // page 1 is not read again
    expect(await count("pull_requests", w.org)).toBe(3);
    expect((await progressOf(w))[0]?.stage).toBe("done");
  });

  it("a secondary limit with retry-after waits at least that long and loses nothing (GH-027)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(
      /\/pulls\/2\/reviews/,
      { status: 429, headers: { "retry-after": "120" }, body: { message: "secondary" } },
      1,
    );
    const first = expectRetry(await run(w));
    expect(first.after_ms).toBe(120_000);
    expect(await count("pull_requests", w.org)).toBe(2); // PR 3 and PR 1 were written, PR 2 stopped the run
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
  });

  it("a rate limit never waits less than 60 seconds (GH-027)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1));
    fake.fail(/\/pulls\?/, { status: 429, headers: { "retry-after": "5" }, body: {} }, 1);
    expect(expectRetry(await run(w)).after_ms).toBe(60_000);
  });

  it("backfill_keeps_reserve (GH-027)", async () => {
    const w = await world();
    threePrs(w);
    const reset = Math.floor(NOW.getTime() / 1000) + 900;
    fake.withHeaders(/\/pulls\?/, { "x-ratelimit-remaining": "400", "x-ratelimit-reset": String(reset) });
    const outcome = expectRetry(await run(w));
    expect(outcome.after_ms).toBe(900_000);
    expect(await count("pull_requests", w.org)).toBe(0); // below the reserve: no per-PR call at all
    expect(fake.count(/\/pulls\/\d+/)).toBe(0);
    const progress = await progressOf(w);
    expect(progress).toHaveLength(1);
    expect(progress[0]?.stage).toBe("pulls");
  });

  it("the reserve is checked after every call of a PR (GH-027)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.withHeaders(/\/pulls\/1\/commits/, { "x-ratelimit-remaining": "499" });
    expectRetry(await run(w));
    expect(await count("pull_requests", w.org)).toBe(1); // PR 3 is in; PR 1 is written only after all its calls
    expect(fake.count(/\/pulls\/1\/reviews/)).toBe(0);
  });

  it("the job queue shows queued, not failed, with run_after at the retry-after time (GH-027 AC1)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1));
    fake.fail(/\/pulls\?/, { status: 429, headers: { "retry-after": "120" }, body: {} });
    await env.setClock(NOW);
    const id = await enqueueFor(
      env,
      w.org,
      {
        kind: "github_backfill",
        payload: { repo_id: w.repo, since: sinceDays(540).toISOString() },
        dedupe_key: `backfill:${w.repo}`,
        priority: -10,
      },
      NOW,
    );
    const wrapped: JobHandler = {
      ...handler,
      run: (ctx, payload) => handler.run({ ...ctx, github: github() }, payload),
    };
    started.push(startRuntime(stores, handlersWith(wrapped)));
    const row = await eventually(async () => {
      const r = await jobRow(env, id);
      return r.run_after.getTime() > NOW.getTime() ? r : null; // a planned pause is not an attempt
    });
    expect(row.status).toBe("queued");
    expect(row.attempts).toBe(0);
    expect(row.run_after.getTime() - NOW.getTime()).toBeGreaterThanOrEqual(120_000);
    expect(row.last_error ?? "").not.toContain(TOKEN);
  });
});

// ---- resuming after a failure and the run budget ---------------------------------------------------------------------

describe("resuming", () => {
  it("a server error on the list is a retry and the next run continues at that page (resume after failure)", async () => {
    const w = await world();
    threePrs(w);
    fake.fail(/pulls\?.*page=2/, { status: 502, body: {} }, 1);
    expect(expectRetry(await run(w)).reason).toContain("502");
    const progress = await progressOf(w);
    expect(progress[0]?.next_url).toContain("page=2");
    expect(await run(w)).toEqual({ kind: "done" });
    expect(fake.count(/^GET \/repos\/[^/]+\/[^/]+\/pulls\?(?!.*page=2)/)).toBe(1);
    expect(await count("pull_requests", w.org)).toBe(3);
  });

  it("a thrown error mid-run keeps the finished pages and the retry completes (resume after failure)", async () => {
    const w = await world();
    threePrs(w);
    // the process "dies" while PR 1 is read: the handler's promise rejects
    class Crashing extends GithubClient {
      override getPage(installation_id: number, path: string): ReturnType<GithubClient["getPage"]> {
        if (path.includes("/pulls/1/reviews")) {
          return Promise.reject(new Error("worker crashed"));
        }
        return super.getPage(installation_id, path);
      }
    }
    const crashing = new Crashing({
      app_id: "12345",
      private_key_pem: PEM,
      api_base_url: fake.base,
      graphql_url: `${fake.base}/graphql`,
      git_url_template: "file:///nowhere/{full_name}.git",
      clock,
    });
    await expect(run(w, sinceDays(540), ctxFor(w.org, { github: crashing }))).rejects.toThrow(
      "worker crashed",
    );
    expect(await count("pull_requests", w.org)).toBe(1); // PR 3 was finished before PR 1 crashed
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
  });

  it("a restart after a finished page does not read that page again (resume after failure)", async () => {
    const w = await world();
    threePrs(w);
    // the budget runs out right after page 1 is saved: the second run continues at page 2
    let tripped = false;
    fake.onRequest = (url) => {
      if (!tripped && /pulls\?.*page=2/.test(url)) {
        tripped = true;
        clock.set(new Date(NOW.getTime() + 29 * MIN_MS));
      }
    };
    const first = expectRetry(await run(w));
    expect(first.after_ms).toBe(1000);
    expect(first.reason).toContain("budget");
    expect((await progressOf(w))[0]?.next_url).toContain("page=2");
    clock.set(NOW);
    expect(await run(w)).toEqual({ kind: "done" });
    expect(fake.count(/^GET \/repos\/[^/]+\/[^/]+\/pulls\?(?!.*page=2)/)).toBe(1);
    expect(await count("pull_requests", w.org)).toBe(3);
  });

  it("after a 2 minute slice progress is saved and the job pauses for 1 s, as a planned retry (R3)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.onRequest = (url) => {
      if (/\/pulls\/1(\?|$)/.test(url.split(" ")[1] ?? "")) {
        clock.set(new Date(NOW.getTime() + 29 * MIN_MS));
      }
    };
    const paused = expectRetry(await run(w));
    expect(paused.after_ms).toBe(1000);
    expect(paused.reason).toContain("budget");
    expect(await count("pull_requests", w.org)).toBe(2); // PR 3 and PR 1 were finished before the budget check
    clock.set(NOW);
    fake.onRequest = null;
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
    expect(await count("pr_commits", w.org)).toBe(6);
  });

  it("an aborted job retries without writing (PLT-003)", async () => {
    const w = await world();
    threePrs(w);
    const ac = new AbortController();
    ac.abort();
    expectRetry(await run(w, sinceDays(540), ctxFor(w.org, { signal: ac.signal })));
    expect(await count("pull_requests", w.org)).toBe(0);
  });

  it("declares a 30 minute timeout below the stale window", () => {
    expect(handler.timeout_ms).toBe(30 * MIN_MS);
    expect(handler.kind).toBe("github_backfill");
  });
});

// ---- errors on single PRs --------------------------------------------------------------------------------------------

describe("errors", () => {
  it("a PR that GitHub cannot show is skipped and counted, the others are imported", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/2\/reviews/, { status: 404, body: { message: "Not Found" } });
    const log = stores.log.child({});
    const warn = vi.spyOn(log, "warn");
    const info = vi.spyOn(log, "info");
    expect(await run(w, sinceDays(540), ctxFor(w.org, { log }))).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(2); // PR 2 wrote nothing
    const done = info.mock.calls.map((c) => JSON.stringify(c)).join("\n");
    expect(done).toMatch(/"skipped":1/);
    expect(JSON.stringify(warn.mock.calls)).toContain("skipped");
  });

  it("a server error on a PR retries the job instead of losing the PR (first attempts)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/2\/comments/, { status: 500, body: {} }, 1);
    expectRetry(await run(w));
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
  });

  it("a PR that keeps answering 500 is skipped after three failed runs in a row, whatever the job's attempt (R1)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/2\/comments/, { status: 500, body: {} });
    // attempt 9 on purpose: the failure count is the progress row's, not the job's
    expectRetry(await run(w, sinceDays(540), ctxFor(w.org, { attempt: 9 })));
    expect((await progressOf(w))[0]?.fail_count).toBe(1);
    expectRetry(await run(w, sinceDays(540), ctxFor(w.org, { attempt: 9 })));
    expect((await progressOf(w))[0]?.fail_count).toBe(2);
    expect(await run(w, sinceDays(540), ctxFor(w.org, { attempt: 9 }))).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(2);
    const row = (await progressOf(w))[0];
    expect([row?.prs_skipped, row?.last_skipped, row?.fail_count]).toEqual([1, "2", 0]);
  });

  it("a list endpoint that answers 404 fails the job, an unreadable payload fails it too", async () => {
    const w = await world();
    fake.repos.delete(w.full_name);
    expect((await run(w)).kind).toBe("fail");
    expect(await handler.run(ctxFor(w.org), { repo_id: "not-a-uuid", since: "x" })).toMatchObject({
      kind: "fail",
    });
    expect(
      await handler.run(ctxFor(null), { repo_id: w.repo, since: sinceDays(1).toISOString() }),
    ).toMatchObject({ kind: "fail" });
  });

  it("a repo without an installation fails, an inactive repo is done without a call", async () => {
    const noApp = await world({ installation: false });
    expect((await run(noApp)).kind).toBe("fail");
    const inactive = await world({ active: false });
    expect(await run(inactive)).toEqual({ kind: "done" });
    expect(fake.hits).toEqual([]);
  });

  it("logs ids and sizes only, never a token or a title (NFR-020)", async () => {
    const w = await world();
    threePrs(w);
    const log = stores.log.child({});
    const spies = (["info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(log, level));
    await run(w, sinceDays(540), ctxFor(w.org, { log }));
    const text = spies.map((s) => JSON.stringify(s.mock.calls)).join("\n");
    expect(text).toContain("github_backfill");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("Secret title");
  });
});

// ---- jobs enqueued ----------------------------------------------------------------------------------------------------

describe("follow-up jobs", () => {
  it("backfill_does_not_enqueue_reconcile", async () => {
    const w = await world();
    threePrs(w);
    await run(w);
    const jobs = await jobsOf(w.org);
    const kinds = jobs.map((j) => j.kind);
    for (const kind of ["reconcile_merge", "reconcile_sync", "pr_snapshot", "pr_final"]) {
      expect(kinds).not.toContain(kind);
    }
    const attribution = jobs.filter((j) => j.kind === "comment_attribution");
    expect(
      attribution.map((j) => j.payload).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual([{ comment_id: 7001 }, { comment_id: 7002 }]);
    expect(attribution.map((j) => j.dedupe_key).sort()).toEqual(["cattr:7001", "cattr:7002"]);
    expect(new Set(kinds)).toEqual(new Set(["comment_attribution"]));
  });

  it("backfill_deployments_and_production", async () => {
    const w = await world();
    w.fr.deployments.push(
      {
        id: 3001,
        sha: sha(1, "merge"),
        environment: "production",
        created_at: daysAgo(5),
        statuses: [
          { id: 4001, state: "in_progress", created_at: daysAgo(5) },
          { id: 4002, state: "success", created_at: daysAgo(4) },
        ],
      },
      {
        id: 3002,
        sha: sha(2, "merge"),
        environment: "staging",
        created_at: daysAgo(6),
        statuses: [{ id: 4003, state: "success", created_at: daysAgo(6) }],
      },
      {
        id: 3003,
        sha: sha(3, "merge"),
        environment: "production",
        created_at: daysAgo(7),
        statuses: [{ id: 4004, state: "failure", created_at: daysAgo(7) }],
      },
      {
        id: 3004,
        sha: sha(4, "merge"),
        environment: "production",
        created_at: daysAgo(700),
        statuses: [{ id: 4005, state: "success", created_at: daysAgo(700) }],
      },
    );
    w.fr.page_size = 2;
    expect(await run(w)).toEqual({ kind: "done" });
    const deployments = await env.owner
      .selectFrom("deployments")
      .selectAll()
      .where("repo_id", "=", w.repo)
      .orderBy("external_id")
      .execute();
    expect(deployments.map((d) => d.external_id)).toEqual(["3001", "3002", "3003"]); // the 700 day old one is out of the window
    expect(deployments[0]?.succeeded_at?.toISOString()).toBe(daysAgo(4));
    expect(deployments[0]?.status).toBe("success");
    expect(deployments[0]?.is_production).toBe(true);
    expect(deployments[1]?.is_production).toBe(false);
    expect(deployments[2]?.succeeded_at).toBeNull();
    const marks = await jobsOf(w.org, "production_mark");
    expect(marks.map((j) => j.dedupe_key)).toEqual([`prod:${deployments[0]?.id ?? ""}`]);
    expect(marks[0]?.payload).toEqual({ repo_id: w.repo, deployment_id: deployments[0]?.id });
    expect(await count("deployment_statuses", w.org)).toBe(4);
    expect((await progressOf(w))[0]?.stage).toBe("done");
  });
});

// ---- idempotency and isolation --------------------------------------------------------------------------------------------

describe("idempotency and isolation", () => {
  it("backfill_second_run_no_calls", async () => {
    const w = await world();
    threePrs(w);
    expect(await run(w)).toEqual({ kind: "done" });
    const hits = fake.hits.length;
    const rows = await snapshot(w.org);
    expect(await run(w)).toEqual({ kind: "done" });
    expect(fake.hits.length).toBe(hits); // zero API calls
    expect(await snapshot(w.org)).toBe(rows);
  });

  it("a forced re-run with the progress row deleted writes identical rows and no new jobs", async () => {
    const w = await world();
    threePrs(w);
    w.fr.deployments.push({
      id: 3001,
      sha: sha(1, "merge"),
      environment: "production",
      created_at: daysAgo(4),
      statuses: [{ id: 4002, state: "success", created_at: daysAgo(4) }],
    });
    await run(w);
    const rows = await snapshot(w.org);
    const jobsBefore = (await jobsOf(w.org)).length;
    await env.owner.deleteFrom("backfill_progress").where("repo_id", "=", w.repo).execute();
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await snapshot(w.org)).toBe(rows);
    expect((await jobsOf(w.org)).length).toBe(jobsBefore);
  });

  it("a different since has its own progress row and old incremental rows are cleaned", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1));
    const row = (since: Date, started: Date, finished: Date | null) => ({
      org_id: w.org,
      repo_id: w.repo,
      since,
      stage: "done",
      started_at: started,
      finished_at: finished,
    });
    const old = new Date(NOW.getTime() - 40 * DAY_MS);
    await env.owner
      .insertInto("backfill_progress")
      .values([
        row(new Date(old.getTime() - 2 * DAY_MS), old, old), // incremental, finished 40 days ago: removed
        row(new Date(old.getTime() - 540 * DAY_MS), old, old), // the long backfill: kept
        row(
          new Date(NOW.getTime() - 7 * DAY_MS),
          new Date(NOW.getTime() - 5 * DAY_MS),
          new Date(NOW.getTime() - 5 * DAY_MS),
        ), // recent: kept
      ])
      .execute();
    await run(w, sinceDays(2));
    const rows = await progressOf(w);
    expect(rows).toHaveLength(3);
    expect(rows.some((r) => r.since.getTime() === old.getTime() - 2 * DAY_MS)).toBe(false);
    expect(rows.some((r) => r.since.getTime() === sinceDays(2).getTime() && r.stage === "done")).toBe(true);
  });

  it("two_org_isolation: a job of another org cannot backfill a repo it does not own (ORG-007)", async () => {
    const a = await world();
    const b = await world();
    threePrs(a);
    threePrs(b);
    // org B's job names org A's repo
    expect(
      (await handler.run(ctxFor(b.org), { repo_id: a.repo, since: sinceDays(540).toISOString() })).kind,
    ).toBe("fail");
    expect(await count("pull_requests", a.org)).toBe(0);
    expect(await count("pull_requests", b.org)).toBe(0);
    expect(await progressOf(a)).toEqual([]);
    expect(await run(a)).toEqual({ kind: "done" });
    expect(await count("pull_requests", a.org)).toBe(3);
    expect(await count("pull_requests", b.org)).toBe(0);
    expect(await count("backfill_progress", b.org)).toBe(0);
    // the runtime login sees a progress row only inside its own org
    const seen = await stores.pg.selectFrom("backfill_progress").selectAll().execute();
    expect(seen).toEqual([]);
  });

  it("writes only backfill_progress itself: every GitHub table goes through T25 (GH-024)", () => {
    const text = readFileSync(new URL("../src/jobs/github_backfill.ts", import.meta.url), "utf8");
    const tables = new Set<string>();
    for (const m of text.matchAll(/(?:insertInto|updateTable|deleteFrom)\(\s*"(\w+)"/g)) {
      tables.add(m[1] ?? "");
    }
    for (const m of text.matchAll(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/g)) {
      tables.add(m[1] ?? "");
    }
    expect([...tables].filter((t) => t !== "backfill_progress")).toEqual([]);
    expect(text).not.toMatch(/reconcile_|pr_snapshot|pr_final/);
  });
});

// ---- review round: classification, planned pauses, slices, live data -----------------------------------------------------

describe("what an error of one PR means (R1)", () => {
  const rateWords = "You have exceeded a secondary rate limit. Please wait a few minutes";
  const cases: [string, Reply, "pause" | "retry" | "skip"][] = [
    [
      "a 403 secondary rate limit without retry-after",
      { status: 403, body: { message: rateWords } },
      "pause",
    ],
    [
      "a 403 abuse detection message",
      { status: 403, body: { message: "abuse detection mechanism" } },
      "pause",
    ],
    ["a 429 without retry-after", { status: 429, body: { message: "Too Many Requests" } }, "pause"],
    ["a 502 burst", { status: 502, body: {} }, "retry"],
    ["a 408", { status: 408, body: {} }, "retry"],
    ["a network error", { status: 200, destroy: true }, "retry"],
    ["a 403 that is no rate limit", { status: 403, body: { message: "Resource not accessible" } }, "skip"],
    ["a 404", { status: 404, body: { message: "Not Found" } }, "skip"],
    ["a 410", { status: 410, body: { message: "Gone" } }, "skip"],
    ["a 422", { status: 422, body: { message: "Unprocessable" } }, "skip"],
  ];
  it.each(cases)("%s", async (_name, reply, verdict) => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/2\/reviews/, reply);
    const outcome = await run(w);
    const progress = (await progressOf(w))[0];
    if (verdict === "skip") {
      expect(outcome).toEqual({ kind: "done" });
      expect(await count("pull_requests", w.org)).toBe(2);
      expect([progress?.prs_skipped, progress?.last_skipped]).toEqual([1, "2"]);
      return;
    }
    const retry = expectRetry(outcome);
    expect(progress?.prs_skipped).toBe(0);
    expect(await count("pull_requests", w.org)).toBe(2); // PR 3 and PR 1 are in, PR 2 waits
    expect(progress?.page_pos).toBe(2);
    if (verdict === "pause") {
      expect(retry.planned).toBe(true);
      expect(retry.after_ms).toBeGreaterThanOrEqual(60_000);
    } else {
      expect(retry.planned).not.toBe(true);
      expect(progress?.fail_count).toBe(1);
    }
  });

  it("a GraphQL error that is no rate limit is transient, a RATE_LIMITED one pauses", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/POST \/graphql/, { status: 200, body: { errors: [{ message: "Something went wrong" }] } }, 1);
    expect(expectRetry(await run(w)).planned).not.toBe(true);
    fake.fail(
      /POST \/graphql/,
      { status: 200, body: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] } },
      1,
    );
    expect(expectRetry(await run(w)).planned).toBe(true);
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
  });

  it("a skipped PR is recorded, the finish is logged as incomplete, and a re-run with the saved since recovers it", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/2\/reviews/, { status: 404, body: { message: "Not Found" } });
    const log = stores.log.child({});
    const warn = vi.spyOn(log, "warn");
    expect(await run(w, sinceDays(540), ctxFor(w.org, { log }))).toEqual({ kind: "done" });
    expect(JSON.stringify(warn.mock.calls)).toContain("finished with skipped items");
    expect((await progressOf(w))[0]?.prs_skipped).toBe(1);
    // the operator's recovery: delete the progress row of that since and run the job again with the same payload
    fake.reset();
    fake.repos.set(w.full_name, w.fr);
    await env.owner.deleteFrom("backfill_progress").where("repo_id", "=", w.repo).execute();
    expect(await run(w)).toEqual({ kind: "done" });
    expect(await count("pull_requests", w.org)).toBe(3);
    expect((await progressOf(w))[0]?.prs_skipped).toBe(0);
  });
});

describe("planned pauses and slices (R2, R3)", () => {
  /** Claims, runs and completes the job like the runtime does, with time moved by hand. */
  async function turn(w: World, id: Uuid, now: Date): Promise<Date | null> {
    clock.set(now);
    const claimed = await jobs.claim(stores, "t26", now);
    if (claimed === null) {
      return null;
    }
    const ctx: JobCtx = {
      ...ctxFor(w.org),
      job: { id, org_id: w.org, kind: "github_backfill" },
      attempt: claimed.attempts,
    };
    await jobs.complete(stores, claimed, await handler.run(ctx, claimed.payload), now);
    return new Date((await jobRow(env, id)).run_after.getTime() + 1);
  }

  it("25 rate pauses never reach failed (R2)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1));
    fake.fail(/\/pulls\?/, { status: 429, headers: { "retry-after": "60" }, body: {} }, 25);
    const id = await enqueueFor(env, w.org, jobs.newJob.githubBackfill(w.repo, sinceDays(540)), NOW);
    let now: Date | null = NOW;
    for (let i = 0; i < 26 && now !== null; i++) {
      now = await turn(w, id, now);
      expect((await jobRow(env, id)).status).not.toBe("failed");
    }
    const row = await jobRow(env, id);
    expect([row.status, row.attempts]).toEqual(["done", 0]);
    expect(await count("pull_requests", w.org)).toBe(1);
  });

  it("an error that is not a pause still counts towards max_attempts (R2)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1));
    fake.fail(/\/pulls\?/, { status: 502, body: {} });
    const id = await enqueueFor(env, w.org, jobs.newJob.githubBackfill(w.repo, sinceDays(540)), NOW);
    let now: Date | null = NOW;
    for (let i = 0; i < 10 && now !== null; i++) {
      now = await turn(w, id, now);
    }
    expect((await jobRow(env, id)).status).toBe("failed");
  });

  it("a slice ends after 2 minutes and the next run continues after the PRs already handled (R3)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.onRequest = (url) => {
      if (/\/pulls\/3(\?|$)/.test(url.split(" ")[1] ?? "")) {
        clock.set(new Date(NOW.getTime() + 121_000)); // PR 3 (the newest) takes the slice
      }
    };
    const paused = expectRetry(await run(w));
    expect(paused.planned).toBe(true);
    expect(paused.after_ms).toBe(1000);
    expect((await progressOf(w))[0]?.page_pos).toBe(1);
    clock.set(NOW);
    fake.onRequest = null;
    fake.hits.length = 0;
    expect(await run(w)).toEqual({ kind: "done" });
    expect(fake.count(/\/pulls\/3(\?|$)/)).toBe(0); // PR 3 is not read again
    expect(await count("pull_requests", w.org)).toBe(3);
    expect((await progressOf(w))[0]?.prs_done).toBe(3);
  });
});

describe("live data wins (R4, R5, R6)", () => {
  async function seed(w: World, pr: Rec): Promise<Uuid> {
    return db.withOrg(stores, w.org, (tx) => normalize.upsertPullRequest(tx, w.org, w.repo, toJsonValue(pr)));
  }

  it("a webhook newer than the page leaves the PR and its children alone (R5)", async () => {
    const w = await world();
    const stale = open(1, 3);
    stale.title = "old title";
    stale.reviews = [review(9001, "APPROVED", daysAgo(3))];
    stale.comments = [comment(7001, 1, daysAgo(3))];
    stale.timeline = [{ event: "closed", actor: { id: 501 }, created_at: daysAgo(2) }];
    w.fr.prs.push(stale);
    w.fr.checks.set(sha(1, "head"), [
      { id: 8001, head_sha: sha(1, "head"), name: "build", status: "completed", conclusion: "success" },
    ]);
    await seed(w, prJson(w.full_name, { ...stale, title: "live title", updated_at: daysAgo(1) }, true));
    expect(await run(w)).toEqual({ kind: "done" });
    const row = await env.owner
      .selectFrom("pull_requests")
      .select("title")
      .where("repo_id", "=", w.repo)
      .executeTakeFirstOrThrow();
    expect(row.title).toBe("live title");
    for (const table of ["pr_commits", "pr_reviews", "pr_review_comments", "pr_events", "check_runs"]) {
      expect(await count(table, w.org), table).toBe(0);
    }
    expect((await progressOf(w))[0]?.prs_done).toBe(0);
  });

  it("a catch-up keeps the time a webhook gave a resolved thread (R4)", async () => {
    const w = await world();
    const pr = open(1, 1);
    pr.comments = [comment(7001, 1, daysAgo(2))];
    pr.threads = [threadNode("PRRT_x", true, [7001])];
    w.fr.prs.push(pr);
    const pr_id = await seed(w, prJson(w.full_name, pr, true));
    const resolvedAt = new Date(daysAgo(1));
    await db.withOrg(stores, w.org, (tx) =>
      normalize.upsertReviewThread(
        tx,
        w.org,
        pr_id,
        { node_id: "PRRT_x", comments: [{ id: 7001, path: "src/app.ts", line: 12, side: "RIGHT" }] },
        { resolved: true, resolved_by_github_user_id: 777, resolved_at: resolvedAt, event_at: resolvedAt },
      ),
    );
    await run(w, sinceDays(2));
    const thread = await env.owner
      .selectFrom("pr_review_threads")
      .select(["resolved", "resolved_at"])
      .where("org_id", "=", w.org)
      .executeTakeFirstOrThrow();
    expect(thread.resolved).toBe(true);
    expect(thread.resolved_at?.toISOString()).toBe(resolvedAt.toISOString());
    // unresolved on GitHub: the time goes
    pr.threads = [threadNode("PRRT_x", false, [7001])];
    await env.owner.deleteFrom("backfill_progress").where("repo_id", "=", w.repo).execute();
    await run(w, sinceDays(2));
    const again = await env.owner
      .selectFrom("pr_review_threads")
      .select(["resolved", "resolved_at"])
      .where("org_id", "=", w.org)
      .executeTakeFirstOrThrow();
    expect([again.resolved, again.resolved_at]).toEqual([false, null]);
  });

  it("an opened or closed row a webhook wrote is not written again with another time (R6)", async () => {
    const w = await world();
    const pr = merged(1, 3);
    pr.timeline = [{ event: "closed", actor: { id: 501 }, created_at: daysAgo(3) }];
    w.fr.prs.push(pr);
    const pr_id = await seed(w, prJson(w.full_name, pr, true));
    const later = (iso: string, s: number): Date => new Date(new Date(iso).getTime() + s * 1000);
    await db.withOrg(stores, w.org, async (tx) => {
      // the webhook stamps pull_request.updated_at: a few seconds after the events
      await normalize.recordPrEvent(tx, w.org, pr_id, "opened", 501, {}, later(pr.created_at, 9));
      await normalize.recordPrEvent(tx, w.org, pr_id, "closed", 501, {}, later(daysAgo(3), 7));
    });
    await run(w);
    const events = await env.owner
      .selectFrom("pr_events")
      .select("action")
      .where("pr_id", "=", pr_id)
      .execute();
    expect(events.map((e) => e.action).sort()).toEqual(["closed", "opened"]);
    // a closed event long after the stored one is a different event
    pr.timeline = [
      { event: "closed", actor: { id: 501 }, created_at: daysAgo(3) },
      { event: "reopened", actor: { id: 501 }, created_at: daysAgo(2) },
      { event: "closed", actor: { id: 501 }, created_at: daysAgo(1) },
    ];
    await env.owner.deleteFrom("backfill_progress").where("repo_id", "=", w.repo).execute();
    await run(w);
    const all = await env.owner.selectFrom("pr_events").select("action").where("pr_id", "=", pr_id).execute();
    expect(all.map((e) => e.action).sort()).toEqual(["closed", "closed", "opened", "reopened"]);
  });
});

// ---- second review round: bounded pauses, operator visibility -----------------------------------------------------------

describe("a backfill that cannot move fails loudly (F1, F3)", () => {
  async function audits(org: Uuid, action: string) {
    return env.owner
      .selectFrom("audit_log")
      .selectAll()
      .where("org_id", "=", org)
      .where("action", "=", action)
      .execute();
  }

  it("a permanently rate limited installation pauses 50 times and then fails, never before (F1)", async () => {
    const w = await world();
    w.fr.prs.push(open(1, 1));
    fake.fail(/\/pulls\?/, { status: 429, headers: { "retry-after": "60" }, body: {} });
    for (let i = 1; i <= 50; i++) {
      expect(expectRetry(await run(w)).planned, `pause ${String(i)}`).toBe(true);
    }
    expect((await progressOf(w))[0]?.empty_pauses).toBe(50);
    const last = await run(w);
    expect(last.kind).toBe("fail");
    const rows = await audits(w.org, "github_backfill.stalled");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]?.details)).not.toContain("Secret title");
  });

  it("a run that handled an item resets the count (F1)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/1\/reviews/, { status: 429, headers: { "retry-after": "60" }, body: {} }, 1);
    // an earlier run got stuck 49 times
    await env.owner
      .insertInto("backfill_progress")
      .values({
        org_id: w.org,
        repo_id: w.repo,
        since: sinceDays(540),
        stage: "pulls",
        started_at: NOW,
        empty_pauses: 49,
      })
      .execute();
    expect(expectRetry(await run(w)).planned).toBe(true); // PR 3 was written before PR 1 paused
    expect((await progressOf(w))[0]?.empty_pauses).toBe(0);
    expect(await run(w)).toEqual({ kind: "done" });
  });

  it("a finish with skipped items writes one audit row with ids and counts only (F3)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/2\/reviews/, { status: 404, body: { message: "Not Found" } });
    expect(await run(w)).toEqual({ kind: "done" });
    const rows = await audits(w.org, "github_backfill.skipped");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.details).toMatchObject({ repo_id: w.repo, prs_skipped: 1, prs_done: 2 });
    expect(JSON.stringify(rows[0]?.details)).not.toContain("Secret title");
  });

  it("more than half of the items skipped fails the job after the progress is recorded (F3)", async () => {
    const w = await world();
    threePrs(w);
    w.fr.page_size = 100;
    fake.fail(/\/pulls\/\d+\/reviews/, {
      status: 403,
      body: { message: "Resource not accessible by integration" },
    });
    const outcome = await run(w);
    expect(outcome.kind).toBe("fail");
    const progress = (await progressOf(w))[0];
    expect([progress?.stage, progress?.prs_skipped]).toEqual(["done", 3]);
    expect(await audits(w.org, "github_backfill.skipped")).toHaveLength(1);
  });
});
