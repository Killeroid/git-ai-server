// T24 integration tests for the shared attribution functions (09 section 5.6): agent identity seeding and matching,
// line classification from note ranges, blame-based classification and person resolution. Postgres from the test
// stack; notes are inserted as rows (the T24 task file allows that), a bare repo is built with the git CLI.
// Implements ATT-007, ATT-008, ATT-009, ATT-016, ORG-005, GH-032, GH-033.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  classifyCommitLines,
  classifyLinesViaBlame,
  ensureAgentIdentitiesSeeded,
  matchAgentIdentity,
  resolvePersonByEmail,
} from "../src/attribution.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const BYPASS = { bypass_cache: true };

let env: TestEnv;
const tempDirs: string[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  env.stores.test_clock?.set(NOW);
});

afterAll(async () => {
  await env.drop();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  for (const table of [
    "repo_commits",
    "note_ranges",
    "note_sessions",
    "note_versions",
    "notes",
    "org_disabled_agent_identities",
    "agent_identities",
    "person_emails",
    "people",
  ] as const) {
    await env.owner.deleteFrom(table).execute();
  }
  await env.reset();
  await ensureAgentIdentitiesSeeded(env.stores);
});

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

async function newRepo(org: Uuid, full_name: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("repos")
    .values({
      id,
      org_id: org,
      provider: "github",
      external_id: id,
      full_name,
      url_normalized: `https://github.com/${full_name}-${id}`,
      url_key: `https://github.com/${full_name}-${id}`.toLowerCase(),
    })
    .execute();
  return id;
}

async function commitRow(
  org: Uuid,
  repo: Uuid,
  sha: string,
  tracking: "tracked" | "bot" | "untracked" | "pending",
  bot_identity: string | null = null,
): Promise<void> {
  await env.owner
    .insertInto("repo_commits")
    .values({ org_id: org, repo_id: repo, commit_sha: sha, tracking, bot_identity, landed: true })
    .execute();
}

interface TestRange {
  file_path: string;
  session_key: string;
  start_line: number;
  end_line: number;
}

/** A note stored under `org` (the uploader's home org) with the given AI ranges and sessions. */
async function insertNote(
  org: Uuid,
  sha: string,
  ranges: TestRange[],
  sessions: { session_key: string; agent: string; model: string }[],
  parse_status: "ok" | "failed" = "ok",
): Promise<void> {
  await env.owner
    .insertInto("notes")
    .values({
      org_id: org,
      commit_sha: sha,
      current_version: 1,
      content: "test note",
      content_sha256: "0".repeat(64),
      parse_status,
    })
    .execute();
  await env.owner
    .insertInto("note_versions")
    .values({
      org_id: org,
      commit_sha: sha,
      version: 1,
      content: "test note",
      content_sha256: "0".repeat(64),
      principal_type: "user",
      source: "client",
    })
    .execute();
  for (const s of sessions) {
    await env.owner
      .insertInto("note_sessions")
      .values({ org_id: org, commit_sha: sha, ...s })
      .execute();
  }
  for (const r of ranges) {
    await env.owner
      .insertInto("note_ranges")
      .values({ org_id: org, commit_sha: sha, ...r })
      .execute();
  }
}

function sha(n: number): string {
  return n.toString(16).padStart(40, "a");
}

// ---- seed and matching ------------------------------------------------------------------------------------------

