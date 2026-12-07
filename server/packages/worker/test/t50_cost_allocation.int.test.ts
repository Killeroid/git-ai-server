// T50 integration tests for `cost_allocation` against Postgres and ClickHouse of the test stack. Notes, commits and PRs are
// rows; Claude Code cost is `fact_cc_cost`, other agents' cost is `fact_token_usage`.
// Implements MET-047, MET-048, MET-050 (and OTL-015, OTL-017 for the session join).
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { claudeSessionKey } from "@gitai/compat";
import { AppError, ch, newId, type JsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { GithubClient } from "../src/github/index.js";
import {
  allocate,
  handler,
  splitInteger,
  unlandedSpendShare,
  type SessionCost,
} from "../src/jobs/cost_allocation.js";
import type { JobCtx, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, realNow, type TestEnv } from "./support.js";

const DAY = 24 * 3600 * 1000;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let github: GithubClient;
let now: Date;
let counter = 50_000;

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  github = new GithubClient({
    app_id: "50",
    private_key_pem: PEM,
    api_base_url: "http://github.invalid",
    graphql_url: "http://github.invalid/graphql",
    git_url_template: "file:///nowhere/{full_name}.git",
    fetch: () => Promise.reject(AppError.internal("no network in this test")),
    clock,
  });
});

afterAll(async () => {
  await env.drop();
});

beforeEach(() => {
  now = realNow();
  clock.set(now);
});

// ---- rows ----------------------------------------------------------------------------------------------------------

async function newOrg(): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: "t50", slug: `t50-${id.slice(-8)}` })
    .execute();
  return id;
}

async function newRepo(org: Uuid): Promise<Uuid> {
  counter += 1;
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
  const full_name = `acme/r${String(counter)}`;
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
      url_key: `https://github.com/${full_name}`,
    })
    .execute();
  return id;
}

function sha(): string {
  return (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 40);
}

async function commit(org: Uuid, repo: Uuid, landed: boolean): Promise<string> {
  const commit_sha = sha();
  await env.owner
    .insertInto("repo_commits")
    .values({
      org_id: org,
      repo_id: repo,
      commit_sha,
      landed,
      landed_at: landed ? now : null,
      tracking: "tracked",
    })
    .execute();
  return commit_sha;
}

interface Lines {
  session_key: string;
  /** AI lines as one range per entry. */
  ranges: number[];
}

/** A note for the commit that lists the sessions with these AI line ranges. */
async function note(
  org: Uuid,
  commit_sha: string,
  sessions: { session_key: string; external_session_id?: string }[],
  lines: Lines[],
): Promise<void> {
  await env.owner
    .insertInto("notes")
    .values({
      org_id: org,
      commit_sha,
      current_version: 1,
      content: "test note",
      content_sha256: "0".repeat(64),
      parse_status: "ok",
    })
    .execute();
  for (const s of sessions) {
    await env.owner
      .insertInto("note_sessions")
      .values({
        org_id: org,
        commit_sha,
        session_key: s.session_key,
        agent: "claude",
        model: "claude-sonnet",
        external_session_id: s.external_session_id ?? null,
      })
      .execute();
  }
  for (const l of lines) {
    let start = 1;
    for (const n of l.ranges) {
      await env.owner
        .insertInto("note_ranges")
        .values({
          org_id: org,
          commit_sha,
          file_path: "src/a.ts",
          session_key: l.session_key,
          start_line: start,
          end_line: start + n - 1,
        })
        .execute();
      start += n + 5;
    }
  }
}

const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

/** Claude Code cost for an OTel session: one cost row and one token row, `age_days` old. */
async function ccCost(
  org: Uuid,
  session: string,
  cost_usd: number,
  age_days = 1,
  model = "claude-sonnet",
  email = "dev@acme.test",
): Promise<void> {
  const ts = chTime(new Date(now.getTime() - age_days * DAY));
  await ch.insertRows(stores, "fact_cc_cost", [
    { org_id: org, ts, email, session_id: session, tool: "claude_code", model, cost_usd },
    {
      org_id: org,
      ts,
      email,
      session_id: session,
      tool: "claude_code",
      model,
      input_tokens: 800,
      output_tokens: 100,
      cache_read_tokens: 60,
      cache_creation_tokens: 40,
    },
  ]);
}

