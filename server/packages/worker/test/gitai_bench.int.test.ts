// T32 integration tests (need `task stack:stores`): the whole benchmark flow against a generated local repository, and
// the refusal to touch a real org. Implements ATT-031 and NFR-004 (the benchmark that measures `pr_snapshot` p95).
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AppError, ch, db, jobs, newId, type Stores, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/bin/gitai-bench.js";
import { createTestEnv, type TestEnv } from "./support.js";

const WORKER_DIR = resolve(import.meta.dirname, "..");
const DEFAULT_ORG = "01920000-0000-7000-8000-000000000001";
const EMAILS = ["bench-a@example.invalid", "bench-b@example.invalid", "bench-c@example.invalid"];
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH ?? "" };

let env: TestEnv;
let root: string;
let remote: string;

function git(cwd: string, args: string[], extra: Record<string, string> = {}): string {
  return execFileSync("git", args, { cwd, env: { ...GIT_ENV, ...extra }, encoding: "utf8" });
}

function commit(cwd: string, n: number, message: string): void {
  const who = EMAILS[n % EMAILS.length] ?? "bench-a@example.invalid";
  const date = `2026-0${String(1 + (n % 9))}-${String(1 + (n % 27)).padStart(2, "0")}T10:00:00Z`;
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message], {
    GIT_AUTHOR_NAME: "Bench",
    GIT_AUTHOR_EMAIL: who,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Bench",
    GIT_COMMITTER_EMAIL: who,
    GIT_COMMITTER_DATE: date,
  });
}

/** 200 commits on main (each adds lines to a few files) and 5 pull request heads under refs/pull. */
function buildRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  // no background maintenance while commits are made: a detached `gc --auto` can repack objects under a checkout
  git(dir, ["config", "gc.auto", "0"]);
  git(dir, ["config", "maintenance.auto", "false"]);
  mkdirSync(join(dir, "src"));
  for (let i = 0; i < 200; i++) {
    for (const f of [i % 5, (i + 2) % 5]) {
      appendFileSync(
        join(dir, "src", `f${String(f)}.ts`),
        Array.from(
          { length: 6 },
          (_, k) => `export const v${String(i)}_${String(k)} = ${String(i * k)};\n`,
        ).join(""),
      );
    }
    commit(dir, i, `commit ${String(i)}`);
  }
  for (let p = 1; p <= 5; p++) {
    git(dir, ["checkout", "-q", "-b", `pr${String(p)}`, `main~${String(p * 10)}`]);
    for (let c = 0; c < 2; c++) {
      appendFileSync(
        join(dir, `pr${String(p)}.ts`),
        Array.from(
          { length: 20 },
          (_, k) => `export const p${String(p)}_${String(c)}_${String(k)} = ${String(k)};\n`,
        ).join(""),
      );
      appendFileSync(
        join(dir, "src", `f${String(p % 5)}.ts`),
        `export const touched${String(p)}_${String(c)} = 1;\n`,
      );
      commit(dir, 300 + p * 2 + c, `pr ${String(p)} commit ${String(c)}`);
    }
    git(dir, ["update-ref", `refs/pull/${String(p)}/head`, "HEAD"]);
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["branch", "-q", "-D", `pr${String(p)}`]);
  }
}

beforeAll(async () => {
  env = await createTestEnv();
  root = mkdtempSync(join(tmpdir(), "t32-bench-"));
  remote = join(root, "remote");
  buildRepo(remote);
}, 240_000);

afterAll(async () => {
  await env.drop();
  rmSync(root, { recursive: true, force: true });
});

/** Environment of the benchmark process: the throwaway database and the test stack's ClickHouse and Azurite. */
function benchEnv(): Record<string, string> {
  const c = env.config;
  return {
    APP_ENV: "test",
    PUBLIC_BASE_URL: "https://gitai.localtest.me",
    ORG_ID: DEFAULT_ORG,
    ORG_NAME: "Acme (test)",
    SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    DATABASE_URL: c.database_url.reveal(),
    MIGRATE_DATABASE_URL: c.migrate_database_url?.reveal() ?? c.database_url.reveal(),
    CLICKHOUSE_URL: c.clickhouse_url,
    CLICKHOUSE_USER: c.clickhouse_user,
    CLICKHOUSE_PASSWORD: c.clickhouse_password.reveal(),
    CLICKHOUSE_DB: c.clickhouse_db,
    CLICKHOUSE_PG_USER: "gitai_dict",
    CLICKHOUSE_PG_PASSWORD: "gitai_dict",
    BLOB_CONNECTION_STRING: c.blob_connection_string?.reveal() ?? "UseDevelopmentStorage=true",
    LOG_LEVEL: "warn",
  };
}

