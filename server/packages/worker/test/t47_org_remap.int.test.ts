// T47 integration tests for `org_remap` (ORG-013) and `platform_rollup` (ORG-012) against real Postgres, ClickHouse and Azurite.
// Implements ORG-012, ORG-013.
import { AppError, newId, sql, type JsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createGithubClient } from "../src/github/index.js";
import { handler as orgRemap } from "../src/jobs/org_remap.js";
import { handler as platformRollup } from "../src/jobs/platform_rollup.js";
import type { JobCtx, JobHandler, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
const orgs: Uuid[] = [];
const repoIds: Uuid[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
});

afterAll(async () => {
  for (const o of orgs) {
    for (const t of [
      "fact_pr",
      "fact_pr_snapshot",
      "fact_pr_final",
      "fact_push",
      "fact_committed",
      "fact_rewrite_committed",
      "fact_checkpoint",
      "gitai_events_raw",
      "repo_commits",
      "fact_landed_attribution",
    ]) {
      await stores.ch.command({
        query: `DELETE FROM gitai.${t} WHERE org_id = {o:UUID}`,
        query_params: { o },
      });
    }
  }
  await env.drop();
});

function ctxFor(kind: JobHandler["kind"]): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: null, kind },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(stores.config, clock),
    mirrors_root: "",
    log: stores.log,
    signal: new AbortController().signal,
  };
}

const run = (h: JobHandler, payload: JsonValue): Promise<JobOutcome> => h.run(ctxFor(h.kind), payload);

