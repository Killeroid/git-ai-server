// T24 integration tests: `landed_scan`, `attribution_fact` and `note_arrived` against Postgres and ClickHouse of the
// test stack. Remotes are bare repos built with the git CLI (argument arrays) in temp directories and fetched through
// the real `ensureFresh` (the GitHub token call is answered by a stub `fetch`). Notes are inserted as rows (the T24 task
// file allows that), using the real fixtures under tests/fixtures/notes where their shape fits.
// Implements ATT-001, ATT-002, ATT-004, ATT-005, ATT-006, ATT-007, ATT-008, ATT-010, ATT-011, ATT-012, ATT-013,
// ATT-014, ATT-015, ATT-016, ATT-017, ATT-018, ATT-019, ATT-020, ATT-021, ATT-023, ATT-024, ORG-005, ORG-006, GH-032,
// GH-033, MET-007, REC-019, REC-021.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseNote } from "@gitai/compat";
import {
  AppError,
  newId,
  toJsonValue,
  type JsonValue,
  type Stores,
  type TestClock,
  type Uuid,
} from "@gitai/core";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GithubClient } from "../src/github/index.js";
import { handler as attributionFact } from "../src/jobs/attribution_fact.js";
import { advanceTip, handler as landedScan } from "../src/jobs/landed_scan.js";
import { handler as noteArrived } from "../src/jobs/note_arrived.js";
import { handler as sweep } from "../src/jobs/sweep.js";
import type { JobCtx, JobHandler, JobOutcome } from "../src/jobs/types.js";
import { ZERO_SHA } from "../src/mirrors.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const FIXTURES = new URL("../../../../tests/fixtures/notes/", import.meta.url);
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
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  root = mkdtempSync(join(tmpdir(), "t24-scan-"));
  remotes_root = join(root, "remotes");
  mirrors_root = join(root, "mirrors");
  mkdirSync(remotes_root);
  const tokenReply: typeof fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ token: "ghs_T24TOKEN", expires_at: "2099-01-01T00:00:00Z" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
  github = new GithubClient({
    app_id: "24",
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

interface CommitOpts {
  author?: string;
  committer?: string;
  date?: string;
  message?: string;
}

/** A work repo whose `main` (and other refs) are pushed to the bare remote `<remotes_root>/<full_name>.git`. */
class TestRepo {
  readonly work: string;
  readonly bare: string;
  #n = 0;

  constructor(full_name: string) {
    this.bare = join(remotes_root, `${full_name}.git`);
    mkdirSync(dirname(this.bare), { recursive: true });
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", this.bare], { env: BASE_ENV });
    this.work = mkdtempSync(join(root, "work-"));
    this.git(["init", "--quiet", "--initial-branch=main"]);
  }

  git(args: string[], opts: CommitOpts = {}): string {
    const author = opts.author ?? "dev@acme.test";
    const committer = opts.committer ?? author;
    const date = opts.date ?? "2026-11-01T09:00:00Z";
    return execFileSync("git", args, {
      cwd: this.work,
      env: {
        ...BASE_ENV,
        GIT_AUTHOR_NAME: "Dev",
        GIT_AUTHOR_EMAIL: author,
        // the repo's unique name keeps two tests from making the same sha: a note of any org is readable once the
        // commit is in an org's `repo_commits` (ORG-005)
        GIT_COMMITTER_NAME: `Dev ${this.bare}`,
        GIT_COMMITTER_EMAIL: committer,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
      encoding: "utf8",
    }).trim();
  }

  /** Writes `files` and commits them; returns the sha. */
  commit(files: Record<string, string>, opts: CommitOpts = {}): string {
    this.#n += 1;
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.work, path)), { recursive: true });
      writeFileSync(join(this.work, path), content);
    }
    this.git(["add", "-A"]);
    this.git(["commit", "--quiet", "--allow-empty", "-m", opts.message ?? `commit ${String(this.#n)}`], opts);
    return this.head();
  }

  head(): string {
    return this.git(["rev-parse", "HEAD"]);
  }

  checkout(branch: string, create = false): void {
    this.git(create ? ["checkout", "--quiet", "-b", branch] : ["checkout", "--quiet", branch]);
  }

  /** `git merge --no-ff <branch>` into the current branch; returns the merge commit. */
  merge(branch: string, opts: CommitOpts = {}): string {
    this.git(["merge", "--quiet", "--no-ff", "-m", opts.message ?? `merge ${branch}`, branch], opts);
    return this.head();
  }

  push(ref = "main"): string {
    this.git(["push", "--quiet", "--force", this.bare, `${ref}:refs/heads/${ref}`]);
    return this.head();
  }
}

/** n numbered lines `prefix 1` .. `prefix n`. */
function lines(n: number, prefix = "line"): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1)}\n`).join("");
}

// ---- rows ----------------------------------------------------------------------------------------------------------

let installationCounter = 24_000;

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

/** A repo of `org` with an installation, fetched from `<remotes_root>/<full_name>.git`. */
async function newRepo(org: Uuid, name: string): Promise<{ id: Uuid; repo: TestRepo }> {
  const full_name = `acme/${name}-${newId().slice(-8)}`;
  const installation = newId();
  installationCounter += 1;
  await env.owner
    .insertInto("git_installations")
    .values({
      id: installation,
      org_id: org,
      provider: "github",
      external_id: String(installationCounter),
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
      external_id: String(installationCounter),
      full_name,
      url_normalized: `https://github.com/${full_name}`,
      url_key: `https://github.com/${full_name}`.toLowerCase(),
    })
    .execute();
  return { id, repo: new TestRepo(full_name) };
}

async function tipOf(repo: Uuid): Promise<string | null> {
  const row = await env.owner
    .selectFrom("repos")
    .select("landed_tip_sha")
    .where("id", "=", repo)
    .executeTakeFirstOrThrow();
  return row.landed_tip_sha;
}

async function setTip(repo: Uuid, tip: string): Promise<void> {
  await env.owner.updateTable("repos").set({ landed_tip_sha: tip }).where("id", "=", repo).execute();
}

interface NoteSpec {
  ranges: { file_path: string; session_key: string; start_line: number; end_line: number }[];
  sessions: { session_key: string; agent: string | null; model: string | null }[];
  content?: string;
  parse_status?: "ok" | "failed";
}

