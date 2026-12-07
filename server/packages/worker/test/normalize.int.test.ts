// T25 integration tests: every stored GitHub delivery becomes clean rows and the right follow-up jobs.
// Implements REC-001, GH-015 to GH-024, GH-031, ATT-024, PRD-003, PRD-006, FUN-001. Postgres only (own database per
// file, T05 `createTestEnv`); GitHub is an in-process `node:http` server; payloads are `tests/fixtures/github/`.
import { createHash, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import {
  db,
  jobs,
  newId,
  toJsonValue,
  type JobKind,
  type JobOutcome,
  type NewJob,
  type JsonValue,
  type Uuid,
} from "@gitai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubClient, normalize } from "../src/github/index.js";
import { registry } from "../src/jobs/index.js";
import type { JobCtx, JobHandler } from "../src/jobs/types.js";
import { onPush } from "../src/production.js";
import { runWorker } from "../src/runtime.js";
import { createTestEnv, eventually, type TestEnv } from "./support.js";

vi.mock("../src/production.js", () => ({ onPush: vi.fn(() => Promise.resolve(null)) }));

type Obj = Record<string, JsonValue>;

const FIXTURES = resolve(import.meta.dirname, "../../../../tests/fixtures/github");
const NOW = new Date("2026-12-02T10:00:00Z");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** The job kind that handles each event (09 section 6.3); other events are handled by T22 or ignored. */
const KIND_FOR_EVENT: Record<string, JobKind> = {
  push: "push_record",
  pull_request: "pr_upsert",
  pull_request_review: "review_upsert",
  pull_request_review_comment: "review_comment_upsert",
  pull_request_review_thread: "review_comment_upsert",
  check_suite: "check_upsert",
  check_run: "check_upsert",
  workflow_run: "check_upsert",
  deployment: "deployment_upsert",
  deployment_status: "deployment_upsert",
};
const NEW_JOB: Record<string, (delivery_id: string) => NewJob> = {
  push: jobs.newJob.pushRecord,
  pull_request: jobs.newJob.prUpsert,
  pull_request_review: jobs.newJob.reviewUpsert,
  pull_request_review_comment: jobs.newJob.reviewCommentUpsert,
  pull_request_review_thread: jobs.newJob.reviewCommentUpsert,
  check_suite: jobs.newJob.checkUpsert,
  check_run: jobs.newJob.checkUpsert,
  workflow_run: jobs.newJob.checkUpsert,
  deployment: jobs.newJob.deploymentUpsert,
  deployment_status: jobs.newJob.deploymentUpsert,
};
const SIX_KINDS = [...new Set(Object.values(KIND_FOR_EVENT))];

function sha(name: string): string {
  return createHash("sha1").update(name).digest("hex");
}

function isObj(v: JsonValue | undefined): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asObj(v: JsonValue): Obj {
  if (!isObj(v)) {
    throw new TypeError("not an object");
  }
  return v;
}

function merge(base: JsonValue, patch: JsonValue): JsonValue {
  if (isObj(base) && isObj(patch)) {
    const out: Obj = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      out[k] = merge(base[k] ?? null, v);
    }
    return out;
  }
  return patch;
}

/** A fixture with its `{{sha:name}}` placeholders replaced by stable 40-hex stand-ins, deep-merged with `patch`. */
function fixture(path: string, patch: JsonValue = {}): Obj {
  const text = readFileSync(join(FIXTURES, path), "utf8").replace(
    /\{\{sha:([a-z0-9_]+)\}\}/g,
    (_m, name: string) => sha(name),
  );
  const parsed = toJsonValue(JSON.parse(text));
  return asObj(merge(parsed, patch));
}

/** JSON with sorted keys at every level (Dates as ISO strings), so two dumps compare as text. */
function canon(v: unknown): string {
  if (v instanceof Date) {
    return JSON.stringify(v.toISOString());
  }
  if (Array.isArray(v)) {
    return `[${v.map(canon).join(",")}]`;
  }
  if (typeof v === "object" && v !== null) {
    return `{${Object.entries(v)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`)
      .join(",")}}`;
  }
  return typeof v === "undefined" ? "null" : JSON.stringify(v);
}

function at(minutes: number): string {
  return new Date(Date.parse("2026-11-20T10:00:00Z") + minutes * 60_000).toISOString().replace(".000Z", "Z");
}

function commit(id: string, email: string, date: string, message: string, parents: string[] = []): JsonValue {
  return {
    sha: id,
    commit: { author: { email, date }, committer: { email, date }, message },
    parents: parents.map((p) => ({ sha: p })),
  };
}

function defaultCommits(number: number): JsonValue[] {
  return [
    commit(sha(`pr${String(number)}-c1`), "Alice@Acme.example", "2026-11-19T09:00:00Z", "Start\n\nbody"),
    commit(sha(`pr${String(number)}-c2`), "alice@acme.example", "2026-11-19T10:00:00Z", "Continue", [
      sha(`pr${String(number)}-c1`),
    ]),
  ];
}

class FakeGithub {
  readonly requests: string[] = [];
  commits = new Map<number, JsonValue[]>();
  failure: { status: number; headers: Record<string, string> } | null = null;
  base = "";
  readonly #server: Server;

  constructor() {
    this.#server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const url = req.url ?? "";
        this.requests.push(`${req.method ?? ""} ${url}`);
        if (req.method === "POST" && url.endsWith("/access_tokens")) {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }));
          return;
        }
        if (this.failure !== null) {
          res.writeHead(this.failure.status, { "content-type": "application/json", ...this.failure.headers });
          res.end("{}");
          return;
        }
        const m = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/commits/.exec(url);
        const n = m === null ? 0 : Number(m[1]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(this.commits.get(n) ?? defaultCommits(n)));
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => {
      this.#server.listen(0, "127.0.0.1", r);
    });
    const a = this.#server.address();
    this.base = a !== null && typeof a === "object" ? `http://127.0.0.1:${String(a.port)}` : "";
  }

  stop(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((r) => {
      this.#server.close(() => {
        r();
      });
    });
  }

  reset(): void {
    this.requests.length = 0;
    this.commits = new Map();
    this.failure = null;
  }

  commitCalls(): number {
    return this.requests.filter((r) => r.includes("/commits")).length;
  }
}

let env: TestEnv;
const gh = new FakeGithub();
let client: GithubClient;
let orgA: Uuid;
let orgB: Uuid;

beforeAll(async () => {
  env = await createTestEnv();
  await gh.start();
  client = new GithubClient({
    app_id: "1",
    private_key_pem: PEM,
    api_base_url: gh.base,
    graphql_url: `${gh.base}/graphql`,
    git_url_template: "file:///remotes/{full_name}.git",
    clock: env.stores.clock,
  });
});

afterAll(async () => {
  await gh.stop();
  await env.drop();
});

/** Empties every table the tests touch and seeds the two orgs and installation 7001. */
async function freshState(): Promise<void> {
  await env.reset();
  for (const t of [
    "webhook_deliveries",
    "git_installations",
    "github_accounts",
    "people",
    "notes",
  ] as const) {
    await env.owner.deleteFrom(t).execute();
  }
  env.stores.test_clock?.set(NOW);
  gh.reset();
  vi.mocked(onPush).mockClear();
  orgA = newId();
  orgB = newId();
  await env.owner
    .insertInto("orgs")
    .values([
      { id: orgA, name: "A", slug: `a-${orgA.slice(-8)}` },
      { id: orgB, name: "B", slug: `b-${orgB.slice(-8)}` },
    ])
    .execute();
  await env.owner
    .insertInto("git_installations")
    .values({ id: newId(), org_id: orgA, provider: "github", external_id: "7001", account_login: "acme" })
    .execute();
}

beforeEach(freshState);

async function deliver(event: string, payload: Obj, opts: { org?: Uuid; id?: string } = {}): Promise<string> {
  const delivery_id = opts.id ?? `d-${newId()}`;
  const action = payload.action;
  await env.owner
    .insertInto("webhook_deliveries")
    .values({
      id: newId(),
      org_id: opts.org ?? orgA,
      delivery_id,
      event,
      action: typeof action === "string" ? action : null,
      payload: JSON.stringify(payload),
      received_at: new Date("2026-11-20T10:00:01Z"),
    })
    .execute();
  return delivery_id;
}

function handlerFor(kind: string): JobHandler {
  const h = registry.find((r) => r.kind === kind);
  if (h === undefined) {
    throw new TypeError(`no handler ${kind}`);
  }
  return h;
}

function ctxFor(org: Uuid, kind: JobCtx["job"]["kind"], github: GithubClient = client): JobCtx {
  return {
    stores: env.stores,
    job: { id: newId(), org_id: org, kind },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root: "/nonexistent",
    log: env.stores.log,
    signal: new AbortController().signal,
  };
}

