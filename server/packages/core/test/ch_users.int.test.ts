// CHU1 integration tests (OTL-010, T18-q4): the least-privilege ClickHouse users created by `api migrate`, against a real
// ClickHouse. Each user connects with its own login. Databases `gitai_t_<hex>` (plus `_landing`) and `otelq_t_<hex>` are
// dropped at the end; the users are server-wide and keep the `.env.test` fake passwords.
import { randomBytes } from "node:crypto";
import { ClickHouseLogLevel, createClient, type ClickHouseClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { chVarsFromConfig, provisionClickhouseUsers, runClickhouse, type ChVars } from "../src/migrate.js";
import { testConfig } from "./fixtures.js";

const ORG = "01920000-0000-7000-8000-000000000001";
const id = randomBytes(4).toString("hex");
const chDb = `gitai_t_${id}`;
const quarantineDb = `otelq_t_${id}`;
const env = process.env;
const PASSWORDS = {
  collector: env.CLICKHOUSE_COLLECTOR_PASSWORD ?? "gitai_collector",
  worker: env.CLICKHOUSE_WORKER_PASSWORD ?? "gitai_worker",
  api: env.CLICKHOUSE_API_PASSWORD ?? "gitai_api",
};

let config: Config;
let vars: ChVars;
let admin: ClickHouseClient;
const clients: ClickHouseClient[] = [];

function login(username: string, password: string): ClickHouseClient {
  const c = createClient({
    url: config.clickhouse_url,
    username,
    password,
    log: { level: ClickHouseLogLevel.OFF },
  });
  clients.push(c);
  return c;
}

/** The ClickHouse error code of a failing statement, or null when it succeeds. */
async function failure(c: ClickHouseClient, query: string): Promise<string | null> {
  try {
    await c.command({ query });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

const ACCESS_DENIED = /ACCESS_DENIED|Not enough privileges/;

async function count(c: ClickHouseClient, table: string): Promise<number> {
  const r = await c.query({ query: `SELECT count() AS n FROM ${table}`, format: "JSONEachRow" });
  return Number((await r.json<{ n: string }>())[0]?.n);
}

const LOG_ROW =
  `(now64(9), 'claude-code', 'x', map('gitai.org_id', '${ORG}', 'service.name', 'claude-code'), ` +
  `map('session.id', 's1', 'event.name', 'api_request'))`;
const LOG_COLS = "(Timestamp, ServiceName, Body, ResourceAttributes, LogAttributes)";

beforeAll(async () => {
  config = testConfig({
    CLICKHOUSE_DB: chDb,
    CLICKHOUSE_COLLECTOR_PASSWORD: PASSWORDS.collector,
    CLICKHOUSE_WORKER_PASSWORD: PASSWORDS.worker,
    CLICKHOUSE_API_PASSWORD: PASSWORDS.api,
  });
  vars = { ...chVarsFromConfig(config), ch_quarantine_db: quarantineDb };
  admin = login(config.clickhouse_user, config.clickhouse_password.reveal());
  await runClickhouse(config, vars);
  await provisionClickhouseUsers(config, vars);
}, 120_000);

afterAll(async () => {
  // roles and users are server-wide: take this run's databases off them again
  for (const who of ["gitai_collector", "gitai_worker", "gitai_api"]) {
    for (const db of [chDb, `${chDb}_landing`, quarantineDb]) {
      await admin.command({ query: `REVOKE ALL ON ${db}.* FROM ${who}` });
    }
  }
  await admin.command({ query: `REVOKE ALL ON ${chDb}.* FROM gitai_quarantine_admin` });
  await admin.command({ query: `REVOKE ALL ON ${quarantineDb}.* FROM gitai_quarantine_admin` });
  await admin.command({ query: `DROP DATABASE IF EXISTS ${chDb} SYNC` });
  await admin.command({ query: `DROP DATABASE IF EXISTS ${chDb}_landing SYNC` });
  await admin.command({ query: `DROP DATABASE IF EXISTS ${quarantineDb} SYNC` });
  await Promise.all(clients.map((c) => c.close()));
}, 120_000);

describe("least-privilege ClickHouse users (OTL-010)", () => {
  it("collector_writes_landing_and_quarantine_only", async () => {
    const collector = login("gitai_collector", PASSWORDS.collector);
    // the scrub views run as their definer: the row reaches gitai.otel_logs without any grant on it
    expect(
      await failure(collector, `INSERT INTO ${chDb}_landing.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`),
    ).toBeNull();
    expect(await count(admin, `${chDb}.otel_logs`)).toBeGreaterThan(0);
    expect(
      await failure(collector, `INSERT INTO ${quarantineDb}.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`),
    ).toBeNull();
    expect(await count(admin, `${quarantineDb}.otel_logs`)).toBe(1);

    expect(await failure(collector, `SELECT count() FROM ${quarantineDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(collector, `SELECT count() FROM ${chDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(collector, `SELECT count() FROM ${chDb}_landing.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(collector, `INSERT INTO ${chDb}.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`)).toMatch(
      ACCESS_DENIED,
    );
    expect(await failure(collector, `INSERT INTO ${chDb}.fact_cc_cost (org_id) VALUES ('${ORG}')`)).toMatch(
      ACCESS_DENIED,
    );
    expect(await failure(collector, `ALTER TABLE ${quarantineDb}.otel_logs DELETE WHERE 1`)).toMatch(
      ACCESS_DENIED,
    );
    expect(await failure(collector, `DELETE FROM ${quarantineDb}.otel_logs WHERE 1`)).toMatch(ACCESS_DENIED);
    expect(await failure(collector, `DROP TABLE ${quarantineDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(collector, `CREATE TABLE ${quarantineDb}.t (a UInt8) ENGINE = Memory`)).toMatch(
      ACCESS_DENIED,
    );
  });

  it("worker_reads_and_deletes_quarantine_and_otel_tables_but_cannot_drop", async () => {
    const worker = login("gitai_worker", PASSWORDS.worker);
    expect(await count(worker, `${quarantineDb}.otel_logs`)).toBeGreaterThan(0);
    expect(await count(worker, `${chDb}.otel_logs`)).toBeGreaterThan(0);
    expect(await failure(worker, `DELETE FROM ${chDb}.otel_logs WHERE 1`)).toBeNull();
    expect(await failure(worker, `DELETE FROM ${quarantineDb}.otel_logs WHERE 1`)).toBeNull();
    expect(
      await failure(worker, `INSERT INTO ${quarantineDb}.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`),
    ).toBeNull();
    expect(await failure(worker, `ALTER TABLE ${quarantineDb}.otel_logs DELETE WHERE 1`)).toBeNull();
    expect(await failure(worker, `DROP TABLE ${quarantineDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(worker, `DROP TABLE ${chDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(worker, `TRUNCATE TABLE ${chDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(worker, `CREATE TABLE ${chDb}.t (a UInt8) ENGINE = Memory`)).toMatch(ACCESS_DENIED);
    expect(
      await failure(worker, `INSERT INTO ${chDb}_landing.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`),
    ).toMatch(ACCESS_DENIED);
  });

  it("quarantine_role_carries_the_replay_cleanup_grant", async () => {
    const r = await admin.query({
      query: `SELECT access_type, database, table FROM system.grants WHERE role_name = 'gitai_quarantine_admin'`,
      format: "JSONEachRow",
    });
    const grants = await r.json<{ access_type: string; database: string | null; table: string | null }>();
    expect(grants).toContainEqual({ access_type: "ALTER DELETE", database: chDb, table: "otel_" });
    expect(grants).toContainEqual({ access_type: "SELECT", database: quarantineDb, table: null });
  });

  it("api_cannot_touch_quarantine", async () => {
    const api = login("gitai_api", PASSWORDS.api);
    expect(await count(api, `${chDb}.fact_cc_cost`)).toBe(0);
    expect(await failure(api, `INSERT INTO ${chDb}.fact_cc_cost (org_id) VALUES ('${ORG}')`)).toBeNull();
    expect(await failure(api, `DELETE FROM ${chDb}.fact_cc_cost WHERE 1`)).toBeNull();
    expect(await failure(api, `SELECT count() FROM ${quarantineDb}.otel_logs`)).toMatch(ACCESS_DENIED);
    expect(await failure(api, `INSERT INTO ${quarantineDb}.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`)).toMatch(
      ACCESS_DENIED,
    );
    expect(await failure(api, `DELETE FROM ${quarantineDb}.otel_logs WHERE 1`)).toMatch(ACCESS_DENIED);
    expect(await failure(api, `DROP TABLE ${chDb}.fact_cc_cost`)).toMatch(ACCESS_DENIED);
    expect(await failure(api, `INSERT INTO ${chDb}_landing.otel_logs ${LOG_COLS} VALUES ${LOG_ROW}`)).toMatch(
      ACCESS_DENIED,
    );
  });

  it("every_materialized_view_has_a_definer", async () => {
    const r = await admin.query({
      query: `SELECT database, name FROM system.tables WHERE engine = 'MaterializedView'
        AND database IN ('${chDb}', '${chDb}_landing', '${quarantineDb}')
        AND create_table_query NOT LIKE '%SQL SECURITY DEFINER%'`,
      format: "JSONEachRow",
    });
    expect(await r.json()).toEqual([]);
  });

  it("provisioning_is_idempotent_and_rotates_passwords", async () => {
    const grants = async (): Promise<string[]> => {
      const r = await admin.query({
        query: `SELECT g FROM (
            SELECT concat(user_name, access_type, database, table) AS g FROM system.grants
            WHERE user_name IN ('gitai_collector', 'gitai_worker', 'gitai_api')
            UNION ALL SELECT concat(user_name, granted_role_name) AS g FROM system.role_grants
            WHERE user_name IN ('gitai_collector', 'gitai_worker', 'gitai_api')) ORDER BY g`,
        format: "JSONEachRow",
      });
      return (await r.json<{ g: string }>()).map((x) => x.g);
    };
    const before = await grants();
    expect(before.length).toBeGreaterThan(5);
    await provisionClickhouseUsers(config, vars);
    expect(await grants()).toEqual(before);
    const rotated = testConfig({
      CLICKHOUSE_DB: chDb,
      CLICKHOUSE_API_PASSWORD: `${PASSWORDS.api}-rotated`,
    });
    try {
      await provisionClickhouseUsers(rotated, vars);
      expect(await count(login("gitai_api", `${PASSWORDS.api}-rotated`), `${chDb}.fact_cc_cost`)).toBe(0);
      expect(await failure(login("gitai_api", PASSWORDS.api), "SELECT 1")).toMatch(
        /AUTHENTICATION_FAILED|Authentication failed/,
      );
    } finally {
      await provisionClickhouseUsers(config, vars); // back to the shared fake password
    }
  });
});