async function tokenCost(
  org: Uuid,
  session_key: string,
  tool: string,
  micro: number,
  age_days = 1,
): Promise<void> {
  await ch.insertRows(stores, "fact_token_usage", [
    {
      org_id: org,
      session_id: session_key,
      model: "gpt-x",
      speed: 0,
      bucket_ts: chTime(new Date(now.getTime() - age_days * DAY)),
      emitted_seq: 1,
      received_at: chTime(now),
      tool,
      external_session_id: `ext-${session_key}`,
      input_tokens: 500,
      output_tokens: 250,
      est_cost_micro_usd: micro,
    },
  ]);
}

function run(org: Uuid, payload: JsonValue = {}): Promise<JobOutcome> {
  const ctx: JobCtx = {
    stores,
    job: { id: newId(), org_id: org, kind: "cost_allocation" },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root: "/nonexistent",
    log: stores.log,
    signal: new AbortController().signal,
  };
  return handler.run(ctx, payload);
}

const commitCostRow = z.object({
  repo_id: z.string(),
  commit_sha: z.string(),
  pr_id: z.string().nullable(),
  session_key: z.string(),
  model: z.string(),
  share: z.number(),
  cost_usd: z.number(),
  tokens: z.coerce.number(),
  landed: z.number(),
});
type CommitCostRow = z.infer<typeof commitCostRow>;

async function commitCosts(org: Uuid): Promise<CommitCostRow[]> {
  const res = await stores.ch.query({
    query:
      "SELECT * EXCEPT (org_id, computed_at) FROM fact_commit_cost FINAL WHERE org_id = {org:UUID} ORDER BY commit_sha, session_key, model",
    query_params: { org },
    format: "JSONEachRow",
  });
  return z.array(commitCostRow).parse(await res.json());
}

async function physicalRows(table: string, org: Uuid): Promise<number> {
  const res = await stores.ch.query({
    query: `SELECT count() AS n FROM ${table} WHERE org_id = {org:UUID}`,
    query_params: { org },
    format: "JSONEachRow",
  });
  return z.array(z.object({ n: z.coerce.number() })).parse(await res.json())[0]?.n ?? 0;
}

const sessionRow = z.object({
  session_key: z.string(),
  external_session_id: z.string(),
  tool: z.string(),
  model: z.string(),
  cost_usd: z.number(),
  input_tokens: z.coerce.number(),
  output_tokens: z.coerce.number(),
  cache_read_tokens: z.coerce.number(),
  cache_creation_tokens: z.coerce.number(),
});

async function sessionCosts(org: Uuid): Promise<z.infer<typeof sessionRow>[]> {
  const res = await stores.ch.query({
    query:
      "SELECT session_key, external_session_id, tool, model, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens FROM fact_session_cost FINAL WHERE org_id = {org:UUID} ORDER BY session_key, model",
    query_params: { org },
    format: "JSONEachRow",
  });
  return z.array(sessionRow).parse(await res.json());
}

// ---- pure ----------------------------------------------------------------------------------------------------------