async function run(event: string, delivery_id: string, org: Uuid = orgA): Promise<JobOutcome> {
  const kind = KIND_FOR_EVENT[event];
  if (kind === undefined) {
    throw new TypeError(`no job for ${event}`);
  }
  return handlerFor(kind).run(ctxFor(org, kind), { delivery_id });
}

/** Delivers `payload` and processes it; the outcome must be `done`. */
async function process(event: string, payload: Obj, opts: { org?: Uuid; id?: string } = {}): Promise<string> {
  const id = await deliver(event, payload, opts);
  expect(await run(event, id, opts.org ?? orgA)).toEqual({ kind: "done" });
  return id;
}

const prRow = (n = 11) =>
  env.owner.selectFrom("pull_requests").selectAll().where("number", "=", n).executeTakeFirstOrThrow();
const jobsOf = (kind: string) => env.owner.selectFrom("jobs").selectAll().where("kind", "=", kind).execute();
const prEvents = (pr_id: Uuid) =>
  env.owner.selectFrom("pr_events").selectAll().where("pr_id", "=", pr_id).orderBy("occurred_at").execute();

/** The PR lifecycle fixture for PR 11 at minute `m` (`closed_merged_alpha` is PR 21: retargeted). */
function mergedPr11(minutes: number): Obj {
  return fixture("pull_request/closed_merged_alpha.json", {
    number: 11,
    pull_request: {
      number: 11,
      id: 5011,
      head: { sha: sha("alpha_pr11_head") },
      updated_at: at(minutes),
      closed_at: at(minutes),
      merged_at: at(minutes),
    },
  });
}

describe("pull_request (GH-017, GH-018, FUN-001, REC-001)", () => {
  it("pr_opened_creates_pr_and_snapshot_job", async () => {
    await process("pull_request", fixture("pull_request/opened.json"));
    const pr = await prRow();
    expect(pr).toMatchObject({
      org_id: orgA,
      external_id: "5011",
      title: "Add login flow (alpha #11)",
      base_ref: "main",
      head_ref: "feature",
      base_sha: sha("alpha_pr11_base"),
      head_sha: sha("alpha_pr11_head"),
      state: "open",
      draft: false,
      merge_method: null,
      merge_commit_sha: null,
      additions: 40,
      deletions: 5,
      changed_files: 3,
      labels: [],
      head_repo_full_name: null,
      author_github_user_id: "501",
      author_person_id: null,
    });
    expect(pr.opened_at).toEqual(new Date("2026-11-18T08:00:00Z"));
    expect(pr.ready_for_review_at).toEqual(pr.opened_at);
    expect(pr.gh_updated_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    const events = await prEvents(pr.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "opened", actor_github_user_id: "501" });
    const commits = await env.owner
      .selectFrom("pr_commits")
      .select(["commit_sha", "position"])
      .where("pr_id", "=", pr.id)
      .orderBy("position")
      .execute();
    expect(commits).toEqual([
      { commit_sha: sha("pr11-c1"), position: 0 },
      { commit_sha: sha("pr11-c2"), position: 1 },
    ]);
    expect(pr.first_commit_at).toEqual(new Date("2026-11-19T09:00:00Z"));
    const snap = await jobsOf("pr_snapshot");
    expect(snap).toHaveLength(1);
    expect(snap[0]).toMatchObject({
      org_id: orgA,
      payload: { pr_id: pr.id, head_sha: sha("alpha_pr11_head") },
      dedupe_key: `snap:${pr.id}:${sha("alpha_pr11_head")}`,
    });
    for (const kind of ["reconcile_sync", "reconcile_merge", "pr_final"]) {
      expect(await jobsOf(kind)).toHaveLength(0);
    }
  });

  it("pr_commits_record_early_repo_commits (ATT-024)", async () => {
    await env.owner
      .insertInto("notes")
      .values({
        org_id: orgA,
        commit_sha: sha("pr11-c1"),
        current_version: 1,
        content: "n",
        content_sha256: "x",
        parse_status: "ok",
      })
      .execute();
    await process("pull_request", fixture("pull_request/opened.json"));
    const rows = await env.owner.selectFrom("repo_commits").selectAll().orderBy("commit_sha").execute();
    expect(rows).toHaveLength(2);
    const c1 = rows.find((r) => r.commit_sha === sha("pr11-c1"));
    const c2 = rows.find((r) => r.commit_sha === sha("pr11-c2"));
    expect(c1).toMatchObject({
      landed: false,
      landed_at: null,
      author_email: "alice@acme.example",
      committer_email: "alice@acme.example",
      subject: "Start",
      parent_count: 0,
      created_by_platform: false,
      tracking: "tracked",
      pending_since: null,
    });
    expect(c2).toMatchObject({ tracking: "pending", parent_count: 1, subject: "Continue" });
    expect(c2?.pending_since).toEqual(NOW);
    expect(c2?.authored_at).toEqual(new Date("2026-11-19T10:00:00Z"));
  });

  it("pr_commits_follow_a_force_push", async () => {
    await process("pull_request", fixture("pull_request/opened.json"));
    gh.commits.set(11, [
      commit(sha("pr11-c1"), "alice@acme.example", "2026-11-19T09:00:00Z", "Start"),
      commit(sha("pr11-c3"), "alice@acme.example", "2026-11-19T11:00:00Z", "Replacement"),
    ]);
    await process(
      "pull_request",
      fixture("pull_request/synchronize.json", { pull_request: { updated_at: at(5) } }),
    );
    const pr = await prRow();
    const shas = await env.owner
      .selectFrom("pr_commits")
      .select(["commit_sha", "position"])
      .where("pr_id", "=", pr.id)
      .orderBy("position")
      .execute();
    expect(shas).toEqual([
      { commit_sha: sha("pr11-c1"), position: 0 },
      { commit_sha: sha("pr11-c3"), position: 1 },
    ]);
  });

  it("pr_lifecycle_events (GH-017)", async () => {
    await process("pull_request", fixture("pull_request/opened.json"));
    await process(
      "pull_request",
      fixture("pull_request/edited.json", { pull_request: { updated_at: at(1) } }),
    );
    await process(
      "pull_request",
      fixture("pull_request/ready_for_review.json", { pull_request: { updated_at: at(2) } }),
    );
    await process(
      "pull_request",
      fixture("pull_request/synchronize.json", { pull_request: { updated_at: at(3) } }),
    );
    await process("pull_request", mergedPr11(4));
    expect(await env.owner.selectFrom("pull_requests").select("id").execute()).toHaveLength(1);
    const pr = await prRow();
    expect(pr).toMatchObject({
      state: "merged",
      merge_commit_sha: sha("alpha_pr21_merge"),
      merge_method: null,
    });
    expect(pr.merged_at).toEqual(new Date(at(4)));
    expect(pr.closed_at).toEqual(new Date(at(4)));
    expect((await prEvents(pr.id)).map((e) => e.action)).toEqual([
      "opened",
      "edited",
      "ready_for_review",
      "synchronize",
      "closed",
    ]);
  });

  it("pr_replayed_delivery_has_no_duplicate_event (GH-017)", async () => {
    const id = await process("pull_request", fixture("pull_request/opened.json"));
    expect(await run("pull_request", id)).toEqual({ kind: "done" });
    const pr = await prRow();
    expect(await prEvents(pr.id)).toHaveLength(1);
    expect(await jobsOf("pr_snapshot")).toHaveLength(1);
  });

  it("pr_out_of_order_does_not_regress", async () => {
    await process("pull_request", mergedPr11(10));
    await process(
      "pull_request",
      fixture("pull_request/opened.json", { pull_request: { updated_at: at(1) } }),
    );
    const pr = await prRow();
    expect(pr.state).toBe("merged");
    expect(pr.merged_at).toEqual(new Date(at(10)));
    expect(pr.gh_updated_at).toEqual(new Date(at(10)));
    expect((await prEvents(pr.id)).map((e) => e.action)).toEqual(["opened", "closed"]);
  });

  it("pr_synchronize_enqueues_reconcile_sync (GH-018)", async () => {
    await process("pull_request", fixture("pull_request/synchronize.json"));
    const pr = await prRow();
    const rows = await jobsOf("reconcile_sync");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      payload: {
        pr_id: pr.id,
        previous_head_sha: sha("alpha_pr11_head_before"),
        head_sha: sha("alpha_pr11_head"),
      },
      dedupe_key: `rsync:${pr.id}:${sha("alpha_pr11_head")}`,
    });
    expect(await jobsOf("pr_snapshot")).toHaveLength(0);
    const events = await prEvents(pr.id);
    expect(events[0]?.payload_subset).toEqual({
      before: sha("alpha_pr11_head_before"),
      after: sha("alpha_pr11_head"),
    });
  });

  it("pr_merged_enqueues_reconcile_merge (GH-018, REC-001)", async () => {
    await process("pull_request", mergedPr11(4));
    const pr = await prRow();
    const rows = await jobsOf("reconcile_merge");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ payload: { pr_id: pr.id }, dedupe_key: `rmerge:${pr.id}` });
    expect(await jobsOf("pr_final")).toHaveLength(0);
    expect((await prEvents(pr.id))[0]?.payload_subset).toEqual({ merged: true });
  });

  it("pr_closed_unmerged_enqueues_pr_final (GH-018)", async () => {
    await process("pull_request", fixture("pull_request/closed_unmerged.json"));
    const pr = await prRow(12);
    expect(pr.state).toBe("closed");
    expect(pr.closed_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(pr.merged_at).toBeNull();
    expect(pr.merge_commit_sha).toBeNull();
    const rows = await jobsOf("pr_final");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ payload: { pr_id: pr.id }, dedupe_key: `final:${pr.id}` });
    expect(await jobsOf("reconcile_merge")).toHaveLength(0);
  });

  it("pr_reopened_enqueues_snapshot_and_final (FUN-001, GH-018)", async () => {
    await process("pull_request", fixture("pull_request/reopened.json"));
    const pr = await prRow();
    expect(await jobsOf("pr_snapshot")).toHaveLength(1);
    const finals = await jobsOf("pr_final");
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ payload: { pr_id: pr.id }, dedupe_key: `final:${pr.id}` });
  });

  it("pr_ready_for_review_enqueues_snapshot (FUN-001)", async () => {
    await process("pull_request", fixture("pull_request/ready_for_review.json"));
    const pr = await prRow();
    expect(await jobsOf("pr_snapshot")).toHaveLength(1);
    expect(pr.ready_for_review_at).not.toBeNull();
  });

  it("pr_merged_twice_one_reconcile_job (REC-001)", async () => {
    const id = await process("pull_request", mergedPr11(4));
    expect(await run("pull_request", id)).toEqual({ kind: "done" });
    await process("pull_request", mergedPr11(4));
    const rows = await jobsOf("reconcile_merge");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dedupe_key).toBe(`rmerge:${(await prRow()).id}`);
    expect(await prEvents((await prRow()).id)).toHaveLength(1);
  });

  it("pr_labeled_enqueues_nothing (GH-018)", async () => {
    await process("pull_request", fixture("pull_request/labeled.json"));
    for (const kind of ["pr_snapshot", "reconcile_sync", "reconcile_merge", "pr_final"]) {
      expect(await jobsOf(kind)).toHaveLength(0);
    }
    const pr = await prRow();
    expect((await prEvents(pr.id))[0]).toMatchObject({
      action: "labeled",
      payload_subset: { label: "ai-assisted" },
    });
    expect(gh.commitCalls()).toBe(0);
  });

  it("pr_review_requested_event_keeps_the_reviewer_login", async () => {
    await process("pull_request", fixture("pull_request/review_requested.json"));
    const pr = await prRow();
    expect((await prEvents(pr.id))[0]?.payload_subset).toEqual({ requested_reviewer: "bob" });
  });

  it("fork_pr_head_repo (GH-017)", async () => {
    await process("pull_request", fixture("pull_request/opened_fork.json"));
    expect((await prRow(13)).head_repo_full_name).toBe("bob-fork/alpha");
  });

  it("deleted_fork_head_repo_is_null", async () => {
    await process(
      "pull_request",
      fixture("pull_request/opened.json", { pull_request: { head: { repo: null } } }),
    );
    expect((await prRow()).head_repo_full_name).toBeNull();
  });

  it("draft_then_ready", async () => {
    await process("pull_request", fixture("pull_request/opened_draft.json"));
    const draft = await prRow(14);
    expect(draft.draft).toBe(true);
    expect(draft.ready_for_review_at).toBeNull();
    await process(
      "pull_request",
      fixture("pull_request/ready_for_review.json", {
        number: 14,
        pull_request: { number: 14, id: 5014, updated_at: at(7) },
      }),
    );
    const ready = await prRow(14);
    expect(ready.draft).toBe(false);
    expect(ready.ready_for_review_at).toEqual(new Date(at(7)));
  });

  it("pr_author_resolves_through_github_accounts_and_stays_a_github_id (GH-031)", async () => {
    const person = newId();
    await env.owner
      .insertInto("people")
      .values({ id: person, display_name: "Alice", primary_email: "alice@acme.example" })
      .execute();
    await env.owner
      .insertInto("github_accounts")
      .values({ github_user_id: 501, login: "alice", person_id: person })
      .execute();
    await process("pull_request", fixture("pull_request/opened.json"));
    expect(await prRow()).toMatchObject({ author_github_user_id: "501", author_person_id: person });
  });

  it("unknown_fields_are_tolerated_and_missing_optional_fields_too", async () => {
    const payload = fixture("pull_request/opened.json", {
      zzz: { nested: [1, 2] },
      pull_request: { qqq: 1 },
    });
    const pr = asObj(payload.pull_request ?? {});
    delete pr.additions;
    delete pr.deletions;
    delete pr.changed_files;
    delete pr.labels;
    await process("pull_request", payload);
    expect(await prRow()).toMatchObject({ additions: null, labels: [] });
  });

  it("pr_stats_absent_in_a_later_payload_keep_the_existing_values", async () => {
    await process("pull_request", fixture("pull_request/opened.json"));
    const later = fixture("pull_request/edited.json", { pull_request: { updated_at: at(2) } });
    const pr = asObj(later.pull_request ?? {});
    delete pr.additions;
    await process("pull_request", later);
    expect((await prRow()).additions).toBe(40);
  });
});

