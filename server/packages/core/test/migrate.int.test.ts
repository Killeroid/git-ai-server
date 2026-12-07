// T04 integration tests: the migration runner against real Postgres and ClickHouse (stores running).
// Every environment gets its own Postgres database `gitai_t_<hex>` and ClickHouse databases `gitai_t_<hex>` and
// `otelq_t_<hex>`, dropped at the end. Calls to `migrate.run` write the quarantine tables to the fixed
// `otel_quarantine` database (idempotent, never dropped; 09 section 3.4).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigError, type Config } from "../src/config.js";
import type { DB } from "../src/db/schema.generated.js";
import {
  chVarsFromConfig,
  ensureLogin,
  loadMigrations,
  run,
  runClickhouse,
  runPostgres,
  type ChVars,
} from "../src/migrate.js";
import { testConfig, testEnv } from "./fixtures.js";
import { ownerUrl, runtimeUrl } from "./support.js";

const MIGRATIONS_DIR = testConfig().migrations_dir;
const ORG_A = "01920000-0000-7000-8000-00000000000a";
const ORG_B = "01920000-0000-7000-8000-00000000000b";

/** The 59 base tables of 0401 (the 47 of the task DDL plus the 12 of 09 section 10 G39), `oauth_access_tokens` and `oauth_device_guesses` of T11 migrations 1101 and 1102, and the runner's table. */
const PG_TABLES = [
  "oidc_providers", "orgs", "people", "person_identities", "email_login_codes", "person_emails", "teams",
  "team_members", "team_managers", "org_entra_groups", "org_memberships", "org_email_domains", "org_join_requests",
  "platform_role_grants", "deployment_settings", "api_keys", "oauth_device_codes", "oauth_tokens", "install_nonces",
  "github_accounts", "web_sessions", "oauth_link_states", "oidc_login_states", "signing_keys", "notes",
  "note_versions", "note_sessions", "note_ranges", "cas_objects", "git_installations", "repos", "repo_commits",
  "pull_requests", "pr_commits", "pr_landed_commits", "repo_aliases", "agent_identities",
  "org_disabled_agent_identities", "pushes", "push_commits", "pr_events", "pr_reviews", "pr_review_threads",
  "pr_review_comments", "check_runs", "deployments", "deployment_statuses", "repo_production_config", "jobs",
  "webhook_deliveries", "audit_log", "client_installs", "otel_sources", "settings", "job_schedules",
  "facts_sync_watermarks", "raw_batches", "erasure_requests", "seat_assignments", "oauth_access_tokens", "oauth_device_guesses",
  "backfill_progress", // T26, migration 2601
  "budgets", "budget_alerts",
  "person_access_windows", // PRV2, migration 5101
]; // prettier-ignore
const PG_VIEWS = [
  "ch_dict_person",
  "ch_dict_person_by_email",
  "ch_dict_person_teams",
  "ch_dict_repo",
  "ch_dict_repo_by_url",
  "ch_dict_team", // T35, migration 3501
  "v_identity_queue", // T27, migration 2701
  "v_repo_production_status", // T38, migration 3801
];
/** Deployment-level tables: no org_id, no row-level security (09 section 10 G34 item 2, G35, G36 items 5 and 7). */
const DEPLOYMENT_TABLES = [
  "orgs", "people", "person_emails", "github_accounts", "web_sessions", "oauth_device_codes", "oauth_tokens",
  "install_nonces", "oauth_link_states", "signing_keys", "otel_sources", "platform_role_grants",
  "deployment_settings", "oidc_providers", "person_identities", "email_login_codes", "oidc_login_states",
  "facts_sync_watermarks", "oauth_access_tokens", "oauth_device_guesses",
]; // prettier-ignore
/** org_id is nullable here (09 section 10 G34 item 2, G36 items 5 and 6, G39 item 5). */
const NULLABLE_ORG_TABLES = ["jobs", "job_schedules", "agent_identities", "audit_log", "api_keys"];
const JOB_KINDS = [
  "repo_sync", "github_backfill", "push_record", "landed_scan", "attribution_fact", "note_arrived", "pr_upsert",
  "review_upsert", "review_comment_upsert", "comment_attribution", "check_upsert", "deployment_upsert",
  "production_mark", "identity_sync", "reconcile_sync", "reconcile_merge", "pr_snapshot", "pr_final", "facts_sync",
  "sweep", "otel_quarantine_replay", "otel_source_discovery", "person_erasure", "retention_enforce",
  "pr_attribution_render", "seat_sync", "org_remap", "platform_rollup", "pending_release", "pending_purge",
  "join_request_expiry", "cost_allocation", "budget_check",
]; // prettier-ignore
const CH_TABLES = [
  "gitai_events_raw", "fact_committed", "fact_rewrite_committed", "fact_checkpoint", "fact_agent_usage",
  "fact_session_events", "fact_token_usage", "cli_logs", "fact_pr_snapshot", "fact_pr_final", "fact_pr", "fact_pr_review",
  "fact_pr_review_comment", "fact_check_run", "fact_push", "fact_deployment", "fact_landed_attribution",
  "repo_commits", "note_sessions", "note_ranges", "fact_edit_decisions", "fact_cc_cost", "fact_active_time",
  "fact_cc_api_errors", "fact_foundry_cost", "fact_line_birth", "fact_line_death",
  "org_memberships", "team_managers",
  "fact_session_cost", "fact_commit_cost",
  "fact_seat_cost", // T39, migration 3901
]; // prettier-ignore
const CH_OTEL = [
  "otel_logs", "otel_traces", "otel_metrics_sum", "otel_metrics_gauge", "otel_metrics_histogram",
  "otel_metrics_exponential_histogram", "otel_metrics_summary",
]; // prettier-ignore
/** The exporter's helper objects recorded in 0402_otel.sql. */
const CH_OTEL_HELPERS = ["otel_traces_trace_id_ts", "otel_traces_trace_id_ts_mv"];
const CH_DICTIONARIES = [
  "dict_person",
  "dict_person_by_email",
  "dict_team_members",
  "dict_repo",
  "dict_repo_by_url",
  "dict_team", // T35, migration 3501
  "dict_repo_production", // T35, migration 3501
];

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function loginOf(url: string): string {
  return decodeURIComponent(new URL(url).username);
}