async function newOrg(slug: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}` })
    .execute();
  orgs.push(id);
  return id;
}

const sha = (c: string): string => c.repeat(40);
const TS = "2026-11-10 12:00:00.000";

interface RepoWorld {
  installation: Uuid;
  external: string;
  repo: Uuid;
  url: string;
  pr: Uuid;
  commit: string;
  early: string;
  comment: number;
}

/** An installation with one repo and a row in every repo-scoped table, all in `org`. */
async function repoWorld(org: Uuid, label: string): Promise<RepoWorld> {
  const installation = newId();
  const external = `inst-${installation}`;
  const repo = newId();
  const pr = newId();
  const push = newId();
  const deployment = newId();
  const delivery = `del-${repo}`;
  const early = `early-${repo}`;
  const comment = Math.floor(Math.random() * 1e9);
  const url = `https://github.com/acme/${label}-${repo.slice(-6)}`;
  const c = label === "moving" ? "a" : label === "staying" ? "e" : "f";
  const hash = (n: string): string => repo.replaceAll("-", "") + n.repeat(32);
  repoIds.push(repo);
  const one = async (query: ReturnType<typeof sql>): Promise<void> => {
    await query.execute(env.owner);
  };
  await one(
    sql`INSERT INTO git_installations (id, org_id, provider, external_id, account_login) VALUES (${installation}, ${org}, 'github', ${external}, ${label})`,
  );
  await one(
    sql`INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key, installation_id) VALUES (${repo}, ${org}, 'github', ${`r-${repo}`}, ${`acme/${label}`}, ${url}, ${url.toLowerCase()}, ${installation})`,
  );
  await one(
    sql`INSERT INTO repo_aliases (org_id, repo_id, url_key, source) VALUES (${org}, ${repo}, ${`${url.toLowerCase()}-alias`}, 'manual')`,
  );
  await one(
    sql`INSERT INTO repo_commits (org_id, repo_id, commit_sha, landed, landed_at) VALUES (${org}, ${repo}, ${sha(c)}, true, now())`,
  );
  await one(
    sql`INSERT INTO pull_requests (id, org_id, repo_id, external_id, number, state, base_ref, head_ref, head_sha, opened_at, ai_share_peak) VALUES (${pr}, ${org}, ${repo}, ${`pr-${pr}`}, 1, 'merged', 'main', 'f', ${sha("b")}, now(), 0.5)`,
  );
  await one(
    sql`INSERT INTO pr_events (id, org_id, pr_id, action, occurred_at) VALUES (${newId()}, ${org}, ${pr}, 'opened', now())`,
  );
  await one(
    sql`INSERT INTO pr_reviews (org_id, pr_id, github_review_id, state) VALUES (${org}, ${pr}, ${Math.floor(Math.random() * 1e9)}, 'approved')`,
  );
  await one(
    sql`INSERT INTO pr_review_threads (org_id, pr_id, github_thread_id) VALUES (${org}, ${pr}, ${`t-${pr}`})`,
  );
  await one(
    sql`INSERT INTO pr_review_comments (org_id, pr_id, github_comment_id, commit_id, path, github_created_at) VALUES (${org}, ${pr}, ${comment}, ${sha("c")}, 'a.ts', now())`,
  );
  await one(
    sql`INSERT INTO pr_commits (org_id, pr_id, commit_sha, position) VALUES (${org}, ${pr}, ${sha(c)}, 0)`,
  );
  await one(sql`INSERT INTO pr_landed_commits (org_id, pr_id, commit_sha) VALUES (${org}, ${pr}, ${sha(c)})`);
  await one(
    sql`INSERT INTO check_runs (org_id, repo_id, github_check_run_id, head_sha, name) VALUES (${org}, ${repo}, ${Math.floor(Math.random() * 1e9)}, ${sha("b")}, 'ci')`,
  );
  await one(
    sql`INSERT INTO pushes (id, org_id, repo_id, delivery_id, ref, before_sha, after_sha, pushed_at) VALUES (${push}, ${org}, ${repo}, ${delivery}, 'refs/heads/main', ${sha("0")}, ${sha(c)}, now())`,
  );
  await one(sql`INSERT INTO push_commits (org_id, push_id, commit_sha) VALUES (${org}, ${push}, ${sha(c)})`);
  await one(
    sql`INSERT INTO deployments (id, org_id, repo_id, provider, environment, sha) VALUES (${deployment}, ${org}, ${repo}, 'github_deployments', 'production', ${sha(c)})`,
  );
  await one(
    sql`INSERT INTO deployment_statuses (org_id, deployment_id, github_status_id, state, created_at) VALUES (${org}, ${deployment}, ${Math.floor(Math.random() * 1e9)}, 'success', now())`,
  );
  await one(
    sql`INSERT INTO repo_production_config (id, org_id, repo_id, provider) VALUES (${newId()}, ${org}, ${repo}, 'github_deployments')`,
  );
  await one(
    sql`INSERT INTO backfill_progress (org_id, repo_id, since, stage, started_at) VALUES (${org}, ${repo}, now(), 'pulls', now())`,
  );
  await one(
    sql`INSERT INTO webhook_deliveries (id, org_id, delivery_id, event, payload, received_at) VALUES (${newId()}, ${org}, ${delivery}, 'push', ${JSON.stringify({ installation: { id: external } })}::jsonb, now())`,
  );
  await one(
    sql`INSERT INTO webhook_deliveries (id, org_id, delivery_id, event, payload, received_at) VALUES (${newId()}, ${org}, ${early}, 'pull_request', ${JSON.stringify({ repository: { id: `r-${repo}` } })}::jsonb, now())`,
  );
  await one(
    sql`INSERT INTO jobs (id, org_id, kind, payload, status, dedupe_key) VALUES (${newId()}, ${org}, 'pr_upsert', ${JSON.stringify({ delivery_id: early })}::jsonb, 'queued', ${`delivery:${early}`})`,
  );
  await one(
    sql`INSERT INTO jobs (id, org_id, kind, payload, status, dedupe_key) VALUES (${newId()}, ${org}, 'comment_attribution', ${JSON.stringify({ comment_id: comment })}::jsonb, 'queued', ${`cattr:${String(comment)}`})`,
  );
  await one(
    sql`INSERT INTO jobs (id, org_id, kind, payload, status, dedupe_key) VALUES (${newId()}, ${org}, 'repo_sync', ${JSON.stringify({ repo_id: repo })}::jsonb, 'queued', ${`repo_sync:${repo}`})`,
  );
  // ClickHouse: rebuildable facts, upload-only facts and one raw event, all under the old org
  await stores.ch.insert({
    table: "gitai.fact_pr",
    values: [{ org_id: org, repo_id: repo, pr_id: pr, number: 1, updated_at: TS }],
    format: "JSONEachRow",
  });
  await stores.ch.insert({
    table: "gitai.fact_pr_snapshot",
    values: ["s1", "s2"].map((session_key, i) => ({
      org_id: org,
      repo_id: repo,
      pr_id: pr,
      head_sha: sha(i === 0 ? "b" : "d"),
      snapshot_at: TS,
      session_key,
      ai_lines: 10 + i,
      human_lines: 5,
      untracked_lines: 0,
    })),
    format: "JSONEachRow",
  });
  await stores.ch.insert({
    table: "gitai.fact_pr_final",
    values: [
      {
        org_id: org,
        repo_id: repo,
        pr_id: pr,
        outcome: "merged",
        merge_method: "squash",
        closed_at: TS,
        session_key: "s1",
        peak_ai_lines: 11,
        computed_at: TS,
      },
    ],
    format: "JSONEachRow",
  });
  await stores.ch.insert({
    table: "gitai.fact_committed",
    values: [
      {
        org_id: org,
        event_ts: TS,
        received_at: TS,
        event_hash: hash("e"),
        commit_sha: sha(c).replace(/.$/, "9"),
        tool: "t",
        model: "m",
        repo_url: url,
      },
    ],
    format: "JSONEachRow",
  });
  await stores.ch.insert({
    table: "gitai.fact_committed",
    values: [
      {
        org_id: org,
        event_ts: TS,
        received_at: TS,
        event_hash: hash("a"),
        commit_sha: sha(c),
        tool: "t",
        model: "m",
        repo_url: url,
        repo_id: repo,
      },
    ],
    format: "JSONEachRow",
  });
  await stores.ch.insert({
    table: "gitai.fact_checkpoint",
    values: [
      {
        org_id: org,
        event_ts: TS,
        received_at: TS,
        event_hash: hash("b"),
        checkpoint_ts: TS,
        session_id: "s",
        file_path: "a.ts",
        trace_id: "t",
        repo_url: `${url}.git`,
      },
    ],
    format: "JSONEachRow",
  });
  await stores.ch.insert({
    table: "gitai.gitai_events_raw",
    values: [
      {
        org_id: org,
        received_at: TS,
        event_ts: TS,
        event_id: 1,
        event_hash: hash("c"),
        batch_id: newId(),
        event_index: 0,
        install_id: "i",
        repo_url: url,
        attrs: "{}",
        values: "{}",
      },
    ],
    format: "JSONEachRow",
  });
  // an upload by a person of the old org that names no known repo stays where it is
  await stores.ch.insert({
    table: "gitai.gitai_events_raw",
    values: [
      {
        org_id: org,
        received_at: TS,
        event_ts: TS,
        event_id: 1,
        event_hash: hash("d"),
        batch_id: newId(),
        event_index: 0,
        install_id: "i",
        repo_url: "https://github.com/other/unknown",
        attrs: "{}",
        values: "{}",
      },
    ],
    format: "JSONEachRow",
  });
  return { installation, external, repo, url, pr, commit: sha(c), early, comment };
}