describe("repository resolution (GH-014 shape, org rules of G34 and G36)", () => {
  it("creates the repo with the installation and queues repo_sync once", async () => {
    await process("pull_request", fixture("pull_request/labeled.json"));
    const repos = await env.owner.selectFrom("repos").selectAll().execute();
    expect(repos).toHaveLength(1);
    const inst = await env.owner.selectFrom("git_installations").select("id").executeTakeFirstOrThrow();
    expect(repos[0]).toMatchObject({
      org_id: orgA,
      installation_id: inst.id,
      provider: "github",
      external_id: "1001",
      full_name: "acme/alpha",
      default_branch: "main",
      private: true,
      active: true,
    });
    const sync = await jobsOf("repo_sync");
    expect(sync).toHaveLength(1);
    expect(sync[0]?.dedupe_key).toBe(`repo_sync:${repos[0]?.id ?? ""}`);
    await process(
      "pull_request",
      fixture("pull_request/edited.json", { pull_request: { updated_at: at(1) } }),
    );
    expect(await env.owner.selectFrom("repos").select("id").execute()).toHaveLength(1);
  });

  it("an installation we never saw is created in the delivery's org from the repo owner", async () => {
    await env.owner.deleteFrom("git_installations").execute();
    await process("pull_request", fixture("pull_request/labeled.json"));
    const inst = await env.owner.selectFrom("git_installations").selectAll().executeTakeFirstOrThrow();
    expect(inst).toMatchObject({
      org_id: orgA,
      provider: "github",
      external_id: "7001",
      account_login: "acme",
    });
    const repo = await env.owner.selectFrom("repos").select("installation_id").executeTakeFirstOrThrow();
    expect(repo.installation_id).toBe(inst.id);
  });

  it("recreated_repo_takes_over_the_url_key", async () => {
    const stale = newId();
    await env.owner
      .insertInto("repos")
      .values({
        id: stale,
        org_id: orgB,
        provider: "github",
        external_id: "999",
        full_name: "acme/alpha",
        url_normalized: "https://github.com/acme/alpha",
        url_key: "https://github.com/acme/alpha",
      })
      .execute();
    await process("pull_request", fixture("pull_request/opened.json"));
    const old = await env.owner
      .selectFrom("repos")
      .selectAll()
      .where("id", "=", stale)
      .executeTakeFirstOrThrow();
    expect(old.url_key).toBe("https://github.com/acme/alpha#replaced-999");
    expect(old.url_normalized).toBe("https://github.com/acme/alpha#replaced-999");
    expect(old.org_id).toBe(orgB);
    const fresh = await env.owner
      .selectFrom("repos")
      .selectAll()
      .where("external_id", "=", "1001")
      .executeTakeFirstOrThrow();
    expect(fresh).toMatchObject({ org_id: orgA, url_key: "https://github.com/acme/alpha" });
    expect((await prRow()).repo_id).toBe(fresh.id);
  });

  it("rows_follow_the_repos_org_when_the_delivery_was_stored_under_another_org", async () => {
    const repo = newId();
    await env.owner
      .insertInto("repos")
      .values({
        id: repo,
        org_id: orgB,
        provider: "github",
        external_id: "1001",
        full_name: "acme/alpha",
        url_normalized: "https://github.com/acme/alpha",
        url_key: "https://github.com/acme/alpha",
      })
      .execute();
    await process("pull_request", fixture("pull_request/opened.json"), { org: orgA });
    expect(await prRow()).toMatchObject({ org_id: orgB, repo_id: repo });
    for (const job of await jobsOf("pr_snapshot")) {
      expect(job.org_id).toBe(orgB);
    }
    expect(await env.owner.selectFrom("repos").select("id").execute()).toHaveLength(1);
  });

  it("two_org_isolation: each org sees only its own rows through withOrg", async () => {
    await env.owner
      .insertInto("git_installations")
      .values({ id: newId(), org_id: orgB, provider: "github", external_id: "7002", account_login: "other" })
      .execute();
    await process("pull_request", fixture("pull_request/opened.json"));
    const other = fixture("pull_request/opened.json", {
      repository: { id: 2001, full_name: "other/alpha", name: "alpha" },
      installation: { id: 7002 },
    });
    await process("pull_request", other, { org: orgB });
    const seen = async (org: Uuid) =>
      db.withOrg(env.stores, org, async (tx) => ({
        prs: (await tx.selectFrom("pull_requests").select(["org_id", "repo_id"]).execute()).length,
        orgs: (await tx.selectFrom("pull_requests").select("org_id").execute()).map((r) => r.org_id),
        events: (await tx.selectFrom("pr_events").select("org_id").execute()).map((r) => r.org_id),
        repos: (await tx.selectFrom("repos").select("full_name").execute()).map((r) => r.full_name),
        jobs: (await tx.selectFrom("jobs").select("org_id").where("kind", "=", "pr_snapshot").execute()).map(
          (r) => r.org_id,
        ),
      }));
    expect(await seen(orgA)).toEqual({
      prs: 1,
      orgs: [orgA],
      events: [orgA],
      repos: ["acme/alpha"],
      jobs: [orgA],
    });
    expect(await seen(orgB)).toEqual({
      prs: 1,
      orgs: [orgB],
      events: [orgB],
      repos: ["other/alpha"],
      jobs: [orgB],
    });
  });

  it("concurrent_first_events_make_one_repo_and_one_pr", async () => {
    const open = await deliver("pull_request", fixture("pull_request/opened.json"));
    const edit = await deliver(
      "pull_request",
      fixture("pull_request/edited.json", { pull_request: { updated_at: at(1) } }),
    );
    const review = await deliver("pull_request_review", fixture("pull_request_review/approved.json"));
    const comment = await deliver(
      "pull_request_review_comment",
      fixture("pull_request_review_comment/created.json"),
    );
    const check = await deliver("check_run", fixture("check_run/completed_failure.json"));
    const outcomes = await Promise.all([
      run("pull_request", open),
      run("pull_request", edit),
      run("pull_request_review", review),
      run("pull_request_review_comment", comment),
      run("check_run", check),
    ]);
    expect(outcomes).toEqual(Array.from({ length: 5 }, () => ({ kind: "done" })));
    expect(await env.owner.selectFrom("repos").select("id").execute()).toHaveLength(1);
    expect(await env.owner.selectFrom("pull_requests").select("id").execute()).toHaveLength(1);
  });
});