function args(bench_org: Uuid, out: string, extra: string[] = []): string[] {
  return [
    "--repo-url",
    remote,
    "--repo-id",
    newId(),
    "--mirror-root",
    join(root, "mirrors"),
    "--bench-org-id",
    bench_org,
    "--offline",
    "--prs",
    "5",
    "--commits",
    "200",
    "--comments",
    "10",
    "--out",
    out,
    ...extra,
  ];
}

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

/** `main` in this process, with its stdout and stderr collected. */
async function runInProcess(argv: string[], extraEnv: Record<string, string> = {}): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    { ...benchEnv(), ...extraEnv },
    {
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
      },
    },
  );
  return { code, stdout, stderr };
}

/** The script as a child process under tsx (the real exit code and message). */
function runChild(argv: string[]): Promise<Captured> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/bin/gitai-bench.ts", ...argv], {
      cwd: WORKER_DIR,
      env: { PATH: process.env.PATH ?? "", ...benchEnv() },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** Rows of every Postgres table with an `org_id` column (read as the schema owner, past row-level security). */
async function postgresRows(org: Uuid): Promise<Record<string, number>> {
  const tables = await sql<{ table_name: string }>`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE'`.execute(
    env.owner,
  );
  const found: Record<string, number> = {};
  for (const { table_name } of tables.rows) {
    const r = await sql<{
      n: string;
    }>`SELECT count(*) AS n FROM ${sql.id(table_name)} WHERE org_id = ${org}`.execute(env.owner);
    const n = Number(r.rows[0]?.n ?? 0);
    if (n > 0) {
      found[table_name] = n;
    }
  }
  const orgs = await env.owner.selectFrom("orgs").select("id").where("id", "=", org).execute();
  if (orgs.length > 0) {
    found.orgs = orgs.length;
  }
  return found;
}

/** The ClickHouse tables with an `org_id` column. */
async function clickhouseTables(stores: Stores): Promise<string[]> {
  const rows = await (
    await stores.ch.query({
      query: `SELECT c.table AS t FROM system.columns AS c INNER JOIN system.tables AS tb
        ON tb.database = c.database AND tb.name = c.table
        WHERE c.database = currentDatabase() AND c.name = 'org_id' AND tb.engine LIKE '%MergeTree'`,
      format: "JSONEachRow",
    })
  ).json<{ t: string }>();
  return rows.map((r) => r.t);
}

async function clickhouseRows(org: Uuid): Promise<number> {
  const stores = await env.newStores();
  let total = 0;
  for (const t of await clickhouseTables(stores)) {
    const r = await (
      await stores.ch.query({
        query: `SELECT count() AS n FROM ${t} WHERE org_id = {org:UUID}`,
        query_params: { org },
        format: "JSONEachRow",
      })
    ).json<{ n: string | number }>();
    total += Number(r[0]?.n ?? 0);
  }
  return total;
}

/** Removes what a `--keep` run left in ClickHouse (the shared database outlives the throwaway Postgres one). */
async function purgeClickhouse(org: Uuid): Promise<void> {
  const stores = await env.newStores();
  for (const t of await clickhouseTables(stores)) {
    await stores.ch.command({
      query: `ALTER TABLE ${t} DELETE WHERE org_id = {org:UUID} SETTINGS mutations_sync = 2`,
      query_params: { org },
    });
  }
}

function rowOf(report: string, op: string): string[] {
  const line = report.split("\n").find((l) => l.startsWith(`| \`${op}\``));
  if (line === undefined) {
    throw AppError.internal(`no ${op} row in the report`);
  }
  return line.split("|").map((c) => c.trim());
}

