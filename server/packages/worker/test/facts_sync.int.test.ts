// T30 integration tests: `facts_sync` copies Postgres rows into ClickHouse (FCT-001, FCT-002, FCT-004 to FCT-009,
// FCT-013, FCT-014, PRD-012). Needs Postgres and ClickHouse (`task test:integration`). Postgres is an own database
// per file (T05 `createTestEnv`); ClickHouse is shared, so every test uses fresh org ids and reads only its own orgs.
import { db, jobs, newId, type Stores, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createGithubClient } from "../src/github/index.js";
import { syncFacts } from "../src/facts/index.js";
import { handler } from "../src/jobs/facts_sync.js";
import type { JobCtx } from "../src/jobs/types.js";
import { createTestEnv, realNow, type TestEnv } from "./support.js";

let t: TestEnv;
let stores: Stores;

beforeAll(async () => {
  t = await createTestEnv();
  stores = t.stores;
});
afterAll(async () => {
  await t.drop();
});

const TARGETS = [
  "fact_pr",
  "fact_pr_review",
  "fact_pr_review_comment",
  "fact_check_run",
  "fact_push",
  "fact_deployment",
  "repo_commits",
  "note_sessions",
  "note_ranges",
  "org_memberships",
  "team_managers",
] as const;
const PG_TABLES = [
  "deployment_statuses",
  "deployments",
  "check_runs",
  "pushes",
  "pr_review_comments",
  "pr_review_threads",
  "pr_reviews",
  "pr_events",
  "pr_commits",
  "pull_requests",
  "repo_commits",
  "note_ranges",
  "note_sessions",
  "note_versions",
  "notes",
  "team_managers",
  "team_members",
  "teams",
  "org_memberships",
  "github_accounts",
  "people",
  "repos",
  "facts_sync_watermarks",
];

beforeEach(async () => {
  for (const table of PG_TABLES) {
    await sql`DELETE FROM ${sql.table(table)}`.execute(t.owner);
  }
  await t.owner.deleteFrom("orgs").execute();
});

function ctx(s: Stores = stores, signal: AbortSignal = new AbortController().signal): JobCtx {
  return {
    stores: s,
    job: { id: newId(), org_id: null, kind: "facts_sync" },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(s.config, s.clock),
    mirrors_root: "/tmp",
    log: s.log,
    signal,
  };
}

async function run(s: Stores = stores): Promise<string> {
  return (await handler.run(ctx(s), {})).kind;
}

async function chRows<T>(query: string, params: Record<string, unknown> = {}): Promise<T[]> {
  const r = await stores.ch.query({ query, query_params: params, format: "JSONEachRow" });
  return r.json<T>();
}

const sha = (n: number): string => n.toString(16).padStart(40, "0");
let counter = 1000;
const nextId = (): number => ++counter;

async function seedOrg(): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("orgs")
    .values({ id, name: `org ${id}`, slug: `o-${id}` })
    .execute();
  return id;
}

async function seedRepo(org: Uuid, defaultBranch = "main"): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("repos")
    .values({
      id,
      org_id: org,
      provider: "github",
      external_id: `ext-${id}`,
      full_name: `acme/${id}`,
      url_normalized: `github.com/acme/${id}`,
      url_key: `github.com/acme/${id}`,
      default_branch: defaultBranch,
    })
    .execute();
  return id;
}

async function seedPerson(name: string): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("people")
    .values({ id, display_name: name, primary_email: `${name}-${id}@example.com` })
    .execute();
  return id;
}

async function seedPr(
  org: Uuid,
  repo: Uuid,
  over: {
    number?: number;
    state?: string;
    github_user?: number;
    opened_at?: Date;
    updated_at?: Date;
    ready_for_review_at?: Date;
  } = {},
): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("pull_requests")
    .values({
      id,
      org_id: org,
      repo_id: repo,
      number: over.number ?? nextId(),
      external_id: `pr-${id}`,
      base_ref: "main",
      head_ref: "feature",
      state: over.state ?? "open",
      opened_at: over.opened_at ?? new Date("2026-11-01T10:00:00Z"),
      author_github_user_id: over.github_user ?? null,
      ...(over.updated_at === undefined ? {} : { updated_at: over.updated_at }),
      ...(over.ready_for_review_at === undefined ? {} : { ready_for_review_at: over.ready_for_review_at }),
    })
    .execute();
  return id;
}

async function seedAccount(github_user_id: number, person_id: Uuid | null): Promise<void> {
  await t.owner
    .insertInto("github_accounts")
    .values({ github_user_id, login: `user${String(github_user_id)}`, person_id })
    .onConflict((oc) => oc.column("github_user_id").doUpdateSet({ person_id }))
    .execute();
}

async function seedReview(
  org: Uuid,
  pr: Uuid,
  over: { id?: number; state: string; user?: number; commit?: string; at?: Date },
): Promise<number> {
  const id = over.id ?? nextId();
  await t.owner
    .insertInto("pr_reviews")
    .values({
      org_id: org,
      github_review_id: id,
      pr_id: pr,
      reviewer_github_user_id: over.user ?? null,
      state: over.state,
      commit_id: over.commit ?? null,
      submitted_at: new Date("2026-11-02T10:00:00Z"),
      ...(over.at === undefined ? {} : { updated_at: over.at }),
    })
    .execute();
  return id;
}

async function seedComment(
  org: Uuid,
  pr: Uuid,
  over: {
    id?: number;
    review?: number;
    target_commit?: string;
    session?: string;
    user?: number;
    thread?: string;
    at?: Date;
  } = {},
): Promise<number> {
  const id = over.id ?? nextId();
  await t.owner
    .insertInto("pr_review_comments")
    .values({
      org_id: org,
      github_comment_id: id,
      pr_id: pr,
      review_id: over.review ?? null,
      author_github_user_id: over.user ?? null,
      path: "a.ts",
      commit_id: sha(1),
      github_created_at: new Date("2026-11-02T11:00:00Z"),
      target_origin_commit: over.target_commit ?? null,
      target_kind: over.session === undefined ? null : "ai",
      target_session_key: over.session ?? null,
      thread_id: over.thread ?? null,
      ...(over.at === undefined ? {} : { updated_at: over.at }),
    })
    .execute();
  return id;
}