describe("job plumbing", () => {
  it("a delivery deleted by retention is done, not an error", async () => {
    expect(await handlerFor("pr_upsert").run(ctxFor(orgA, "pr_upsert"), { delivery_id: "gone" })).toEqual({
      kind: "done",
    });
  });

  it("an invalid job payload fails", async () => {
    const out = await handlerFor("pr_upsert").run(ctxFor(orgA, "pr_upsert"), { delivery_id: 5 });
    expect(out.kind).toBe("fail");
  });

  it("a delivery of another event than the job's fails", async () => {
    const id = await deliver("push", fixture("push/alpha_main.json"));
    const out = await handlerFor("pr_upsert").run(ctxFor(orgA, "pr_upsert"), { delivery_id: id });
    expect(out.kind).toBe("fail");
  });

  it("a payload without the fields the job needs fails instead of throwing", async () => {
    const id = await deliver(
      "pull_request",
      fixture("pull_request/opened.json", { pull_request: { number: "x" } }),
    );
    const out = await run("pull_request", id);
    expect(out.kind).toBe("fail");
  });

  it("github_rate_limit_becomes_retry and the rerun finishes the work", async () => {
    gh.failure = {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(NOW.getTime() / 1000 + 120),
      },
    };
    const id = await deliver("pull_request", fixture("pull_request/opened.json"));
    const out = await run("pull_request", id);
    expect(out).toMatchObject({ kind: "retry", reason: "github rate limit" });
    expect(await env.owner.selectFrom("pull_requests").select("id").execute()).toHaveLength(1);
    expect(await jobsOf("pr_snapshot")).toHaveLength(0);
    gh.failure = null;
    expect(await run("pull_request", id)).toEqual({ kind: "done" });
    expect(await jobsOf("pr_snapshot")).toHaveLength(1);
    expect(await env.owner.selectFrom("pr_commits").select("pr_id").execute()).toHaveLength(2);
  });
});

