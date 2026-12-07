// T24 integration tests for the `sweep` job (every 900 s): late notes, the untracked grace period, the agent identity
// re-check, parked jobs past their deadline and the missed-webhook catch-up. Postgres and ClickHouse of the test stack;
// the one commit that needs facts lives in a local mirror made with the git CLI (argument arrays).
// Implements ADM-003, ATT-007, ATT-011, ATT-013, GH-043, PLT-006, ORG-005.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, newId, type JsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { Mirror } from "@gitai/gitops";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGithubClient } from "../src/github/index.js";
import { handler as attributionFact } from "../src/jobs/attribution_fact.js";
import { handler as sweep } from "../src/jobs/sweep.js";
import type { JobCtx, JobHandler, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const HOUR_MS = 3_600_000;

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let root: string;

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  root = mkdtempSync(join(tmpdir(), "t24-sweep-"));
});

afterAll(async () => {
  await env.drop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  clock.set(NOW);
});

function ctxFor(org: Uuid, kind: JobHandler["kind"]): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(stores.config, clock),
    mirrors_root: join(root, "mirrors"),
    log: stores.log,
    signal: new AbortController().signal,
  };
}

function run(h: JobHandler, org: Uuid, payload: JsonValue = {}): Promise<JobOutcome> {
  return h.run(ctxFor(org, h.kind), payload);
}

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  return id;
}

async function newRepo(
  org: Uuid,
  opts: { last_fetched_at?: Date | null; active?: boolean; archived?: boolean } = {},
): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("repos")
    .values({
      id,
      org_id: org,
      provider: "github",
      external_id: id,
      full_name: `acme/r-${id}`,
      url_normalized: `https://github.com/acme/r-${id}`,
      url_key: `https://github.com/acme/r-${id}`,
      last_fetched_at: opts.last_fetched_at ?? null,
      active: opts.active ?? true,
      archived: opts.archived ?? false,
    })
    .execute();
  return id;
}

async function commit(
  org: Uuid,
  repo: Uuid,
  sha: string,
  tracking: "pending" | "untracked" | "bot" | "tracked" | "automation",
  extra: { pending_since?: Date; author_email?: string; landed?: boolean; landed_at?: Date } = {},
): Promise<void> {
  await env.owner
    .insertInto("repo_commits")
    .values({
      org_id: org,
      repo_id: repo,
      commit_sha: sha,
      tracking,
      pending_since: extra.pending_since ?? null,
      author_email: extra.author_email ?? "dev@acme.test",
      committer_email: extra.author_email ?? "dev@acme.test",
      trailers: JSON.stringify([]),
      landed: extra.landed ?? true,
      landed_at: extra.landed_at ?? NOW,
      parent_count: 0,
    })
    .execute();
}

async function row(org: Uuid, sha: string) {
  return env.owner
    .selectFrom("repo_commits")
    .selectAll()
    .where("org_id", "=", org)
    .where("commit_sha", "=", sha)
    .executeTakeFirstOrThrow();
}

async function queued(org: Uuid, kind: string): Promise<(string | null)[]> {
  const rows = await env.owner
    .selectFrom("jobs")
    .select("dedupe_key")
    .where("org_id", "=", org)
    .where("kind", "=", kind)
    .where("status", "=", "queued")
    .orderBy("dedupe_key")
    .execute();
  return rows.map((r) => r.dedupe_key);
}

const sha = (c: string) => c.repeat(40);