describe("allocation arithmetic", () => {
  it("split_integer_sums_exactly", () => {
    for (const [total, weights] of [
      [1000, [30, 10]],
      [7, [1, 1, 1]],
      [0, [3, 5]],
      [10, [0, 0]],
    ] as const) {
      const parts = splitInteger(total, weights);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(weights.every((w) => w === 0) ? 0 : total);
    }
    expect(splitInteger(1000, [30, 10])).toEqual([750, 250]);
  });

  it("allocate_skips_commits_without_a_repo", () => {
    const s: SessionCost = {
      session_key: "s_1",
      external_session_id: "",
      person_id: null,
      tool: "claude",
      model: "m",
      cost_usd: 10,
      input_tokens: 100,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      first_ts: "2026-01-01 00:00:00.000",
      last_ts: "2026-01-01 00:00:00.000",
    };
    const rows = allocate(
      [s],
      [
        { session_key: "s_1", commit_sha: "a", lines: 30 },
        { session_key: "s_1", commit_sha: "b", lines: 10 },
      ],
      new Map([
        ["a", { repo_id: "r", landed: true, pr_id: null, landed_prs: [], merged_prs: [] }],
        ["b", { repo_id: null, landed: false, pr_id: null, landed_prs: [], merged_prs: [] }],
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cost_usd).toBeCloseTo(7.5, 9);
  });
});

// ---- the job -------------------------------------------------------------------------------------------------------

describe("cost_allocation", () => {
  it("allocation_by_ai_lines", async () => {
    // MET-047: 10 USD, 30 AI lines in commit A and 10 in commit B
    const org = await newOrg();
    const repo = await newRepo(org);
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const a = await commit(org, repo, true);
    const b = await commit(org, repo, false);
    await note(
      org,
      a,
      [{ session_key: key, external_session_id: uuid }],
      [{ session_key: key, ranges: [20, 10] }],
    );
    await note(
      org,
      b,
      [{ session_key: key, external_session_id: uuid }],
      [{ session_key: key, ranges: [10] }],
    );
    await ccCost(org, uuid, 10);

    expect(await run(org)).toEqual({ kind: "done" });
    const rows = await commitCosts(org);
    const byCommit = new Map(rows.map((r) => [r.commit_sha, r]));
    expect(rows).toHaveLength(2);
    expect(byCommit.get(a)?.cost_usd).toBeCloseTo(7.5, 9);
    expect(byCommit.get(b)?.cost_usd).toBeCloseTo(2.5, 9);
    expect(byCommit.get(a)?.share).toBeCloseTo(0.75, 9);
    expect(byCommit.get(a)?.landed).toBe(1);
    expect(byCommit.get(b)?.landed).toBe(0);
    // tokens (800 + 100 + 60 + 40 = 1000) split the same way
    expect(byCommit.get(a)?.tokens).toBe(750);
    expect(byCommit.get(b)?.tokens).toBe(250);
    const [session] = await sessionCosts(org);
    expect(session).toMatchObject({
      session_key: key,
      external_session_id: uuid,
      model: "claude-sonnet",
      input_tokens: 800,
    });
    expect(session?.cost_usd).toBeCloseTo(10, 9);

    // rerun: nothing is written and the same rows read back
    const before = [
      await physicalRows("fact_commit_cost", org),
      await physicalRows("fact_session_cost", org),
    ];
    clock.set(new Date(now.getTime() + 60_000));
    expect(await run(org)).toEqual({ kind: "done" });
    expect([
      await physicalRows("fact_commit_cost", org),
      await physicalRows("fact_session_cost", org),
    ]).toEqual(before);
    expect(await commitCosts(org)).toEqual(rows);
  });

  it("note_change_replaces_and_deletes_rows", async () => {
    const org = await newOrg();
    const repo = await newRepo(org);
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const a = await commit(org, repo, true);
    const b = await commit(org, repo, true);
    await note(
      org,
      a,
      [{ session_key: key, external_session_id: uuid }],
      [{ session_key: key, ranges: [30] }],
    );
    await note(
      org,
      b,
      [{ session_key: key, external_session_id: uuid }],
      [{ session_key: key, ranges: [10] }],
    );
    await ccCost(org, uuid, 10);
    await run(org);
    expect(await commitCosts(org)).toHaveLength(2);

    // commit B's note is replaced by one without the session: the whole cost goes to A, B's row is gone
    await env.owner.deleteFrom("note_ranges").where("commit_sha", "=", b).execute();
    clock.set(new Date(now.getTime() + 60_000));
    await run(org);
    const rows = await commitCosts(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ commit_sha: a, tokens: 1000 });
    expect(rows[0]?.cost_usd).toBeCloseTo(10, 9);
  });

  it("no_lines_no_allocation", async () => {
    // MET-047 criterion 2: a session with no AI lines in any note gets no commit rows (its session cost is still known)
    const org = await newOrg();
    const repo = await newRepo(org);
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const a = await commit(org, repo, true);
    await note(org, a, [{ session_key: key, external_session_id: uuid }], []);
    await ccCost(org, uuid, 3);
    await run(org);
    expect(await commitCosts(org)).toEqual([]);
    expect((await sessionCosts(org)).map((s) => s.session_key)).toEqual([key]);
  });

  it("pr_cost_sums_sessions", async () => {
    // MET-048: three landed commits of one merged PR carry 4.10, 5.80 and 1.90 USD from three sessions
    const org = await newOrg();
    const repo = await newRepo(org);
    const pr = newId();
    await env.owner
      .insertInto("pull_requests")
      .values({
        id: pr,
        org_id: org,
        repo_id: repo,
        number: 7,
        external_id: "pr-7",
        title: "t50",
        base_ref: "main",
        head_ref: "feature",
        state: "merged",
        opened_at: new Date(now.getTime() - 3 * DAY),
        merged_at: now,
      })
      .execute();
    for (const cost of [4.1, 5.8, 1.9]) {
      const uuid = randomUUID();
      const key = claudeSessionKey(uuid);
      const c = await commit(org, repo, true);
      await note(
        org,
        c,
        [{ session_key: key, external_session_id: uuid }],
        [{ session_key: key, ranges: [12] }],
      );
      await env.owner
        .insertInto("pr_landed_commits")
        .values({ org_id: org, pr_id: pr, commit_sha: c })
        .execute();
      await ccCost(org, uuid, cost);
    }
    await run(org);
    const rows = await commitCosts(org);
    expect(rows.every((r) => r.pr_id === pr)).toBe(true);
    expect(new Set(rows.map((r) => r.session_key)).size).toBe(3);
    expect(rows.reduce((a, r) => a + r.cost_usd, 0)).toBeCloseTo(11.8, 9);
  });

  it("open_pr_head_commits_carry_the_pr", async () => {
    const org = await newOrg();
    const repo = await newRepo(org);
    const pr = newId();
    await env.owner
      .insertInto("pull_requests")
      .values({
        id: pr,
        org_id: org,
        repo_id: repo,
        number: 8,
        external_id: "pr-8",
        title: "open",
        base_ref: "main",
        head_ref: "wip",
        state: "open",
        opened_at: now,
      })
      .execute();
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const c = await commit(org, repo, false);
    await note(
      org,
      c,
      [{ session_key: key, external_session_id: uuid }],
      [{ session_key: key, ranges: [5] }],
    );
    await env.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: c, position: 0 })
      .execute();
    await ccCost(org, uuid, 2);
    await run(org);
    expect((await commitCosts(org))[0]).toMatchObject({ pr_id: pr, landed: 0 });
  });

  it("unlanded_sessions", async () => {
    // MET-050: 60 USD whose lines landed and 40 USD whose lines are only on an unmerged branch, all older than 14 days
    const org = await newOrg();
    const repo = await newRepo(org);
    const landedCommit = await commit(org, repo, true);
    const branchCommit = await commit(org, repo, false);
    const u1 = randomUUID();
    const u2 = randomUUID();
    const u3 = randomUUID();
    const k = [u1, u2, u3].map((u) => claudeSessionKey(u));
    await note(
      org,
      landedCommit,
      [
        { session_key: k[0] ?? "", external_session_id: u1 },
        { session_key: k[1] ?? "", external_session_id: u2 },
      ],
      [
        { session_key: k[0] ?? "", ranges: [10] },
        { session_key: k[1] ?? "", ranges: [10] },
      ],
    );
    await note(
      org,
      branchCommit,
      [{ session_key: k[2] ?? "", external_session_id: u3 }],
      [{ session_key: k[2] ?? "", ranges: [10] }],
    );
    await ccCost(org, u1, 35, 20);
    await ccCost(org, u2, 25, 20);
    await ccCost(org, u3, 40, 20);
    // a session younger than the settle period is not counted at all
    const young = randomUUID();
    const youngKey = claudeSessionKey(young);
    const youngCommit = await commit(org, repo, false);
    await note(
      org,
      youngCommit,
      [{ session_key: youngKey, external_session_id: young }],
      [{ session_key: youngKey, ranges: [4] }],
    );
    await ccCost(org, young, 100, 2);

    await run(org);
    const m38 = await unlandedSpendShare(stores, org, now, 14);
    expect(m38.total_usd).toBeCloseTo(100, 9);
    expect(m38.unlanded_usd).toBeCloseTo(40, 9);
    expect(m38.share).toBeCloseTo(0.4, 9);

    // nothing is old enough yet: null, never 0
    expect((await unlandedSpendShare(stores, org, new Date(now.getTime() - 30 * DAY), 14)).share).toBeNull();
    // once the young session passes 14 days it counts (its lines are still unlanded)
    const later = await unlandedSpendShare(stores, org, new Date(now.getTime() + 13 * DAY), 14);
    expect(later.share).toBeCloseTo(140 / 200, 9);
  });

  it("other_agents_use_token_usage_and_claude_never_both", async () => {
    // OTL-015: Cursor is priced from fact_token_usage; Claude Code only from OTel, its token usage is not priced again
    const org = await newOrg();
    const repo = await newRepo(org);
    const uuid = randomUUID();
    const ccKey = claudeSessionKey(uuid);
    const c = await commit(org, repo, true);
    await note(
      org,
      c,
      [{ session_key: ccKey, external_session_id: uuid }, { session_key: "s_cursor1" }],
      [
        { session_key: ccKey, ranges: [10] },
        { session_key: "s_cursor1", ranges: [10] },
      ],
    );
    await ccCost(org, uuid, 4);
    await tokenCost(org, "s_cursor1", "cursor", 2_500_000);
    await tokenCost(org, ccKey, "claude", 9_000_000);
    await run(org);
    const sessions = await sessionCosts(org);
    expect(sessions.map((s) => s.session_key).sort()).toEqual([ccKey, "s_cursor1"].sort());
    expect(sessions.find((s) => s.session_key === "s_cursor1")?.cost_usd).toBeCloseTo(2.5, 9);
    expect(sessions.find((s) => s.session_key === ccKey)?.cost_usd).toBeCloseTo(4, 9);
    expect((await commitCosts(org)).reduce((a, r) => a + r.cost_usd, 0)).toBeCloseTo(6.5, 9);
  });

  it("session_joins_by_the_notes_external_id", async () => {
    // OTL-017: the note's external_session_id decides the session key even when it is not the derived one
    const org = await newOrg();
    const repo = await newRepo(org);
    const uuid = randomUUID();
    const c = await commit(org, repo, true);
    await note(
      org,
      c,
      [{ session_key: "s_custom_key", external_session_id: uuid }],
      [{ session_key: "s_custom_key", ranges: [3] }],
    );
    await ccCost(org, uuid, 1.25);
    await run(org);
    expect((await commitCosts(org))[0]).toMatchObject({ session_key: "s_custom_key", commit_sha: c });
  });

  it("old_sessions_outside_the_window_are_not_touched", async () => {
    const org = await newOrg();
    const uuid = randomUUID();
    await ccCost(org, uuid, 9, 100);
    await run(org);
    expect(await sessionCosts(org)).toEqual([]);
  });

  it("rejects_a_payload_and_a_missing_org", async () => {
    const org = await newOrg();
    expect((await run(org, { x: 1 })).kind).toBe("fail");
    const ctx: JobCtx = {
      stores,
      job: { id: newId(), org_id: null, kind: "cost_allocation" },
      attempt: 0,
      deadline_passed: false,
      github,
      mirrors_root: "/nonexistent",
      log: stores.log,
      signal: new AbortController().signal,
    };
    expect((await handler.run(ctx, {})).kind).toBe("fail");
  });
});