async function count(table: string, org: Uuid, column = "org_id"): Promise<number> {
  const r = await sql<{
    n: string;
  }>`SELECT count(*) AS n FROM ${sql.table(table)} WHERE ${sql.ref(column)} = ${org}`.execute(env.owner);
  return Number(r.rows[0]?.n);
}

async function chCount(table: string, org: Uuid, extra = ""): Promise<number> {
  const rs = await stores.ch.query({
    query: `SELECT count() AS n FROM gitai.${table} FINAL WHERE org_id = {o:UUID} ${extra}`,
    query_params: { o: org },
    format: "JSONEachRow",
  });
  const rows = await rs.json<{ n: string }>();
  return Number(rows[0]?.n ?? 0);
}

const REPO_TABLES = [
  "repos",
  "repo_aliases",
  "repo_commits",
  "pull_requests",
  "pr_events",
  "pr_reviews",
  "pr_review_threads",
  "pr_review_comments",
  "pr_commits",
  "pr_landed_commits",
  "check_runs",
  "pushes",
  "push_commits",
  "deployments",
  "deployment_statuses",
  "repo_production_config",
  "backfill_progress",
  "webhook_deliveries",
];

describe("org_remap (ORG-013)", () => {
  it("org_remap_moves_repo_rows: Postgres rows move, ClickHouse is rebuilt under the new org, run twice changes nothing", async () => {
    const from = await newOrg("from");
    const to = await newOrg("to");
    const moving = await repoWorld(from, "moving");
    const staying = await repoWorld(from, "staying");
    const payload = { installation_id: moving.installation, to_org: to };

    expect(await run(orgRemap, payload)).toEqual({ kind: "done" });

    // Postgres: every table of the installation's repo is now under `to`; the other installation's rows did not move
    for (const t of REPO_TABLES) {
      expect(await count(t, to), `${t} moved`).toBeGreaterThanOrEqual(1);
      expect(await count(t, from), `${t} kept the other installation's rows`).toBe(
        t === "webhook_deliveries" ? 2 : 1,
      );
    }
    const inst = await env.owner
      .selectFrom("git_installations")
      .select(["id", "org_id"])
      .where("id", "in", [moving.installation, staying.installation])
      .execute();
    expect(Object.fromEntries(inst.map((i) => [i.id, i.org_id]))).toEqual({
      [moving.installation]: to,
      [staying.installation]: from,
    });
    // the queued job of the moved repo follows it; the other stays
    const jobsRows = await env.owner
      .selectFrom("jobs")
      .select(["org_id", "payload"])
      .where("kind", "=", "repo_sync")
      .execute();
    expect(jobsRows.map((j) => [JSON.stringify(j.payload), j.org_id]).sort()).toEqual(
      [
        [JSON.stringify({ repo_id: moving.repo }), to],
        [JSON.stringify({ repo_id: staying.repo }), from],
      ].sort(),
    );
    // re-queued rebuilds in the new org (dedupe keys of 09 section 6.2)
    const queued = await env.owner
      .selectFrom("jobs")
      .select(["kind", "org_id", "dedupe_key"])
      .where("kind", "in", ["attribution_fact", "pr_final", "facts_sync"])
      .execute();
    expect(queued).toEqual(
      expect.arrayContaining([
        { kind: "attribution_fact", org_id: to, dedupe_key: `attr:${moving.repo}:${moving.commit}` },
        { kind: "pr_final", org_id: to, dedupe_key: `final:${moving.pr}` },
        { kind: "facts_sync", org_id: null, dedupe_key: "facts_sync" },
      ]),
    );
    expect(queued.some((j) => j.dedupe_key === `attr:${staying.repo}:${staying.commit}`)).toBe(false);

    // queued jobs that name the delivery (a delivery that names only the repository, T22-R9) or the review comment follow the repo
    const followed = await env.owner
      .selectFrom("jobs")
      .select(["kind", "org_id"])
      .where("kind", "in", ["pr_upsert", "comment_attribution"])
      .execute();
    expect(followed.map((j) => [j.kind, j.org_id]).sort()).toEqual(
      [
        ["comment_attribution", to],
        ["comment_attribution", from],
        ["pr_upsert", to],
        ["pr_upsert", from],
      ].sort(),
    );

    // M1: the snapshot history and the final rows cannot be rebuilt from Postgres: both snapshots moved, none were lost
    expect(await chCount("fact_pr_snapshot", to, `AND pr_id = '${moving.pr}'`)).toBe(2);
    expect(await chCount("fact_pr_snapshot", from, `AND pr_id = '${moving.pr}'`)).toBe(0);
    expect(await chCount("fact_pr_snapshot", from, `AND pr_id = '${staying.pr}'`)).toBe(2);
    expect(await chCount("fact_pr_final", to, `AND pr_id = '${moving.pr}'`)).toBe(1);
    expect(await chCount("fact_pr_final", from, `AND pr_id = '${moving.pr}'`)).toBe(0);
    // the PR's own peak share is untouched by the move
    const peak = await env.owner
      .selectFrom("pull_requests")
      .select("ai_share_peak")
      .where("id", "=", moving.pr)
      .executeTakeFirstOrThrow();
    expect(Number(peak.ai_share_peak)).toBe(0.5);
    // m8: committed rows are found by repo_url as well as by repo_id
    expect(await chCount("fact_committed", to, `AND repo_url = '${moving.url}'`)).toBe(2);
    expect(await chCount("fact_committed", from, `AND repo_url = '${moving.url}'`)).toBe(0);

    // ClickHouse: rebuildable rows of the moved repo are gone from the old org (facts_sync copies them again); the
    // upload-only rows moved with the new org_id; the other repo and the no-repo event stayed
    expect(await chCount("fact_pr", from, `AND repo_id = '${moving.repo}'`)).toBe(0);
    expect(await chCount("fact_pr", from, `AND repo_id = '${staying.repo}'`)).toBe(1);
    expect(await chCount("fact_committed", from, `AND repo_id = '${moving.repo}'`)).toBe(0);
    expect(await chCount("fact_committed", to, `AND repo_id = '${moving.repo}'`)).toBe(1);
    expect(await chCount("fact_checkpoint", to)).toBe(1);
    expect(await chCount("fact_checkpoint", from, `AND repo_url = '${moving.url}.git'`)).toBe(0);
    expect(await chCount("gitai_events_raw", to)).toBe(1);
    expect(await chCount("gitai_events_raw", from, `AND repo_url = '${moving.url}'`)).toBe(0);
    expect(await chCount("gitai_events_raw", from, `AND repo_url = 'https://github.com/other/unknown'`)).toBe(
      2,
    );
    expect(await chCount("fact_committed", from, `AND repo_id = '${staying.repo}'`)).toBe(1);

    const audits = await env.owner
      .selectFrom("audit_log")
      .select(["org_id", "target", "details"])
      .where("action", "=", "org.remap")
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ org_id: null, target: moving.installation });

    // run twice: nothing changes (rows, jobs, audit, ClickHouse)
    const snapshot = async (): Promise<unknown> => ({
      pg: await Promise.all(REPO_TABLES.map((t) => count(t, to))),
      jobs: (
        await env.owner
          .selectFrom("jobs")
          .select(sql<string>`count(*)`.as("n"))
          .executeTakeFirst()
      )?.n,
      audits: (
        await env.owner
          .selectFrom("audit_log")
          .select(sql<string>`count(*)`.as("n"))
          .where("action", "=", "org.remap")
          .executeTakeFirst()
      )?.n,
      ch: [
        await chCount("fact_committed", to),
        await chCount("fact_checkpoint", to),
        await chCount("gitai_events_raw", to),
        await chCount("fact_committed", from),
      ],
    });
    const before = await snapshot();
    expect(await run(orgRemap, payload)).toEqual({ kind: "done" });
    expect(await snapshot()).toEqual(before);
  });

  it("a failed ClickHouse step leaves no rebuild jobs; the rerun finishes the move and queues them once", async () => {
    const from = await newOrg("crash-from");
    const to = await newOrg("crash-to");
    const w = await repoWorld(from, "crash");
    const broken = await env.newStores();
    broken.ch.command = () => Promise.reject(new Error("clickhouse down"));
    const failing: JobCtx = { ...ctxFor("org_remap"), stores: broken };
    await expect(orgRemap.run(failing, { installation_id: w.installation, to_org: to })).rejects.toThrow();
    expect(await count("repos", to)).toBe(1); // Postgres committed
    const none = await env.owner
      .selectFrom("jobs")
      .select("id")
      .where("kind", "in", ["attribution_fact", "pr_final", "pr_snapshot"])
      .where("org_id", "=", to)
      .execute();
    expect(none).toHaveLength(0);
    expect(await run(orgRemap, { installation_id: w.installation, to_org: to })).toEqual({ kind: "done" });
    expect(await chCount("fact_pr_snapshot", to, `AND pr_id = '${w.pr}'`)).toBe(2);
    const queued = async (): Promise<number> =>
      (
        await env.owner
          .selectFrom("jobs")
          .select("id")
          .where("kind", "in", ["attribution_fact", "pr_final"])
          .where("org_id", "=", to)
          .execute()
      ).length;
    expect(await queued()).toBe(2);
    expect(await run(orgRemap, { installation_id: w.installation, to_org: to })).toEqual({ kind: "done" });
    expect(await queued()).toBe(2);
  });

  it("remapping to the org the installation already has is a no-op done; unknown ids fail without changes", async () => {
    const org = await newOrg("same");
    const w = await repoWorld(org, "same");
    expect(await run(orgRemap, { installation_id: w.installation, to_org: org })).toEqual({ kind: "done" });
    expect(await count("repos", org)).toBe(1);
    expect(
      (
        await env.owner
          .selectFrom("audit_log")
          .select("id")
          .where("action", "=", "org.remap")
          .where("target", "=", w.installation)
          .execute()
      ).length,
    ).toBe(0);
    expect((await run(orgRemap, { installation_id: newId(), to_org: org })).kind).toBe("fail");
    expect((await run(orgRemap, { installation_id: w.installation, to_org: newId() })).kind).toBe("fail");
    expect((await run(orgRemap, { installation_id: "nope" })).kind).toBe("fail");
  });
});