describe("push (GH-015, GH-016, ATT-024, PRD-006)", () => {
  it("push_default_branch_enqueues_landed_scan (GH-015, GH-016)", async () => {
    await process("push", fixture("push/alpha_main.json"));
    const repo = await env.owner.selectFrom("repos").selectAll().executeTakeFirstOrThrow();
    const push = await env.owner.selectFrom("pushes").selectAll().executeTakeFirstOrThrow();
    expect(push).toMatchObject({
      org_id: orgA,
      repo_id: repo.id,
      ref: "refs/heads/main",
      before_sha: sha("alpha_main_before"),
      after_sha: sha("alpha_main_after"),
      forced: false,
      pusher_github_user_id: "501",
      commit_count: 1,
      distinct_commit_count: 1,
    });
    expect(push.pushed_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    const pc = await env.owner.selectFrom("push_commits").select("commit_sha").execute();
    expect(pc).toEqual([{ commit_sha: sha("alpha_main_c1") }]);
    const scans = await jobsOf("landed_scan");
    expect(scans).toHaveLength(1);
    expect(scans[0]).toMatchObject({
      payload: {
        repo_id: repo.id,
        before_sha: sha("alpha_main_before"),
        after_sha: sha("alpha_main_after"),
        push_id: push.id,
      },
      dedupe_key: `landed:${repo.id}:${sha("alpha_main_after")}`,
      priority: 5,
    });
    expect(await env.owner.selectFrom("repo_commits").select("commit_sha").execute()).toHaveLength(0);
  });

  it("push_replayed_twice_changes_nothing (GH-015)", async () => {
    const id = await process("push", fixture("push/alpha_main.json"));
    expect(await run("push", id)).toEqual({ kind: "done" });
    expect(await env.owner.selectFrom("pushes").select("id").execute()).toHaveLength(1);
    expect(await env.owner.selectFrom("push_commits").select("push_id").execute()).toHaveLength(1);
    expect(await jobsOf("landed_scan")).toHaveLength(1);
  });

  it("force_push_is_recorded_with_forced_true", async () => {
    await process("push", fixture("push/alpha_main_forced.json"));
    const push = await env.owner.selectFrom("pushes").selectAll().executeTakeFirstOrThrow();
    expect(push).toMatchObject({
      forced: true,
      before_sha: sha("alpha_main_after"),
      after_sha: sha("alpha_main_forced"),
    });
    expect(await jobsOf("landed_scan")).toHaveLength(1);
  });

  it("push_feature_branch_records_commits (GH-016, ATT-024)", async () => {
    await env.owner
      .insertInto("notes")
      .values({
        org_id: orgA,
        commit_sha: sha("alpha_feature_c1"),
        current_version: 1,
        content: "n",
        content_sha256: "x",
        parse_status: "ok",
      })
      .execute();
    await process("push", fixture("push/alpha_feature.json"));
    expect(await jobsOf("landed_scan")).toHaveLength(0);
    const rows = await env.owner.selectFrom("repo_commits").selectAll().orderBy("subject").execute();
    expect(rows).toHaveLength(2);
    const c1 = rows.find((r) => r.commit_sha === sha("alpha_feature_c1"));
    const c2 = rows.find((r) => r.commit_sha === sha("alpha_feature_c2"));
    expect(c1).toMatchObject({
      landed: false,
      author_email: "alice@acme.example",
      committer_email: "alice@acme.example",
      subject: "Start login flow",
      tracking: "tracked",
      pending_since: null,
    });
    expect(c1?.first_pushed_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(c1?.authored_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(c2).toMatchObject({ landed: false, tracking: "pending" });
    expect(c2?.pending_since).toEqual(NOW);
  });

  it("branch_commits_keep_the_earliest_first_pushed_at_and_never_touch_landed", async () => {
    await process("push", fixture("push/alpha_feature.json"));
    await env.owner
      .updateTable("repo_commits")
      .set({ landed: true, landed_at: new Date("2026-11-21T00:00:00Z") })
      .where("commit_sha", "=", sha("alpha_feature_c1"))
      .execute();
    const later = fixture("push/alpha_feature.json", { repository: { pushed_at: "2026-11-22T10:00:00Z" } });
    await process("push", later);
    const c1 = await env.owner
      .selectFrom("repo_commits")
      .selectAll()
      .where("commit_sha", "=", sha("alpha_feature_c1"))
      .executeTakeFirstOrThrow();
    expect(c1.first_pushed_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(c1.landed).toBe(true);
    expect(c1.landed_at).toEqual(new Date("2026-11-21T00:00:00Z"));
    expect(await env.owner.selectFrom("pushes").select("id").execute()).toHaveLength(2);
  });

  it("push_pushed_at_accepts_epoch_seconds_and_falls_back_to_the_delivery_time", async () => {
    await process("push", fixture("push/alpha_main.json", { repository: { pushed_at: 1_795_000_000 } }));
    const first = await env.owner.selectFrom("pushes").selectAll().executeTakeFirstOrThrow();
    expect(first.pushed_at).toEqual(new Date(1_795_000_000 * 1000));
    const bare = fixture("push/alpha_tag_v1.json");
    delete asObj(bare.repository ?? {}).pushed_at;
    await process("push", bare);
    const tag = await env.owner
      .selectFrom("pushes")
      .selectAll()
      .where("ref", "=", "refs/tags/v1.0.0")
      .executeTakeFirstOrThrow();
    expect(tag.pushed_at).toEqual(new Date("2026-11-20T10:00:01Z"));
  });

  it("tag_and_branch_deletion_record_the_push_and_nothing_else", async () => {
    await process("push", fixture("push/alpha_tag_v1.json"));
    await process("push", fixture("push/alpha_feature_deleted.json"));
    expect(await env.owner.selectFrom("pushes").select("id").execute()).toHaveLength(2);
    expect(await env.owner.selectFrom("repo_commits").select("commit_sha").execute()).toHaveLength(0);
    expect(await jobsOf("landed_scan")).toHaveLength(0);
    const deleted = fixture("push/alpha_main.json", {
      deleted: true,
      after: "0000000000000000000000000000000000000000",
      commits: [],
    });
    await process("push", deleted);
    expect(await jobsOf("landed_scan")).toHaveLength(0);
  });

  it("push_calls_production_hook (GH-016, PRD-006)", async () => {
    await process("push", fixture("push/alpha_tag_v1.json"));
    await process("push", fixture("push/alpha_main.json"));
    expect(vi.mocked(onPush)).toHaveBeenCalledTimes(2);
    const repo = await env.owner.selectFrom("repos").select("id").executeTakeFirstOrThrow();
    const pushes = await env.owner.selectFrom("pushes").select(["id", "ref"]).orderBy("ref").execute();
    const main = pushes.find((p) => p.ref === "refs/heads/main");
    expect(vi.mocked(onPush)).toHaveBeenCalledWith(env.stores, orgA, repo.id, main?.id);
  });

  it("a failing production hook retries the job and the rerun is harmless", async () => {
    vi.mocked(onPush).mockRejectedValueOnce(new Error("hook down"));
    const id = await deliver("push", fixture("push/alpha_main.json"));
    const out = await run("push", id);
    expect(out.kind).toBe("retry");
    expect(await env.owner.selectFrom("pushes").select("id").execute()).toHaveLength(1);
    expect(await run("push", id)).toEqual({ kind: "done" });
    expect(await env.owner.selectFrom("pushes").select("id").execute()).toHaveLength(1);
    expect(await jobsOf("landed_scan")).toHaveLength(1);
    expect(vi.mocked(onPush)).toHaveBeenCalledTimes(2);
  });
});

describe("reviews (GH-019, GH-031)", () => {
  it.each([
    ["approved", "approved"],
    ["changes_requested", "changes_requested"],
    ["commented", "commented"],
    ["dismissed", "dismissed"],
  ])("review_states_normalized: %s", async (file, state) => {
    await process("pull_request_review", fixture(`pull_request_review/${file}.json`));
    const review = await env.owner.selectFrom("pr_reviews").selectAll().executeTakeFirstOrThrow();
    expect(review).toMatchObject({
      org_id: orgA,
      github_review_id: "7011",
      reviewer_github_user_id: "502",
      state,
      commit_id: sha("alpha_pr11_head"),
      body: `Review: ${file}.`,
    });
    expect(review.submitted_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    const pr = await prRow();
    const submitted = new Date("2026-11-20T10:00:00Z");
    expect(pr.first_review_at).toEqual(state === "dismissed" ? null : submitted);
    expect(pr.approved_at).toEqual(state === "approved" ? submitted : null);
    expect(review.dismissed_at).toEqual(state === "dismissed" ? new Date("2026-11-20T10:00:00Z") : null);
  });

  it("dismissed_after_changes_requested_is_one_row_with_dismissed_at (GH-019)", async () => {
    await process("pull_request_review", fixture("pull_request_review/changes_requested.json"));
    await process(
      "pull_request_review",
      fixture("pull_request_review/dismissed.json", { pull_request: { updated_at: at(30) } }),
    );
    const rows = await env.owner.selectFrom("pr_reviews").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("dismissed");
    expect(rows[0]?.dismissed_at).toEqual(new Date(at(30)));
    expect((await prRow()).first_review_at).toEqual(new Date("2026-11-20T10:00:00Z"));
  });

  it("the PR authors own review does not set first_review_at", async () => {
    await process(
      "pull_request_review",
      fixture("pull_request_review/commented.json", { review: { user: { id: 501, login: "alice" } } }),
    );
    expect((await prRow()).first_review_at).toBeNull();
    await process(
      "pull_request_review",
      fixture("pull_request_review/approved.json", { review: { id: 7012, submitted_at: at(5) } }),
    );
    expect((await prRow()).first_review_at).toEqual(new Date(at(5)));
  });

  it("first_review_at and approved_at keep the earliest review", async () => {
    await process(
      "pull_request_review",
      fixture("pull_request_review/approved.json", { review: { id: 7013, submitted_at: at(20) } }),
    );
    await process(
      "pull_request_review",
      fixture("pull_request_review/approved.json", { review: { id: 7014, submitted_at: at(10) } }),
    );
    const pr = await prRow();
    expect(pr.first_review_at).toEqual(new Date(at(10)));
    expect(pr.approved_at).toEqual(new Date(at(10)));
  });

  it("pending reviews are ignored", async () => {
    await process(
      "pull_request_review",
      fixture("pull_request_review/commented.json", { review: { state: "pending" } }),
    );
    expect(await env.owner.selectFrom("pr_reviews").select("github_review_id").execute()).toHaveLength(0);
  });

  it("review_before_its_pr_converges_to_the_same_state", async () => {
    const open = fixture("pull_request/opened.json");
    const approve = fixture("pull_request_review/approved.json");
    const dismiss = fixture("pull_request_review/dismissed.json", { pull_request: { updated_at: at(30) } });
    const dump = async () => ({
      pr: await env.owner
        .selectFrom("pull_requests")
        .select(["state", "title", "first_review_at", "approved_at", "head_sha", "gh_updated_at"])
        .execute(),
      reviews: await env.owner
        .selectFrom("pr_reviews")
        .select(["github_review_id", "state", "dismissed_at", "submitted_at"])
        .execute(),
    });
    await process("pull_request_review", approve);
    await process("pull_request_review", dismiss);
    await process("pull_request", open);
    const reversed = await dump();
    await env.reset();
    await env.owner.deleteFrom("webhook_deliveries").execute();
    await env.owner.deleteFrom("orgs").execute();
    await env.owner
      .insertInto("orgs")
      .values({ id: orgA, name: "A", slug: `a-${orgA.slice(-8)}` })
      .execute();
    await process("pull_request", open);
    await process("pull_request_review", approve);
    await process("pull_request_review", dismiss);
    expect(await dump()).toEqual(reversed);
    expect(reversed.reviews[0]?.state).toBe("dismissed");
  });

  it("reviewer_is_stored_as_a_github_user_id (GH-031)", async () => {
    await process("pull_request_review", fixture("pull_request_review/approved.json"));
    const r = await env.owner
      .selectFrom("pr_reviews")
      .select("reviewer_github_user_id")
      .executeTakeFirstOrThrow();
    expect(r.reviewer_github_user_id).toBe("502");
  });
});

describe("review comments and threads (GH-020, GH-021, 09 section 10 D4 and G15)", () => {
  it("comment_and_thread (GH-020, GH-021)", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/created.json"));
    const comment = await env.owner.selectFrom("pr_review_comments").selectAll().executeTakeFirstOrThrow();
    const pr = await prRow();
    expect(comment).toMatchObject({
      org_id: orgA,
      github_comment_id: "6001",
      pr_id: pr.id,
      review_id: "7011",
      author_github_user_id: "502",
      path: "src/app.ts",
      commit_id: sha("alpha_pr11_head"),
      original_commit_id: sha("alpha_pr11_head"),
      line: 2,
      original_line: 2,
      side: "RIGHT",
      in_reply_to: null,
      body: "Why not a constant?",
      thread_id: null,
    });
    expect(comment.github_created_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    const attr = await jobsOf("comment_attribution");
    expect(attr).toHaveLength(1);
    expect(attr[0]).toMatchObject({ payload: { comment_id: 6001 }, dedupe_key: "cattr:6001" });

    await process("pull_request_review_thread", fixture("pull_request_review_thread/resolved.json"));
    const thread = await env.owner.selectFrom("pr_review_threads").selectAll().executeTakeFirstOrThrow();
    expect(thread).toMatchObject({
      org_id: orgA,
      github_thread_id: "PRRT_6500",
      pr_id: pr.id,
      path: "src/app.ts",
      line: 2,
      side: "RIGHT",
      resolved: true,
      resolved_by_github_user_id: "501",
    });
    expect(thread.resolved_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    const linked = await env.owner
      .selectFrom("pr_review_comments")
      .select("thread_id")
      .executeTakeFirstOrThrow();
    expect(linked.thread_id).toBe("PRRT_6500");
    expect(await jobsOf("comment_attribution")).toHaveLength(1);

    await process("pull_request_review_thread", fixture("pull_request_review_thread/unresolved.json"));
    const reopened = await env.owner.selectFrom("pr_review_threads").selectAll().executeTakeFirstOrThrow();
    expect(reopened).toMatchObject({ resolved: false, resolved_by_github_user_id: null, resolved_at: null });
  });

  it("comment_edited_updates_the_body_and_stale_edits_are_ignored", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/created.json"));
    await process(
      "pull_request_review_comment",
      fixture("pull_request_review_comment/edited.json", { comment: { updated_at: at(10) } }),
    );
    const after = await env.owner.selectFrom("pr_review_comments").selectAll().execute();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ body: "Why not a named constant?" });
    expect(after[0]?.github_updated_at).toEqual(new Date(at(10)));
    await process(
      "pull_request_review_comment",
      fixture("pull_request_review_comment/created.json", { comment: { updated_at: at(1) } }),
    );
    expect(
      (await env.owner.selectFrom("pr_review_comments").select("body").executeTakeFirstOrThrow()).body,
    ).toBe("Why not a named constant?");
    expect(await jobsOf("comment_attribution")).toHaveLength(1);
  });

  it("comment_reply_keeps_in_reply_to", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/reply.json"));
    const c = await env.owner
      .selectFrom("pr_review_comments")
      .select("in_reply_to")
      .executeTakeFirstOrThrow();
    expect(c.in_reply_to).toBe("6001");
  });

  it("comment_stores_original_commit_id", async () => {
    await process(
      "pull_request_review_comment",
      fixture("pull_request_review_comment/created_outdated.json"),
    );
    const c = await env.owner.selectFrom("pr_review_comments").selectAll().executeTakeFirstOrThrow();
    expect(c).toMatchObject({
      github_comment_id: "6003",
      line: null,
      original_line: 5,
      original_commit_id: sha("alpha_pr11_head_before"),
      commit_id: sha("alpha_pr11_head"),
    });
  });

  it("comment_deleted_touches_pr", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/created.json"));
    const before = await prRow();
    await process("pull_request_review_comment", fixture("pull_request_review_comment/deleted.json"));
    expect(
      await env.owner.selectFrom("pr_review_comments").select("github_comment_id").execute(),
    ).toHaveLength(0);
    const after = await prRow();
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    expect(await jobsOf("comment_attribution")).toHaveLength(1);
  });

  it("comment_before_its_pr_creates_the_pr_from_the_payload", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/created.json"));
    expect(await env.owner.selectFrom("pull_requests").select("number").execute()).toEqual([{ number: 11 }]);
    await process(
      "pull_request",
      fixture("pull_request/edited.json", { pull_request: { updated_at: at(1) } }),
    );
    expect(await env.owner.selectFrom("pull_requests").select("id").execute()).toHaveLength(1);
  });

  it("commenter_is_stored_as_a_github_user_id (GH-031)", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/created.json"));
    const c = await env.owner
      .selectFrom("pr_review_comments")
      .select("author_github_user_id")
      .executeTakeFirstOrThrow();
    expect(c.author_github_user_id).toBe("502");
  });
});