/** The ranges and sessions of a real fixture note, as T14's ingest stores them. */
function fixtureNote(name: string): NoteSpec {
  const content = readFileSync(new URL(name, FIXTURES), "utf8");
  const parsed = parseNote(content);
  return {
    content,
    ranges: parsed.ranges,
    sessions: parsed.sessions.map((s) => ({ session_key: s.session_key, agent: s.agent, model: s.model })),
  };
}

function aiNote(file_path: string, start_line: number, end_line: number, session_key = "s_1"): NoteSpec {
  return {
    ranges: [{ file_path, session_key, start_line, end_line }],
    sessions: [{ session_key, agent: "claude", model: "claude-sonnet-4-5" }],
  };
}

/** Stores a note version under `org` (the uploader's home org), replacing the current one like T14's ingest does. */
async function putNote(
  org: Uuid,
  sha: string,
  note: NoteSpec,
  source: "client" | "server_reconcile" = "client",
): Promise<void> {
  const content = note.content ?? JSON.stringify(note.ranges);
  const existing = await env.owner
    .selectFrom("notes")
    .select("current_version")
    .where("org_id", "=", org)
    .where("commit_sha", "=", sha)
    .executeTakeFirst();
  const version = (existing?.current_version ?? 0) + 1;
  const hash = version.toString(16).padStart(64, "0");
  if (existing === undefined) {
    await env.owner
      .insertInto("notes")
      .values({
        org_id: org,
        commit_sha: sha,
        current_version: version,
        content,
        content_sha256: hash,
        parse_status: note.parse_status ?? "ok",
      })
      .execute();
  } else {
    await env.owner
      .updateTable("notes")
      .set({
        current_version: version,
        content,
        content_sha256: hash,
        parse_status: note.parse_status ?? "ok",
      })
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
    })
    .execute();
  await env.owner.deleteFrom("note_ranges").where("org_id", "=", org).where("commit_sha", "=", sha).execute();
  await env.owner
    .deleteFrom("note_sessions")
    .where("org_id", "=", org)
    .where("commit_sha", "=", sha)
    .execute();
  for (const s of note.sessions) {
    await env.owner
      .insertInto("note_sessions")
      .values({ org_id: org, commit_sha: sha, ...s })
      .execute();
  }
  for (const r of note.ranges) {
    await env.owner
      .insertInto("note_ranges")
      .values({ org_id: org, commit_sha: sha, ...r })
      .execute();
  }
}

// ---- jobs ----------------------------------------------------------------------------------------------------------

function ctxFor(org: Uuid, kind: JobHandler["kind"]): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root,
    log: stores.log,
    signal: new AbortController().signal,
  };
}

function run(h: JobHandler, org: Uuid, payload: JsonValue): Promise<JobOutcome> {
  return h.run(ctxFor(org, h.kind), payload);
}

function scan(org: Uuid, repo: Uuid, before: string, after: string, push_id: Uuid | null = null) {
  return run(landedScan, org, { repo_id: repo, before_sha: before, after_sha: after, push_id });
}

/** Runs every queued `attribution_fact` job of `org` once (as the worker would) and marks it done. */
async function runFacts(org: Uuid): Promise<number> {
  const queued = await env.owner
    .selectFrom("jobs")
    .select(["id", "payload"])
    .where("org_id", "=", org)
    .where("kind", "=", "attribution_fact")
    .where("status", "=", "queued")
    .orderBy("created_at")
    .execute();
  for (const job of queued) {
    const payload: unknown = job.payload;
    expect(await run(attributionFact, org, toJsonValue(payload))).toEqual({ kind: "done" });
    await env.owner.updateTable("jobs").set({ status: "done" }).where("id", "=", job.id).execute();
  }
  return queued.length;
}

async function commitRow(org: Uuid, repo: Uuid, sha: string) {
  return env.owner
    .selectFrom("repo_commits")
    .selectAll()
    .where("org_id", "=", org)
    .where("repo_id", "=", repo)
    .where("commit_sha", "=", sha)
    .executeTakeFirst();
}

interface FactRow {
  commit_sha: string;
  commit_class: string;
  origin_kind: string;
  session_key: string;
  agent: string;
  model: string;
  lines: number;
  sloc: number;
  pr_id: string | null;
  author_person_id: string | null;
  landed_at: string;
}

async function facts(org: Uuid, sha?: string): Promise<FactRow[]> {
  const rs = await stores.ch.query({
    query: `SELECT commit_sha, commit_class, origin_kind, session_key, agent, model, lines, sloc, pr_id,
              author_person_id, toString(landed_at) AS landed_at
            FROM fact_landed_attribution FINAL
            WHERE org_id = {org:UUID} AND ({sha:String} = '' OR commit_sha = {sha:String})
            ORDER BY commit_sha, origin_kind, session_key`,
    query_params: { org, sha: sha ?? "" },
    format: "JSONEachRow",
  });
  return rs.json<FactRow>();
}

/** `[origin_kind, session_key, lines]` of a commit's facts. */
async function split(org: Uuid, sha: string): Promise<[string, string, number][]> {
  return (await facts(org, sha)).map((f) => [f.origin_kind, f.session_key, f.lines]);
}

async function queuedOf(org: Uuid, kind: string) {
  return env.owner
    .selectFrom("jobs")
    .select(["payload", "dedupe_key", "status"])
    .where("org_id", "=", org)
    .where("kind", "=", kind)
    .where("status", "=", "queued")
    .execute();
}

// ---- landing and classes ---------------------------------------------------------------------------------------------