describe("agent identities", () => {
  it("seed_is_complete_and_idempotent (ATT-009)", async () => {
    await ensureAgentIdentitiesSeeded(env.stores);
    const rows = await env.owner
      .selectFrom("agent_identities")
      .select(["org_id", "match_kind", "pattern", "agent", "source", "enabled"])
      .orderBy("pattern")
      .execute();
    expect(rows).toHaveLength(17);
    expect(rows.every((r) => r.org_id === null && r.enabled)).toBe(true);
    expect(new Set(rows.map((r) => r.source))).toEqual(new Set(["upstream", "github"]));
    const agents = new Map(rows.map((r) => [`${r.match_kind}:${r.pattern}`, r.agent]));
    expect(agents.get("login:copilot-swe-agent[bot]")).toBe("github-copilot-agent");
    expect(agents.get("login:claude[bot]")).toBe("claude-code-action");
    expect(agents.get("login:dependabot[bot]")).toBe("automation");
    expect(agents.get("login:renovate[bot]")).toBe("automation");
    expect(agents.get("login:github-actions[bot]")).toBe("automation");
    expect(agents.get("author_email:roomote@roocode.com")).toBe("roo-background");
  });

  it("match_email_exact_and_suffix (ATT-007)", async () => {
    const org = await newOrg("acme");
    const m = (email: string) => matchAgentIdentity(env.stores, org, email, "dev@acme.test", [], BYPASS);
    expect(await m("cursoragent@cursor.com")).toEqual({ kind: "bot", agent: "cursor-agent" });
    expect(await m("CursorAgent@Cursor.com")).toEqual({ kind: "bot", agent: "cursor-agent" });
    expect(await m("12345+Copilot@users.noreply.github.com")).toEqual({
      kind: "bot",
      agent: "github-copilot-agent",
    });
    expect(await m("alice@acme.example")).toBeNull();
    // an author_email row is also checked against the committer
    expect(await matchAgentIdentity(env.stores, org, "alice@acme.example", "noreply@openai.com", [])).toEqual(
      {
        kind: "bot",
        agent: "codex-cloud",
      },
    );
  });

  it("match_login_via_noreply_suffix (ATT-007)", async () => {
    const org = await newOrg("acme");
    expect(
      await matchAgentIdentity(
        env.stores,
        org,
        "98765+claude[bot]@users.noreply.github.com",
        "x@acme.test",
        [],
      ),
    ).toEqual({ kind: "bot", agent: "claude-code-action" });
    expect(
      await matchAgentIdentity(env.stores, org, "1+copilot-swe-agent[bot]@users.noreply.github.com", "", []),
    ).toEqual({ kind: "bot", agent: "github-copilot-agent" });
    // a login is not matched inside another login
    expect(
      await matchAgentIdentity(env.stores, org, "1+notclaude[bot]@users.noreply.github.com", "", []),
    ).toBeNull();
  });

  it("match_automation (ATT-006)", async () => {
    const org = await newOrg("acme");
    expect(
      await matchAgentIdentity(
        env.stores,
        org,
        "49699333+dependabot[bot]@users.noreply.github.com",
        "noreply@github.com",
        [],
      ),
    ).toEqual({ kind: "automation" });
    expect(
      await matchAgentIdentity(
        env.stores,
        org,
        "alice@acme.example",
        "41898282+github-actions[bot]@users.noreply.github.com",
        [],
      ),
    ).toEqual({ kind: "automation" });
    // automation is checked before every other identity
    expect(
      await matchAgentIdentity(env.stores, org, "cursoragent@cursor.com", "bot@renovateapp.com", []),
    ).toEqual({ kind: "automation" });
  });

  it("anthropic_trailer_is_not_bot (ATT-008)", async () => {
    const org = await newOrg("acme");
    expect(
      await matchAgentIdentity(env.stores, org, "alice@acme.example", "alice@acme.example", [
        ["Co-authored-by", "Claude <noreply@anthropic.com>"],
      ]),
    ).toBeNull();
  });

  it("admin_trailer_row_for_non_bot_email_ignored (ATT-008)", async () => {
    const org = await newOrg("acme");
    await env.owner
      .insertInto("agent_identities")
      .values({
        id: newId(),
        org_id: org,
        match_kind: "trailer",
        pattern: "noreply@anthropic.com",
        agent: "claude-local",
        source: "manual",
      })
      .execute();
    expect(
      await matchAgentIdentity(
        env.stores,
        org,
        "alice@acme.example",
        "alice@acme.example",
        [["Co-authored-by", "Claude <noreply@anthropic.com>"]],
        BYPASS,
      ),
    ).toBeNull();
  });

  it("copilot_trailer_is_bot (ATT-007)", async () => {
    const org = await newOrg("acme");
    expect(
      await matchAgentIdentity(env.stores, org, "alice@acme.example", "alice@acme.example", [
        ["Signed-off-by", "Alice <alice@acme.example>"],
        ["Co-authored-by", "Copilot <198982749+Copilot@users.noreply.github.com>"],
      ]),
    ).toEqual({ kind: "bot", agent: "github-copilot-agent" });
    expect(
      await matchAgentIdentity(env.stores, org, "alice@acme.example", "alice@acme.example", [
        ["co-authored-by", "claude[bot] <209825114+claude[bot]@users.noreply.github.com>"],
      ]),
    ).toEqual({ kind: "bot", agent: "claude-code-action" });
  });

  it("disabled_and_org_identities_apply_per_org (ATT-009, ADM-003)", async () => {
    const a = await newOrg("acme");
    const b = await newOrg("globex");
    const copilot = await env.owner
      .selectFrom("agent_identities")
      .select("id")
      .where("org_id", "is", null)
      .where("pattern", "=", "copilot-swe-agent[bot]")
      .executeTakeFirstOrThrow();
    await env.owner
      .insertInto("org_disabled_agent_identities")
      .values({ org_id: a, agent_identity_id: copilot.id })
      .execute();
    await env.owner
      .insertInto("agent_identities")
      .values({
        id: newId(),
        org_id: b,
        match_kind: "author_email",
        pattern: "Robot@Globex.test",
        agent: "globex-robot",
        source: "manual",
      })
      .execute();
    const copilotAuthor = "1+copilot-swe-agent[bot]@users.noreply.github.com";
    expect(await matchAgentIdentity(env.stores, a, copilotAuthor, "", [], BYPASS)).toBeNull();
    expect(await matchAgentIdentity(env.stores, b, copilotAuthor, "", [], BYPASS)).toEqual({
      kind: "bot",
      agent: "github-copilot-agent",
    });
    expect(await matchAgentIdentity(env.stores, b, "robot@globex.test", "", [], BYPASS)).toEqual({
      kind: "bot",
      agent: "globex-robot",
    });
    // another org's own identity never applies
    expect(await matchAgentIdentity(env.stores, a, "robot@globex.test", "", [], BYPASS)).toBeNull();
  });

  it("disabled_rows_do_not_match (ATT-009)", async () => {
    const org = await newOrg("acme");
    await env.owner
      .updateTable("agent_identities")
      .set({ enabled: false })
      .where("pattern", "=", "cursoragent@cursor.com")
      .execute();
    expect(await matchAgentIdentity(env.stores, org, "cursoragent@cursor.com", "", [], BYPASS)).toBeNull();
  });
});