describe("checks (GH-022)", () => {
  it("check_run_completed_failure_row (GH-022)", async () => {
    await process("check_run", fixture("check_run/completed_failure.json"));
    const row = await env.owner.selectFrom("check_runs").selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      org_id: orgA,
      github_check_run_id: "8100",
      head_sha: sha("alpha_pr11_head"),
      name: "build",
      app_slug: "github-actions",
      status: "completed",
      conclusion: "failure",
      check_suite_id: "8000",
      workflow_run_id: null,
      run_attempt: null,
    });
    expect(row.started_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(row.completed_at).toEqual(new Date("2026-11-20T10:05:00Z"));
  });

  it("workflow_run_sets_attempt (GH-022)", async () => {
    await process("check_run", fixture("check_run/completed_failure.json"));
    await process("workflow_run", fixture("workflow_run/completed_attempt2_suite.json"));
    const row = await env.owner.selectFrom("check_runs").selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({ run_attempt: 2, workflow_run_id: "8400", conclusion: "failure" });
  });

  it("a workflow_run without a check_suite_id changes nothing and succeeds", async () => {
    await process("check_run", fixture("check_run/completed_failure.json"));
    await process("workflow_run", fixture("workflow_run/completed_attempt2.json"));
    expect(
      (await env.owner.selectFrom("check_runs").select("run_attempt").executeTakeFirstOrThrow()).run_attempt,
    ).toBeNull();
  });

  it("check_suite_stores_no_rows and a rerun updates the same check run", async () => {
    await process("check_suite", fixture("check_suite/completed.json"));
    expect(await env.owner.selectFrom("check_runs").select("github_check_run_id").execute()).toHaveLength(0);
    await process("check_run", fixture("check_run/completed_failure.json"));
    await process("check_run", fixture("check_run/completed_success.json"));
    const rows = await env.owner.selectFrom("check_runs").select(["conclusion", "status"]).execute();
    expect(rows).toEqual([{ conclusion: "success", status: "completed" }]);
  });

  it("check_before_its_pr_needs_no_pr (convergence)", async () => {
    await process("check_run", fixture("check_run/completed_failure.json"));
    const before = await env.owner.selectFrom("check_runs").selectAll().execute();
    await process("pull_request", fixture("pull_request/opened.json"));
    const after = await env.owner.selectFrom("check_runs").selectAll().execute();
    expect(after.map((r) => ({ ...r, updated_at: null }))).toEqual(
      before.map((r) => ({ ...r, updated_at: null })),
    );
  });
});