describe("landed_scan", () => {
  it("merge_commit_lands_second_parent (ATT-001, ATT-005, ATT-021, ATT-022)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const base = repo.commit({ "README.md": "hi\n" });
    repo.push();
    await setTip(id, base);
    repo.checkout("feature", true);
    const f = [
      repo.commit({ "a.ts": lines(2) }),
      repo.commit({ "b.ts": lines(3) }),
      repo.commit({ "c.ts": lines(4) }),
    ];
    repo.checkout("main");
    const m = repo.merge("feature");
    repo.push();
    for (const sha of f) {
      await putNote(org, sha, { ranges: [], sessions: [] });
    }
    expect(await scan(org, id, base, m)).toEqual({ kind: "done" });
    for (const sha of [...f, m]) {
      expect((await commitRow(org, id, sha))?.landed, sha).toBe(true);
    }
    const merge = await commitRow(org, id, m);
    expect(merge?.tracking).toBe("merge");
    expect(merge?.combined_diff_lines).toBe(0);
    expect(merge?.parent_count).toBe(2);
    expect((await commitRow(org, id, base))?.landed ?? false).toBe(false); // the old tip is not re-landed
    expect(await runFacts(org)).toBe(3);
    expect(await facts(org, m)).toEqual([]);
    // each line counted once, on the commit that wrote it
    expect((await facts(org)).reduce((n, r) => n + r.lines, 0)).toBe(9);
    expect(
      (await env.owner.selectFrom("repos").select("landed_tip_sha").where("id", "=", id).executeTakeFirst())
        ?.landed_tip_sha,
    ).toBe(m);
  });

  it("conflicted_merge_counts_combined_diff (ATT-005, ATT-015)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const base = repo.commit({ "c.txt": "x\n" });
    repo.push();
    await setTip(id, base);
    repo.checkout("feature", true);
    const f1 = repo.commit({ "c.txt": "y\n", "f.txt": lines(5) });
    repo.checkout("main");
    repo.commit({ "c.txt": "z\n" });
    try {
      repo.git(["merge", "--quiet", "--no-ff", "-m", "merge", "feature"]);
    } catch {
      // conflict on c.txt, resolved below
    }
    writeFileSync(join(repo.work, "c.txt"), "r1\nr2\n");
    repo.git(["add", "-A"]);
    repo.git(["commit", "--quiet", "--no-edit"]);
    const m = repo.push();
    await putNote(org, m, aiNote("c.txt", 1, 2));
    await scan(org, id, base, m);
    const merge = await commitRow(org, id, m);
    expect(merge?.tracking).toBe("tracked");
    expect(merge?.combined_diff_lines).toBe(2);
    expect((await commitRow(org, id, f1))?.tracking).toBe("pending");
    await runFacts(org);
    expect(await split(org, m)).toEqual([["ai", "s_1", 2]]);
    expect(await facts(org, f1)).toEqual([]);
  });

  it("human_only_note_is_tracked (ATT-004)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "a.txt": lines(10) });
    repo.push();
    await putNote(org, c, fixtureNote("human_with_h_entries.txt"));
    await scan(org, id, ZERO_SHA, c);
    const row = await commitRow(org, id, c);
    expect([row?.tracking, row?.tracking_source]).toEqual(["tracked", "client"]);
    await runFacts(org);
    expect(await split(org, c)).toEqual([["human", "", 10]]);
    const [h] = await facts(org, c);
    expect([h?.commit_class, h?.agent, h?.model]).toEqual(["tracked", "", ""]);
  });

  let pendingCase: { org: Uuid; repo: Uuid; sha: string } | null = null;

  it("no_note_is_pending_then_untracked (ATT-010, ATT-011, ATT-012, ATT-018)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "src/main.rs": lines(30) });
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    let row = await commitRow(org, id, c);
    expect([row?.tracking, row?.pending_since?.toISOString()]).toEqual(["pending", NOW.toISOString()]);
    expect(await queuedOf(org, "attribution_fact")).toEqual([]);
    clock.set(new Date(NOW.getTime() + 23 * HOUR_MS));
    await run(sweep, org, {});
    expect((await commitRow(org, id, c))?.tracking).toBe("pending");
    clock.set(new Date(NOW.getTime() + 25 * HOUR_MS));
    await run(sweep, org, {});
    row = await commitRow(org, id, c);
    expect([row?.tracking, row?.pending_since]).toEqual(["untracked", null]);
    await runFacts(org);
    expect(await split(org, c)).toEqual([["untracked", "", 30]]);
    expect((await facts(org, c))[0]?.commit_class).toBe("untracked");
    pendingCase = { org, repo: id, sha: c };
  });

  it("late_note_flips_to_tracked (ATT-013, ATT-020)", async () => {
    if (pendingCase === null) {
      throw AppError.internal("needs no_note_is_pending_then_untracked");
    }
    const { org, repo, sha } = pendingCase;
    await putNote(org, sha, fixtureNote("ai_session.txt"));
    expect(await run(noteArrived, org, { commit_sha: sha })).toEqual({ kind: "done" });
    const row = await commitRow(org, repo, sha);
    expect([row?.tracking, row?.tracking_source, row?.pending_since]).toEqual(["tracked", "client", null]);
    await runFacts(org);
    // ai_session.txt covers src/main.rs 1-10, 15-20 and 25-30: 22 AI lines of 30
    expect(await split(org, sha)).toEqual([
      ["ai", "s_c9883b05a2487d", 22],
      ["human", "", 8],
    ]);
    // ATT-020 AC3: a new current version recomputes
    await putNote(org, sha, aiNote("src/main.rs", 1, 20, "s_c9883b05a2487d"));
    await run(noteArrived, org, { commit_sha: sha });
    await runFacts(org);
    expect(await split(org, sha)).toEqual([
      ["ai", "s_c9883b05a2487d", 20],
      ["human", "", 10],
    ]);
  });

  it("note_applies_to_every_repo (ATT-014)", async () => {
    const org = await newOrg("acme");
    const a = await newRepo(org, "alpha");
    const b = await newRepo(org, "alpha-fork");
    const c = a.repo.commit({ "x.ts": lines(3) });
    a.repo.push();
    b.repo.git(["fetch", "--quiet", a.repo.bare, "main"]);
    b.repo.git(["reset", "--quiet", "--hard", "FETCH_HEAD"]);
    b.repo.push();
    await scan(org, a.id, ZERO_SHA, c);
    await scan(org, b.id, ZERO_SHA, c);
    await putNote(org, c, aiNote("x.ts", 1, 3));
    await run(noteArrived, org, { commit_sha: c });
    expect((await commitRow(org, a.id, c))?.tracking).toBe("tracked");
    expect((await commitRow(org, b.id, c))?.tracking).toBe("tracked");
    expect((await queuedOf(org, "attribution_fact")).map((j) => j.dedupe_key).sort()).toEqual(
      [`attr:${a.id}:${c}`, `attr:${b.id}:${c}`].sort(),
    );
  });

  it("note_from_other_org_tracks_commit (ORG-005) and external_author_recorded (ORG-006)", async () => {
    const home = await newOrg("acme");
    const globex = await newOrg("globex");
    const erin = newId();
    await env.owner
      .insertInto("people")
      .values({ id: erin, display_name: "Erin", primary_email: "erin@acme.test" })
      .execute();
    await env.owner
      .insertInto("org_memberships")
      .values({
        org_id: home,
        person_id: erin,
        role: "member",
        role_source: "manual",
        is_home: true,
        home_source: "manual",
      })
      .execute();
    const { id, repo } = await newRepo(globex, "gamma");
    const c = repo.commit({ "g.ts": lines(6) }, { author: "Erin@Acme.test" });
    repo.push();
    await putNote(home, c, aiNote("g.ts", 1, 4)); // stored under erin's home org
    await scan(globex, id, ZERO_SHA, c);
    const row = await commitRow(globex, id, c);
    expect([row?.tracking, row?.author_person_id, row?.author_email]).toEqual([
      "tracked",
      erin,
      "erin@acme.test",
    ]);
    await runFacts(globex);
    expect(await split(globex, c)).toEqual([
      ["ai", "s_1", 4],
      ["human", "", 2],
    ]);
    expect((await facts(globex, c)).every((f) => f.author_person_id === erin)).toBe(true);
    // two-org isolation: the home org has no facts and no row for globex's repo
    expect(await facts(home, c)).toEqual([]);
    expect(await commitRow(home, id, c)).toBeUndefined();
  });

  it("bot_commit (ATT-007, ATT-017)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit(
      { "bot.ts": lines(7) },
      { author: "123+copilot-swe-agent[bot]@users.noreply.github.com" },
    );
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    const row = await commitRow(org, id, c);
    expect([row?.tracking, row?.bot_identity, row?.pending_since]).toEqual([
      "bot",
      "github-copilot-agent",
      null,
    ]);
    await runFacts(org);
    const [f] = await facts(org, c);
    expect([f?.origin_kind, f?.commit_class, f?.agent, f?.session_key, f?.model, f?.lines]).toEqual([
      "ai",
      "bot",
      "github-copilot-agent",
      "",
      "",
      7,
    ]);
  });

  it("automation_commit (ATT-006, ATT-019)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit(
      { "package.json": lines(4) },
      { author: "49699333+dependabot[bot]@users.noreply.github.com" },
    );
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    expect((await commitRow(org, id, c))?.tracking).toBe("automation");
    expect(await queuedOf(org, "attribution_fact")).toEqual([]);
    expect(await run(attributionFact, org, { repo_id: id, commit_sha: c })).toEqual({ kind: "done" });
    expect(await facts(org, c)).toEqual([]);
    // a late note does not change an automation commit (owner decision, SPECS 26.7)
    await putNote(org, c, aiNote("package.json", 1, 4));
    await run(noteArrived, org, { commit_sha: c });
    expect((await commitRow(org, id, c))?.tracking).toBe("automation");
  });

  it("local_claude_trailer_is_pending (ATT-008)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit(
      { "a.ts": lines(2) },
      { author: "alice@acme.example", message: "work\n\nCo-authored-by: Claude <noreply@anthropic.com>" },
    );
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    expect((await commitRow(org, id, c))?.tracking).toBe("pending");
  });

  it("force_push_unlands (ATT-023)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) });
    const b = repo.commit({ "b.ts": lines(1) });
    const c = repo.commit({ "c.ts": lines(1) });
    repo.push();
    for (const sha of [a, b, c]) await putNote(org, sha, aiNote(`${sha}.ts`, 1, 1));
    await scan(org, id, ZERO_SHA, c);
    await runFacts(org);
    expect(await split(org, c)).toEqual([["human", "", 1]]);
    const before = { a: await commitRow(org, id, a), b: await commitRow(org, id, b) };
    repo.git(["reset", "--quiet", "--hard", a]);
    const b2 = repo.commit({ "b2.ts": lines(2) });
    repo.push();
    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await scan(org, id, c, b2);
    for (const sha of [b, c]) {
      const row = await commitRow(org, id, sha);
      expect([row?.landed, row?.landed_at], sha).toEqual([false, null]);
    }
    expect((await commitRow(org, id, b2))?.landed).toBe(true);
    expect(await commitRow(org, id, a)).toEqual(before.a);
    expect(before.b?.landed).toBe(true);
    await runFacts(org);
    expect(await facts(org, b)).toEqual([]);
    expect(await facts(org, c)).toEqual([]);
    expect(await split(org, a)).toEqual([["human", "", 1]]);
  });

  it("force_push_unlands_when_the_old_objects_are_gone (ATT-023)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) });
    repo.push();
    await scan(org, id, ZERO_SHA, a);
    // a landed row the mirror never had (its objects are gone), and a tip the mirror does not know
    const ghost = "f".repeat(40);
    await env.owner
      .insertInto("repo_commits")
      .values({
        org_id: org,
        repo_id: id,
        commit_sha: ghost,
        landed: true,
        landed_at: NOW,
        tracking: "untracked",
      })
      .execute();
    await setTip(id, ghost);
    const b = repo.commit({ "b.ts": lines(1) });
    repo.push();
    await scan(org, id, ghost, b);
    expect((await commitRow(org, id, ghost))?.landed).toBe(false);
    expect((await commitRow(org, id, a))?.landed).toBe(true);
    expect((await commitRow(org, id, b))?.landed).toBe(true);
    expect((await queuedOf(org, "attribution_fact")).map((j) => j.dedupe_key)).toContain(
      `attr:${id}:${ghost}`,
    );
  });

  it("ignored_files_excluded (ATT-015, ATT-019)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const src = `${lines(18)}\n// comment\n`;
    const c = repo.commit({ "Cargo.lock": lines(500), "src/x.rs": src });
    repo.push();
    await putNote(org, c, { ranges: [], sessions: [] });
    await scan(org, id, ZERO_SHA, c);
    await runFacts(org);
    const [f] = await facts(org, c);
    expect([f?.lines, f?.sloc]).toEqual([20, 18]);
  });

  it("landed_metadata (ATT-002, ATT-003 AC2)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const base = repo.commit({ "base.ts": lines(1) }, { date: "2026-10-01T08:00:00Z" });
    await setTip(id, base);
    const c = repo.commit(
      { "a.ts": lines(1) },
      {
        date: "2026-10-30T08:00:00Z",
        message:
          "subject line\n\nbody\n\nCo-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>",
      },
    );
    repo.push();
    const push_id = newId();
    const pushed_at = new Date("2026-11-02T10:00:00.000Z");
    await env.owner
      .insertInto("pushes")
      .values({
        id: push_id,
        org_id: org,
        repo_id: id,
        delivery_id: `t24-${push_id}`,
        ref: "refs/heads/main",
        before_sha: ZERO_SHA,
        after_sha: c,
        pushed_at,
      })
      .execute();
    await scan(org, id, ZERO_SHA, c, push_id);
    const row = await commitRow(org, id, c);
    expect(row?.landed_at?.toISOString()).toBe(pushed_at.toISOString());
    expect(row?.authored_at?.toISOString()).toBe("2026-10-30T08:00:00.000Z");
    expect(row?.subject).toBe("subject line");
    expect(row?.parent_count).toBe(1);
    expect(row?.trailers).toEqual([
      ["Co-authored-by", "Copilot <198982749+Copilot@users.noreply.github.com>"],
    ]);
    // the Copilot trailer is a GitHub bot account: bot (ATT-007 AC2)
    expect([row?.tracking, row?.bot_identity]).toEqual(["bot", "github-copilot-agent"]);
    await runFacts(org);
    expect((await facts(org, c))[0]?.pr_id).toBeNull();
  });

  it("initial_scan_landed_at_first_parent (ATT-002)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c1 = repo.commit({ "c1.ts": lines(1) }, { date: "2026-03-01T12:00:00Z" });
    repo.checkout("feature", true);
    const f1 = repo.commit({ "f1.ts": lines(1) }, { date: "2026-03-02T12:00:00Z" });
    repo.checkout("main");
    const m = repo.merge("feature", { date: "2026-03-05T12:00:00Z" });
    const c2 = repo.commit({ "c2.ts": lines(1) }, { date: "2026-03-06T12:00:00Z" });
    repo.push();
    await scan(org, id, ZERO_SHA, c2);
    const at = async (sha: string) => (await commitRow(org, id, sha))?.landed_at?.toISOString();
    expect(await at(c1)).toBe("2026-03-01T12:00:00.000Z");
    expect(await at(f1)).toBe("2026-03-05T12:00:00.000Z");
    expect(await at(m)).toBe("2026-03-05T12:00:00.000Z");
    expect(await at(c2)).toBe("2026-03-06T12:00:00.000Z");
  });

  it("initial_scan_stops_at_the_backfill_boundary (ATT-002, GH-025)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const old = repo.commit({ "old.ts": lines(1) }, { date: "2024-01-01T12:00:00Z" });
    const recent = repo.commit({ "new.ts": lines(1) }, { date: "2026-11-01T12:00:00Z" });
    repo.push();
    await scan(org, id, ZERO_SHA, recent);
    expect(await commitRow(org, id, old)).toBeUndefined();
    expect((await commitRow(org, id, recent))?.landed).toBe(true);
  });

  it("merge_lands_all_at_merge_time (MET-007)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const base = repo.commit({ "r.md": "x\n" });
    repo.push();
    await setTip(id, base);
    repo.checkout("pr", true);
    const prs = [
      repo.commit({ "1.ts": "a\n" }),
      repo.commit({ "2.ts": "b\n" }),
      repo.commit({ "3.ts": "c\n" }),
    ];
    repo.checkout("main");
    const m = repo.merge("pr");
    repo.push();
    const push_id = newId();
    const T = new Date("2026-11-03T09:00:00.000Z");
    await env.owner
      .insertInto("pushes")
      .values({
        id: push_id,
        org_id: org,
        repo_id: id,
        delivery_id: `t24-${push_id}`,
        ref: "refs/heads/main",
        before_sha: base,
        after_sha: m,
        pushed_at: T,
      })
      .execute();
    await scan(org, id, base, m, push_id);
    for (const sha of [...prs, m]) {
      const row = await commitRow(org, id, sha);
      expect([row?.landed, row?.landed_at?.toISOString()], sha).toEqual([true, T.toISOString()]);
    }
  });

  it("branch_commit_reused_on_landing (ATT-024)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "a.ts": lines(1) });
    repo.push();
    const first_pushed_at = new Date("2026-11-10T08:00:00.000Z");
    const pending_since = new Date("2026-11-10T08:00:00.000Z");
    await env.owner
      .insertInto("repo_commits")
      .values({
        org_id: org,
        repo_id: id,
        commit_sha: c,
        landed: false,
        first_pushed_at,
        tracking: "pending",
        pending_since,
      })
      .execute();
    await scan(org, id, ZERO_SHA, c);
    const rows = await env.owner.selectFrom("repo_commits").selectAll().where("org_id", "=", org).execute();
    expect(rows).toHaveLength(1);
    expect([
      rows[0]?.tracking,
      rows[0]?.landed,
      rows[0]?.first_pushed_at?.toISOString(),
      rows[0]?.pending_since?.toISOString(),
    ]).toEqual(["pending", true, first_pushed_at.toISOString(), pending_since.toISOString()]);
  });

  it("idempotent_rescan (ATT-001 AC2)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(3) });
    const b = repo.commit({ "b.ts": lines(2) });
    repo.push();
    await putNote(org, a, aiNote("a.ts", 1, 2));
    const snapshot = async () =>
      env.owner
        .selectFrom("repo_commits")
        .selectAll()
        .where("org_id", "=", org)
        .orderBy("commit_sha")
        .execute();
    await scan(org, id, ZERO_SHA, b);
    await runFacts(org);
    const rows = await snapshot();
    const f = await facts(org);
    expect(rows.map((r) => r.landed)).toEqual([true, true]);
    expect(f.map((r) => [r.commit_sha, r.origin_kind, r.lines])).toEqual([
      [a, "ai", 2],
      [a, "human", 1],
    ]);
    const jobsBefore = await env.owner.selectFrom("jobs").select("id").where("org_id", "=", org).execute();
    await scan(org, id, ZERO_SHA, b);
    expect(await snapshot()).toEqual(rows);
    expect(await facts(org)).toEqual(f);
    expect(await env.owner.selectFrom("jobs").select("id").where("org_id", "=", org).execute()).toEqual(
      jobsBefore,
    );
    // the same payload with the tip cleared (a full rescan): the upserts change nothing, not even updated_at
    await env.owner.updateTable("repos").set({ landed_tip_sha: null }).where("id", "=", id).execute();
    await scan(org, id, ZERO_SHA, b);
    expect(await snapshot()).toEqual(rows);
    await runFacts(org);
    expect(await facts(org)).toEqual(f);
  });

  it("missing_commit_retries_and_other_orgs_repo_is_ignored (ORG-007)", async () => {
    const org = await newOrg("acme");
    const other = await newOrg("globex");
    const { id, repo } = await newRepo(org, "alpha");
    repo.commit({ "a.ts": "a\n" });
    repo.push();
    const outcome = await scan(org, id, ZERO_SHA, "e".repeat(40));
    expect(outcome.kind).toBe("retry");
    expect(
      await run(landedScan, other, {
        repo_id: id,
        before_sha: ZERO_SHA,
        after_sha: repo.head(),
        push_id: null,
      }),
    ).toEqual({
      kind: "done",
    });
    expect(
      await env.owner.selectFrom("repo_commits").select("commit_sha").where("repo_id", "=", id).execute(),
    ).toEqual([]);
    expect(await run(landedScan, org, { repo_id: "nope" })).toMatchObject({ kind: "fail" });
  });
});