interface Env {
  id: string;
  pgDb: string;
  chDb: string;
  chQuarantineDb: string;
  config: Config;
  owner: pg.Pool;
  ownerDb: Kysely<DB>;
  ch: ClickHouseClient;
  vars: ChVars;
  poolFor(url: string): pg.Pool;
  drop(): Promise<void>;
}

let admin: pg.Pool;
const envs: Env[] = [];

async function createEnv(overrides: Record<string, string | undefined> = {}): Promise<Env> {
  const id = randomBytes(4).toString("hex");
  const pgDb = `gitai_t_${id}`;
  const chDb = `gitai_t_${id}`;
  const chQuarantineDb = `otelq_t_${id}`;
  await admin.query(`CREATE DATABASE ${pgDb}`);
  const config = testConfig({
    DATABASE_URL: withDatabase(runtimeUrl(), pgDb),
    MIGRATE_DATABASE_URL: withDatabase(ownerUrl(), pgDb),
    CLICKHOUSE_DB: chDb,
    ...overrides,
  });
  const pools: pg.Pool[] = [];
  const poolFor = (url: string): pg.Pool => {
    const p = new pg.Pool({ connectionString: url, max: 2 });
    // dropping the database at the end terminates idle connections; that is expected here
    p.on("error", () => undefined);
    pools.push(p);
    return p;
  };
  const owner = poolFor(withDatabase(ownerUrl(), pgDb));
  const ch = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
  });
  const env: Env = {
    id,
    pgDb,
    chDb,
    chQuarantineDb,
    config,
    owner,
    ownerDb: new Kysely<DB>({ dialect: new PostgresDialect({ pool: owner }) }),
    ch,
    vars: { ...chVarsFromConfig(config), ch_quarantine_db: chQuarantineDb },
    poolFor,
    async drop() {
      await ch.command({ query: `DROP DATABASE IF EXISTS ${chDb} SYNC` });
      await ch.command({ query: `DROP DATABASE IF EXISTS ${chQuarantineDb} SYNC` });
      await ch.close();
      await Promise.all(pools.map((p) => p.end()));
      await admin.query(`DROP DATABASE IF EXISTS ${pgDb} WITH (FORCE)`);
    },
  };
  envs.push(env);
  return env;
}

async function chRows<T>(ch: ClickHouseClient, query: string): Promise<T[]> {
  const r = await ch.query({ query, format: "JSONEachRow" });
  return r.json<T>();
}

async function sqlState(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string") {
      return e.code;
    }
    throw e;
  }
  return "no error";
}

async function names(pool: pg.Pool, text: string): Promise<string[]> {
  const r = await pool.query<{ n: string }>(text);
  return r.rows.map((row) => row.n);
}

let main: Env;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ownerUrl(), max: 2 });
  main = await createEnv();
  await run(main.config);
}, 120_000);

afterAll(async () => {
  // one failed drop must not leave the other databases behind
  const results = await Promise.allSettled(envs.map((e) => e.drop()));
  await admin.end();
  for (const r of results) {
    if (r.status === "rejected") {
      throw r.reason;
    }
  }
}, 120_000);