describe("deployments (GH-023, PRD-003)", () => {
  it("deployment_success_production_marks (GH-023, PRD-003)", async () => {
    await process("deployment_status", fixture("deployment_status/success_production.json"));
    const repo = await env.owner.selectFrom("repos").select("id").executeTakeFirstOrThrow();
    const d = await env.owner.selectFrom("deployments").selectAll().executeTakeFirstOrThrow();
    expect(d).toMatchObject({
      org_id: orgA,
      repo_id: repo.id,
      provider: "github_deployments",
      external_id: "9100",
      sha: sha("alpha_main_after"),
      ref: "main",
      environment: "production",
      is_production: true,
      actor_github_user_id: "501",
      status: "success",
    });
    expect(d.created_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(d.succeeded_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    const status = await env.owner.selectFrom("deployment_statuses").selectAll().executeTakeFirstOrThrow();
    expect(status).toMatchObject({
      github_status_id: "9200",
      deployment_id: d.id,
      state: "success",
      org_id: orgA,
    });
    const marks = await jobsOf("production_mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({
      payload: { repo_id: repo.id, deployment_id: d.id },
      dedupe_key: `prod:${d.id}`,
    });
  });

  it("deployment_success_staging_is_not_production (GH-023)", async () => {
    await process("deployment_status", fixture("deployment_status/success_staging.json"));
    const d = await env.owner.selectFrom("deployments").selectAll().executeTakeFirstOrThrow();
    expect(d.is_production).toBe(false);
    expect(d.succeeded_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    expect(await jobsOf("production_mark")).toHaveLength(0);
  });

  it("production_environments setting decides is_production (GH-023)", async () => {
    await env.owner
      .insertInto("settings")
      .values({ org_id: orgA, key: "production_environments", value: JSON.stringify(["Live"]) })
      .execute();
    await process("deployment", fixture("deployment/created_production.json"));
    expect(
      (await env.owner.selectFrom("deployments").select("is_production").executeTakeFirstOrThrow())
        .is_production,
    ).toBe(false);
    await process(
      "deployment",
      fixture("deployment/created_production.json", { deployment: { environment: "live" } }),
    );
    expect(
      (await env.owner.selectFrom("deployments").select("is_production").executeTakeFirstOrThrow())
        .is_production,
    ).toBe(true);
  });

  it("failure_status_sets_status_without_succeeded_at_or_job", async () => {
    await process("deployment", fixture("deployment/created_production.json"));
    await process("deployment_status", fixture("deployment_status/failure_production.json"));
    const d = await env.owner.selectFrom("deployments").selectAll().executeTakeFirstOrThrow();
    expect(d).toMatchObject({ status: "failure", succeeded_at: null });
    expect(await jobsOf("production_mark")).toHaveLength(0);
    expect(await env.owner.selectFrom("deployment_statuses").select("state").execute()).toEqual([
      { state: "failure" },
    ]);
  });

  it("status_before_its_deployment_converges_to_the_same_state", async () => {
    const created = fixture("deployment/created_production.json");
    const inProgress = fixture("deployment_status/success_production.json", {
      deployment_status: { id: 9199, state: "in_progress", created_at: at(-5) },
    });
    const success = fixture("deployment_status/success_production.json");
    const dump = async () => ({
      d: await env.owner
        .selectFrom("deployments")
        .select([
          "external_id",
          "sha",
          "environment",
          "is_production",
          "status",
          "succeeded_at",
          "created_at",
        ])
        .execute(),
      s: await env.owner
        .selectFrom("deployment_statuses")
        .select(["github_status_id", "state", "created_at"])
        .orderBy("github_status_id")
        .execute(),
      jobs: (await jobsOf("production_mark")).length,
    });
    await process("deployment_status", success);
    await process("deployment_status", inProgress);
    await process("deployment", created);
    const reversed = await dump();
    await env.reset();
    await env.owner.deleteFrom("webhook_deliveries").execute();
    await env.owner.deleteFrom("orgs").execute();
    await env.owner
      .insertInto("orgs")
      .values({ id: orgA, name: "A", slug: `a-${orgA.slice(-8)}` })
      .execute();
    await process("deployment", created);
    await process("deployment_status", inProgress);
    await process("deployment_status", success);
    expect(await dump()).toEqual(reversed);
    expect(reversed.d[0]).toMatchObject({ status: "success" });
  });

  it("deployer_is_a_github_user_id (GH-031)", async () => {
    await process("deployment", fixture("deployment/created_production.json"));
    const d = await env.owner
      .selectFrom("deployments")
      .select("actor_github_user_id")
      .executeTakeFirstOrThrow();
    expect(d.actor_github_user_id).toBe("501");
  });
});

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) {
    return [items];
  }
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]),
  );
}

const INT4_TOO_BIG = 3_000_000_000;

describe("order independence and hardening (T25-R1 to R8)", () => {
  it("R1 check run: in_progress after completed never loses the conclusion, in every order", async () => {
    const queued = fixture("check_run/rerequested.json");
    const running = fixture("check_run/completed_failure.json", {
      check_run: { status: "in_progress", conclusion: null, completed_at: null },
    });
    const done = fixture("check_run/completed_failure.json");
    for (const order of permutations([queued, running, done])) {
      await freshState();
      for (const p of order) {
        await process("check_run", p);
      }
      const row = await env.owner.selectFrom("check_runs").selectAll().executeTakeFirstOrThrow();
      expect(row).toMatchObject({ status: "completed", conclusion: "failure" });
      expect(row.completed_at).toEqual(new Date("2026-11-20T10:05:00Z"));
      expect(row.started_at).toEqual(new Date("2026-11-20T10:00:00Z"));
    }
  });

  it("R1 workflow run: run_attempt only rises, in either order", async () => {
    const attempt = (n: number) =>
      fixture("workflow_run/completed_attempt2_suite.json", { workflow_run: { run_attempt: n } });
    for (const order of permutations([1, 2])) {
      await freshState();
      await process("check_run", fixture("check_run/completed_failure.json"));
      for (const n of order) {
        await process("workflow_run", attempt(n));
      }
      const row = await env.owner.selectFrom("check_runs").select("run_attempt").executeTakeFirstOrThrow();
      expect(row.run_attempt).toBe(2);
    }
  });

  it("R2 ready_for_review_at is the ready event's time whatever the arrival order", async () => {
    const events: [string, Obj][] = [
      ["opened", fixture("pull_request/opened.json", { pull_request: { draft: true, updated_at: at(0) } })],
      ["ready", fixture("pull_request/ready_for_review.json", { pull_request: { updated_at: at(2) } })],
      ["sync", fixture("pull_request/synchronize.json", { pull_request: { updated_at: at(3) } })],
      ["closed", mergedPr11(4)],
    ];
    for (const order of permutations(events)) {
      await freshState();
      for (const [, p] of order) {
        await process("pull_request", p);
      }
      const pr = await prRow();
      expect(pr.ready_for_review_at, order.map((e) => e[0]).join(",")).toEqual(new Date(at(2)));
      expect(pr.draft).toBe(false);
    }
  });

  it("R2 a PR opened non-draft is ready at its opening, whatever the arrival order", async () => {
    const events: Obj[] = [
      fixture("pull_request/opened.json"),
      fixture("pull_request/synchronize.json", { pull_request: { updated_at: at(3) } }),
      mergedPr11(4),
    ];
    for (const order of permutations(events)) {
      await freshState();
      for (const p of order) {
        await process("pull_request", p);
      }
      expect((await prRow()).ready_for_review_at).toEqual(new Date("2026-11-18T08:00:00Z"));
    }
  });

  it("R2 a PR first seen through a review has no invented ready time", async () => {
    await process("pull_request_review", fixture("pull_request_review/approved.json"));
    expect((await prRow()).ready_for_review_at).toBeNull();
  });

  it("R3 an edit in the same second as the merge never reopens the PR", async () => {
    const edit = fixture("pull_request/edited.json", { pull_request: { updated_at: at(4) } });
    for (const order of permutations([edit, mergedPr11(4)])) {
      await freshState();
      for (const p of order) {
        await process("pull_request", p);
      }
      const pr = await prRow();
      expect(pr.state).toBe("merged");
      expect(pr.merged_at).toEqual(new Date(at(4)));
    }
    await freshState();
    const closed = fixture("pull_request/closed_unmerged.json", {
      number: 11,
      pull_request: { number: 11, id: 5011 },
    });
    for (const p of [closed, fixture("pull_request/edited.json")]) {
      await process("pull_request", p);
    }
    expect((await prRow()).state).toBe("closed");
  });

  it.each([
    [
      "pull_request number",
      "pull_request",
      "pull_request/opened.json",
      { pull_request: { number: INT4_TOO_BIG } },
    ],
    [
      "pull_request additions",
      "pull_request",
      "pull_request/opened.json",
      { pull_request: { additions: INT4_TOO_BIG } },
    ],
    [
      "pull_request deletions",
      "pull_request",
      "pull_request/opened.json",
      { pull_request: { deletions: INT4_TOO_BIG } },
    ],
    [
      "pull_request changed_files",
      "pull_request",
      "pull_request/opened.json",
      { pull_request: { changed_files: INT4_TOO_BIG } },
    ],
    [
      "comment line",
      "pull_request_review_comment",
      "pull_request_review_comment/created.json",
      { comment: { line: INT4_TOO_BIG } },
    ],
    [
      "comment original_line",
      "pull_request_review_comment",
      "pull_request_review_comment/created.json",
      { comment: { original_line: INT4_TOO_BIG } },
    ],
    [
      "workflow run_attempt",
      "workflow_run",
      "workflow_run/completed_attempt2_suite.json",
      { workflow_run: { run_attempt: INT4_TOO_BIG } },
    ],
  ])("R4 hostile integer in %s fails the job with a safe message", async (_name, event, file, patch) => {
    const id = await deliver(event, fixture(file, patch));
    const out = await run(event, id);
    expect(out.kind).toBe("fail");
    expect(JSON.stringify(out)).not.toContain(String(INT4_TOO_BIG));
  });

  it("R4 hostile integer in a thread comment line fails", async () => {
    const payload = fixture("pull_request_review_thread/resolved.json", {
      thread: { comments: [{ id: 6001, path: "src/app.ts", line: INT4_TOO_BIG, side: "RIGHT" }] },
    });
    const id = await deliver("pull_request_review_thread", payload);
    expect((await run("pull_request_review_thread", id)).kind).toBe("fail");
  });

  it("R5 an existing repo is refreshed from the payload (default branch, name, flags)", async () => {
    await process("pull_request", fixture("pull_request/labeled.json"));
    await process(
      "pull_request",
      fixture("pull_request/edited.json", {
        pull_request: { updated_at: at(1) },
        repository: {
          default_branch: "trunk",
          private: false,
          archived: true,
          full_name: "acme/alpha-renamed",
        },
      }),
    );
    const repo = await env.owner.selectFrom("repos").selectAll().executeTakeFirstOrThrow();
    expect(repo).toMatchObject({
      default_branch: "trunk",
      private: false,
      archived: true,
      full_name: "acme/alpha-renamed",
      url_key: "https://github.com/acme/alpha-renamed",
      org_id: orgA,
    });
  });

  it("R5 a push to the payload's default branch queues landed_scan even when the stored default is stale", async () => {
    await process("pull_request", fixture("pull_request/labeled.json"));
    await process(
      "push",
      fixture("push/alpha_feature.json", {
        ref: "refs/heads/trunk",
        repository: { default_branch: "trunk" },
      }),
    );
    expect(await jobsOf("landed_scan")).toHaveLength(1);
  });

  it("R12 a repository name without an owner fails and creates no repo", async () => {
    const id = await deliver(
      "pull_request",
      fixture("pull_request/opened.json", { repository: { full_name: "alpha" } }),
    );
    expect((await run("pull_request", id)).kind).toBe("fail");
    expect(await env.owner.selectFrom("repos").select("id").execute()).toHaveLength(0);
  });

  it("R6 a synthetic thread object carries its own resolution", async () => {
    await process("pull_request", fixture("pull_request/opened.json"));
    const pr = await prRow();
    await db.withOrg(env.stores, orgA, (tx) =>
      normalize.upsertReviewThread(tx, orgA, pr.id, {
        node_id: "PRRT_synthetic",
        comments: [{ id: 1, path: "a.ts", line: 3, side: "RIGHT" }],
        resolved: true,
        resolved_by_github_user_id: 501,
        resolved_at: "2026-11-21T00:00:00Z",
      }),
    );
    const thread = await env.owner.selectFrom("pr_review_threads").selectAll().executeTakeFirstOrThrow();
    expect(thread).toMatchObject({ resolved: true, resolved_by_github_user_id: "501" });
    expect(thread.resolved_at).toEqual(new Date("2026-11-21T00:00:00Z"));
  });

  it("M4 succeeded_at is the earliest success whatever the order", async () => {
    const early = fixture("deployment_status/success_production.json", {
      deployment_status: { id: 9201, created_at: at(0) },
    });
    const late = fixture("deployment_status/success_production.json", {
      deployment_status: { id: 9202, created_at: at(10) },
    });
    for (const order of permutations([early, late])) {
      await freshState();
      for (const p of order) {
        await process("deployment_status", p);
      }
      const d = await env.owner.selectFrom("deployments").select("succeeded_at").executeTakeFirstOrThrow();
      expect(d.succeeded_at).toEqual(new Date(at(0)));
    }
  });

  it("M5 a submitted event after the dismissal does not revive the review", async () => {
    await process("pull_request_review", fixture("pull_request_review/dismissed.json"));
    await process("pull_request_review", fixture("pull_request_review/changes_requested.json"));
    const r = await env.owner.selectFrom("pr_reviews").selectAll().executeTakeFirstOrThrow();
    expect(r.state).toBe("dismissed");
    expect(r.dismissed_at).toEqual(new Date("2026-11-20T10:00:00Z"));
  });

  it("M8 a REST-style payload without `merged` is merged when it has merged_at", async () => {
    const payload = mergedPr11(4);
    delete asObj(payload.pull_request ?? {}).merged;
    await process("pull_request", payload);
    expect((await prRow()).state).toBe("merged");
  });

  it("R8 an older thread event does not undo a newer one", async () => {
    await process(
      "pull_request_review_thread",
      fixture("pull_request_review_thread/resolved.json", { pull_request: { updated_at: at(5) } }),
    );
    await process(
      "pull_request_review_thread",
      fixture("pull_request_review_thread/unresolved.json", { pull_request: { updated_at: at(1) } }),
    );
    const t = await env.owner.selectFrom("pr_review_threads").select("resolved").executeTakeFirstOrThrow();
    expect(t.resolved).toBe(true);
  });

  it("R8 a reply inherits the thread of its parent comment", async () => {
    await process("pull_request_review_comment", fixture("pull_request_review_comment/created.json"));
    await process("pull_request_review_thread", fixture("pull_request_review_thread/resolved.json"));
    await process("pull_request_review_comment", fixture("pull_request_review_comment/reply.json"));
    const reply = await env.owner
      .selectFrom("pr_review_comments")
      .select("thread_id")
      .where("github_comment_id", "=", "6002")
      .executeTakeFirstOrThrow();
    expect(reply.thread_id).toBe("PRRT_6500");
  });
});