// ---- review fixes (M1, M2) -----------------------------------------------------------------------------------------

async function pullRequest(org: Uuid, repo: Uuid, number: number, state: "merged" | "open"): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("pull_requests")
    .values({
      id,
      org_id: org,
      repo_id: repo,
      number,
      external_id: `pr-${String(number)}-${id.slice(-6)}`,
      title: "t50",
      base_ref: "main",
      head_ref: "feature",
      state,
      opened_at: new Date(now.getTime() - 3 * DAY),
      merged_at: state === "merged" ? now : null,
    })
    .execute();
  return id;
}

const sumCost = (rows: CommitCostRow[]): number => rows.reduce((a, r) => a + r.cost_usd, 0);

describe("cost_allocation review fixes", () => {
  it("late_note_with_a_differing_key_replaces_the_derived_key_rows", async () => {
    // M1: first keyed by the derived key (no note yet), later by the note's own key: only the new key stays
    const org = await newOrg();
    const repo = await newRepo(org);
    const uuid = randomUUID();
    await ccCost(org, uuid, 10);
    await run(org);
    expect((await sessionCosts(org)).map((s) => s.session_key)).toEqual([claudeSessionKey(uuid)]);

    const c = await commit(org, repo, true);
    await note(
      org,
      c,
      [{ session_key: "s_late_key", external_session_id: uuid }],
      [{ session_key: "s_late_key", ranges: [8] }],
    );
    clock.set(new Date(now.getTime() + 60_000));
    await run(org);
    const sessions = await sessionCosts(org);
    expect(sessions.map((s) => s.session_key)).toEqual(["s_late_key"]);
    expect(sessions.reduce((a, s) => a + s.cost_usd, 0)).toBeCloseTo(10, 9);
    const rows = await commitCosts(org);
    expect(rows.map((r) => r.session_key)).toEqual(["s_late_key"]);
    expect(sumCost(rows)).toBeCloseTo(10, 9);

    // a rerun is a no-op
    const before = [
      await physicalRows("fact_commit_cost", org),
      await physicalRows("fact_session_cost", org),
    ];
    clock.set(new Date(now.getTime() + 120_000));
    await run(org);
    expect([
      await physicalRows("fact_commit_cost", org),
      await physicalRows("fact_session_cost", org),
    ]).toEqual(before);
  });

  it("pr_cost_equals_session_cost_for_merge_squash_and_rebase", async () => {
    // M2: the PR's cost is the session's whole cost whatever the merge method; originals of a squash or rebase carry none
    const org = await newOrg();
    const repo = await newRepo(org);
    const shapes = [
      { name: "merge", originals: 0, landed: 2 },
      { name: "squash", originals: 2, landed: 1 },
      { name: "rebase", originals: 2, landed: 2 },
    ];
    let n = 100;
    for (const shape of shapes) {
      n += 1;
      const pr = await pullRequest(org, repo, n, "merged");
      const uuid = randomUUID();
      const key = claudeSessionKey(uuid);
      const session = [{ session_key: key, external_session_id: uuid }];
      for (let i = 0; i < shape.originals; i += 1) {
        const o = await commit(org, repo, false);
        await note(org, o, session, [{ session_key: key, ranges: [10 * (i + 1)] }]);
        await env.owner
          .insertInto("pr_commits")
          .values({ org_id: org, pr_id: pr, commit_sha: o, position: i })
          .execute();
      }
      for (let i = 0; i < shape.landed; i += 1) {
        const l = await commit(org, repo, true);
        const lines = shape.originals === 0 ? 10 * (i + 1) : 30 / shape.landed;
        await note(org, l, session, [{ session_key: key, ranges: [lines] }]);
        await env.owner
          .insertInto("pr_landed_commits")
          .values({ org_id: org, pr_id: pr, commit_sha: l })
          .execute();
        if (shape.originals === 0) {
          await env.owner
            .insertInto("pr_commits")
            .values({ org_id: org, pr_id: pr, commit_sha: l, position: i })
            .execute();
        }
      }
      await ccCost(org, uuid, 12);
      await run(org);
      const rows = (await commitCosts(org)).filter((r) => r.session_key === key);
      const onPr = rows.filter((r) => r.pr_id === pr);
      expect(sumCost(onPr), shape.name).toBeCloseTo(12, 9);
      expect(sumCost(rows), `${shape.name} loses nothing`).toBeCloseTo(12, 9);
      expect(rows.length, shape.name).toBe(shape.landed);
      expect(
        rows.every((r) => r.landed === 1),
        shape.name,
      ).toBe(true);
    }
  });

  it("originals_stay_when_no_landed_commit_carries_the_session", async () => {
    // a merged PR whose session lives only on its originals (nothing landed carries it): the cost stays on them
    const org = await newOrg();
    const repo = await newRepo(org);
    const pr = await pullRequest(org, repo, 300, "merged");
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const o = await commit(org, repo, false);
    await note(
      org,
      o,
      [{ session_key: key, external_session_id: uuid }],
      [{ session_key: key, ranges: [10] }],
    );
    await env.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: o, position: 0 })
      .execute();
    await ccCost(org, uuid, 5);
    await run(org);
    const rows = await commitCosts(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ commit_sha: o, landed: 0 });
    expect(rows[0]?.cost_usd).toBeCloseTo(5, 9);
  });

  it("squash_rows_of_the_originals_are_deleted_when_the_landed_note_arrives", async () => {
    const org = await newOrg();
    const repo = await newRepo(org);
    const pr = await pullRequest(org, repo, 301, "merged");
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const session = [{ session_key: key, external_session_id: uuid }];
    const o = await commit(org, repo, false);
    await note(org, o, session, [{ session_key: key, ranges: [10] }]);
    await env.owner
      .insertInto("pr_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: o, position: 0 })
      .execute();
    await ccCost(org, uuid, 6);
    await run(org);
    expect((await commitCosts(org)).map((r) => r.commit_sha)).toEqual([o]);
    const squash = await commit(org, repo, true);
    await note(org, squash, session, [{ session_key: key, ranges: [10] }]);
    await env.owner
      .insertInto("pr_landed_commits")
      .values({ org_id: org, pr_id: pr, commit_sha: squash })
      .execute();
    clock.set(new Date(now.getTime() + 60_000));
    await run(org);
    const rows = await commitCosts(org);
    expect(rows.map((r) => r.commit_sha)).toEqual([squash]);
    expect(rows[0]).toMatchObject({ pr_id: pr, landed: 1 });
    expect(rows[0]?.cost_usd).toBeCloseTo(6, 9);
  });
});