// ---- line classification ---------------------------------------------------------------------------------------

describe("classifyCommitLines", () => {
  it("ranges_classify_lines (ATT-016)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, "acme/alpha");
    const c = sha(1);
    await commitRow(org, repo, c, "tracked");
    await insertNote(
      org,
      c,
      [{ file_path: "a.rs", session_key: "s_1", start_line: 1, end_line: 3 }],
      [{ session_key: "s_1", agent: "claude", model: "claude-sonnet-4-5" }],
    );
    const ai = { kind: "ai", session_key: "s_1", agent: "claude", model: "claude-sonnet-4-5" };
    const expected = [
      { path: "a.rs", line: 1, origin: ai },
      { path: "a.rs", line: 2, origin: ai },
      { path: "a.rs", line: 5, origin: { kind: "human" } },
    ];
    expect(await classifyCommitLines(env.stores, c, [{ path: "a.rs", lines: [1, 2, 5] }], org)).toEqual(
      expected,
    );
    // a range of another file never applies
    expect(await classifyCommitLines(env.stores, c, [{ path: "b.rs", lines: [1] }], org)).toEqual([
      { path: "b.rs", line: 1, origin: { kind: "human" } },
    ]);
  });

  it("no_row_and_no_note_is_untracked_bot_row_is_ai (ATT-017, ATT-018, D10)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, "acme/alpha");
    expect(await classifyCommitLines(env.stores, sha(2), [{ path: "x", lines: [1] }], org)).toEqual([
      { path: "x", line: 1, origin: { kind: "untracked" } },
    ]);
    await commitRow(org, repo, sha(3), "bot", "github-copilot-agent");
    expect(await classifyCommitLines(env.stores, sha(3), [{ path: "x", lines: [4] }], org)).toEqual([
      {
        path: "x",
        line: 4,
        origin: { kind: "ai", session_key: "", agent: "github-copilot-agent", model: "" },
      },
    ]);
    await commitRow(org, repo, sha(4), "pending");
    expect(await classifyCommitLines(env.stores, sha(4), [{ path: "x", lines: [1] }], org)).toEqual([
      { path: "x", line: 1, origin: { kind: "untracked" } },
    ]);
  });

  it("note_from_other_org_classifies_lines (ORG-005)", async () => {
    const home = await newOrg("acme");
    const globex = await newOrg("globex");
    const repo = await newRepo(globex, "globex/gamma");
    const c = sha(5);
    await commitRow(globex, repo, c, "tracked");
    await insertNote(
      home,
      c,
      [{ file_path: "g.ts", session_key: "s_e", start_line: 2, end_line: 2 }],
      [{ session_key: "s_e", agent: "claude", model: "m" }],
    );
    expect(await classifyCommitLines(env.stores, c, [{ path: "g.ts", lines: [1, 2] }], globex)).toEqual([
      { path: "g.ts", line: 1, origin: { kind: "human" } },
      { path: "g.ts", line: 2, origin: { kind: "ai", session_key: "s_e", agent: "claude", model: "m" } },
    ]);
    // an org that does not hold the commit cannot read the note
    const initech = await newOrg("initech");
    expect(await classifyCommitLines(env.stores, c, [{ path: "g.ts", lines: [2] }], initech)).toEqual([
      { path: "g.ts", line: 2, origin: { kind: "untracked" } },
    ]);
  });
});