// ---- attribution_fact and note_arrived ------------------------------------------------------------------------------

describe("review notes T24-R1, R2, R4, R6, R8", () => {
  it("stale_scan_never_unlands_newer_commits (review note T24-R1, ATT-023)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) });
    repo.push();
    await scan(org, id, ZERO_SHA, a);
    const b = repo.commit({ "b.ts": lines(1) });
    const c = repo.commit({ "c.ts": lines(1) });
    repo.push();
    await scan(org, id, a, c);
    // a delayed job of an earlier push arrives after the newer one
    expect(await scan(org, id, a, b)).toEqual({ kind: "done" });
    for (const sha of [a, b, c]) {
      expect((await commitRow(org, id, sha))?.landed, sha).toBe(true);
    }
    expect(await tipOf(id)).toBe(c);
  });

  it("parallel_scans_end_at_the_newest_head (review note T24-R1)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) });
    repo.push();
    await scan(org, id, ZERO_SHA, a);
    const b = repo.commit({ "b.ts": lines(1) });
    const c = repo.commit({ "c.ts": lines(1) });
    repo.push();
    const outcomes = await Promise.all([scan(org, id, a, b), scan(org, id, b, c)]);
    for (const o of outcomes) {
      expect(["done", "retry"]).toContain(o.kind);
    }
    // a retried job runs again with a fresh view, as the worker would
    if (outcomes.some((o) => o.kind === "retry")) {
      expect(await scan(org, id, a, b)).toEqual({ kind: "done" });
      expect(await scan(org, id, b, c)).toEqual({ kind: "done" });
    }
    for (const sha of [a, b, c]) {
      expect((await commitRow(org, id, sha))?.landed, sha).toBe(true);
    }
    expect(await tipOf(id)).toBe(c);
  });

  it("live_scan_before_initial_scan_keeps_history (review note T24-R2, ATT-001, ATT-002)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c1 = repo.commit({ "1.ts": lines(1) });
    const c2 = repo.commit({ "2.ts": lines(1) });
    const c3 = repo.commit({ "3.ts": lines(1) });
    repo.push();
    await scan(org, id, c2, c3); // the push webhook's scan wins the race with the first repo_sync
    expect(await tipOf(id)).toBeNull();
    await scan(org, id, ZERO_SHA, c3); // repo_sync's initial scan
    for (const sha of [c1, c2, c3]) {
      expect((await commitRow(org, id, sha))?.landed, sha).toBe(true);
    }
    expect(await tipOf(id)).toBe(c3);
    // the live scan's landing time stays (now); history gets the first-parent commit times
    expect((await commitRow(org, id, c3))?.landed_at?.toISOString()).toBe(NOW.toISOString());
    expect((await commitRow(org, id, c1))?.landed_at?.toISOString()).toBe("2026-11-01T09:00:00.000Z");
  });

  it("failed_parse_note_keeps_the_commit_pending (review note T24-R4, D10)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "a.ts": lines(7) });
    repo.push();
    await putNote(org, c, { ranges: [], sessions: [], parse_status: "failed" });
    await scan(org, id, ZERO_SHA, c);
    expect((await commitRow(org, id, c))?.tracking).toBe("pending");
    await run(noteArrived, org, { commit_sha: c });
    expect((await commitRow(org, id, c))?.tracking).toBe("pending");
    clock.set(new Date(NOW.getTime() + 25 * HOUR_MS));
    await run(sweep, org, {});
    expect((await commitRow(org, id, c))?.tracking).toBe("untracked");
    await runFacts(org);
    expect(await split(org, c)).toEqual([["untracked", "", 7]]);
  });

  it("tracked_branch_row_is_never_downgraded_on_landing (review note T24-R8)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "a.ts": lines(2) });
    repo.push();
    // T25 recorded it as tracked while its note existed; the note is gone when it lands
    await env.owner
      .insertInto("repo_commits")
      .values({
        org_id: org,
        repo_id: id,
        commit_sha: c,
        landed: false,
        tracking: "tracked",
        tracking_source: "client",
      })
      .execute();
    await scan(org, id, ZERO_SHA, c);
    const row = await commitRow(org, id, c);
    expect([row?.landed, row?.tracking, row?.tracking_source, row?.pending_since]).toEqual([
      true,
      "tracked",
      "client",
      null,
    ]);
  });

  it("note_never_makes_an_automation_commit_tracked_at_landing (review note T24-R8, ATT-004)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit(
      { "deps.txt": lines(3) },
      { author: "49699333+dependabot[bot]@users.noreply.github.com" },
    );
    repo.push();
    await putNote(org, c, aiNote("deps.txt", 1, 3));
    await scan(org, id, ZERO_SHA, c);
    expect((await commitRow(org, id, c))?.tracking).toBe("automation");
    expect(await queuedOf(org, "attribution_fact")).toEqual([]);
  });

  it("first_scan_cost_is_bounded (ATT-031, NFR-004; review note T24-R6): 300 commits with a merge", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    // 150 commits on main, 149 on a side branch, then the merge: one `git fast-import` (a commit per git call is slow)
    const stamp = (n: number) => `Dev <dev@acme.test> ${String(1_793_000_000 + n * 60)} +0000`;
    const data = (text: string) => `data ${String(Buffer.byteLength(text))}\n${text}\n`;
    const commit = (branch: string, n: number, file: string, from?: number, merge?: number) =>
      `commit refs/heads/${branch}\nmark :${String(n)}\nauthor ${stamp(n)}\ncommitter ${stamp(n)}\n` +
      data(`c${String(n)} ${repo.bare}`) +
      (from === undefined ? "" : `from :${String(from)}\n`) +
      (merge === undefined ? "" : `merge :${String(merge)}\n`) +
      (file === "" ? "" : `M 644 inline ${file}\n${data(lines(2))}`);
    let stream = "";
    for (let n = 1; n <= 150; n++) stream += commit("main", n, `m${String(n)}.ts`);
    for (let n = 151; n <= 299; n++)
      stream += commit("side", n, `s${String(n)}.ts`, n === 151 ? 150 : undefined);
    stream += commit("main", 300, "", 150, 299);
    execFileSync("git", ["fast-import", "--quiet"], { cwd: repo.work, env: BASE_ENV, input: stream });
    repo.git(["reset", "--quiet", "--hard", "main"]);
    const head = repo.push();
    const start = performance.now();
    expect(await scan(org, id, ZERO_SHA, head)).toEqual({ kind: "done" });
    const elapsed = performance.now() - start;
    const landed = await env.owner
      .selectFrom("repo_commits")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("repo_id", "=", id)
      .where("landed", "=", true)
      .executeTakeFirstOrThrow();
    expect(Number(landed.n)).toBe(300);
    // one `git show` per 500 commits and one note lookup per batch: well under a second per hundred commits here
    expect(elapsed).toBeLessThan(15_000);
    // a rescan of the same head is a no-op that touches no row
    const again = performance.now();
    await env.owner.updateTable("repos").set({ landed_tip_sha: null }).where("id", "=", id).execute();
    expect(await scan(org, id, ZERO_SHA, head)).toEqual({ kind: "done" });
    const rescan = performance.now() - again;
    expect(rescan).toBeLessThan(elapsed);
    stores.log.warn(
      { first_scan_ms: Math.round(elapsed), rescan_ms: Math.round(rescan) },
      "T24 first-scan timing",
    );
  }, 120_000);

  it.skip("needs T32: ATT-031, NFR-004 p50 and p95 of landed_scan and attribution_fact on the largest repo", () => {
    // The benchmark harness and the repo mirror are T32's (tests/bench/); this bounded variant runs above.
  });
});

