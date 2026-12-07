// T28 integration tests for the `comment_attribution` handler: the database read and update, the retry branches, run-twice
// idempotency and org isolation. Postgres from the test stack; a bare mirror is built with the git CLI; notes are
// inserted as rows (like attribution.int.test.ts). Implements ATT-025, ATT-026.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type JobOutcome, type Uuid } from "@gitai/core";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handler } from "../src/jobs/comment_attribution.js";
import type { JobCtx } from "../src/jobs/types.js";
import { createGithubClient } from "../src/github/index.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const HOUR = 3_600_000;

let env: TestEnv;
let root: string;
let c1: string;
let repoIdByOrg: Map<Uuid, Uuid>;

beforeAll(async () => {
  env = await createTestEnv();
  env.stores.test_clock?.set(NOW);
  root = mkdtempSync(join(tmpdir(), "t28-int-"));
  const work = join(root, "work");
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "T28",
    GIT_AUTHOR_EMAIL: "t28@acme.test",
    GIT_COMMITTER_NAME: "T28",
    GIT_COMMITTER_EMAIL: "t28@acme.test",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", work], { env: gitEnv });
  writeFileSync(join(work, "a.txt"), "1\n2\n3\n4\n5\n");
  execFileSync("git", ["add", "-A"], { cwd: work, env: gitEnv });
  execFileSync("git", ["commit", "--quiet", "-m", "c1"], { cwd: work, env: gitEnv });
  c1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, env: gitEnv, encoding: "utf8" }).trim();
  repoIdByOrg = new Map();
});

afterAll(async () => {
  await env.drop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const table of ["note_ranges", "note_sessions", "note_versions", "notes", "repo_commits"] as const) {
    await env.owner.deleteFrom(table).execute();
  }
  await env.reset();
  env.stores.test_clock?.set(NOW);
  repoIdByOrg.clear();
});

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

/** A repo of `org` with a PR, and (when `mirror` is true) a fresh mirror of the temp repo under `root`. */
async function world(org: Uuid, mirror: boolean): Promise<{ repo: Uuid; pr: Uuid }> {
  const repo = newId();
  const url = `https://github.com/acme/${repo}`;
  await env.owner
    .insertInto("repos")
    .values({
      id: repo,
      org_id: org,
      provider: "github",
      external_id: repo,
      full_name: `acme/${repo}`,
      url_normalized: url,
      url_key: url.toLowerCase(),
      last_fetched_at: mirror ? NOW : null,
    })
    .execute();
  if (mirror) {
    await Mirror.openOrClone(join(root, "mirrors"), repo, `file://${join(root, "work")}`);
  }
  const pr = newId();
  await env.owner
    .insertInto("pull_requests")
    .values({
      id: pr,
      org_id: org,
      repo_id: repo,
      number: 1,
      external_id: pr,
      base_ref: "main",
      head_ref: "feature",
      state: "open",
      opened_at: NOW,
    })
    .execute();
  repoIdByOrg.set(org, repo);
  return { repo, pr };
}

async function comment(
  org: Uuid,
  pr: Uuid,
  id: number,
  over: { line?: number | null; commit_id?: string; created_at?: Date } = {},
): Promise<void> {
  await env.owner
    .insertInto("pr_review_comments")
    .values({
      org_id: org,
      github_comment_id: String(id),
      pr_id: pr,
      path: "a.txt",
      commit_id: over.commit_id ?? c1,
      line: over.line === undefined ? 2 : over.line,
      side: "RIGHT",
      github_created_at: over.created_at ?? new Date(NOW.getTime() - 100 * HOUR),
    })
    .execute();
}

async function aiNote(org: Uuid): Promise<void> {
  await env.owner
    .insertInto("notes")
    .values({
      org_id: org,
      commit_sha: c1,
      current_version: 1,
      content: "test note",
      content_sha256: "0".repeat(64),
      parse_status: "ok",
    })
    .execute();
  await env.owner
    .insertInto("note_versions")
    .values({
      org_id: org,
      commit_sha: c1,
      version: 1,
      content: "test note",
      content_sha256: "0".repeat(64),
      principal_type: "user",
      source: "client",
    })
    .execute();
  await env.owner
    .insertInto("note_sessions")
    .values({ org_id: org, commit_sha: c1, session_key: "s_t28", agent: "claude", model: "m" })
    .execute();
  await env.owner
    .insertInto("note_ranges")
    .values({
      org_id: org,
      commit_sha: c1,
      file_path: "a.txt",
      session_key: "s_t28",
      start_line: 1,
      end_line: 3,
    })
    .execute();
  await env.owner
    .insertInto("repo_commits")
    .values({
      org_id: org,
      repo_id: repoIdByOrg.get(org) ?? org,
      commit_sha: c1,
      tracking: "tracked",
      landed: true,
    })
    .execute();
}

function ctxFor(org: Uuid | null, attempt = 0): JobCtx {
  return {
    stores: env.stores,
    job: { id: newId(), org_id: org, kind: "comment_attribution" },
    attempt,
    deadline_passed: false,
    github: createGithubClient(env.stores.config, env.stores.clock),
    mirrors_root: join(root, "mirrors"),
    log: env.stores.log,
    signal: new AbortController().signal,
  };
}