describe("gitai-bench", () => {
  it("bench_smoke: the whole flow on a generated repo ends with four operation rows and nothing left behind (ATT-031, NFR-004)", async () => {
    const org = newId();
    const out = join(root, "report", "smoke.md");
    const run = await runInProcess(args(org, out));
    expect(run.stderr).not.toMatch(/error/i);
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(out);
    expect(existsSync(out)).toBe(true);
    const report = readFileSync(out, "utf8");
    const landed = rowOf(report, "landed_scan");
    const fact = rowOf(report, "attribution_fact");
    const snap = rowOf(report, "pr_snapshot");
    const comment = rowOf(report, "comment_attribution");
    expect(Number(landed[2])).toBe(2); // 199 commits in batches of 100
    expect(Number(fact[2])).toBeGreaterThan(0);
    expect(Number(snap[2])).toBe(5);
    expect(Number(comment[2])).toBe(10);
    for (const row of [landed, fact, snap, comment]) {
      expect(row[row.length - 2]).toMatch(/^(pass|fail)$/);
    }
    expect(report).toMatch(/blame_ms/);
    expect(report).toContain("STAND-IN, offline, not the largest repo");
    expect(report).toContain("(n = 5 of 5 requested); gate NOT VALID"); // fewer than 20 PRs: printed, exit 0 offline
    // nothing with the bench org id remains: Postgres (all tables), ClickHouse (all tables), orgs, person_emails
    expect(await postgresRows(org)).toEqual({});
    expect(await clickhouseRows(org)).toBe(0);
    const emails = await env.owner
      .selectFrom("person_emails")
      .select("email")
      .where("email", "in", EMAILS)
      .execute();
    expect(emails).toEqual([]);
  }, 600_000);

  it("keep_leaves_the_bench_rows: the assertions of bench_smoke are not vacuous", async () => {
    const org = newId();
    const repo = newId();
    const mirrors = join(root, "mirrors-keep");
    const base = ["--prs", "2", "--comments", "3", "--keep", "--repo-id", repo, "--mirror-root", mirrors];
    const run = await runInProcess(args(org, join(root, "report", "keep.md"), base));
    try {
      expect(run.code).toBe(0);
      const left = await postgresRows(org);
      expect(left.orgs).toBe(1);
      expect(left.repo_commits).toBeGreaterThan(0);
      expect(left.notes).toBeGreaterThan(0);
      expect(left.pull_requests).toBe(2);
      expect(left.pr_review_comments).toBe(3);
      expect(await clickhouseRows(org)).toBeGreaterThan(0);
      // the same repo id again (even with --keep, which allows an existing mirror) is refused before anything is written
      const again = newId();
      const second = await runInProcess(args(again, join(root, "report", "keep2.md"), base));
      expect(second.code).toBe(2);
      expect(second.stderr).toContain("repo id must not be an existing repo");
      expect(await postgresRows(again)).toEqual({});
    } finally {
      await purgeClickhouse(org);
      // the kept run's `landed_scan` made `person_emails` rows for the commit authors
      await env.owner.deleteFrom("person_emails").where("email", "in", EMAILS).execute();
    }
  }, 600_000);

  it("refuses_prod_and_an_existing_mirror: exit 2 before any store write", async () => {
    const org = newId();
    const prod = await runInProcess(args(org, join(root, "report", "prod.md")), { APP_ENV: "prod" });
    expect(prod.code).toBe(2);
    expect(prod.stderr).toContain("APP_ENV=prod");
    const repo = newId();
    mkdirSync(join(root, "mirrors-exists", `${repo}.git`), { recursive: true });
    const exists = await runInProcess(
      args(org, join(root, "report", "exists.md"), [
        "--repo-id",
        repo,
        "--mirror-root",
        join(root, "mirrors-exists"),
      ]),
    );
    expect(exists.code).toBe(2);
    expect(exists.stderr).toContain("mirror for this repo id already exists");
    expect(await postgresRows(org)).toEqual({});
  }, 120_000);

  it("an_empty_prs_value_is_a_usage_error: exit 2, not the default of 50", async () => {
    const run = await runInProcess(args(newId(), join(root, "report", "empty.md"), ["--prs", ""]));
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("--prs");
  }, 60_000);

  it("other_orgs_survive_the_cleanup: notes, jobs, ClickHouse rows and person_emails of another org stay", async () => {
    const other = newId();
    const person = newId();
    const sha = git(remote, ["rev-parse", "HEAD~1"]).trim();
    const now = env.stores.clock.now();
    const yesterday = new Date(now.getTime() - 86_400_000);
    await env.owner
      .insertInto("orgs")
      .values({ id: other, name: "Other", slug: `other-${other.slice(0, 8)}`, is_default: false })
      .execute();
    await env.owner
      .insertInto("notes")
      .values({
        org_id: other,
        commit_sha: sha,
        current_version: 1,
        content: "other",
        content_sha256: "0".repeat(64),
        parse_status: "ok",
      })
      .execute();
    await db.withOrg(env.stores, other, (tx) =>
      jobs.enqueue(tx, other, jobs.newJob.attributionFact(newId(), sha), now),
    );
    await ch.insertRows(env.stores, "fact_landed_attribution", [
      {
        org_id: other,
        repo_id: newId(),
        commit_sha: sha,
        landed_at: now.toISOString(),
        pr_id: null,
        commit_class: "tracked",
        author_person_id: null,
        origin_kind: "human",
        session_key: "",
        agent: "",
        model: "",
        lines: 1,
        sloc: 1,
        computed_at: now.toISOString(),
      },
    ]);
    await env.owner
      .insertInto("people")
      .values({ id: person, display_name: "Linked", primary_email: "linked@example.invalid" })
      .execute();
    // the same author emails the benchmarked commits carry: one linked to a person, one unlinked, both older than the run
    await env.owner
      .insertInto("person_emails")
      .values([
        { email: EMAILS[0] ?? "", person_id: person, source: "git", created_at: yesterday },
        { email: EMAILS[1] ?? "", person_id: null, source: "git", created_at: yesterday },
      ])
      .execute();
    try {
      const run = await runInProcess(args(newId(), join(root, "report", "survive.md")));
      expect(run.code).toBe(0);
      expect(await postgresRows(other)).toEqual({ orgs: 1, notes: 1, jobs: 1 });
      expect(await clickhouseRows(other)).toBe(1);
      const kept = await env.owner
        .selectFrom("person_emails")
        .select(["email", "person_id"])
        .where("email", "in", EMAILS)
        .orderBy("email")
        .execute();
      expect(kept).toEqual([
        { email: EMAILS[0], person_id: person },
        { email: EMAILS[1], person_id: null },
      ]);
    } finally {
      await purgeClickhouse(other);
      await env.owner.deleteFrom("person_emails").where("email", "in", EMAILS).execute();
      await env.owner.deleteFrom("people").where("id", "=", person).execute();
      await env.owner.deleteFrom("jobs").where("org_id", "=", other).execute();
      await env.owner.deleteFrom("notes").where("org_id", "=", other).execute();
      await env.owner.deleteFrom("orgs").where("id", "=", other).execute();
    }
  }, 600_000);

  it("same_seed_same_dataset: two runs with one seed report one fingerprint, another seed another", async () => {
    const fingerprint = async (seed: string): Promise<string> => {
      const out = join(root, "report", `seed-${seed}-${newId()}.md`);
      const run = await runInProcess(
        args(newId(), out, ["--seed", seed, "--commits", "60", "--prs", "2", "--comments", "3"]),
      );
      expect(run.code).toBe(0);
      const m = /dataset fingerprint: ([0-9a-f]{64})/.exec(readFileSync(out, "utf8"));
      expect(m).not.toBeNull();
      return m?.[1] ?? "";
    };
    const a = await fingerprint("7");
    const b = await fingerprint("7");
    const c = await fingerprint("8");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  }, 900_000);

  it("refuses_real_org: the default org id exits 2 with the message and writes nothing", async () => {
    const out = join(root, "report", "refused-default.md");
    const run = await runChild(args(DEFAULT_ORG, out));
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("bench org id must not be an existing org");
    expect(existsSync(out)).toBe(false);
  }, 120_000);

  it("refuses_real_org: another existing org id exits 2, and its rows are untouched", async () => {
    const existing = newId();
    await env.owner
      .insertInto("orgs")
      .values({ id: existing, name: "Real", slug: `real-${existing.slice(0, 8)}`, is_default: false })
      .execute();
    const run = await runChild(args(existing, join(root, "report", "refused-other.md")));
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("bench org id must not be an existing org");
    expect(await postgresRows(existing)).toEqual({ orgs: 1 });
    await env.owner.deleteFrom("orgs").where("id", "=", existing).execute();
  }, 120_000);

  it("a bad argument exits 2 before any store is opened", async () => {
    const run = await runChild(["--repo-url", "x"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/--repo-id/);
  }, 120_000);
});