// ---- T35F1: notes across orgs (docs/questions/T50-q2.md, owner decision of 2026-12-05; SPECS ORG-005) -----------------------
// The commit is in org A's repo; the note is stored under org B (the uploader's home org). `cost_allocation` of org A finds
// it through `note_for_commit` and writes rows to org A only.

/** A note stored under `noteOrg` for a commit of another org, with an explicit age (D9 picks the newest). */
async function noteUnder(
  noteOrg: Uuid,
  commit_sha: string,
  ranges: { session_key: string; lines: number }[],
  age_ms = 0,
): Promise<void> {
  const created_at = new Date(now.getTime() - age_ms);
  await env.owner
    .insertInto("notes")
    .values({
      org_id: noteOrg,
      commit_sha,
      current_version: 1,
      content: "test note",
      content_sha256: "0".repeat(64),
      parse_status: "ok",
      created_at,
    })
    .execute();
  let start = 1;
  for (const r of ranges) {
    await env.owner
      .insertInto("note_ranges")
      .values({
        org_id: noteOrg,
        commit_sha,
        file_path: "src/a.ts",
        session_key: r.session_key,
        start_line: start,
        end_line: start + r.lines - 1,
      })
      .execute();
    start += r.lines + 5;
  }
}

describe("cost_allocation across orgs (T35F1, ORG-005)", () => {
  it("a_session_whose_only_note_is_under_org_b_gets_commit_rows_in_org_a", async () => {
    const a = await newOrg();
    const b = await newOrg();
    const repo = await newRepo(a);
    const uuid = randomUUID();
    const key = claudeSessionKey(uuid);
    const c1 = await commit(a, repo, true);
    const c2 = await commit(a, repo, true);
    await noteUnder(b, c1, [{ session_key: key, lines: 30 }]);
    await noteUnder(b, c2, [{ session_key: key, lines: 10 }]);
    await ccCost(a, uuid, 10);
    // org B has a session of its own and a commit of its own: A's job must not touch them
    const repoB = await newRepo(b);
    const cb = await commit(b, repoB, true);
    const keyB = `s_${randomUUID().slice(0, 14)}`;
    await note(b, cb, [{ session_key: keyB }], [{ session_key: keyB, ranges: [5] }]);
    await tokenCost(b, keyB, "codex", 2_000_000);

    expect(await run(a)).toEqual({ kind: "done" });
    const rows = await commitCosts(a);
    expect(rows.map((r) => r.commit_sha).sort()).toEqual([c1, c2].sort());
    const byCommit = new Map(rows.map((r) => [r.commit_sha, r]));
    expect(byCommit.get(c1)?.cost_usd).toBeCloseTo(7.5, 9);
    expect(byCommit.get(c2)?.cost_usd).toBeCloseTo(2.5, 9);
    expect(byCommit.get(c1)).toMatchObject({ repo_id: repo, session_key: key, landed: 1 });
    expect(await sessionCosts(a)).toHaveLength(1);
    // org B: nothing was written for it by A's job
    expect(await physicalRows("fact_commit_cost", b)).toBe(0);
    expect(await physicalRows("fact_session_cost", b)).toBe(0);
    // and no org-B data is copied into org A: A's rows name only A's repo and A's session
    expect(new Set(rows.map((r) => r.repo_id))).toEqual(new Set([repo]));
    expect((await sessionCosts(a)).map((s) => s.session_key)).toEqual([key]);

    // B's own job still works on B's own data, and writes to B only
    expect(await run(b)).toEqual({ kind: "done" });
    expect((await commitCosts(b)).map((r) => r.commit_sha)).toEqual([cb]);
    expect(await commitCosts(a)).toEqual(rows);
  });

  it("run_twice_changes_nothing_for_a_cross_org_note", async () => {
    const a = await newOrg();
    const b = await newOrg();
    const repo = await newRepo(a);
    const key = `s_${randomUUID().slice(0, 14)}`;
    const c1 = await commit(a, repo, true);
    await noteUnder(b, c1, [{ session_key: key, lines: 12 }]);
    await tokenCost(a, key, "codex", 4_000_000);
    expect(await run(a)).toEqual({ kind: "done" });
    const rows = await commitCosts(a);
    expect(rows).toHaveLength(1);
    const before = [await physicalRows("fact_commit_cost", a), await physicalRows("fact_session_cost", a)];
    clock.set(new Date(now.getTime() + 60_000));
    expect(await run(a)).toEqual({ kind: "done" });
    expect([await physicalRows("fact_commit_cost", a), await physicalRows("fact_session_cost", a)]).toEqual(
      before,
    );
    expect(await commitCosts(a)).toEqual(rows);
  });

  it("the_newest_note_wins_across_orgs_as_in_note_for_commit", async () => {
    // org A's own note lists session S; org B's newer note for the same commit lists only T: the current note is B's
    const a = await newOrg();
    const b = await newOrg();
    const repo = await newRepo(a);
    const s = `s_${randomUUID().slice(0, 14)}`;
    const t = `s_${randomUUID().slice(0, 14)}`;
    const c1 = await commit(a, repo, true);
    await noteUnder(a, c1, [{ session_key: s, lines: 10 }], 3_600_000);
    await noteUnder(b, c1, [{ session_key: t, lines: 10 }], 0);
    await tokenCost(a, s, "codex", 1_000_000);
    await tokenCost(a, t, "codex", 3_000_000);
    expect(await run(a)).toEqual({ kind: "done" });
    const rows = await commitCosts(a);
    expect(rows.map((r) => r.session_key)).toEqual([t]);
    expect(rows[0]?.cost_usd).toBeCloseTo(3, 9);
  });

  it("a_commit_that_is_not_in_org_a_gets_no_rows_even_if_org_b_has_a_note", async () => {
    // ORG-005 criterion 3: a note is only used for an org that has the commit in a repo (or its own note)
    const a = await newOrg();
    const b = await newOrg();
    const repoB = await newRepo(b);
    const key = `s_${randomUUID().slice(0, 14)}`;
    const cb = await commit(b, repoB, true);
    await noteUnder(b, cb, [{ session_key: key, lines: 10 }]);
    await tokenCost(a, key, "codex", 1_000_000);
    expect(await run(a)).toEqual({ kind: "done" });
    expect(await commitCosts(a)).toEqual([]);
    expect(await physicalRows("fact_commit_cost", b)).toBe(0);
  });

  it("synthetic_5000_commits_cross_org_run_time", async () => {
    // Measurement only (no timing assertion): 5,000 commits of org A, every note under org B, 500 sessions, two sessions
    // per commit; the run time and row counts go to the test output.
    const a = await newOrg();
    const b = await newOrg();
    const repo = await newRepo(a);
    const commits = 5_000;
    const sessions = 500;
    const keys = Array.from({ length: sessions }, () => `s_${randomUUID().slice(0, 14)}`);
    const shas = Array.from({ length: commits }, sha);
    const part = 1_000;
    for (let i = 0; i < commits; i += part) {
      const slice = shas.slice(i, i + part);
      await env.owner
        .insertInto("repo_commits")
        .values(
          slice.map((commit_sha) => ({
            org_id: a,
            repo_id: repo,
            commit_sha,
            landed: true,
            landed_at: now,
            tracking: "tracked",
          })),
        )
        .execute();
      await env.owner
        .insertInto("notes")
        .values(
          slice.map((commit_sha) => ({
            org_id: b,
            commit_sha,
            current_version: 1,
            content: "test note",
            content_sha256: "0".repeat(64),
            parse_status: "ok",
          })),
        )
        .execute();
      await env.owner
        .insertInto("note_ranges")
        .values(
          slice.flatMap((commit_sha, j) =>
            [0, 1].map((k) => ({
              org_id: b,
              commit_sha,
              file_path: "src/a.ts",
              session_key: keys[(i + j + k * 7) % sessions] ?? "",
              start_line: 1 + k * 20,
              end_line: 10 + k * 20,
            })),
          ),
        )
        .execute();
    }
    await ch.insertRows(
      stores,
      "fact_token_usage",
      keys.map((session_key) => ({
        org_id: a,
        session_id: session_key,
        model: "gpt-x",
        speed: 0,
        bucket_ts: chTime(new Date(now.getTime() - DAY)),
        emitted_seq: 1,
        received_at: chTime(now),
        tool: "codex",
        external_session_id: `ext-${session_key}`,
        input_tokens: 500,
        output_tokens: 250,
        est_cost_micro_usd: 1_000_000,
      })),
    );
    const started = performance.now();
    expect(await run(a)).toEqual({ kind: "done" });
    const first_ms = Math.round(performance.now() - started);
    const rows = await commitCosts(a);
    clock.set(new Date(now.getTime() + 60_000));
    const second_started = performance.now();
    expect(await run(a)).toEqual({ kind: "done" });
    const second_ms = Math.round(performance.now() - second_started);
    process.stdout.write(
      `T35F1 synthetic run: commits=${String(commits)} sessions=${String(sessions)} commit_rows=${String(rows.length)} first_run_ms=${String(first_ms)} second_run_ms=${String(second_ms)}\n`,
    );
    expect(rows).toHaveLength(commits * 2);
    expect(sumCost(rows)).toBeCloseTo(sessions, 6);
    expect(await commitCosts(a)).toEqual(rows);
    expect(await physicalRows("fact_commit_cost", b)).toBe(0);
  }, 240_000);
});