function run(org: Uuid | null, comment_id: number, attempt = 0): Promise<JobOutcome> {
  return handler.run(ctxFor(org, attempt), { comment_id });
}

async function target(id: number) {
  return env.owner
    .selectFrom("pr_review_comments")
    .select(["target_origin_commit", "target_kind", "target_session_key"])
    .where("github_comment_id", "=", String(id))
    .executeTakeFirstOrThrow();
}

describe("comment_attribution handler", () => {
  // ATT-025
  it("writes_ai_and_human_targets", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, true);
    await aiNote(org);
    await comment(org, pr, 101, { line: 2 });
    await comment(org, pr, 102, { line: 5 });
    expect(await run(org, 101)).toEqual({ kind: "done" });
    expect(await run(org, 102)).toEqual({ kind: "done" });
    expect(await target(101)).toEqual({
      target_origin_commit: c1,
      target_kind: "ai",
      target_session_key: "s_t28",
    });
    expect(await target(102)).toEqual({
      target_origin_commit: c1,
      target_kind: "human",
      target_session_key: null,
    });
  });

  it("file_level_is_unknown_without_a_mirror", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, false);
    await comment(org, pr, 103, { line: null });
    expect(await run(org, 103)).toEqual({ kind: "done" });
    expect(await target(103)).toEqual({
      target_origin_commit: null,
      target_kind: "unknown",
      target_session_key: null,
    });
  });

  // ATT-026
  it("untracked_recent_writes_interim_and_retries", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, true);
    await comment(org, pr, 104, { created_at: new Date(NOW.getTime() - HOUR) });
    expect(await run(org, 104)).toEqual({
      kind: "retry",
      after_ms: 14_400_000,
      reason: "origin commit untracked; re-checking",
      planned: true,
    });
    expect((await target(104)).target_kind).toBe("untracked");
    expect(await run(org, 104, 9)).toEqual({ kind: "done" });
  });

  it("run_twice_gives_the_same_row", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, true);
    await aiNote(org);
    await comment(org, pr, 105);
    await run(org, 105);
    const first = await target(105);
    expect(await run(org, 105)).toEqual({ kind: "done" });
    expect(await target(105)).toEqual(first);
  });

  it("missing_row_retries_then_fails", async () => {
    const org = await newOrg("a");
    expect(await run(org, 999)).toEqual({
      kind: "retry",
      after_ms: 30_000,
      reason: "comment row not committed yet",
    });
    expect(await run(org, 999, 4)).toMatchObject({ kind: "retry" });
    expect(await run(org, 999, 5)).toEqual({ kind: "fail", reason: "comment not found" });
  });

  it("commit_not_in_mirror_retries_then_unknown_at_attempt_3", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, true);
    await comment(org, pr, 106, { commit_id: "b".repeat(40) });
    expect(await run(org, 106, 0)).toEqual({
      kind: "retry",
      after_ms: 120_000,
      reason: "commit not in the mirror yet",
    });
    expect((await target(106)).target_kind).toBeNull();
    expect(await run(org, 106, 2)).toMatchObject({ kind: "retry" });
    expect(await run(org, 106, 3)).toEqual({ kind: "done" });
    expect(await target(106)).toEqual({
      target_origin_commit: null,
      target_kind: "unknown",
      target_session_key: null,
    });
  });

  it("invalid_payload_fails", async () => {
    const org = await newOrg("a");
    expect(await handler.run(ctxFor(org), { comment_id: "x" })).toEqual({
      kind: "fail",
      reason: "invalid comment_attribution payload",
    });
  });

  // 09 section 10 G34: another org never reads or writes this comment
  it("another_org_cannot_attribute_the_comment", async () => {
    const a = await newOrg("a");
    const b = await newOrg("b");
    const { pr } = await world(a, true);
    await aiNote(a);
    await comment(a, pr, 107);
    expect(await run(b, 107)).toMatchObject({ kind: "retry", reason: "comment row not committed yet" });
    expect(await run(b, 107, 5)).toEqual({ kind: "fail", reason: "comment not found" });
    expect((await target(107)).target_kind).toBeNull();
    expect(await run(a, 107)).toEqual({ kind: "done" });
    expect((await target(107)).target_kind).toBe("ai");
  });

  // N1: a re-run that writes the same values leaves the row (and `updated_at`, which T30 copies) alone
  it("rerun_does_not_touch_updated_at", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, true);
    await aiNote(org);
    await comment(org, pr, 108);
    await run(org, 108);
    const read = () =>
      env.owner
        .selectFrom("pr_review_comments")
        .select("updated_at")
        .where("github_comment_id", "=", "108")
        .executeTakeFirstOrThrow();
    const before = await read();
    await run(org, 108);
    expect((await read()).updated_at).toEqual(before.updated_at);
  });

  // I3: a permanent fetch failure settles on unknown instead of leaving target_kind NULL
  it("fetch_failure_retries_then_settles_on_unknown", async () => {
    const org = await newOrg("a");
    const { pr } = await world(org, false);
    await comment(org, pr, 109);
    expect(await run(org, 109, 0)).toMatchObject({ kind: "retry", after_ms: 120_000 });
    expect((await target(109)).target_kind).toBeNull();
    expect(await run(org, 109, 3)).toEqual({ kind: "done" });
    expect((await target(109)).target_kind).toBe("unknown");
  });
});