describe("re-review F1, F4", () => {
  const botAuthor = "1+copilot-swe-agent[bot]@users.noreply.github.com";

  it("rewind_force_push_unlands (re-review F1, ATT-023) and a delayed older job afterwards stays stale", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) }, { author: botAuthor });
    const b = repo.commit({ "b.ts": lines(1) }, { author: botAuthor });
    const c = repo.commit({ "c.ts": lines(1) }, { author: botAuthor });
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    await runFacts(org);
    expect(await split(org, c)).toEqual([["ai", "", 1]]);
    // `git push -f origin A:main`: GitHub sends before = C, after = A
    repo.git(["reset", "--quiet", "--hard", a]);
    repo.push();
    expect(await scan(org, id, c, a)).toEqual({ kind: "done" });
    expect((await commitRow(org, id, a))?.landed).toBe(true);
    for (const sha of [b, c]) {
      expect((await commitRow(org, id, sha))?.landed, sha).toBe(false);
    }
    await runFacts(org);
    expect(await facts(org, b)).toEqual([]);
    expect(await facts(org, c)).toEqual([]);
    expect(await tipOf(id)).toBe(a);
    // the job of an earlier push (A to B) delivered late: B is no longer on main, so it is not landed again
    expect(await scan(org, id, a, b)).toEqual({ kind: "done" });
    expect((await commitRow(org, id, b))?.landed).toBe(false);
    expect(await tipOf(id)).toBe(a);
  });

  it("catch_up_scan_from_the_watermark_after_a_rewind (re-review F1, GH-043)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) });
    const b = repo.commit({ "b.ts": lines(1) });
    repo.push();
    await scan(org, id, ZERO_SHA, b);
    repo.git(["reset", "--quiet", "--hard", a]);
    repo.push();
    // no webhook: repo_sync's catch-up enqueues scan(before = landed_tip_sha, after = head)
    expect(await scan(org, id, b, a)).toEqual({ kind: "done" });
    expect((await commitRow(org, id, b))?.landed).toBe(false);
    expect(await tipOf(id)).toBe(a);
  });

  it("advance_tip_keeps_a_newer_descendant (re-review F4, mutation M6)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const a = repo.commit({ "a.ts": lines(1) });
    const b = repo.commit({ "b.ts": lines(1) });
    const c = repo.commit({ "c.ts": lines(1) });
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    const mirror = Mirror.open(mirrors_root, id);
    if (mirror === null) throw AppError.internal("no mirror");
    // the job read the watermark as A, then another scan moved it to C before the compare and set to B
    expect(await advanceTip(ctxFor(org, "landed_scan"), org, id, mirror, a, b)).toBe("kept");
    expect(await tipOf(id)).toBe(c);
    // a watermark that is an older ancestor of the head is moved forward
    await setTip(id, a);
    expect(await advanceTip(ctxFor(org, "landed_scan"), org, id, mirror, ZERO_SHA, b)).toBe("moved");
    expect(await tipOf(id)).toBe(b);
  });
});