async function seedNote(org: Uuid, commit: string, sessions: string[], ranges: [string, string, number][]) {
  await t.owner
    .insertInto("notes")
    .values({
      org_id: org,
      commit_sha: commit,
      current_version: 1,
      content: "secret note text",
      content_sha256: "x",
      parse_status: "ok",
    })
    .onConflict((oc) => oc.columns(["org_id", "commit_sha"]).doUpdateSet({ current_version: 2 }))
    .execute();
  for (const s of sessions) {
    await t.owner
      .insertInto("note_sessions")
      .values({ org_id: org, commit_sha: commit, session_key: s, agent: "claude", model: "opus" })
      .onConflict((oc) => oc.columns(["org_id", "commit_sha", "session_key"]).doNothing())
      .execute();
  }
  for (const [file, session, start] of ranges) {
    await t.owner
      .insertInto("note_ranges")
      .values({
        org_id: org,
        commit_sha: commit,
        file_path: file,
        session_key: session,
        start_line: start,
        end_line: start + 4,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
}

async function watermark(table: string): Promise<Date | null> {
  const r = await t.owner
    .selectFrom("facts_sync_watermarks")
    .select("watermark")
    .where("table_name", "=", table)
    .executeTakeFirst();
  return r === undefined ? null : r.watermark;
}

async function chCount(table: string, orgs: Uuid[]): Promise<number> {
  const [r] = await chRows<{ n: string }>(
    `SELECT toString(count()) AS n FROM ${table} FINAL WHERE org_id IN {orgs:Array(UUID)}`,
    { orgs },
  );
  return Number(r?.n ?? "0");
}

async function wipeCh(orgs: Uuid[]): Promise<void> {
  for (const table of TARGETS) {
    await stores.ch.command({
      query: `DELETE FROM ${table} WHERE org_id IN {orgs:Array(UUID)}`,
      query_params: { orgs },
    });
  }
}

interface PrFact {
  pr_id: string;
  state: string;
  draft_seconds: number;
  review_rounds: number;
  ci_failures: number;
  ci_reruns: number;
  author_person_id: string | null;
  merged_at: string | null;
  ai_share_landed: number | null;
  ai_share_peak: number | null;
  landed_lines: number | null;
  landed_ai_lines: number | null;
  org_id: string;
  synced_at: string;
  updated_at: string;
}
const prFact = async (org: Uuid): Promise<PrFact[]> =>
  chRows<PrFact>("SELECT * FROM fact_pr FINAL WHERE org_id = {o:UUID} ORDER BY number", { o: org });

describe("facts_sync", () => {
  it("copies_pr_with_derived_fields", async () => {
    // FCT-002, FCT-004, FCT-006
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo, { github_user: 501 });
    const events: [string, string][] = [
      ["opened", "2026-11-01T10:00:00Z"],
      ["ready_for_review", "2026-11-01T11:00:00Z"],
      ["closed", "2026-11-01T12:00:00Z"],
    ];
    for (const [action, at] of events) {
      await t.owner
        .insertInto("pr_events")
        .values({ id: newId(), org_id: org, pr_id: pr, action, occurred_at: new Date(at) })
        .execute();
    }
    await t.owner
      .updateTable("pull_requests")
      .set({ ready_for_review_at: new Date("2026-11-01T11:00:00Z"), state: "closed" })
      .where("id", "=", pr)
      .execute();
    await seedReview(org, pr, { state: "changes_requested" });
    await seedReview(org, pr, { state: "changes_requested" });
    await seedReview(org, pr, { state: "approved" });
    await t.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: sha(7), position: 0 })
      .execute();
    for (const [id, conclusion, attempt] of [
      [nextId(), "failure", 1],
      [nextId(), "success", 2],
    ] as const) {
      await t.owner
        .insertInto("check_runs")
        .values({
          org_id: org,
          github_check_run_id: id,
          repo_id: repo,
          head_sha: sha(7),
          name: "ci",
          conclusion,
          run_attempt: attempt,
        })
        .execute();
    }
    expect(await run()).toBe("done");
    const [row] = await prFact(org);
    expect(row).toMatchObject({ draft_seconds: 3600, review_rounds: 3, ci_failures: 1, ci_reruns: 1 });
    expect(row?.org_id).toBe(org);
  });

  it("watermark_advances_and_is_idempotent", async () => {
    // FCT-002, FCT-005, FCT-008, FCT-014
    const org = await seedOrg();
    const repo = await seedRepo(org);
    for (let i = 0; i < 3; i++) {
      await seedPr(org, repo, { updated_at: new Date(`2026-11-0${String(i + 1)}T10:00:00.123456Z`) });
    }
    expect(await watermark("pull_requests")).toBeNull();
    expect(await run()).toBe("done");
    const first = await prFact(org);
    expect(first).toHaveLength(3);
    expect((await watermark("pull_requests"))?.toISOString()).toBe("2026-11-03T10:00:00.123Z");
    expect(await run()).toBe("done");
    const second = await prFact(org);
    expect(await chCount("fact_pr", [org])).toBe(3);
    // `synced_at` and `updated_at` (the version) are the copy time of the last re-read; every other value is unchanged
    const values = (rows: PrFact[]): PrFact[] => rows.map((r) => ({ ...r, synced_at: "", updated_at: "" }));
    expect(values(second)).toEqual(values(first));
    expect((await watermark("pull_requests"))?.toISOString()).toBe("2026-11-03T10:00:00.123Z");
  });

  it("watermark_kept_on_insert_failure", async () => {
    // FCT-005: the insert fails; the watermark does not move; the next healthy run copies the rows
    const org = await seedOrg();
    const repo = await seedRepo(org);
    await seedPr(org, repo);
    const spy = vi.spyOn(stores.ch, "insert").mockRejectedValue(new Error("clickhouse is down"));
    const outcome = await handler.run(ctx(), {});
    spy.mockRestore();
    expect(outcome).toMatchObject({ kind: "retry", after_ms: 60_000 });
    expect(await watermark("pull_requests")).toBeNull();
    expect(await chCount("fact_pr", [org])).toBe(0);
    expect(await run()).toBe("done");
    expect(await chCount("fact_pr", [org])).toBe(1);
    expect(await watermark("pull_requests")).not.toBeNull();
  });

  it("a_rejected_batch_does_not_block_other_tables_or_move_its_watermark", async () => {
    // FCT-005: a row ClickHouse rejects (number -1 does not fit UInt32) fails only its table
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const bad = await seedPr(org, repo, { number: -1 });
    await t.owner
      .insertInto("pushes")
      .values({
        id: newId(),
        org_id: org,
        repo_id: repo,
        delivery_id: `d-${newId()}`,
        ref: "refs/heads/main",
        before_sha: sha(1),
        after_sha: sha(2),
        pushed_at: new Date("2026-11-01T10:00:00Z"),
      })
      .execute();
    const log = vi.spyOn(stores.log, "error");
    expect(await handler.run(ctx(), {})).toMatchObject({ kind: "retry", after_ms: 60_000 });
    expect(await watermark("pull_requests")).toBeNull();
    expect(await chCount("fact_pr", [org])).toBe(0);
    expect(await chCount("fact_push", [org])).toBe(1);
    expect(await watermark("pushes")).not.toBeNull();
    expect(JSON.stringify(log.mock.calls)).toContain("pull_requests");
    log.mockRestore();
    await t.owner.updateTable("pull_requests").set({ number: 5 }).where("id", "=", bad).execute();
    expect(await run()).toBe("done");
    expect(await chCount("fact_pr", [org])).toBe(1);
  });

  it("keyset_pagination_terminates", async () => {
    // FCT-005: 12,000 PRs with the same updated_at
    const org = await seedOrg();
    const repo = await seedRepo(org);
    await sql`INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, base_ref, head_ref, state, opened_at, updated_at)
      SELECT gen_random_uuid(), ${org}::uuid, ${repo}::uuid, g, 'x' || g, 'main', 'f', 'open', '2026-11-01T10:00:00Z', '2026-11-02T10:00:00Z'
      FROM generate_series(1, 12000) g`.execute(t.owner);
    expect(await run()).toBe("done");
    expect(await chCount("fact_pr", [org])).toBe(12000);
  }, 120_000);

  it("run_stops_at_the_row_cap_and_continues_next_run", async () => {
    // FCT-005: 50,000-row cap per source (here 4) and page size (here 2); the backlog is copied over several runs
    const org = await seedOrg();
    const repo = await seedRepo(org);
    for (let i = 0; i < 10; i++) {
      await seedPr(org, repo, { updated_at: new Date(`2026-10-01T10:00:${String(10 + i)}Z`) });
    }
    const limits = { page: 2, max_rows: 4 };
    const first = await syncFacts({ stores, log: stores.log, signal: new AbortController().signal }, limits);
    expect(first.copied.fact_pr).toBe(4);
    expect(await chCount("fact_pr", [org])).toBe(4);
    for (let i = 0; i < 4; i++) {
      await syncFacts({ stores, log: stores.log, signal: new AbortController().signal }, limits);
    }
    expect(await chCount("fact_pr", [org])).toBe(10);
  });

  it("person_link_change_resyncs", async () => {
    // FCT-006: a link made later re-copies rows whose own updated_at did not move
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const bob = await seedPerson("bob");
    const pr = await seedPr(org, repo);
    await seedAccount(502, null);
    await seedReview(org, pr, { state: "approved", user: 502 });
    await seedComment(org, pr, { user: 502 });
    expect(await run()).toBe("done");
    const reviewer = (): Promise<{ reviewer_person_id: string | null }[]> =>
      chRows("SELECT reviewer_person_id FROM fact_pr_review FINAL WHERE org_id = {o:UUID}", { o: org });
    expect(await reviewer()).toEqual([{ reviewer_person_id: null }]);
    await seedAccount(502, bob);
    expect(await run()).toBe("done");
    expect(await reviewer()).toEqual([{ reviewer_person_id: bob }]);
    const [c] = await chRows<{ author_person_id: string | null }>(
      "SELECT author_person_id FROM fact_pr_review_comment FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    expect(c?.author_person_id).toBe(bob);
  });

  it("linked_and_unlinked_authors", async () => {
    // FCT-006: person id from the GitHub link when present, else the PR's own author_person_id, else NULL
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const alice = await seedPerson("alice");
    const carol = await seedPerson("carol");
    await seedAccount(601, alice);
    await seedAccount(602, null);
    await seedPr(org, repo, { number: 1, github_user: 601 });
    await seedPr(org, repo, { number: 2, github_user: 602 });
    await seedPr(org, repo, { number: 3 });
    const withOwn = await seedPr(org, repo, { number: 4, github_user: 602 });
    await t.owner
      .updateTable("pull_requests")
      .set({ author_person_id: carol })
      .where("id", "=", withOwn)
      .execute();
    expect(await run()).toBe("done");
    expect((await prFact(org)).map((r) => r.author_person_id)).toEqual([alice, null, null, carol]);
  });

  it("note_version_replaces_ranges", async () => {
    // FCT-007
    const org = await seedOrg();
    await seedNote(
      org,
      sha(9),
      ["s1"],
      [
        ["a.ts", "s1", 1],
        ["b.ts", "s1", 10],
      ],
    );
    expect(await run()).toBe("done");
    expect(await chCount("note_ranges", [org])).toBe(2);
    expect(await chCount("note_sessions", [org])).toBe(1);
    await t.owner.deleteFrom("note_ranges").where("file_path", "=", "b.ts").execute();
    await t.owner.updateTable("notes").set({ current_version: 2 }).where("org_id", "=", org).execute();
    expect(await run()).toBe("done");
    const rows = await chRows<{ file_path: string }>(
      "SELECT file_path FROM note_ranges FINAL WHERE org_id = {o:UUID} AND commit_sha = {s:String}",
      { o: org, s: sha(9) },
    );
    expect(rows).toEqual([{ file_path: "a.ts" }]);
    expect(await run()).toBe("done");
    expect(await chCount("note_ranges", [org])).toBe(1);
  });

  it("ai_share_copied_from_pull_requests", async () => {
    // FCT-006, 09 10 E3: T34's columns arrive with its migration; added here the way that migration will
    for (const [column, type] of [
      ["ai_share_landed", "double precision"],
      ["ai_share_peak", "double precision"],
      ["landed_lines", "integer"],
      ["landed_ai_lines", "integer"],
    ]) {
      await sql`ALTER TABLE pull_requests ADD COLUMN IF NOT EXISTS ${sql.id(column ?? "")} ${sql.raw(type ?? "")} NULL`.execute(
        t.owner,
      );
    }
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const withShare = await seedPr(org, repo, { number: 1 });
    await seedPr(org, repo, { number: 2 });
    await sql`UPDATE pull_requests SET ai_share_landed = 0.25, ai_share_peak = 0.5, landed_lines = 100, landed_ai_lines = 30
      WHERE id = ${withShare}`.execute(t.owner);
    expect(await run()).toBe("done");
    const [a, b] = await prFact(org);
    expect(a).toMatchObject({
      ai_share_landed: 0.25,
      ai_share_peak: 0.5,
      landed_lines: 100,
      landed_ai_lines: 30,
    });
    expect(b).toMatchObject({
      ai_share_landed: null,
      ai_share_peak: null,
      landed_lines: null,
      landed_ai_lines: null,
    });
  });

  it("review_comment_agent_model", async () => {
    // FCT-006, G36 item 9: the note may sit under another org
    const org = await seedOrg();
    const other = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo);
    await seedNote(other, sha(3), ["s1"], []);
    await seedComment(org, pr, { target_commit: sha(3), session: "s1" });
    await seedComment(org, pr, {});
    expect(await run()).toBe("done");
    const rows = await chRows<{ agent: string; model: string; target_session_key: string; is_reply: number }>(
      "SELECT agent, model, target_session_key, is_reply FROM fact_pr_review_comment FINAL WHERE org_id = {o:UUID} ORDER BY comment_id",
      { o: org },
    );
    expect(rows[0]).toMatchObject({ agent: "claude", model: "opus", target_session_key: "s1", is_reply: 0 });
    expect(rows[1]).toMatchObject({ agent: "", model: "", target_session_key: "" });
  });

  it("review_comment_count_and_ai_share_at_review", async () => {
    // FCT-006: comment_count from Postgres; ai_share_at_review from ClickHouse fact_pr_snapshot
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo);
    const review = await seedReview(org, pr, { state: "commented", commit: sha(5) });
    const bare = await seedReview(org, pr, { state: "approved", commit: sha(6) });
    await seedComment(org, pr, { review });
    await seedComment(org, pr, { review });
    await stores.ch.insert({
      table: "fact_pr_snapshot",
      format: "JSONEachRow",
      values: [
        {
          org_id: org,
          repo_id: repo,
          pr_id: pr,
          head_sha: sha(5),
          snapshot_at: "2026-11-02T10:00:00.000Z",
          session_key: "a",
          agent: "x",
          model: "y",
          ai_lines: 30,
          human_lines: 50,
          untracked_lines: 0,
        },
        {
          org_id: org,
          repo_id: repo,
          pr_id: pr,
          head_sha: sha(5),
          snapshot_at: "2026-11-02T10:00:00.000Z",
          session_key: "b",
          agent: "x",
          model: "y",
          ai_lines: 10,
          human_lines: 10,
          untracked_lines: 0,
        },
      ],
      clickhouse_settings: {
        async_insert: 1,
        wait_for_async_insert: 1,
        date_time_input_format: "best_effort",
      },
    });
    expect(await run()).toBe("done");
    const rows = await chRows<{
      review_id: string;
      comment_count: number;
      ai_share_at_review: number | null;
    }>(
      "SELECT toString(review_id) AS review_id, comment_count, ai_share_at_review FROM fact_pr_review FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    const by = new Map(rows.map((r) => [r.review_id, r]));
    expect(by.get(String(review))?.comment_count).toBe(2);
    expect(by.get(String(review))?.ai_share_at_review).toBeCloseTo(0.4, 5);
    expect(by.get(String(bare))?.ai_share_at_review).toBeNull();
  });

  it("deleted_comment_removed", async () => {
    // FCT-007, G15: the delete touches the parent PR
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo);
    const keep = await seedComment(org, pr, {});
    const gone = await seedComment(org, pr, {});
    expect(await run()).toBe("done");
    expect(await chCount("fact_pr_review_comment", [org])).toBe(2);
    await t.owner.deleteFrom("pr_review_comments").where("github_comment_id", "=", String(gone)).execute();
    await t.owner
      .updateTable("pull_requests")
      .set({ updated_at: sql`now()` })
      .where("id", "=", pr)
      .execute();
    expect(await run()).toBe("done");
    const rows = await chRows<{ comment_id: string }>(
      "SELECT toString(comment_id) AS comment_id FROM fact_pr_review_comment FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    expect(rows).toEqual([{ comment_id: String(keep) }]);
  });

  it("deployment_status_change_resyncs", async () => {
    // FCT-006, PRD-012, E3
    await sql`ALTER TABLE deployments ADD COLUMN IF NOT EXISTS commits_released integer NULL`.execute(
      t.owner,
    );
    await sql`ALTER TABLE deployments ADD COLUMN IF NOT EXISTS ai_lines_released integer NULL`.execute(
      t.owner,
    );
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const id = newId();
    await t.owner
      .insertInto("deployments")
      .values({
        id,
        org_id: org,
        repo_id: repo,
        provider: "github_deployments",
        external_id: "1",
        sha: sha(4),
        environment: "production",
        is_production: true,
        status: "pending",
      })
      .execute();
    expect(await run()).toBe("done");
    const read = (): Promise<{ status: string; commits_released: number; is_production: number }[]> =>
      chRows(
        "SELECT status, commits_released, is_production FROM fact_deployment FINAL WHERE org_id = {o:UUID}",
        { o: org },
      );
    expect(await read()).toEqual([{ status: "pending", commits_released: 0, is_production: 1 }]);
    await t.owner
      .insertInto("deployment_statuses")
      .values({
        org_id: org,
        github_status_id: nextId(),
        deployment_id: id,
        state: "success",
        created_at: new Date("2026-11-02T10:00:00Z"),
      })
      .execute();
    await sql`UPDATE deployments SET commits_released = 2, ai_lines_released = 40 WHERE id = ${id}`.execute(
      t.owner,
    );
    expect(await run()).toBe("done");
    expect(await read()).toEqual([{ status: "success", commits_released: 2, is_production: 1 }]);
  });

  it("repo_commits_push_and_check_run_copies", async () => {
    // FCT-002, PRD-012: in_production_at and landed_at reach ClickHouse; merged_at on fact_pr
    const org = await seedOrg();
    const repo = await seedRepo(org, "trunk");
    const pr = await seedPr(org, repo, { state: "merged" });
    await t.owner
      .updateTable("pull_requests")
      .set({ merged_at: new Date("2026-11-03T10:00:00Z") })
      .where("id", "=", pr)
      .execute();
    await t.owner
      .insertInto("repo_commits")
      .values({
        org_id: org,
        repo_id: repo,
        commit_sha: sha(11),
        landed: true,
        landed_at: new Date("2026-11-03T10:00:00Z"),
        in_production_at: new Date("2026-11-04T10:00:00Z"),
        tracking: "tracked",
        tracking_source: "client",
      })
      .execute();
    for (const ref of ["refs/heads/trunk", "refs/heads/dev"]) {
      await t.owner
        .insertInto("pushes")
        .values({
          id: newId(),
          org_id: org,
          repo_id: repo,
          delivery_id: `d-${newId()}`,
          ref,
          before_sha: sha(1),
          after_sha: sha(2),
          pushed_at: new Date("2026-11-01T10:00:00Z"),
          commit_count: 3,
        })
        .execute();
    }
    await t.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: sha(12), position: 0 })
      .execute();
    await t.owner
      .insertInto("check_runs")
      .values({
        org_id: org,
        github_check_run_id: nextId(),
        repo_id: repo,
        head_sha: sha(12),
        name: "ci",
        conclusion: "success",
      })
      .execute();
    expect(await run()).toBe("done");
    const [rc] = await chRows<{ in_production_at: string | null; landed: number; tracking: string }>(
      "SELECT in_production_at, landed, tracking FROM repo_commits FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    expect(rc?.in_production_at).toContain("2026-11-04");
    expect(rc).toMatchObject({ landed: 1, tracking: "tracked" });
    expect((await prFact(org))[0]?.merged_at).toContain("2026-11-03");
    const pushes = await chRows<{ ref: string; is_default_branch: number }>(
      "SELECT ref, is_default_branch FROM fact_push FINAL WHERE org_id = {o:UUID} ORDER BY ref",
      { o: org },
    );
    expect(pushes).toEqual([
      { ref: "refs/heads/dev", is_default_branch: 0 },
      { ref: "refs/heads/trunk", is_default_branch: 1 },
    ]);
    const [cr] = await chRows<{ pr_id: string | null; run_attempt: number }>(
      "SELECT pr_id, run_attempt FROM fact_check_run FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    expect(cr?.pr_id).toBe(pr);
  });

  it("two_orgs_keep_their_org_id_and_never_mix", async () => {
    // FCT-002, G34: one run reads every org; each row keeps its own org_id
    const [a, b] = [await seedOrg(), await seedOrg()];
    const [ra, rb] = [await seedRepo(a), await seedRepo(b)];
    await seedPr(a, ra);
    await seedPr(a, ra);
    await seedPr(b, rb);
    const pb = await seedPr(b, rb);
    await seedComment(b, pb, {});
    await seedNote(a, sha(21), ["s"], [["f", "s", 1]]);
    expect(await run()).toBe("done");
    expect(await chCount("fact_pr", [a])).toBe(2);
    expect(await chCount("fact_pr", [b])).toBe(2);
    expect(await chCount("fact_pr_review_comment", [a])).toBe(0);
    expect(await chCount("fact_pr_review_comment", [b])).toBe(1);
    expect(await chCount("note_ranges", [a])).toBe(1);
    expect(await chCount("note_ranges", [b])).toBe(0);
    const repos = await chRows<{ org_id: string; repo_id: string }>(
      "SELECT DISTINCT org_id, repo_id FROM fact_pr FINAL WHERE org_id IN {o:Array(UUID)} ORDER BY org_id",
      { o: [a, b] },
    );
    const expected = [
      { org_id: a, repo_id: ra },
      { org_id: b, repo_id: rb },
    ].sort((x, y) => x.org_id.localeCompare(y.org_id));
    expect(repos.sort((x, y) => x.org_id.localeCompare(y.org_id))).toEqual(expected);
  });

  it("memberships_and_team_managers_copy_and_tombstone", async () => {
    // FCT-002, G34: keys only; removed rows become tombstones
    const org = await seedOrg();
    const alice = await seedPerson("alice");
    const bob = await seedPerson("bob");
    for (const p of [alice, bob]) {
      await t.owner
        .insertInto("org_memberships")
        .values({ org_id: org, person_id: p, role: "member", role_source: "manual" })
        .execute();
    }
    const team = newId();
    await t.owner
      .insertInto("teams")
      .values({ id: team, org_id: org, name: "x", idp_group_id: `g-${team}` })
      .execute();
    await t.owner
      .insertInto("team_managers")
      .values({ org_id: org, team_id: team, person_id: alice, source: "manual" })
      .execute();
    expect(await run()).toBe("done");
    expect(await chCount("org_memberships", [org])).toBe(2);
    expect(await chCount("team_managers", [org])).toBe(1);
    await t.owner.deleteFrom("org_memberships").where("person_id", "=", bob).execute();
    await t.owner.deleteFrom("team_managers").execute();
    expect(await run()).toBe("done");
    const left = await chRows<{ person_id: string }>(
      "SELECT person_id FROM org_memberships FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    expect(left).toEqual([{ person_id: alice }]);
    expect(await chCount("team_managers", [org])).toBe(0);
  });

  it("empty_source_tables_are_fine", async () => {
    // FCT-001: a run with no changes is quick (< 2 s)
    expect(await run()).toBe("done");
    const started = performance.now();
    expect(await run()).toBe("done");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("reset_watermarks_rebuilds", async () => {
    // FCT-013: deleting the watermarks re-copies everything (here after wiping this test's ClickHouse rows)
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo);
    await seedReview(org, pr, { state: "approved" });
    await seedComment(org, pr, {});
    await seedNote(org, sha(31), ["s"], [["f", "s", 1]]);
    await t.owner
      .insertInto("repo_commits")
      .values({ org_id: org, repo_id: repo, commit_sha: sha(32) })
      .execute();
    await t.owner
      .insertInto("check_runs")
      .values({ org_id: org, github_check_run_id: nextId(), repo_id: repo, head_sha: sha(33), name: "ci" })
      .execute();
    expect(await run()).toBe("done");
    const counts = async (): Promise<number[]> =>
      Promise.all(
        [
          "fact_pr",
          "fact_pr_review",
          "fact_pr_review_comment",
          "fact_check_run",
          "repo_commits",
          "note_sessions",
          "note_ranges",
        ].map((x) => chCount(x, [org])),
      );
    const before = await counts();
    expect(before).toEqual([1, 1, 1, 1, 1, 1, 1]);
    await wipeCh([org]);
    expect(await counts()).toEqual([0, 0, 0, 0, 0, 0, 0]);
    await t.owner.deleteFrom("facts_sync_watermarks").execute();
    expect(await run()).toBe("done");
    expect(await counts()).toEqual(before);
  });

  it("stops_when_aborted_and_asks_for_a_retry", async () => {
    // FCT-001: ctx.signal aborts the run between pages and sources
    const org = await seedOrg();
    await seedPr(org, await seedRepo(org));
    const abort = new AbortController();
    abort.abort();
    expect(await handler.run(ctx(stores, abort.signal), {})).toMatchObject({ kind: "retry" });
    expect(await chCount("fact_pr", [org])).toBe(0);
  });

  it("one_job_at_a_time_and_a_timeout_below_the_stale_window", async () => {
    // FCT-001: the dedupe key `facts_sync` lets one queued run exist; handler timeout < 35 min
    const now = new Date("2026-12-02T10:00:00Z");
    const first = await db.withPlatform(stores, (tx) => jobs.enqueue(tx, null, jobs.newJob.factsSync(), now));
    const second = await db.withPlatform(stores, (tx) =>
      jobs.enqueue(tx, null, jobs.newJob.factsSync(), now),
    );
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(handler.timeout_ms ?? 600_000).toBeLessThan(35 * 60_000);
    await t.owner.deleteFrom("jobs").execute();
  });

  it("copies_no_note_text_or_secrets", async () => {
    // D41: only keys and structural columns reach ClickHouse
    const org = await seedOrg();
    await seedNote(org, sha(41), ["s"], [["f", "s", 1]]);
    expect(await run()).toBe("done");
    const cols = await chRows<{ name: string }>(
      "SELECT name FROM system.columns WHERE database = currentDatabase() AND table IN ('note_sessions', 'note_ranges')",
    );
    expect(cols.map((c) => c.name)).not.toContain("content");
    expect(cols.map((c) => c.name)).not.toContain("prompt_cas_hash");
  });
});

const OLD = new Date("2026-01-01T00:00:00Z");

describe("facts_sync review fixes", () => {
  /** A fresh row (updated_at now) in every mutable source, so each watermark is lifted far past `OLD`. */
  async function lift(org: Uuid): Promise<void> {
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo);
    await seedReview(org, pr, { state: "commented" });
    await seedComment(org, pr, {});
    await t.owner
      .insertInto("check_runs")
      .values({ org_id: org, github_check_run_id: nextId(), repo_id: repo, head_sha: sha(900), name: "lift" })
      .execute();
    await t.owner
      .insertInto("pushes")
      .values({
        id: newId(),
        org_id: org,
        repo_id: repo,
        delivery_id: `lift-${newId()}`,
        ref: "refs/heads/x",
        before_sha: sha(1),
        after_sha: sha(2),
        pushed_at: OLD,
      })
      .execute();
    await t.owner
      .insertInto("deployments")
      .values({
        id: newId(),
        org_id: org,
        repo_id: repo,
        provider: "github_deployments",
        external_id: `lift-${newId()}`,
        sha: sha(901),
        environment: "x",
      })
      .execute();
  }

  const fact = async (org: Uuid, pr: Uuid): Promise<PrFact> => {
    const [row] = await chRows<PrFact>(
      "SELECT * FROM fact_pr FINAL WHERE org_id = {o:UUID} AND pr_id = {p:UUID}",
      {
        o: org,
        p: pr,
      },
    );
    return row ?? expect.fail("no fact_pr row");
  };

  it("eff_events_reviews_and_check_runs_recopy_an_old_pr", async () => {
    // FCT-006 (R4): a dependency written later re-copies a PR whose own updated_at is months old. One PR per
    // dependency, so nothing else touches the PR and the 5-minute overlap cannot re-read it by itself.
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const oldPr = async (number: number, commit: string): Promise<Uuid> => {
      const pr = await seedPr(org, repo, {
        number,
        updated_at: OLD,
        opened_at: OLD,
        ready_for_review_at: new Date("2026-01-01T01:00:00Z"),
      });
      await t.owner
        .insertInto("pr_commits")
        .values({ org_id: org, pr_id: pr, commit_sha: commit, position: 0, updated_at: OLD })
        .execute();
      return pr;
    };
    const withEvent = await oldPr(1, sha(71));
    const withReview = await oldPr(2, sha(72));
    const withCheck = await oldPr(3, sha(73));
    await lift(org);
    expect(await run()).toBe("done");
    expect((await fact(org, withEvent)).draft_seconds).toBeGreaterThan(3600);
    expect((await fact(org, withReview)).review_rounds).toBe(1);
    expect((await fact(org, withCheck)).ci_failures).toBe(0);
    await t.owner
      .insertInto("pr_events")
      .values({
        id: newId(),
        org_id: org,
        pr_id: withEvent,
        action: "ready_for_review",
        occurred_at: new Date("2026-01-01T01:00:00Z"),
      })
      .execute();
    await seedReview(org, withReview, { state: "changes_requested" });
    await t.owner
      .insertInto("check_runs")
      .values({
        org_id: org,
        github_check_run_id: nextId(),
        repo_id: repo,
        head_sha: sha(73),
        name: "ci",
        conclusion: "failure",
        run_attempt: 2,
      })
      .execute();
    expect(await run()).toBe("done");
    expect((await fact(org, withEvent)).draft_seconds).toBe(3600);
    expect((await fact(org, withReview)).review_rounds).toBe(2);
    expect(await fact(org, withCheck)).toMatchObject({ ci_failures: 1, ci_reruns: 1 });
  });

  it("late_pr_commits_link_updates_ci_counts_and_check_run_pr", async () => {
    // FCT-006 (R3): an old failing check run, the PR's commits arrive later
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo, { updated_at: OLD });
    await t.owner
      .insertInto("check_runs")
      .values({
        org_id: org,
        github_check_run_id: nextId(),
        repo_id: repo,
        head_sha: sha(72),
        name: "ci",
        conclusion: "failure",
        updated_at: OLD,
      })
      .execute();
    await lift(org);
    expect(await run()).toBe("done");
    expect((await fact(org, pr)).ci_failures).toBe(0);
    await t.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: sha(72), position: 0 })
      .execute();
    expect(await run()).toBe("done");
    expect((await fact(org, pr)).ci_failures).toBe(1);
    const [cr] = await chRows<{ pr_id: string | null }>(
      "SELECT pr_id FROM fact_check_run FINAL WHERE org_id = {o:UUID} AND head_sha = {s:String}",
      { o: org, s: sha(72) },
    );
    expect(cr?.pr_id).toBe(pr);
  });

  it("link_change_recopies_old_rows_of_every_source", async () => {
    // FCT-006 (R4): github_accounts.updated_at drives the re-copy of PRs, reviews, comments and pushes
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const bob = await seedPerson("bob");
    await t.owner
      .insertInto("github_accounts")
      .values({ github_user_id: 777, login: "u777", person_id: null, updated_at: OLD })
      .execute();
    const pr = await seedPr(org, repo, { github_user: 777, updated_at: OLD });
    await seedReview(org, pr, { state: "approved", user: 777, at: OLD });
    await seedComment(org, pr, { user: 777, at: OLD });
    await t.owner
      .insertInto("pushes")
      .values({
        id: newId(),
        org_id: org,
        repo_id: repo,
        delivery_id: `d-${newId()}`,
        ref: "refs/heads/main",
        before_sha: sha(1),
        after_sha: sha(2),
        pushed_at: OLD,
        pusher_github_user_id: 777,
        updated_at: OLD,
      })
      .execute();
    await lift(org);
    expect(await run()).toBe("done");
    await seedAccount(777, bob);
    expect(await run()).toBe("done");
    const persons: (string | null)[] = [];
    for (const [table, column] of [
      ["fact_pr", "author_person_id"],
      ["fact_pr_review", "reviewer_person_id"],
      ["fact_pr_review_comment", "author_person_id"],
      ["fact_push", "pusher_person_id"],
    ] as const) {
      const rows = await chRows<{ p: string | null }>(
        `SELECT ${column} AS p FROM ${table} FINAL WHERE org_id = {o:UUID} AND repo_id = {r:UUID}`,
        { o: org, r: repo },
      );
      persons.push(...rows.map((r) => r.p));
    }
    // the lift rows live in another repo, so only the four old rows match
    expect(persons).toEqual([bob, bob, bob, bob]);
  });

  it("comment_and_review_dependencies_recopy_old_rows", async () => {
    // FCT-006 (R4): thread, note session and review comment count
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo, { updated_at: OLD });
    const threadId = `th-${newId()}`;
    await t.owner
      .insertInto("pr_review_threads")
      .values({ org_id: org, github_thread_id: threadId, pr_id: pr, resolved: false, updated_at: OLD })
      .execute();
    await t.owner
      .insertInto("notes")
      .values({
        org_id: org,
        commit_sha: sha(73),
        current_version: 1,
        content: "x",
        content_sha256: "x",
        parse_status: "ok",
        updated_at: OLD,
      })
      .execute();
    const review = await seedReview(org, pr, { state: "commented", at: OLD });
    // one comment per dependency, so nothing else touches a row and the 5-minute overlap cannot re-read it by itself
    const withThread = await seedComment(org, pr, { thread: threadId, at: OLD });
    const withNote = await seedComment(org, pr, { target_commit: sha(73), session: "s9", at: OLD });
    await seedComment(org, pr, { review, at: OLD });
    await lift(org);
    expect(await run()).toBe("done");
    const read = async (comment: number): Promise<{ thread_resolved: number; agent: string }> => {
      const [row] = await chRows<{ thread_resolved: number; agent: string }>(
        "SELECT thread_resolved, agent FROM fact_pr_review_comment FINAL WHERE org_id = {o:UUID} AND comment_id = {c:Int64}",
        { o: org, c: comment },
      );
      return row ?? expect.fail("no comment row");
    };
    const count = async (): Promise<number> => {
      const [row] = await chRows<{ n: number }>(
        "SELECT comment_count AS n FROM fact_pr_review FINAL WHERE org_id = {o:UUID} AND review_id = {r:Int64}",
        { o: org, r: review },
      );
      return row?.n ?? -1;
    };
    expect(await read(withThread)).toEqual({ thread_resolved: 0, agent: "" });
    expect(await read(withNote)).toEqual({ thread_resolved: 0, agent: "" });
    expect(await count()).toBe(1);
    await t.owner
      .updateTable("pr_review_threads")
      .set({ resolved: true })
      .where("github_thread_id", "=", threadId)
      .execute();
    await t.owner
      .insertInto("note_sessions")
      .values({ org_id: org, commit_sha: sha(73), session_key: "s9", agent: "claude", model: "opus" })
      .execute();
    await seedComment(org, pr, { review });
    expect(await run()).toBe("done");
    expect((await read(withThread)).thread_resolved).toBe(1);
    expect((await read(withNote)).agent).toBe("claude");
    expect(await count()).toBe(2);
  });

  it("deployment_status_recopies_an_old_deployment", async () => {
    // FCT-006 (R4)
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const id = newId();
    await t.owner
      .insertInto("deployments")
      .values({
        id,
        org_id: org,
        repo_id: repo,
        provider: "github_deployments",
        external_id: "old",
        sha: sha(74),
        environment: "production",
        status: "pending",
        updated_at: OLD,
      })
      .execute();
    await lift(org);
    expect(await run()).toBe("done");
    await t.owner
      .insertInto("deployment_statuses")
      .values({
        org_id: org,
        github_status_id: nextId(),
        deployment_id: id,
        state: "success",
        created_at: OLD,
      })
      .execute();
    expect(await run()).toBe("done");
    const [row] = await chRows<{ status: string }>(
      "SELECT status FROM fact_deployment FINAL WHERE org_id = {o:UUID} AND deployment_id = {d:UUID}",
      { o: org, d: id },
    );
    expect(row?.status).toBe("success");
  });

  it("a_later_copy_wins_over_a_state_with_an_older_updated_at", async () => {
    // FCT-005, FCT-014 (R1): tx A starts, tx B closes the PR and commits, sync, A merges and commits (its updated_at
    // is A's start, older than B's), sync: ClickHouse FINAL must say merged
    const org = await seedOrg();
    const repo = await seedRepo(org);
    const pr = await seedPr(org, repo);
    const a = await t.owner.startTransaction().execute();
    await sql`SELECT 1`.execute(a);
    await t.owner.updateTable("pull_requests").set({ state: "closed" }).where("id", "=", pr).execute();
    expect(await run()).toBe("done");
    expect((await fact(org, pr)).state).toBe("closed");
    await a.updateTable("pull_requests").set({ state: "merged" }).where("id", "=", pr).execute();
    await a.commit().execute();
    expect(await run()).toBe("done");
    expect((await fact(org, pr)).state).toBe("merged");
    expect(await run()).toBe("done");
    expect((await fact(org, pr)).state).toBe("merged");
  });

  it("a_tombstone_never_hides_a_re_add_even_when_the_worker_clock_is_ahead", async () => {
    // FCT-007 (R2): versions come from Postgres, not from the worker's clock
    const org = await seedOrg();
    const alice = await seedPerson("alice");
    const add = async (): Promise<void> => {
      await t.owner
        .insertInto("org_memberships")
        .values({ org_id: org, person_id: alice, role: "member", role_source: "manual" })
        .execute();
    };
    await add();
    await seedNote(org, sha(75), ["s"], [["f", "s", 1]]);
    expect(await run()).toBe("done");
    await t.owner.deleteFrom("org_memberships").where("person_id", "=", alice).execute();
    await t.owner.deleteFrom("note_ranges").where("commit_sha", "=", sha(75)).execute();
    await t.owner.updateTable("notes").set({ current_version: 2 }).where("org_id", "=", org).execute();
    stores.test_clock?.set(new Date(realNow().getTime() + 120_000));
    expect(await run()).toBe("done");
    stores.test_clock?.set(null);
    expect(await chCount("org_memberships", [org])).toBe(0);
    expect(await chCount("note_ranges", [org])).toBe(0);
    await add();
    await seedNote(org, sha(75), ["s"], [["f", "s", 1]]);
    expect(await run()).toBe("done");
    expect(await chCount("org_memberships", [org])).toBe(1);
    expect(await chCount("note_ranges", [org])).toBe(1);
  });
});