describe("platform_rollup (ORG-012)", () => {
  it("caches one entry per org under platform/overview.json and a second run replaces it", async () => {
    const a = await newOrg("roll-a");
    const b = await newOrg("roll-b");
    await repoWorld(a, "roll");
    expect(await run(platformRollup, {})).toEqual({ kind: "done" });
    const cache = stores.blobContainer("cache");
    const overview = z.object({
      computed_at: z.string(),
      orgs: z.array(
        z.object({
          org_id: z.string(),
          members: z.number(),
          repos: z.number(),
          m01_pct_ai: z.number().nullable(),
        }),
      ),
    });
    const read = async (): Promise<z.infer<typeof overview>> =>
      overview.parse(JSON.parse(Buffer.from(await cache.get("platform/overview.json")).toString("utf8")));
    const first = await read();
    const byId = new Map(first.orgs.map((o) => [o.org_id, o]));
    expect(byId.get(a)?.repos).toBe(1);
    expect(byId.get(b)?.repos).toBe(0);
    expect(byId.get(a)?.m01_pct_ai).toBeNull(); // no Cube in the test stack: no data, not zero
    expect(Date.parse(first.computed_at)).not.toBeNaN();

    expect(await run(platformRollup, {})).toEqual({ kind: "done" });
    const second = await read();
    expect(second.orgs.map((o) => [o.org_id, o.repos, o.members]).sort()).toEqual(
      first.orgs.map((o) => [o.org_id, o.repos, o.members]).sort(),
    );
  });
});