describe("sweep", () => {
  it("grace_period_turns_pending_into_untracked (ATT-011) per org", async () => {
    const a = await newOrg("acme");
    const b = await newOrg("globex");
    const ra = await newRepo(a, { last_fetched_at: NOW });
    const rb = await newRepo(b, { last_fetched_at: NOW });
    await commit(a, ra, sha("1"), "pending", { pending_since: new Date(NOW.getTime() - 25 * HOUR_MS) });
    await commit(a, ra, sha("2"), "pending", { pending_since: new Date(NOW.getTime() - 23 * HOUR_MS) });
    await commit(a, ra, sha("3"), "pending", {
      pending_since: new Date(NOW.getTime() - 30 * HOUR_MS),
      landed: false,
    });
    await commit(b, rb, sha("1"), "pending", { pending_since: new Date(NOW.getTime() - 25 * HOUR_MS) });
    expect(await run(sweep, a)).toEqual({ kind: "done" });
    expect((await row(a, sha("1"))).tracking).toBe("untracked");
    expect((await row(a, sha("2"))).tracking).toBe("pending");
    expect((await row(a, sha("3"))).tracking).toBe("untracked");
    // facts only for landed commits; the other org is untouched (two-org isolation)
    expect(await queued(a, "attribution_fact")).toEqual([`attr:${ra}:${sha("1")}`]);
    expect((await row(b, sha("1"))).tracking).toBe("pending");
    expect(await queued(b, "attribution_fact")).toEqual([]);
    // an org setting changes the grace period
    await env.owner
      .insertInto("settings")
      .values({ org_id: b, key: "untracked_grace_hours", value: JSON.stringify(48) })
      .execute();
    await run(sweep, b);
    expect((await row(b, sha("1"))).tracking).toBe("pending");
  });

  it("sweep_finds_late_notes (ATT-013, ORG-005)", async () => {
    const home = await newOrg("acme");
    const org = await newOrg("globex");
    const repo = await newRepo(org, { last_fetched_at: NOW });
    await commit(org, repo, sha("4"), "untracked");
    await commit(org, repo, sha("5"), "bot");
    await env.owner
      .insertInto("notes")
      .values({
        org_id: home,
        commit_sha: sha("4"),
        current_version: 1,
        content: "n",
        content_sha256: "0".repeat(64),
        parse_status: "ok",
      })
      .execute();
    await run(sweep, org);
    const r = await row(org, sha("4"));
    expect([r.tracking, r.tracking_source, r.pending_since, r.bot_identity]).toEqual([
      "tracked",
      "client",
      null,
      null,
    ]);
    expect((await row(org, sha("5"))).tracking).toBe("bot");
    expect(await queued(org, "attribution_fact")).toEqual([`attr:${repo}:${sha("4")}`]);
  });

  it("sweep_reclassifies_untracked_by_new_identity (ADM-003, ATT-007)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org);
    const work = mkdtempSync(join(root, "work-"));
    const author = "acme-agent[bot]@users.noreply.github.com";
    const gitEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Acme Agent",
      GIT_AUTHOR_EMAIL: author,
      GIT_COMMITTER_NAME: "Acme Agent",
      GIT_COMMITTER_EMAIL: author,
    };
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: work, env: gitEnv, encoding: "utf8" }).trim();
    git(["init", "--quiet", "--initial-branch=main"]);
    writeFileSync(join(work, "a.ts"), "one\ntwo\nthree\nfour\n");
    git(["add", "-A"]);
    git(["commit", "--quiet", "-m", "agent work"]);
    const c = git(["rev-parse", "HEAD"]);
    await Mirror.openOrClone(join(root, "mirrors"), repo, `file://${work}`);
    await env.owner.updateTable("repos").set({ last_fetched_at: NOW }).where("id", "=", repo).execute();
    await commit(org, repo, c, "untracked", { author_email: author });
    await run(attributionFact, org, { repo_id: repo, commit_sha: c });
    const facts = async () => {
      const rs = await stores.ch.query({
        query: `SELECT commit_class, origin_kind, agent, lines FROM fact_landed_attribution FINAL
                WHERE org_id = {org:UUID} AND commit_sha = {sha:String} ORDER BY origin_kind`,
        query_params: { org, sha: c },
        format: "JSONEachRow",
      });
      return rs.json<{ commit_class: string; origin_kind: string; agent: string; lines: number }>();
    };
    expect(await facts()).toEqual([
      { commit_class: "untracked", origin_kind: "untracked", agent: "", lines: 4 },
    ]);
    const identity = newId();
    await env.owner
      .insertInto("agent_identities")
      .values({
        id: identity,
        org_id: org,
        match_kind: "author_email",
        pattern: author,
        agent: "acme-agent",
        source: "manual",
      })
      .execute();
    await run(sweep, org);
    const r = await row(org, c);
    expect([r.tracking, r.bot_identity]).toEqual(["bot", "acme-agent"]);
    expect(await queued(org, "attribution_fact")).toEqual([`attr:${repo}:${c}`]);
    await run(attributionFact, org, { repo_id: repo, commit_sha: c });
    expect(await facts()).toEqual([
      { commit_class: "bot", origin_kind: "ai", agent: "acme-agent", lines: 4 },
    ]);
    // removing the identity never demotes (SPECS 26.6 NC34)
    await env.owner
      .updateTable("agent_identities")
      .set({ enabled: false })
      .where("id", "=", identity)
      .execute();
    await run(sweep, org);
    expect((await row(org, c)).tracking).toBe("bot");
  });

  it("sweep_never_tracks_an_automation_commit_or_an_old_or_failed_note (review notes T24-R3, R4, R8)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, { last_fetched_at: NOW });
    const note = (sha: string, parse_status: "ok" | "failed") =>
      env.owner
        .insertInto("notes")
        .values({
          org_id: org,
          commit_sha: sha,
          current_version: 1,
          content: "n",
          content_sha256: "0".repeat(64),
          parse_status,
        })
        .execute();
    await commit(org, repo, sha("a"), "automation");
    await note(sha("a"), "ok");
    await commit(org, repo, sha("b"), "untracked");
    await note(sha("b"), "failed");
    // landed 40 days ago: outside the sweep's window (late_note_reconcile_days = 30)
    await commit(org, repo, sha("c"), "untracked", {
      landed_at: new Date(NOW.getTime() - 40 * 24 * HOUR_MS),
    });
    await note(sha("c"), "ok");
    await run(sweep, org);
    expect((await row(org, sha("a"))).tracking).toBe("automation");
    expect((await row(org, sha("b"))).tracking).toBe("untracked");
    expect((await row(org, sha("c"))).tracking).toBe("untracked");
    expect(await queued(org, "attribution_fact")).toEqual([]);
  });

  it("identity_added_later_reclassifies_old_untracked_commits (re-review F2, ADM-003 AC2, SPECS 26.7 NC34)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, { last_fetched_at: NOW });
    const author = "robot@acme-old.test";
    const sixtyDaysAgo = new Date(NOW.getTime() - 60 * 24 * HOUR_MS);
    await commit(org, repo, sha("d"), "untracked", { author_email: author, landed_at: sixtyDaysAgo });
    await run(sweep, org);
    expect((await row(org, sha("d"))).tracking).toBe("untracked");
    await env.owner
      .insertInto("agent_identities")
      .values({
        id: newId(),
        org_id: org,
        match_kind: "author_email",
        pattern: author,
        agent: "acme-robot",
        source: "manual",
      })
      .execute();
    await run(sweep, org);
    const r = await row(org, sha("d"));
    expect([r.tracking, r.bot_identity]).toEqual(["bot", "acme-robot"]);
  });

  it("without_an_identity_change_old_commits_are_not_rescanned (re-review F2)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, { last_fetched_at: NOW });
    await run(sweep, org); // the first sweep of the org records its identity set
    // rows that match a seeded identity but were never checked: only the recent one is in the bounded pass
    await commit(org, repo, sha("e"), "untracked", {
      author_email: "cursoragent@cursor.com",
      landed_at: new Date(NOW.getTime() - 60 * 24 * HOUR_MS),
    });
    await commit(org, repo, sha("f"), "untracked", { author_email: "cursoragent@cursor.com" });
    await run(sweep, org);
    expect((await row(org, sha("e"))).tracking).toBe("untracked");
    expect((await row(org, sha("f"))).tracking).toBe("bot");
  });

  it("untracked_automation_is_reclassified (ATT-006, ADM-003)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, { last_fetched_at: NOW });
    await commit(org, repo, sha("6"), "untracked", {
      author_email: "29139614+renovate[bot]@users.noreply.github.com",
    });
    await run(sweep, org);
    const r = await row(org, sha("6"));
    expect([r.tracking, r.bot_identity]).toEqual(["automation", null]);
    // its old untracked facts are removed by attribution_fact
    expect(await queued(org, "attribution_fact")).toEqual([`attr:${repo}:${sha("6")}`]);
  });

  it("parked_job_requeued_after_deadline (PLT-006)", async () => {
    const org = await newOrg("acme");
    const past = newId();
    const future = newId();
    for (const [id, deadline] of [
      [past, new Date(NOW.getTime() - 60_000)],
      [future, new Date(NOW.getTime() + HOUR_MS)],
    ] as const) {
      await env.owner
        .insertInto("jobs")
        .values({
          id,
          org_id: org,
          kind: "reconcile_merge",
          payload: JSON.stringify({ pr_id: newId() }),
          status: "parked",
          waiting_on: "note:x",
          deadline,
          run_after: new Date(NOW.getTime() + HOUR_MS),
        })
        .execute();
    }
    await run(sweep, org);
    const jobs = await env.owner
      .selectFrom("jobs")
      .select(["id", "status", "deadline_passed"])
      .where("org_id", "=", org)
      .where("kind", "=", "reconcile_merge")
      .execute();
    expect(jobs.find((j) => j.id === past)).toMatchObject({ status: "queued", deadline_passed: true });
    expect(jobs.find((j) => j.id === future)).toMatchObject({ status: "parked", deadline_passed: false });
  });

  it("sweep_enqueues_catch_up_repo_sync (GH-043)", async () => {
    const org = await newOrg("acme");
    const stale = await newRepo(org, { last_fetched_at: new Date(NOW.getTime() - 7 * HOUR_MS) });
    await newRepo(org, { last_fetched_at: new Date(NOW.getTime() - HOUR_MS) });
    const never = await newRepo(org, { last_fetched_at: null });
    await newRepo(org, { last_fetched_at: null, archived: true });
    await newRepo(org, { last_fetched_at: null, active: false });
    await run(sweep, org);
    expect(await queued(org, "repo_sync")).toEqual([`repo_sync:${never}`, `repo_sync:${stale}`].sort());
  });

  it("sweep_idempotent (09 section 9 item 4)", async () => {
    const org = await newOrg("acme");
    const repo = await newRepo(org, { last_fetched_at: new Date(NOW.getTime() - 7 * HOUR_MS) });
    await commit(org, repo, sha("7"), "pending", { pending_since: new Date(NOW.getTime() - 25 * HOUR_MS) });
    await commit(org, repo, sha("8"), "untracked", {
      author_email: "1+cursor[bot]@users.noreply.github.com",
    });
    await run(sweep, org);
    const snapshot = async () => ({
      commits: await env.owner
        .selectFrom("repo_commits")
        .selectAll()
        .where("org_id", "=", org)
        .orderBy("commit_sha")
        .execute(),
      jobs: await env.owner.selectFrom("jobs").selectAll().where("org_id", "=", org).orderBy("id").execute(),
      identities: await env.owner.selectFrom("agent_identities").selectAll().orderBy("id").execute(),
    });
    const first = await snapshot();
    expect(first.commits.map((c) => [c.tracking, c.bot_identity])).toEqual([
      ["untracked", null],
      ["bot", "cursor-agent"],
    ]);
    expect(first.identities.filter((i) => i.org_id === null)).toHaveLength(17);
    await run(sweep, org);
    expect(await snapshot()).toEqual(first);
  });
});