describe("fresh migration", () => {
  it("migrate_fresh_creates_everything (PLT-015 AC1, FCT-011)", async () => {
    const tables = await names(
      main.owner,
      "SELECT table_name AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
    );
    expect(tables.sort()).toEqual([...PG_TABLES, "_migrations"].sort());
    expect(PG_TABLES).toHaveLength(65);
    const views = await names(
      main.owner,
      "SELECT table_name AS n FROM information_schema.views WHERE table_schema = 'public'",
    );
    expect(views.sort()).toEqual([...PG_VIEWS].sort());

    const mainRows = await chRows<{ name: string; engine: string }>(
      main.ch,
      `SELECT name, engine FROM system.tables WHERE database = '${main.chDb}'`,
    );
    const inMain = mainRows.map((r) => r.name);
    // later tasks add materialized views (T18's fact views); they are tolerated, not listed here
    const extraViews = new Set(
      mainRows.filter((r) => r.engine === "MaterializedView" || r.engine === "View").map((r) => r.name),
    );
    const expected = [...CH_TABLES, ...CH_OTEL, ...CH_OTEL_HELPERS, ...CH_DICTIONARIES, "_migrations"];
    // by name, not by total count: anything beyond the expected names must be an exporter helper (or its inner table)
    for (const name of expected) {
      expect(inMain).toContain(name);
    }
    expect(
      inMain.filter(
        (n) =>
          !expected.includes(n) && !n.startsWith(".inner") && !extraViews.has(n) && !n.endsWith("_pre_otel1"),
      ),
    ).toEqual([]);
    const quarantine = (
      await chRows<{ name: string }>(
        main.ch,
        "SELECT name FROM system.tables WHERE database = 'otel_quarantine'",
      )
    ).map((r) => r.name);
    for (const name of [...CH_OTEL, ...CH_OTEL_HELPERS]) {
      expect(quarantine).toContain(name);
    }
    const dicts = await chRows<{ name: string }>(
      main.ch,
      `SELECT name FROM system.dictionaries WHERE database = '${main.chDb}'`,
    );
    expect(dicts.map((d) => d.name).sort()).toEqual([...CH_DICTIONARIES].sort());
  });

  it("migrate_is_idempotent (PLT-015 AC2)", async () => {
    const count = async (): Promise<[number, number]> => {
      const p = await main.owner.query<{ n: string }>("SELECT count(*) AS n FROM public._migrations");
      const c = await chRows<{ n: string }>(main.ch, `SELECT count() AS n FROM ${main.chDb}._migrations`);
      return [Number(p.rows[0]?.n), Number(c[0]?.n)];
    };
    const before = await count();
    // every migration file of the repository is applied once (later tasks add files, so count them)
    const files = [
      (await loadMigrations(MIGRATIONS_DIR, "postgres")).length,
      (await loadMigrations(MIGRATIONS_DIR, "clickhouse")).length,
    ];
    expect(before).toEqual(files);
    await run(main.config);
    expect(await count()).toEqual(before);
    expect((await runPostgres(main.ownerDb, MIGRATIONS_DIR)).applied).toEqual([]);
    expect((await runClickhouse(main.config, main.vars, MIGRATIONS_DIR)).applied).toEqual([]);
  }, 60_000);

  it("concurrent runners apply each file once (PLT-015 AC2)", async () => {
    const env = await createEnv();
    const results = await Promise.all([
      runPostgres(env.ownerDb, MIGRATIONS_DIR),
      runPostgres(env.ownerDb, MIGRATIONS_DIR),
      runPostgres(env.ownerDb, MIGRATIONS_DIR),
    ]);
    const names = (await loadMigrations(MIGRATIONS_DIR, "postgres")).map((f) => f.name);
    expect(results.flatMap((r) => r.applied)).toEqual(names);
    const rows = await env.owner.query("SELECT 1 FROM public._migrations");
    expect(rows.rowCount).toBe(names.length);
  }, 60_000);

  it("migrate_rejects_changed_checksum (09 section 10 G24)", async () => {
    const env = await createEnv();
    const dir = await mkdtemp(join(tmpdir(), "gitai-mig-"));
    try {
      await mkdir(join(dir, "postgres"));
      await cp(join(MIGRATIONS_DIR, "postgres", "0401_init.sql"), join(dir, "postgres", "0401_init.sql"));
      expect((await runPostgres(env.ownerDb, dir)).applied).toEqual(["0401_init.sql"]);
      await env.owner.query("UPDATE public._migrations SET checksum = 'edited' WHERE version = 401");
      await writeFile(join(dir, "postgres", "0499_probe.sql"), "CREATE TABLE probe_table (i int);\n");
      await expect(runPostgres(env.ownerDb, dir)).rejects.toThrow(/0401_init\.sql/);
      const probe = await env.owner.query("SELECT to_regclass('public.probe_table') AS t");
      expect(probe.rows[0]).toEqual({ t: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("a failing file rolls back with its _migrations row", async () => {
    const env = await createEnv();
    const dir = await mkdtemp(join(tmpdir(), "gitai-mig-"));
    try {
      await mkdir(join(dir, "postgres"));
      await writeFile(join(dir, "postgres", "0001_bad.sql"), "CREATE TABLE half (i int);\nSELECT 1/0;\n");
      await expect(runPostgres(env.ownerDb, dir)).rejects.toThrow();
      const r = await env.owner.query(
        "SELECT to_regclass('public.half') AS t, (SELECT count(*) FROM public._migrations) AS n",
      );
      expect(r.rows[0]).toEqual({ t: null, n: "0" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("a failing ClickHouse statement leaks no password, raw or escaped, to the error or the console (T04-R1, T04-R2)", async () => {
    const env = await createEnv();
    const password = `SEC'RET\\PW9${randomBytes(4).toString("hex")}`;
    const escaped = password.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
    const dir = await mkdtemp(join(tmpdir(), "gitai-mig-"));
    const captured: string[] = [];
    const spies = [
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "log"),
      vi.spyOn(process.stderr, "write"),
      vi.spyOn(process.stdout, "write"),
    ];
    for (const spy of spies) {
      spy.mockImplementation((...args: unknown[]) => {
        captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        return true;
      });
    }
    try {
      await mkdir(join(dir, "clickhouse"));
      await writeFile(
        join(dir, "clickhouse", "0001_bad.sql"),
        "SELECT '{{PG_PASSWORD}}' FROM {{CH_DB}}.nonexistent_tbl;\n",
      );
      const err = await runClickhouse(env.config, { ...env.vars, pg_password: password }, dir).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      const message = err instanceof Error ? err.message : "";
      expect(message).toContain("0001_bad.sql");
      expect(message).toContain("***");
      for (const form of [password, escaped, "RET\\PW9"]) {
        expect(message).not.toContain(form);
        expect(captured.join("\n")).not.toContain(form);
      }
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("loadMigrations reads the seeded files first and in order", async () => {
    // later tasks add files (1001_..., 1801_...), so check the seeded prefix and the ascending order only
    const pg = (await loadMigrations(MIGRATIONS_DIR, "postgres")).map((f) => f.name);
    expect(pg[0]).toBe("0401_init.sql");
    expect(pg).toEqual([...pg].sort());
    const ch = (await loadMigrations(MIGRATIONS_DIR, "clickhouse")).map((f) => f.name);
    expect(ch.slice(0, 2)).toEqual(["0401_init.sql", "0402_otel.sql"]);
    expect(ch).toEqual([...ch].sort());
  });
});

describe("the default org", () => {
  it("org_bootstrap and default_org_seeded (PLT-015 AC3, NFR-002 AC1, ORG-001, ORG-016)", async () => {
    const rows = await main.owner.query(
      "SELECT id, name, slug, is_default, directory_source, oidc_provider_id FROM orgs",
    );
    expect(rows.rows).toEqual([
      {
        id: main.config.default_org_id,
        name: "Acme (test)",
        slug: "acme-test",
        is_default: true,
        directory_source: "manual",
        oidc_provider_id: null,
      },
    ]);
    // a second run with another ORG_NAME: still one row, new name, the slug is stable
    await run(testConfig({ ...envOverrides(main), ORG_NAME: "B" }));
    const again = await main.owner.query("SELECT name, slug FROM orgs");
    expect(again.rows).toEqual([{ name: "B", slug: "acme-test" }]);
    await run(main.config);
    const back = await main.owner.query("SELECT name FROM orgs");
    expect(back.rows).toEqual([{ name: "Acme (test)" }]);
  }, 60_000);

  it("entra_default_provider_seeded (IDN-042, ORG-016)", async () => {
    const env = await createEnv({
      ENTRA_TENANT_ID: "tenant-1",
      ENTRA_CLIENT_ID: "client-1",
      ENTRA_CLIENT_SECRET: randomBytes(8).toString("hex"),
    });
    await run(env.config);
    await run(env.config);
    const providers = await env.owner.query(
      "SELECT id, issuer_url, client_id, client_secret_enc FROM oidc_providers",
    );
    expect(providers.rows).toEqual([
      {
        id: "entra-default",
        issuer_url: "https://login.microsoftonline.com/tenant-1/v2.0",
        client_id: "client-1",
        client_secret_enc: null,
      },
    ]);
    const org = await env.owner.query("SELECT directory_source, oidc_provider_id FROM orgs");
    expect(org.rows).toEqual([{ directory_source: "entra", oidc_provider_id: "entra-default" }]);

    // ENTRA_AUTHORITY_URL is the full issuer URL; an org that already has a provider keeps it
    await env.owner.query("UPDATE orgs SET oidc_provider_id = NULL");
    const custom = testConfig({
      ...envOverrides(env),
      ENTRA_TENANT_ID: "tenant-1",
      ENTRA_CLIENT_ID: "client-2",
      ENTRA_CLIENT_SECRET: randomBytes(8).toString("hex"),
      ENTRA_AUTHORITY_URL: "http://mock-entra:8080/tenant-1/v2.0/",
    });
    await run(custom);
    const updated = await env.owner.query("SELECT issuer_url, client_id FROM oidc_providers");
    expect(updated.rows).toEqual([
      { issuer_url: "http://mock-entra:8080/tenant-1/v2.0", client_id: "client-2" },
    ]);
  }, 120_000);

  it("migrate_requires_owner_url", async () => {
    const config = testConfig({ MIGRATE_DATABASE_URL: undefined });
    const err = await run(config).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect(err instanceof Error ? err.message : "").toContain("MIGRATE_DATABASE_URL");
  });

  it("migrate_concurrent_runs_on_fresh_databases (PLT-015)", async () => {
    // roles are cluster-wide: six first runs at once must all succeed (no "tuple concurrently updated")
    const fresh = await Promise.all(Array.from({ length: 6 }, () => createEnv()));
    await Promise.all(fresh.map((e) => run(e.config)));
    for (const e of fresh) {
      const r = await e.owner.query<{ n: string }>("SELECT count(*) AS n FROM public._migrations");
      expect(Number(r.rows[0]?.n)).toBeGreaterThanOrEqual(1);
    }
  }, 180_000);

  it("migrate_cli_exit_codes (PLT-013)", async () => {
    // `main.ts migrate` as a child process (the api package's tsx): exit 0 with a valid env on a fresh database,
    // non-zero with the variable's name on stderr without one.
    const apiDir = join(import.meta.dirname, "../../api");
    const runMigrate = (
      vars: Record<string, string | undefined>,
    ): Promise<{ code: number | null; stderr: string }> =>
      new Promise((resolveRun, reject) => {
        const defined = Object.entries(vars).flatMap(([k, v]) => (v === undefined ? [] : [[k, v] as const]));
        const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", "migrate"], {
          cwd: apiDir,
          env: { PATH: process.env.PATH ?? "", ...Object.fromEntries(defined) },
        });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => {
          resolveRun({ code, stderr });
        });
      });

    const missing = await runMigrate(testEnv({ ...envOverrides(main), DATABASE_URL: undefined }));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("DATABASE_URL");

    const env = await createEnv();
    const first = await runMigrate(testEnv(envOverrides(env)));
    expect(first.code, first.stderr).toBe(0);
    const tables = await env.owner.query<{ n: string }>(
      "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
    );
    expect(Number(tables.rows[0]?.n)).toBeGreaterThanOrEqual(60); // 59 base tables and _migrations, plus later add-only ones
    const second = await runMigrate(testEnv(envOverrides(env)));
    expect(second.code, second.stderr).toBe(0);
  }, 180_000);
});

function envOverrides(env: Env): Record<string, string | undefined> {
  return {
    DATABASE_URL: withDatabase(runtimeUrl(), env.pgDb),
    MIGRATE_DATABASE_URL: withDatabase(ownerUrl(), env.pgDb),
    CLICKHOUSE_DB: env.chDb,
  };
}

describe("postgres schema rules", () => {
  it("updated_at_trigger (FCT-003)", async () => {
    await main.owner.query("INSERT INTO settings (org_id, key, value) VALUES ($1, 'trigger_test', '1')", [
      ORG_A,
    ]);
    const first = await main.owner.query<{ updated_at: Date }>(
      "SELECT updated_at FROM settings WHERE org_id = $1 AND key = 'trigger_test'",
      [ORG_A],
    );
    await new Promise((r) => setTimeout(r, 10));
    await main.owner.query("UPDATE settings SET value = '2' WHERE org_id = $1 AND key = 'trigger_test'", [
      ORG_A,
    ]);
    const second = await main.owner.query<{ updated_at: Date }>(
      "SELECT updated_at FROM settings WHERE org_id = $1 AND key = 'trigger_test'",
      [ORG_A],
    );
    expect(second.rows[0]?.updated_at.getTime()).toBeGreaterThan(
      first.rows[0]?.updated_at.getTime() ?? Infinity,
    );
    await main.owner.query("DELETE FROM settings WHERE key = 'trigger_test'");
  });

  it("every_table_has_updated_at_trigger and trigger_on_every_table (FCT-003, PLT-017)", async () => {
    const missing = await names(
      main.owner,
      `SELECT t.table_name AS n FROM information_schema.tables t
        WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND t.table_name <> '_migrations'
          AND (NOT EXISTS (SELECT 1 FROM information_schema.columns c
                 WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'updated_at'
                   AND c.data_type = 'timestamp with time zone' AND c.is_nullable = 'NO')
            OR NOT EXISTS (SELECT 1 FROM pg_trigger g JOIN pg_class k ON k.oid = g.tgrelid
                 JOIN pg_namespace s ON s.oid = k.relnamespace
                 WHERE s.nspname = 'public' AND k.relname = t.table_name AND NOT g.tgisinternal
                   AND g.tgname = t.table_name || '_set_updated_at'))`,
    );
    expect(missing).toEqual([]);
  });

  it("check_constraints (PLT-017 AC2)", async () => {
    const repo = "01920000-0000-7000-8000-0000000000f1";
    await main.owner.query(
      `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key)
       VALUES ($1, $2, 'github', 'x1', 'a/b', 'github.com/a/b', 'github.com/a/b')`,
      [repo, ORG_A],
    );
    const commit = (tracking: string): Promise<unknown> =>
      main.owner.query(
        "INSERT INTO repo_commits (org_id, repo_id, commit_sha, tracking) VALUES ($1, $2, $3, $4)",
        [ORG_A, repo, randomBytes(20).toString("hex"), tracking],
      );
    expect(await sqlState(commit("foo"))).toBe("23514");
    expect(
      await sqlState(
        main.owner.query(
          "INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type) VALUES ($1, $2, 'k', 'h1', 'p', 'personal')",
          [repo, ORG_A],
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlState(
        main.owner.query("INSERT INTO jobs (id, org_id, kind) VALUES ($1, $2, 'nope')", [repo, ORG_A]),
      ),
    ).toBe("23514");
    // ATT-001: the amended value is accepted
    await commit("automation");
    await main.owner.query("DELETE FROM repos WHERE id = $1", [repo]);
  });

  it("check_constraints_accept_amended_values: 33 job kinds (PLT-007)", async () => {
    expect(JOB_KINDS).toHaveLength(33);
    for (const kind of JOB_KINDS) {
      await main.owner.query("INSERT INTO jobs (id, org_id, kind) VALUES ($1, NULL, $2)", [
        `01920000-0000-7000-8000-${randomBytes(6).toString("hex")}`,
        kind,
      ]);
    }
    const def = await main.owner.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'jobs'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%repo_sync%'",
    );
    const listed = [...(def.rows[0]?.def.matchAll(/'([a-z_]+)'::text/g) ?? [])].map((m) => m[1]);
    expect(listed.sort()).toEqual([...JOB_KINDS].sort());
    await main.owner.query("DELETE FROM jobs");
  });

  it("fk_columns_indexed (PLT-017 AC3)", async () => {
    // For every foreign key, some index starts with exactly the key's columns.
    const unindexed = await names(
      main.owner,
      `SELECT c.conrelid::regclass::text || '.' || c.conname AS n FROM pg_constraint c
        WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid
                AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] = c.conkey)`,
    );
    expect(unindexed).toEqual([]);
  });

  it("every_table_has_org_id, deployment_tables_have_no_org_id (NFR-002 AC2, PLT-016)", async () => {
    const rows = await main.owner.query<{ t: string; nullable: string | null; type: string | null }>(
      `SELECT t.table_name AS t, c.is_nullable AS nullable, c.udt_name AS type
         FROM information_schema.tables t
         LEFT JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.column_name = 'org_id'
        WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND t.table_name <> '_migrations'`,
    );
    const noOrg = rows.rows.filter((r) => r.type === null).map((r) => r.t);
    expect(noOrg.sort()).toEqual([...DEPLOYMENT_TABLES].sort());
    for (const r of rows.rows.filter((x) => x.type !== null)) {
      expect(r.type, r.t).toBe("uuid");
      expect(r.nullable === "YES", `${r.t} org_id nullability`).toBe(NULLABLE_ORG_TABLES.includes(r.t));
    }
  });

  it("rls_enabled_on_every_org_table (ORG-007)", async () => {
    const rows = await main.owner.query<{ t: string; rls: boolean; policies: string }>(
      `SELECT c.relname AS t, c.relrowsecurity AS rls,
              (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_isolation') AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)`,
    );
    expect(rows.rows).toHaveLength(PG_TABLES.length - DEPLOYMENT_TABLES.length);
    for (const r of rows.rows) {
      expect(r.rls, `${r.t} has row-level security`).toBe(true);
      expect(Number(r.policies), `${r.t} has the org_isolation policy`).toBe(1);
    }
    const bare = await names(
      main.owner,
      `SELECT c.relname AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
        WHERE s.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)`,
    );
    expect(bare).toEqual([]);
  });

  it("jobs_dedupe_partial_unique", async () => {
    const insert = (id: string, org: string | null, status: string): Promise<unknown> =>
      main.owner.query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, status) VALUES ($1, $2, 'sweep', 'sweep', $3)",
        [id, org, status],
      );
    const id = (): string => `01920000-0000-7000-8000-${randomBytes(6).toString("hex")}`;
    const first = id();
    await insert(first, ORG_A, "queued");
    expect(await sqlState(insert(id(), ORG_A, "queued"))).toBe("23505");
    await insert(id(), ORG_B, "queued"); // another org: allowed
    await main.owner.query("UPDATE jobs SET status = 'done' WHERE id = $1", [first]);
    await insert(id(), ORG_A, "queued");
    // deployment-level jobs (NULL org) dedupe too (NULLS NOT DISTINCT)
    await insert(id(), null, "queued");
    expect(await sqlState(insert(id(), null, "running"))).toBe("23505");
    await main.owner.query("DELETE FROM jobs");
  });

  it("two_org_isolation_as_runtime_login (ORG-007, NFR-002)", async () => {
    const app = main.poolFor(main.config.database_url.reveal());
    await main.owner.query(
      "INSERT INTO settings (org_id, key, value) VALUES ($1, 'iso', '1'), ($2, 'iso', '2')",
      [ORG_A, ORG_B],
    );
    await main.owner.query(
      "INSERT INTO jobs (id, org_id, kind) VALUES ($1, $3, 'sweep'), ($2, $4, 'sweep'), ($5, NULL, 'facts_sync')",
      [
        "01920000-0000-7000-8000-000000000a01",
        "01920000-0000-7000-8000-000000000b01",
        ORG_A,
        ORG_B,
        "01920000-0000-7000-8000-000000000c01",
      ],
    );
    const inScope = async <T extends pg.QueryResultRow>(
      scope: { org?: string; all?: boolean },
      query: string,
    ): Promise<T[]> => {
      const client = await app.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('app.org_id', $1, true), set_config('app.org_scope', $2, true)",
          [scope.org ?? "", scope.all === true ? "all" : ""],
        );
        const r = await client.query<T>(query);
        await client.query("COMMIT");
        return r.rows;
      } finally {
        client.release();
      }
    };
    const orgsOf = async (scope: { org?: string; all?: boolean }): Promise<string[]> =>
      (await inScope<{ org_id: string }>(scope, "SELECT org_id FROM settings WHERE key = 'iso'")).map(
        (r) => r.org_id,
      );
    expect(await orgsOf({ org: ORG_A })).toEqual([ORG_A]);
    expect(await orgsOf({ org: ORG_B })).toEqual([ORG_B]);
    expect(await orgsOf({})).toEqual([]);
    expect((await orgsOf({ all: true })).sort()).toEqual([ORG_A, ORG_B]);
    // jobs: a NULL-org (deployment-level) row is visible in every org scope, another org's row never
    const jobs = async (s: { org?: string; all?: boolean }): Promise<string[]> =>
      (
        await inScope<{ kind: string; org_id: string | null }>(
          s,
          "SELECT kind, org_id FROM jobs ORDER BY kind",
        )
      ).map((r) => `${r.kind}:${r.org_id ?? "null"}`);
    expect(await jobs({ org: ORG_A })).toEqual([`facts_sync:null`, `sweep:${ORG_A}`]);
    expect(await jobs({ all: true })).toHaveLength(3);
    // a write for another org is refused
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [ORG_A]);
      expect(
        await sqlState(
          client.query("INSERT INTO settings (org_id, key, value) VALUES ($1, 'x', '1')", [ORG_B]),
        ),
      ).toBe("42501");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await main.owner.query("DELETE FROM settings WHERE key = 'iso'");
    await main.owner.query("DELETE FROM jobs");
  });
});

describe("logins and grants", () => {
  it("dict_login_is_read_only (NFR-025)", async () => {
    const dict = main.poolFor(
      withDatabase(
        `postgres://${encodeURIComponent(main.config.clickhouse_pg_user)}:${encodeURIComponent(main.config.clickhouse_pg_password.reveal())}@${new URL(ownerUrl()).host}/x`,
        main.pgDb,
      ),
    );
    const r = await dict.query<{ n: string }>("SELECT count(*) AS n FROM ch_dict_person");
    expect(r.rows[0]?.n).toBe("0");
    expect(await sqlState(dict.query("SELECT 1 FROM people"))).toBe("42501");
    expect(await sqlState(dict.query("SELECT 1 FROM oauth_tokens"))).toBe("42501");
    expect(
      await sqlState(dict.query("INSERT INTO settings (org_id, key, value) VALUES ($1, 'k', '1')", [ORG_A])),
    ).toBe("42501");
  });

  it("dict_views_hidden_from_runtime_login (NFR-025, 09 section 10 G49)", async () => {
    const app = main.poolFor(main.config.database_url.reveal());
    expect(await sqlState(app.query("SELECT 1 FROM ch_dict_person"))).toBe("42501");
    expect(await sqlState(app.query("SELECT 1 FROM ch_dict_repo"))).toBe("42501");
  });

  it("dict_login_password_rotates (NFR-025)", async () => {
    const user = `gitai_rot_${randomBytes(4).toString("hex")}`;
    const a = randomBytes(8).toString("hex");
    const b = randomBytes(8).toString("hex");
    const url = (pw: string): string => `postgres://${user}:${pw}@${new URL(ownerUrl()).host}/${main.pgDb}`;
    try {
      await ensureLogin(main.ownerDb, user, a, "gitai_dict_reader");
      const pa = main.poolFor(url(a));
      expect((await pa.query("SELECT 1 FROM ch_dict_person")).rowCount).toBe(0);
      await ensureLogin(main.ownerDb, user, b, "gitai_dict_reader");
      expect(await sqlState(main.poolFor(url(a)).query("SELECT 1"))).toBe("28P01");
      const pb = main.poolFor(url(b));
      expect((await pb.query("SELECT 1 FROM ch_dict_person")).rowCount).toBe(0);
      const roles = await main.owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [user]);
      expect(roles.rowCount).toBe(1);
      const flags = await main.owner.query<{
        rolsuper: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
      }>("SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1", [user]);
      expect(flags.rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false });
    } finally {
      await main.owner.query(`DROP ROLE IF EXISTS ${user}`);
    }
  });

  it("ensureLogin builds statements server-side and rejects other roles", async () => {
    const user = `gitai_q_${randomBytes(4).toString("hex")}`;
    const odd = `it's "quoted"`;
    try {
      await ensureLogin(main.ownerDb, `${user} "x"`, odd, "gitai_dict_reader");
      const r = await main.owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [`${user} "x"`]);
      expect(r.rowCount).toBe(1);
    } finally {
      await main.owner.query(`DROP ROLE IF EXISTS "${user} ""x"""`);
    }
    // @ts-expect-error member_of is a closed union; the runtime check is what stops a caller that bypasses types
    await expect(ensureLogin(main.ownerDb, user, "x", "pg_read_all_data")).rejects.toThrow(/can only join/);
  });

  it("dict_login_refuses_owner", async () => {
    const owner = loginOf(ownerUrl());
    await expect(
      ensureLogin(main.ownerDb, owner, randomBytes(8).toString("hex"), "gitai_dict_reader"),
    ).rejects.toThrow(/migration user/);
    const still = main.poolFor(ownerUrl());
    expect((await still.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  });

  it("runtime_login_rows_only (NFR-026 AC1)", async () => {
    const app = main.poolFor(main.config.database_url.reveal());
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [ORG_A]);
      await client.query("INSERT INTO settings (org_id, key, value) VALUES ($1, 'rw', '1')", [ORG_A]);
      await client.query("UPDATE settings SET value = '2' WHERE key = 'rw'");
      expect((await client.query("SELECT 1 FROM settings WHERE key = 'rw'")).rowCount).toBe(1);
      await client.query("DELETE FROM settings WHERE key = 'rw'");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    for (const stmt of [
      "CREATE TABLE x (i int)",
      "ALTER TABLE settings ADD COLUMN y int",
      "DROP TABLE settings",
      "CREATE ROLE z",
      "INSERT INTO _migrations (version, name, checksum) VALUES (9999, 'x', 'x')",
    ]) {
      expect(await sqlState(app.query(stmt)), stmt).toBe("42501");
    }
  });

  // PLT-020, 09 section 10.8 TS16 item 4 (SEC1): the audit trail is append-only for the runtime login
  it("audit_log_is_append_only_for_runtime_login (PLT-020)", async () => {
    const app = main.poolFor(main.config.database_url.reveal());
    const client = await app.connect();
    const id = "01920000-0000-7000-8000-0000000000a1";
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [ORG_A]);
      await client.query(
        "INSERT INTO audit_log (id, org_id, action, target, at) VALUES ($1, $2, 'sec1.test', 't', now())",
        [id, ORG_A],
      );
      expect((await client.query("SELECT 1 FROM audit_log WHERE id = $1", [id])).rowCount).toBe(1);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await sqlState(app.query("UPDATE audit_log SET action = 'x' WHERE id = $1", [id]))).toBe("42501");
    expect(await sqlState(app.query("DELETE FROM audit_log WHERE id = $1", [id]))).toBe("42501");
    expect(await sqlState(app.query("TRUNCATE audit_log"))).toBe("42501");
    await main.owner.query("DELETE FROM audit_log WHERE id = $1", [id]);
  });

  it("runtime_login_covers_later_tables (NFR-026 AC2)", async () => {
    await main.owner.query("CREATE TABLE t_later (org_id uuid NOT NULL)");
    const app = main.poolFor(main.config.database_url.reveal());
    await app.query("INSERT INTO t_later (org_id) VALUES ($1)", [ORG_A]);
    await main.owner.query("DROP TABLE t_later");
  });
});

describe("clickhouse schema", () => {
  it("ch_timestamp_types (PLT-018 AC1, FCT-012)", async () => {
    const rows = await chRows<{ table: string; name: string; type: string }>(
      main.ch,
      `SELECT table, name, type FROM system.columns WHERE database = '${main.chDb}'
        AND type LIKE '%DateTime%' AND table NOT LIKE 'otel\\_%'`,
    );
    expect(rows.length).toBeGreaterThan(40);
    const bad = rows.filter(
      (r) => r.type !== "DateTime64(3, 'UTC')" && r.type !== "Nullable(DateTime64(3, 'UTC'))",
    );
    expect(bad).toEqual([]);
  });

  it("every ClickHouse table has org_id UUID (NFR-002 AC2, PLT-016)", async () => {
    const tables = await chRows<{ name: string }>(
      main.ch,
      `SELECT name FROM system.tables WHERE database = '${main.chDb}' AND engine != 'Dictionary'
        AND name != '_migrations' AND name NOT LIKE 'otel\\_%' AND name NOT LIKE '.inner%' AND name NOT LIKE '%\\_pre\\_otel1'
        AND engine NOT IN ('MaterializedView', 'View')`,
    );
    expect(tables.map((t) => t.name).sort()).toEqual([...CH_TABLES].sort());
    const cols = await chRows<{ table: string; type: string }>(
      main.ch,
      `SELECT table, type FROM system.columns WHERE database = '${main.chDb}' AND name = 'org_id'`,
    );
    const byTable = new Map(cols.map((c) => [c.table, c.type]));
    for (const t of CH_TABLES) {
      expect(byTable.get(t), `${t}.org_id`).toBe("UUID");
    }
  });

  it("ch_engines_and_sort_keys (ING-010, TRN-002, FCT-009)", async () => {
    const rows = await chRows<{ name: string; engine_full: string; sorting_key: string }>(
      main.ch,
      `SELECT name, engine_full, sorting_key FROM system.tables WHERE database = '${main.chDb}'`,
    );
    const t = new Map(rows.map((r) => [r.name, r]));
    for (const name of ["gitai_events_raw", "fact_checkpoint", "fact_agent_usage", "cli_logs"]) {
      expect(t.get(name)?.sorting_key, name).toContain("event_hash");
      expect(t.get(name)?.engine_full, name).toContain("ReplacingMergeTree");
    }
    expect(t.get("fact_committed")?.engine_full).toContain("ReplacingMergeTree(received_at)");
    expect(t.get("fact_session_events")?.sorting_key).toBe("org_id, session_id, event_key");
    for (const name of ["repo_commits", "note_sessions", "note_ranges"]) {
      expect(t.get(name)?.engine_full, name).toContain("ReplacingMergeTree(updated_at, is_deleted)");
    }
    // OTEL1 (1806 to 1808): the OTel tables and the four Claude Code fact tables dedupe on a key column, and no helper table is left
    for (const name of [
      ...CH_OTEL,
      "fact_edit_decisions",
      "fact_cc_cost",
      "fact_active_time",
      "fact_cc_api_errors",
    ]) {
      expect(t.get(name)?.engine_full, name).toContain("ReplacingMergeTree");
      expect(t.get(name)?.sorting_key, name).toMatch(/(PointKey|RowKey)$/);
    }
    expect([...t.keys()].filter((name) => name.endsWith("_v2"))).toEqual([]); // the old tables stay as <name>_pre_otel1 (recovery path)
    const roles = await chRows<{ name: string }>(
      main.ch,
      "SELECT name FROM system.roles WHERE name LIKE 'gitai_%'",
    );
    expect(roles.map((r) => r.name)).toEqual(
      expect.arrayContaining(["gitai_reader", "gitai_quarantine_admin"]),
    );
  });

  const insertTwice = async (table: string, row: Record<string, unknown>, times: number): Promise<number> => {
    for (let i = 0; i < times; i++) {
      await main.ch.insert({
        table: `${main.chDb}.${table}`,
        values: [row],
        format: "JSONEachRow",
        clickhouse_settings: { date_time_input_format: "best_effort" },
      });
    }
    await main.ch.command({ query: `OPTIMIZE TABLE ${main.chDb}.${table} FINAL` });
    const r = await chRows<{ n: string }>(main.ch, `SELECT count() AS n FROM ${main.chDb}.${table}`);
    return Number(r[0]?.n);
  };
  const hash = "a".repeat(64);

  it("ch_dedupe_on_replay (ING-010)", async () => {
    const row = {
      org_id: ORG_A, event_ts: "2026-01-02T03:04:05.678Z", received_at: "2026-01-02T03:04:06.000Z",
      event_hash: hash, commit_sha: "c".repeat(40), tool: "all", model: "",
    }; // prettier-ignore
    expect(await insertTwice("fact_committed", row, 2)).toBe(1);
  });

  it("ch_cli_logs_dedupe (CMP-014)", async () => {
    // cli_logs has a 30-day TTL on received_at, so the row must be recent
    const recent = new Date(performance.timeOrigin + performance.now()).toISOString();
    const row = { org_id: ORG_A, event_ts: recent, received_at: recent, event_hash: hash, message: "m" };
    expect(await insertTwice("cli_logs", row, 2)).toBe(1);
  });

  it("ch_session_events_dedupe (TRN-002)", async () => {
    const row = {
      org_id: ORG_A, event_ts: "2026-01-02T03:04:05.678Z", received_at: "2026-01-02T03:04:06.000Z",
      session_id: "s1", event_key: "h_abc", raw_json: "{}",
    }; // prettier-ignore
    expect(await insertTwice("fact_session_events", row, 3)).toBe(1);
  });

  it("dictionary_loads (FCT-011)", async () => {
    const person = "01920000-0000-7000-8000-0000000000d1";
    await main.owner.query(
      "INSERT INTO people (id, display_name, primary_email) VALUES ($1, 'A', 'a@x.com')",
      [person],
    );
    await main.owner.query(
      "INSERT INTO person_emails (email, person_id, source) VALUES ('b@x.com', $1, 'manual')",
      [person],
    );
    await main.ch.command({ query: `SYSTEM RELOAD DICTIONARY ${main.chDb}.dict_person_by_email` });
    const r = await chRows<{ id: string }>(
      main.ch,
      `SELECT toString(dictGet('${main.chDb}.dict_person_by_email', 'person_id', tuple('a@x.com'))) AS id`,
    );
    expect(r[0]?.id).toBe(person);
    const viaEmail = await chRows<{ id: string }>(
      main.ch,
      `SELECT toString(dictGet('${main.chDb}.dict_person_by_email', 'person_id', tuple('b@x.com'))) AS id`,
    );
    expect(viaEmail[0]?.id).toBe(person);
    await main.owner.query("DELETE FROM person_emails");
    await main.owner.query("DELETE FROM people");
  });
});