describe("org and note validity", () => {
  it("same_sha_classified_per_org (09 TS26, ORG-007): bot in one org, untracked in another", async () => {
    const a = await newOrg("acme");
    const b = await newOrg("globex");
    const c = sha(6);
    await commitRow(a, await newRepo(a, "acme/alpha"), c, "bot", "github-copilot-agent");
    await commitRow(b, await newRepo(b, "globex/alpha-fork"), c, "untracked");
    const files = [{ path: "x", lines: [1] }];
    expect(await classifyCommitLines(env.stores, c, files, a)).toEqual([
      {
        path: "x",
        line: 1,
        origin: { kind: "ai", session_key: "", agent: "github-copilot-agent", model: "" },
      },
    ]);
    expect(await classifyCommitLines(env.stores, c, files, b)).toEqual([
      { path: "x", line: 1, origin: { kind: "untracked" } },
    ]);
  });

  it("failed_parse_note_is_absent (review note T24-R4, D10): never human", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, "acme/alpha");
    const tracked = sha(7);
    const noRow = sha(8);
    await commitRow(org, repo, tracked, "tracked");
    await insertNote(org, tracked, [], [], "failed");
    await insertNote(org, noRow, [], [], "failed");
    const files = [{ path: "x", lines: [1, 2] }];
    for (const c of [tracked, noRow]) {
      expect((await classifyCommitLines(env.stores, c, files, org)).map((l) => l.origin.kind)).toEqual([
        "untracked",
        "untracked",
      ]);
    }
  });

  it("notes_commit_sha_index_serves_the_cross_org_lookup (review note T24-R3)", async () => {
    const plan = await sql<{ "QUERY PLAN": string }>`
      EXPLAIN SELECT org_id FROM notes WHERE commit_sha = ${sha(9)}`.execute(env.owner);
    const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
    // with few rows the planner may still prefer a scan, so the index must at least exist and be usable
    const forced = await env.owner.connection().execute(async (conn) => {
      await sql`SET enable_seqscan = off`.execute(conn);
      const r = await sql<{ "QUERY PLAN": string }>`
        EXPLAIN SELECT org_id FROM notes WHERE commit_sha = ${sha(9)}`.execute(conn);
      await sql`RESET enable_seqscan`.execute(conn);
      return r.rows.map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(text.length).toBeGreaterThan(0);
    expect(forced).toContain("notes_commit_sha");
  });
});

