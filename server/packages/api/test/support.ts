// Helpers of the api integration tests (T08). Every test file gets its own Postgres database `gitai_t_<hex>` and
// ClickHouse databases `gitai_t_<hex>` and `otelq_t_<hex>` (migrated with the real runner), dropped at the end, so
// parallel files and other tasks' tests on the same stores never share mutable state (09 section 8.1).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createClient } from "@clickhouse/client";
import {
  AppError,
  connectStores,
  loadConfig,
  migrate,
  newId,
  type Config,
  type Stores,
  type Uuid,
} from "@gitai/core";
import pg from "pg";

/** Fake test key (32 bytes of 0x07, base64). Fixtures only; never a real secret. */
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");

/** `UseDevelopmentStorage=true`: the SDK expands it to Azurite on 127.0.0.1:10000. */
const AZURITE = "UseDevelopmentStorage=true";

/** The `.env.test` values with host names replaced by localhost (what `task test:integration` exports). */
export function testEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const e = process.env;
  return {
    APP_ENV: "test",
    PUBLIC_BASE_URL: "https://gitai.localtest.me",
    ORG_ID: "01920000-0000-7000-8000-000000000001",
    ORG_NAME: "Acme (test)",
    SECRETS_ENCRYPTION_KEY: TEST_KEY,
    DATABASE_URL: e.DATABASE_URL ?? "postgres://gitai_app:gitai_app@localhost:5432/gitai",
    MIGRATE_DATABASE_URL: e.MIGRATE_DATABASE_URL ?? "postgres://gitai:gitai@localhost:5432/gitai",
    CLICKHOUSE_URL: e.CLICKHOUSE_URL ?? "http://localhost:8123",
    CLICKHOUSE_USER: e.CLICKHOUSE_USER ?? "gitai",
    CLICKHOUSE_PASSWORD: e.CLICKHOUSE_PASSWORD ?? "gitai",
    CLICKHOUSE_PG_USER: "gitai_dict",
    CLICKHOUSE_PG_PASSWORD: "gitai_dict",
    BLOB_CONNECTION_STRING: e.BLOB_CONNECTION_STRING ?? AZURITE,
    LOG_LEVEL: "warn",
    ...overrides,
  };
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function required(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined) {
    throw AppError.internal(`${name} is not set`);
  }
  return v;
}

export interface Scratch {
  config: Config;
  stores: Stores;
  /** The schema owner (bypasses row-level security): setup and assertions. */
  owner: pg.Pool;
  /** The environment variables of `config`, for a child process. */
  env: Record<string, string>;
  /** Inserts an org (deployment-level `orgs` row) and returns its id. */
  insertOrg(slug: string): Promise<Uuid>;
  drop(): Promise<void>;
}

/** A migrated scratch database with a connected `Stores` (APP_ENV from `overrides`, default `test`). */
export async function createScratch(overrides: Record<string, string | undefined> = {}): Promise<Scratch> {
  const base = testEnv(overrides);
  const id = randomBytes(4).toString("hex");
  const db = `gitai_t_${id}`;
  const admin = new pg.Pool({ connectionString: required(base, "MIGRATE_DATABASE_URL"), max: 1 });
  await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();
  const env: Record<string, string | undefined> = {
    ...base,
    DATABASE_URL: withDatabase(required(base, "DATABASE_URL"), db),
    MIGRATE_DATABASE_URL: withDatabase(required(base, "MIGRATE_DATABASE_URL"), db),
    CLICKHOUSE_DB: db,
  };
  const config = loadConfig(env);
  const owner = new pg.Pool({ connectionString: required(env, "MIGRATE_DATABASE_URL"), max: 2 });
  owner.on("error", () => undefined);
  await migrate.run(config);
  const stores = await connectStores(config);
  const ch = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
  });
  const defined: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) {
      defined[k] = v;
    }
  }
  return {
    config,
    stores,
    owner,
    env: defined,
    async insertOrg(slug: string): Promise<Uuid> {
      const org = newId();
      await owner.query(
        "INSERT INTO orgs (id, name, slug, is_default, directory_source) VALUES ($1, $2, $3, false, 'manual')",
        [org, slug, slug],
      );
      return org;
    },
    async drop(): Promise<void> {
      await stores.close();
      await owner.end();
      await ch.command({ query: `DROP DATABASE IF EXISTS ${db} SYNC` });
      await ch.close();
      const adminAgain = new pg.Pool({ connectionString: required(base, "MIGRATE_DATABASE_URL"), max: 1 });
      await adminAgain.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
      await adminAgain.end();
    },
  };
}

/** The variables of `deploy/compose/.env.test` (fake values only) with host names replaced by localhost. */
export async function readEnvTest(): Promise<Record<string, string>> {
  const text = await readFile(resolve(import.meta.dirname, "../../../../deploy/compose/.env.test"), "utf8");
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m?.[1] !== undefined && m[2] !== undefined) {
      out[m[1]] = m[2];
    }
  }
  return out;
}