describe("attribution_fact and note_arrived", () => {
  it("server_note_facts_need_no_metrics (REC-019)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "beta");
    const s = repo.commit({ "squash.ts": lines(40) });
    repo.push();
    await scan(org, id, ZERO_SHA, s);
    await env.owner
      .updateTable("repo_commits")
      .set({ created_by_platform: true })
      .where("commit_sha", "=", s)
      .execute();
    await putNote(org, s, aiNote("squash.ts", 1, 35), "server_reconcile");
    await run(noteArrived, org, { commit_sha: s });
    const row = await commitRow(org, id, s);
    expect([row?.tracking, row?.tracking_source]).toEqual(["tracked", "server"]);
    await runFacts(org);
    expect(await split(org, s)).toEqual([
      ["ai", "s_1", 35],
      ["human", "", 5],
    ]);
  });

  it("pr_id_comes_from_the_merged_pr (ATT-003)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "a.ts": lines(1) });
    repo.push();
    await putNote(org, c, { ranges: [], sessions: [] });
    const pr = newId();
    await env.owner
      .insertInto("pull_requests")
      .values({
        id: pr,
        org_id: org,
        repo_id: id,
        number: 7,
        external_id: pr,
        base_ref: "main",
        head_ref: "f",
        state: "merged",
        opened_at: NOW,
        merged_at: NOW,
      })
      .execute();
    await env.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: c, position: 0 })
      .execute();
    await scan(org, id, ZERO_SHA, c);
    await runFacts(org);
    expect((await facts(org, c))[0]?.pr_id).toBe(pr);
  });

  it("late_note_requeues_reconcile (REC-021)", async () => {
    const org = await newOrg("acme");
    const { id } = await newRepo(org, "beta");
    const pr = async (merge_method: "squash" | "merge", days_ago: number, commit: string) => {
      const pr_id = newId();
      await env.owner
        .insertInto("pull_requests")
        .values({
          id: pr_id,
          org_id: org,
          repo_id: id,
          number: Math.floor(Math.random() * 1e6),
          external_id: pr_id,
          base_ref: "main",
          head_ref: "f",
          state: "merged",
          merge_method,
          opened_at: NOW,
          merged_at: new Date(NOW.getTime() - days_ago * 24 * HOUR_MS),
        })
        .execute();
      await env.owner
        .insertInto("pr_commits")
        .values({ org_id: org, pr_id, commit_sha: commit, position: 0 })
        .execute();
      return pr_id;
    };
    const s = "1".repeat(40);
    const recent = await pr("squash", 10, s);
    await pr("squash", 31, s);
    await pr("merge", 1, s);
    await putNote(org, s, aiNote("x", 1, 1));
    await run(noteArrived, org, { commit_sha: s });
    expect((await queuedOf(org, "reconcile_merge")).map((j) => j.dedupe_key)).toEqual([`rmerge:${recent}`]);
    await env.owner
      .deleteFrom("jobs")
      .where("org_id", "=", org)
      .where("kind", "=", "reconcile_merge")
      .execute();
    await putNote(org, s, aiNote("x", 1, 2));
    await run(noteArrived, org, { commit_sha: s });
    expect(await queuedOf(org, "reconcile_merge")).toEqual([]);
  });

  it("note_arrived_wakes_parked_jobs (ATT-013 AC3)", async () => {
    const org = await newOrg("acme");
    const s = "2".repeat(40);
    const job = newId();
    await env.owner
      .insertInto("jobs")
      .values({
        id: job,
        org_id: org,
        kind: "reconcile_merge",
        payload: JSON.stringify({ pr_id: newId() }),
        status: "parked",
        waiting_on: `note:${s}`,
        deadline: new Date(NOW.getTime() + HOUR_MS),
        run_after: NOW,
      })
      .execute();
    await putNote(org, s, aiNote("x", 1, 1));
    await run(noteArrived, org, { commit_sha: s });
    expect(
      (await env.owner.selectFrom("jobs").select("status").where("id", "=", job).executeTakeFirst())?.status,
    ).toBe("queued");
  });

  it("attribution_fact_idempotent and note_arrived_idempotent (09 section 9 item 4)", async () => {
    const org = await newOrg("acme");
    const { id, repo } = await newRepo(org, "alpha");
    const c = repo.commit({ "a.ts": lines(5) });
    repo.push();
    await scan(org, id, ZERO_SHA, c);
    await putNote(org, c, aiNote("a.ts", 2, 3));
    await run(noteArrived, org, { commit_sha: c });
    const rows = await env.owner.selectFrom("repo_commits").selectAll().where("org_id", "=", org).execute();
    const jobs = await env.owner
      .selectFrom("jobs")
      .select(["id", "status"])
      .where("org_id", "=", org)
      .execute();
    await run(noteArrived, org, { commit_sha: c });
    expect(
      await env.owner.selectFrom("repo_commits").selectAll().where("org_id", "=", org).execute(),
    ).toEqual(rows);
    expect(
      await env.owner.selectFrom("jobs").select(["id", "status"]).where("org_id", "=", org).execute(),
    ).toEqual(jobs);
    await run(attributionFact, org, { repo_id: id, commit_sha: c });
    const once = await facts(org, c);
    await run(attributionFact, org, { repo_id: id, commit_sha: c });
    expect(await facts(org, c)).toEqual(once);
    expect(once.map((f) => [f.origin_kind, f.lines, f.sloc])).toEqual([
      ["ai", 2, 2],
      ["human", 3, 3],
    ]);
    expect(await run(attributionFact, org, { repo_id: id })).toMatchObject({ kind: "fail" });
  });

  it("fact_class_values (ATT-019)", async () => {
    const rs = await stores.ch.query({
      query: "SELECT DISTINCT commit_class FROM fact_landed_attribution FINAL",
      format: "JSONEachRow",
    });
    const classes = (await rs.json<{ commit_class: string }>()).map((r) => r.commit_class);
    expect(classes.length).toBeGreaterThan(0);
    for (const c of classes) {
      expect(["tracked", "bot", "untracked"]).toContain(c);
    }
  });
});
