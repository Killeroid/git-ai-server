// T36 integration tests: the job `pr_attribution_render {pr_id, head_sha}` against Postgres and the Azurite `cache`
// container of the test stack. Remotes are bare repos built with the git CLI (argument arrays) and fetched through the
// real `ensureFresh` (the GitHub token call is answered by a stub `fetch`). Notes are inserted as rows, as in T24's tests.
// Implements DSH-018, FUN-012, FUN-014, ATT-016, PRV-013.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppError, newId, type JsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { GithubClient } from "../src/github/index.js";
import { handler, noteFingerprint } from "../src/jobs/pr_attribution_render.js";
import type { JobCtx, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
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
  clock.set(NOW);
  root = mkdtempSync(join(tmpdir(), "t36-render-"));
  remotes_root = join(root, "remotes");
  mirrors_root = join(root, "mirrors");
  mkdirSync(remotes_root);
  const tokenReply: typeof fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ token: "ghs_T36TOKEN", expires_at: "2099-01-01T00:00:00Z" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
  github = new GithubClient({
    app_id: "36",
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

  constructor(full_name: string) {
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
        // the bare path makes the sha unique per test repo: a note of any org is readable once the commit is in an org's repo_commits
        GIT_COMMITTER_NAME: `Dev ${this.bare}`,
        GIT_COMMITTER_EMAIL: "dev@acme.test",
        GIT_AUTHOR_DATE: "2026-11-01T09:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-01T09:00:00Z",
      },
      encoding: "utf8",
    }).trim();
  }

  commit(files: Record<string, string>, message: string): string {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.work, path)), { recursive: true });
      writeFileSync(join(this.work, path), content);
    }
    this.git(["add", "-A"]);
    this.git(["commit", "--quiet", "--allow-empty", "-m", message]);
    return this.git(["rev-parse", "HEAD"]);
  }

  push(ref: string): void {
    this.git(["push", "--quiet", "--force", this.bare, `${ref}:refs/heads/${ref}`]);
  }
}