describe("whole fixture directory (GH-005, GH-024)", () => {
  function allFixtures(): { path: string; event: string }[] {
    const out: { path: string; event: string }[] = [];
    for (const dir of readdirSync(FIXTURES).sort()) {
      if (statSync(join(FIXTURES, dir)).isDirectory() && KIND_FOR_EVENT[dir] !== undefined) {
        for (const file of readdirSync(join(FIXTURES, dir)).sort()) {
          out.push({ path: `${dir}/${file}`, event: dir });
        }
      }
    }
    return out;
  }

  const TABLES = [
    "repos",
    "pull_requests",
    "pr_commits",
    "pr_events",
    "pushes",
    "push_commits",
    "repo_commits",
    "pr_reviews",
    "pr_review_comments",
    "pr_review_threads",
    "check_runs",
    "deployments",
    "deployment_statuses",
  ] as const;

  /** Rows per table without the two bookkeeping times (the fixtures delete and re-create comment 6001, which resets its `created_at`). */
  async function dumpAll(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const t of TABLES) {
      const rows = await env.owner.selectFrom(t).selectAll().execute();
      const stable = rows.map((r) => canon({ ...r, updated_at: null, created_at: null })).sort();
      out[t] = stable.join("\n");
    }
    return out;
  }

  async function jobCounts(): Promise<string> {
    const rows = await env.owner
      .selectFrom("jobs")
      .select(["kind", "dedupe_key"])
      .orderBy("kind")
      .orderBy("dedupe_key")
      .execute();
    return JSON.stringify(rows);
  }

  it("replay_twice_is_idempotent (GH-005, GH-024)", async () => {
    const ids = new Map<string, string>();
    for (const f of allFixtures()) {
      ids.set(f.path, await deliver(f.event, fixture(f.path)));
    }
    const replay = async () => {
      for (const f of allFixtures()) {
        expect(await run(f.event, ids.get(f.path) ?? ""), f.path).toEqual({ kind: "done" });
      }
    };
    await replay();
    const first = { dump: await dumpAll(), jobs: await jobCounts() };
    expect(first.jobs).not.toBe("[]");
    await replay();
    expect({ dump: await dumpAll(), jobs: await jobCounts() }).toEqual(first);
  });

  it("every_fixture_job_runs_to_done_through_the_runtime (definition of done)", async () => {
    for (const f of allFixtures()) {
      const id = await deliver(f.event, fixture(f.path));
      const job = NEW_JOB[f.event];
      if (job === undefined) {
        throw new TypeError(f.event);
      }
      await db.withOrg(env.stores, orgA, (tx) => jobs.enqueue(tx, orgA, job(id), NOW));
    }
    const six = SIX_KINDS.map((k) => handlerFor(k));
    const doneAtOnce = (kind: JobHandler["kind"]): JobHandler => ({
      kind,
      run: () => Promise.resolve<JobOutcome>({ kind: "done" }),
    });
    const handlers = registry.map((r) => six.find((s) => s.kind === r.kind) ?? doneAtOnce(r.kind));
    const stop = new AbortController();
    const finished = runWorker(
      env.stores,
      client,
      {
        concurrency: 1,
        worker_id: `t25-${newId()}`,
        poll_interval_ms: 50,
        stale_after_ms: 35 * 60_000,
        signal: stop.signal,
      },
      handlers,
    );
    try {
      await eventually(async () => {
        const open = await env.owner
          .selectFrom("jobs")
          .select("id")
          .where("kind", "in", SIX_KINDS)
          .where("status", "<>", "done")
          .execute();
        const total = await env.owner
          .selectFrom("jobs")
          .select("id")
          .where("kind", "in", SIX_KINDS)
          .execute();
        return open.length === 0 && total.length === allFixtures().length;
      }, 60_000);
    } finally {
      stop.abort();
      await finished;
    }
    const notDone = await env.owner
      .selectFrom("jobs")
      .select(["kind", "status", "last_error"])
      .where("kind", "in", SIX_KINDS)
      .where("status", "<>", "done")
      .execute();
    expect(notDone).toEqual([]);
  });
});