describe("classifyLinesViaBlame", () => {
  it("blame_maps_lines_to_their_origin_commit (ATT-025 support for T28 and T34)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, "acme/alpha");
    const root = mkdtempSync(join(tmpdir(), "t24-blame-"));
    tempDirs.push(root);
    const work = join(root, "work");
    const gitEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "T24",
      GIT_AUTHOR_EMAIL: "t24@acme.test",
      GIT_COMMITTER_NAME: "T24",
      GIT_COMMITTER_EMAIL: "t24@acme.test",
    };
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: work, env: gitEnv, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", work], { env: gitEnv });
    writeFileSync(join(work, "f.ts"), "a\nb\n");
    git(["add", "-A"]);
    git(["commit", "--quiet", "-m", "first"]);
    const first = git(["rev-parse", "HEAD"]);
    writeFileSync(join(work, "f.ts"), "a\nb\nc\n");
    git(["commit", "--quiet", "-am", "second"]);
    const second = git(["rev-parse", "HEAD"]);
    await commitRow(org, repo, first, "tracked");
    await insertNote(
      org,
      first,
      [{ file_path: "f.ts", session_key: "s_1", start_line: 1, end_line: 1 }],
      [{ session_key: "s_1", agent: "claude", model: "m" }],
    );
    const mirror = await Mirror.openOrClone(join(root, "mirrors"), repo, `file://${work}`);
    const lines = await classifyLinesViaBlame(
      env.stores,
      mirror,
      second,
      [{ path: "f.ts", lines: [1, 2, 3] }],
      org,
    );
    expect(lines).toEqual([
      { path: "f.ts", line: 1, origin: { kind: "ai", session_key: "s_1", agent: "claude", model: "m" } },
      { path: "f.ts", line: 2, origin: { kind: "human" } },
      { path: "f.ts", line: 3, origin: { kind: "untracked" } },
    ]);
  });
});

// ---- people -------------------------------------------------------------------------------------------------------

describe("resolvePersonByEmail", () => {
  it("unknown_author_email_recorded (GH-033) and primary email matched case-insensitively (GH-032)", async () => {
    const org = await newOrg("acme");
    const alice = newId();
    await env.owner
      .insertInto("people")
      .values({ id: alice, display_name: "Alice", primary_email: "Alice@acme.example" })
      .execute();
    expect(await resolvePersonByEmail(env.stores, org, "ALICE@acme.example", NOW)).toBe(alice);
    expect(await resolvePersonByEmail(env.stores, org, "Contractor@Example.com", NOW)).toBeNull();
    expect(await resolvePersonByEmail(env.stores, org, "contractor@example.com", NOW)).toBeNull();
    const rows = await env.owner.selectFrom("person_emails").selectAll().execute();
    expect(rows.map((r) => [r.email, r.person_id, r.source])).toEqual([
      ["contractor@example.com", null, "git"],
    ]);
    // a linked secondary email resolves to its person
    await env.owner
      .updateTable("person_emails")
      .set({ person_id: alice })
      .where("email", "=", "contractor@example.com")
      .execute();
    expect(await resolvePersonByEmail(env.stores, org, "contractor@example.com", NOW)).toBe(alice);
    // people are global: another org resolves the same person (ORG-006: no membership needed)
    const other = await newOrg("globex");
    expect(await resolvePersonByEmail(env.stores, other, "alice@acme.example", NOW)).toBe(alice);
  });
});