function lines(n: number, prefix: string): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1)}\n`).join("");
}

// ---- rows ----------------------------------------------------------------------------------------------------------

let counter = 36_000;

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

async function newRepo(org: Uuid): Promise<{ id: Uuid; repo: TestRepo }> {
  counter += 1;
  const full_name = `acme/t36-${String(counter)}`;
  const installation = newId();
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
  return { id, repo: new TestRepo(full_name) };
}

interface Range {
  file_path: string;
  session_key: string;
  start_line: number;
  end_line: number;
}

/** A client note stored under `org` for `sha`, with one session, as T14's ingest writes it. */
async function putNote(org: Uuid, sha: string, ranges: Range[], session_key = "s_1"): Promise<void> {
  const hash = "1".padStart(64, "0");
  await env.owner
    .insertInto("notes")
    .values({
      org_id: org,
      commit_sha: sha,
      current_version: 1,
      content: JSON.stringify(ranges),
      content_sha256: hash,
      parse_status: "ok",
    })
    .execute();
  await env.owner
    .insertInto("note_versions")
    .values({
      org_id: org,
      commit_sha: sha,
      version: 1,
      content: JSON.stringify(ranges),
      content_sha256: hash,
      principal_type: "user",
      source: "client",
    })
    .execute();
  await env.owner
    .insertInto("note_sessions")
    .values({ org_id: org, commit_sha: sha, session_key, agent: "claude", model: "claude-sonnet-4-5" })
    .execute();
  for (const r of ranges) {
    await env.owner
      .insertInto("note_ranges")
      .values({ org_id: org, commit_sha: sha, ...r })
      .execute();
  }
}

async function commitRow(
  org: Uuid,
  repo: Uuid,
  sha: string,
  tracking: "tracked" | "bot" | "untracked" | "merge" | "pending",
  opts: { landed?: boolean; parents?: number; bot?: string } = {},
): Promise<void> {
  await env.owner
    .insertInto("repo_commits")
    .values({
      org_id: org,
      repo_id: repo,
      commit_sha: sha,
      tracking,
      bot_identity: opts.bot ?? null,
      landed: opts.landed ?? false,
      parent_count: opts.parents ?? 1,
    })
    .execute();
}

interface Pr {
  id: Uuid;
  head: string;
  merge_sha: string | null;
}

async function prRow(
  org: Uuid,
  repo_id: Uuid,
  p: { head: string; base: string; state: "open" | "merged" | "closed"; merge_sha?: string; method?: string },
): Promise<Pr> {
  counter += 1;
  const id = newId();
  await env.owner
    .insertInto("pull_requests")
    .values({
      id,
      org_id: org,
      repo_id,
      number: counter,
      external_id: `pr-${id}`,
      title: "Add the generated module",
      base_ref: "main",
      head_ref: "feature",
      head_sha: p.head,
      base_sha: p.base,
      state: p.state,
      merge_commit_sha: p.merge_sha ?? null,
      merge_method: p.method ?? null,
      opened_at: new Date(NOW.getTime() - 2 * 3_600_000),
      merged_at: p.state === "merged" ? NOW : null,
    })
    .execute();
  return { id, head: p.head, merge_sha: p.merge_sha ?? null };
}

// ---- running the job -----------------------------------------------------------------------------------------------

function ctxFor(org: Uuid, attempt = 0): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind: "pr_attribution_render" },
    attempt,
    deadline_passed: false,
    github,
    mirrors_root,
    log: stores.log,
    signal: new AbortController().signal,
  };
}

function render(org: Uuid, pr: Uuid, head_sha: string, attempt = 0): Promise<JobOutcome> {
  const payload: JsonValue = { pr_id: pr, head_sha };
  return handler.run(ctxFor(org, attempt), payload);
}

const blobSchema = z.object({
  pr_id: z.string(),
  repo_id: z.string(),
  number: z.number(),
  title: z.string(),
  merge_method: z.string().nullable(),
  state: z.string(),
  ai_share_landed: z.number().nullable(),
  truncated: z.boolean().optional(),
  fingerprint: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      lines: z.array(
        z.object({
          line: z.number(),
          kind: z.enum(["ai", "human", "untracked"]),
          session_key: z.string().nullable(),
          agent: z.string().nullable(),
          model: z.string().nullable(),
        }),
      ),
    }),
  ),
});

const keyOf = (org: Uuid, pr: Uuid, sha: string): string => `pr-attribution/${org}/${pr}/${sha}.json`;

async function blobBytes(org: Uuid, pr: Uuid, sha: string): Promise<Uint8Array> {
  return stores.blobContainer("cache").get(keyOf(org, pr, sha));
}

async function blobOf(org: Uuid, pr: Uuid, sha: string): Promise<z.infer<typeof blobSchema>> {
  return blobSchema.parse(JSON.parse(Buffer.from(await blobBytes(org, pr, sha)).toString("utf8")));
}

function kinds(blob: z.infer<typeof blobSchema>, kind: string): number {
  return blob.files.flatMap((f) => f.lines).filter((l) => l.kind === kind).length;
}

async function blobCount(org: Uuid, pr: Uuid): Promise<number> {
  let n = 0;
  for await (const blob of stores.blobContainer("cache").list(`pr-attribution/${org}/${pr}/`)) {
    n += blob.key === "" ? 0 : 1;
  }
  return n;
}

/** main with a base commit; feature with c1 (35 agent lines of src/a.py) and c2 (15 hand-written lines of src/b.py). */
async function scenario(): Promise<{
  org: Uuid;
  repo_id: Uuid;
  repo: TestRepo;
  base: string;
  c1: string;
  c2: string;
}> {
  const org = await newOrg("t36");
  const { id: repo_id, repo } = await newRepo(org);
  const base = repo.commit({ "README.md": "base\n" }, "base");
  repo.push("main");
  repo.git(["checkout", "--quiet", "-b", "feature"]);
  const c1 = repo.commit({ "src/a.py": lines(35, "ai") }, "c1");
  const c2 = repo.commit({ "src/b.py": lines(15, "human") }, "c2");
  repo.push("feature");
  return { org, repo_id, repo, base, c1, c2 };
}

describe("pr_attribution_render", () => {
  it("renders_a_squash_merged_pr_from_the_landed_commit_note_and_is_idempotent", async () => {
    // DSH-018, FUN-012, FUN-014: 35 agent lines and 15 human ones; running the job twice leaves one identical blob
    const { org, repo_id, repo, base, c2 } = await scenario();
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["merge", "--quiet", "--squash", "feature"]);
    repo.git(["commit", "--quiet", "-m", "squash"]);
    const squash = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    await commitRow(org, repo_id, squash, "tracked", { landed: true });
    await putNote(org, squash, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 35 }]);
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: squash,
      method: "squash",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values({ org_id: org, pr_id: pr.id, commit_sha: squash })
      .execute();

    expect(await render(org, pr.id, squash)).toEqual({ kind: "done" });
    const first = Buffer.from(await blobBytes(org, pr.id, squash));
    const blob = await blobOf(org, pr.id, squash);
    expect(kinds(blob, "ai")).toBe(35);
    expect(kinds(blob, "human")).toBe(15);
    expect(blob.ai_share_landed).toBeCloseTo(0.7, 10);
    expect(blob.state).toBe("merged");
    expect(blob.merge_method).toBe("squash");
    expect(blob.files.map((f) => f.path)).toEqual(["src/a.py", "src/b.py"]);
    const ai = blob.files[0]?.lines[0];
    expect(ai).toEqual({
      line: 1,
      kind: "ai",
      session_key: "s_1",
      agent: "claude",
      model: "claude-sonnet-4-5",
    });
    expect(blob.files[1]?.lines[0]).toEqual({
      line: 1,
      kind: "human",
      session_key: null,
      agent: null,
      model: null,
    });
    expect(blob.files[0]?.lines.map((l) => l.line)).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));

    expect(await render(org, pr.id, squash)).toEqual({ kind: "done" });
    expect(Buffer.from(await blobBytes(org, pr.id, squash)).equals(first)).toBe(true);
    expect(await blobCount(org, pr.id)).toBe(1);
  });

  it("renders_a_merge_commit_pr_from_its_own_commits", async () => {
    // DSH-018: the PR's own commits (D36), each with its own note; the merge commit adds no lines of its own
    const { org, repo_id, repo, base, c1, c2 } = await scenario();
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["merge", "--quiet", "--no-ff", "-m", "merge", "feature"]);
    const merge = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    await commitRow(org, repo_id, c1, "tracked", { landed: true });
    await commitRow(org, repo_id, c2, "tracked", { landed: true });
    await commitRow(org, repo_id, merge, "merge", { landed: true, parents: 2 });
    await putNote(org, c1, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 30 }]);
    await putNote(org, c2, [], "s_2");
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: merge,
      method: "merge",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values([
        { org_id: org, pr_id: pr.id, commit_sha: c1 },
        { org_id: org, pr_id: pr.id, commit_sha: c2 },
      ])
      .execute();

    expect(await render(org, pr.id, merge)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, merge);
    // c1: 30 AI of 35, 5 human; c2: a note with no AI range, so its 15 lines are human
    expect(kinds(blob, "ai")).toBe(30);
    expect(kinds(blob, "human")).toBe(20);
    expect(blob.ai_share_landed).toBeCloseTo(30 / 50, 10);
  });

  it("hides_lines_the_pr_added_and_removed_again", async () => {
    // DSH-018: the net diff, not the sum of the commits: c2 deletes 10 of c1's 35 agent lines
    const org = await newOrg("t36");
    const { id: repo_id, repo } = await newRepo(org);
    const base = repo.commit({ "README.md": "base\n" }, "base");
    repo.push("main");
    repo.git(["checkout", "--quiet", "-b", "feature"]);
    const c1 = repo.commit({ "src/a.py": lines(35, "ai") }, "c1");
    const c2 = repo.commit({ "src/a.py": lines(25, "ai") }, "c2");
    repo.push("feature");
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["merge", "--quiet", "--no-ff", "-m", "merge", "feature"]);
    const merge = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    await commitRow(org, repo_id, c1, "tracked", { landed: true });
    await commitRow(org, repo_id, c2, "tracked", { landed: true });
    await putNote(org, c1, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 35 }]);
    await putNote(org, c2, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 25 }]);
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: merge,
      method: "merge",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values([
        { org_id: org, pr_id: pr.id, commit_sha: c1 },
        { org_id: org, pr_id: pr.id, commit_sha: c2 },
      ])
      .execute();

    expect(await render(org, pr.id, merge)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, merge);
    expect(kinds(blob, "ai")).toBe(25);
    expect(blob.files[0]?.lines.map((l) => l.line)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(blob.ai_share_landed).toBe(1);
  });

  it("renders_a_rebase_merged_pr_from_the_rebased_commits", async () => {
    // DSH-018: the base of the net diff is the parent of the oldest landed commit, not the merge commit's parent chain
    const { org, repo_id, repo, base, c1, c2 } = await scenario();
    repo.git(["checkout", "--quiet", "main"]);
    repo.commit({ "other.txt": "unrelated\n" }, "unrelated");
    repo.git(["cherry-pick", c1, c2]);
    const r2 = repo.git(["rev-parse", "HEAD"]);
    const r1 = repo.git(["rev-parse", "HEAD~1"]);
    repo.push("main");
    await commitRow(org, repo_id, r1, "tracked", { landed: true });
    await commitRow(org, repo_id, r2, "tracked", { landed: true });
    await putNote(org, r1, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 35 }]);
    await putNote(org, r2, [], "s_2");
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: r2,
      method: "rebase",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values([
        { org_id: org, pr_id: pr.id, commit_sha: r1 },
        { org_id: org, pr_id: pr.id, commit_sha: r2 },
      ])
      .execute();

    expect(await render(org, pr.id, r2)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, r2);
    expect(blob.files.map((f) => f.path)).toEqual(["src/a.py", "src/b.py"]);
    expect(kinds(blob, "ai")).toBe(35);
    expect(kinds(blob, "human")).toBe(15);
    expect(blob.ai_share_landed).toBeCloseTo(0.7, 10);
    expect(blob.merge_method).toBe("rebase");
  });

  it("renders_an_open_pr_from_the_net_diff_by_blame", async () => {
    // DSH-018: the net diff merge_base..head classified at the head; nothing has landed, so no share
    const { org, repo_id, base, c1, c2 } = await scenario();
    await commitRow(org, repo_id, c1, "tracked");
    await commitRow(org, repo_id, c2, "tracked");
    await putNote(org, c1, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 35 }]);
    await putNote(org, c2, [], "s_2");
    const pr = await prRow(org, repo_id, { head: c2, base, state: "open" });

    expect(await render(org, pr.id, c2)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, c2);
    expect(blob.state).toBe("open");
    expect(blob.ai_share_landed).toBeNull();
    expect(kinds(blob, "ai")).toBe(35);
    expect(kinds(blob, "human")).toBe(15);
  });

  it("marks_every_line_untracked_when_no_commit_has_a_note", async () => {
    // DSH-018, D10: no note is untracked, never human; the share is null
    const { org, repo_id, repo, base, c1, c2 } = await scenario();
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["merge", "--quiet", "--squash", "feature"]);
    repo.git(["commit", "--quiet", "-m", "squash"]);
    const squash = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    await commitRow(org, repo_id, squash, "untracked", { landed: true });
    await commitRow(org, repo_id, c1, "untracked");
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: squash,
      method: "squash",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values({ org_id: org, pr_id: pr.id, commit_sha: squash })
      .execute();

    expect(await render(org, pr.id, squash)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, squash);
    expect(kinds(blob, "untracked")).toBe(50);
    expect(kinds(blob, "ai") + kinds(blob, "human")).toBe(0);
    expect(blob.ai_share_landed).toBeNull();
  });

  it("shows_a_bot_commit_as_ai_without_a_session_key", async () => {
    // Rules and edge cases: bot commits are `kind: ai` with the bot identity as the agent
    const { org, repo_id, repo, base, c2 } = await scenario();
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["merge", "--quiet", "--squash", "feature"]);
    repo.git(["commit", "--quiet", "-m", "squash"]);
    const squash = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    await commitRow(org, repo_id, squash, "bot", { landed: true, bot: "dependabot[bot]" });
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: squash,
      method: "squash",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values({ org_id: org, pr_id: pr.id, commit_sha: squash })
      .execute();

    expect(await render(org, pr.id, squash)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, squash);
    expect(kinds(blob, "ai")).toBe(50);
    expect(blob.ai_share_landed).toBe(1);
    expect(blob.files[0]?.lines[0]).toMatchObject({
      kind: "ai",
      session_key: null,
      agent: "dependabot[bot]",
      model: null,
    });
  });

  it("waits_for_a_landed_commit_whose_note_is_not_tracked_yet", async () => {
    // DSH-018: a reconciled note that T24 has not tracked yet would render every line untracked and stay cached
    const { org, repo_id, repo, base, c2 } = await scenario();
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["merge", "--quiet", "--squash", "feature"]);
    repo.git(["commit", "--quiet", "-m", "squash"]);
    const squash = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    await commitRow(org, repo_id, squash, "pending", { landed: true });
    await putNote(org, squash, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 35 }]);
    const pr = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: squash,
      method: "squash",
    });
    await env.owner
      .insertInto("pr_landed_commits")
      .values({ org_id: org, pr_id: pr.id, commit_sha: squash })
      .execute();

    expect(await render(org, pr.id, squash, 0)).toMatchObject({ kind: "retry" });
    expect(await blobCount(org, pr.id)).toBe(0);
    await env.owner
      .updateTable("repo_commits")
      .set({ tracking: "tracked" })
      .where("org_id", "=", org)
      .where("commit_sha", "=", squash)
      .execute();
    expect(await render(org, pr.id, squash, 1)).toEqual({ kind: "done" });
    expect(kinds(await blobOf(org, pr.id, squash), "ai")).toBe(35);
  });

  it("stores_files_without_lines_when_the_diff_exceeds_20000_lines", async () => {
    // DSH-018: truncated true and `lines: []` per file
    const org = await newOrg("t36");
    const { id: repo_id, repo } = await newRepo(org);
    const base = repo.commit({ "README.md": "base\n" }, "base");
    repo.push("main");
    repo.git(["checkout", "--quiet", "-b", "feature"]);
    const head = repo.commit({ "big/one.txt": lines(12_000, "x"), "big/two.txt": lines(9_000, "y") }, "big");
    repo.push("feature");
    await commitRow(org, repo_id, head, "untracked");
    const pr = await prRow(org, repo_id, { head, base, state: "open" });

    expect(await render(org, pr.id, head)).toEqual({ kind: "done" });
    const blob = await blobOf(org, pr.id, head);
    expect(blob.truncated).toBe(true);
    expect(blob.files.map((f) => f.path)).toEqual(["big/one.txt", "big/two.txt"]);
    expect(blob.files.every((f) => f.lines.length === 0)).toBe(true);
  });

  it("skips_a_head_the_pr_no_longer_has_and_never_guesses_the_base_of_a_rebase", async () => {
    // DSH-018: the blob of an older head is never read; a rebase without landed commits has no base to guess
    const { org, repo_id, repo, base, c1, c2 } = await scenario();
    const open = await prRow(org, repo_id, { head: c2, base, state: "open" });
    expect(await render(org, open.id, c1)).toEqual({ kind: "done" });
    expect(await blobCount(org, open.id)).toBe(0);
    repo.git(["checkout", "--quiet", "main"]);
    repo.git(["cherry-pick", c1, c2]);
    const r2 = repo.git(["rev-parse", "HEAD"]);
    repo.push("main");
    const rebased = await prRow(org, repo_id, {
      head: c2,
      base,
      state: "merged",
      merge_sha: r2,
      method: "rebase",
    });
    expect(await render(org, rebased.id, r2, 5)).toMatchObject({ kind: "fail" });
    expect(await blobCount(org, rebased.id)).toBe(0);
  });

  it("stores_the_note_fingerprint_that_changes_when_a_note_arrives", async () => {
    // DSH-018: the api compares it with the current state to have an early render replaced
    const { org, repo_id, base, c1, c2 } = await scenario();
    await commitRow(org, repo_id, c1, "tracked");
    await commitRow(org, repo_id, c2, "tracked");
    const pr = await prRow(org, repo_id, { head: c2, base, state: "open" });
    await env.owner
      .insertInto("pr_commits")
      .values([
        { org_id: org, pr_id: pr.id, commit_sha: c1, position: 0 },
        { org_id: org, pr_id: pr.id, commit_sha: c2, position: 1 },
      ])
      .execute();
    expect(await render(org, pr.id, c2)).toEqual({ kind: "done" });
    const before = (await blobOf(org, pr.id, c2)).fingerprint;
    expect(await noteFingerprint(stores, org, pr.id)).toBe(before);
    await putNote(org, c1, [{ file_path: "src/a.py", session_key: "s_1", start_line: 1, end_line: 35 }]);
    expect(await noteFingerprint(stores, org, pr.id)).not.toBe(before);
    expect(await render(org, pr.id, c2)).toEqual({ kind: "done" });
    const after = await blobOf(org, pr.id, c2);
    expect(after.fingerprint).not.toBe(before);
    expect(kinds(after, "ai")).toBe(35);
  });

  it("fails_for_an_unknown_pr_and_retries_while_the_head_is_missing", async () => {
    // FUN-012: the job never writes a blob for a PR it cannot find; a head the mirror lacks is retried, then failed
    const { org, repo_id, base } = await scenario();
    expect(await render(org, newId(), "a".repeat(40))).toMatchObject({ kind: "fail" });
    const pr = await prRow(org, repo_id, { head: "b".repeat(40), base, state: "open" });
    expect(await render(org, pr.id, "b".repeat(40), 0)).toMatchObject({ kind: "retry" });
    expect(await render(org, pr.id, "b".repeat(40), 9)).toMatchObject({ kind: "fail" });
    expect(await blobCount(org, pr.id)).toBe(0);
  });
});
