// Integration-test support for the worker (T05): a throwaway, migrated Postgres database per test file, real
// `Stores` over it, and the small helpers the runtime tests share. Needs the stores (Postgres, ClickHouse, Azurite).
import { randomBytes } from "node:crypto";
import {
  AppError,
  connectStores,
  db,
  jobs,
  loadConfig,
  migrate,
  newId,
  type Config,
  type Database,
  type JobOutcome,
  type NewJob,
  type Stores,
  type Uuid,
} from "@gitai/core";
import { Kysely, PostgresDialect, type Selectable } from "kysely";
import pg from "pg";
import { registry } from "../src/jobs/index.js";
import type { JobHandler } from "../src/jobs/types.js";
import { runWorker, type RuntimeOptions } from "../src/runtime.js";
import { createGithubClient } from "../src/github/index.js";

const DEFAULT_ORG = "01920000-0000-7000-8000-000000000001";

function env(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const e = process.env;
  return {
    APP_ENV: "test",
    PUBLIC_BASE_URL: "https://gitai.localtest.me",
    ORG_ID: DEFAULT_ORG,
    ORG_NAME: "Acme (test)",
    SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    DATABASE_URL: e.DATABASE_URL ?? "postgres://gitai_app:gitai_app@localhost:5432/gitai",
    MIGRATE_DATABASE_URL: e.MIGRATE_DATABASE_URL ?? "postgres://gitai:gitai@localhost:5432/gitai",
    CLICKHOUSE_URL: e.CLICKHOUSE_URL ?? "http://localhost:8123",
    CLICKHOUSE_USER: e.CLICKHOUSE_USER ?? "gitai",
    CLICKHOUSE_PASSWORD: e.CLICKHOUSE_PASSWORD ?? "gitai",
    CLICKHOUSE_PG_USER: "gitai_dict",
    CLICKHOUSE_PG_PASSWORD: "gitai_dict",
    BLOB_CONNECTION_STRING: e.BLOB_CONNECTION_STRING ?? "UseDevelopmentStorage=true",
    LOG_LEVEL: "warn",
    ...overrides,
  };
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

export interface TestEnv {
  config: Config;
  /** The schema owner: bypasses row-level security, for setup and assertions. */
  owner: Kysely<Database>;
  /** Real stores as the runtime login (row-level security applies), `APP_ENV=test`. */
  stores: Stores;
  /** More stores over the same database, for a second runtime. */
  newStores(): Promise<Stores>;
  /** Empties the tables the tests write, so the next test starts clean. */
  reset(): Promise<void>;
  /** Writes `deployment_settings` `test.clock_now` (an ISO string, or null for the system clock). */
  setClock(at: Date | null): Promise<void>;
  drop(): Promise<void>;
}

export async function createTestEnv(): Promise<TestEnv> {
  const base = env();
  const ownerUrl = base.MIGRATE_DATABASE_URL ?? "";
  const runtimeUrl = base.DATABASE_URL ?? "";
  const name = `gitai_t_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const ownerPool = new pg.Pool({ connectionString: withDatabase(ownerUrl, name), max: 2 });
  ownerPool.on("error", () => undefined);
  const owner = new Kysely<Database>({ dialect: new PostgresDialect({ pool: ownerPool }) });
  const config = loadConfig(
    env({ DATABASE_URL: withDatabase(runtimeUrl, name), MIGRATE_DATABASE_URL: withDatabase(ownerUrl, name) }),
  );
  await migrate.runPostgres(owner, config.migrations_dir);
  const login = new URL(runtimeUrl);
  await migrate.ensureLogin(
    owner,
    decodeURIComponent(login.username),
    decodeURIComponent(login.password),
    "gitai_app_rw",
  );
  const opened: Stores[] = [];
  const newStores = async (): Promise<Stores> => {
    const s = await connectStores(config);
    opened.push(s);
    return s;
  };
  const stores = await newStores();
  return {
    config,
    owner,
    stores,
    newStores,
    async reset() {
      for (const table of [
        "jobs",
        "job_schedules",
        "deployment_settings",
        "settings",
        "repos",
        "orgs",
      ] as const) {
        await owner.deleteFrom(table).execute();
      }
    },
    async setClock(at) {
      await owner
        .insertInto("deployment_settings")
        .values({ key: "test.clock_now", value: JSON.stringify(at === null ? null : at.toISOString()) })
        .onConflict((oc) => oc.column("key").doUpdateSet((eb) => ({ value: eb.ref("excluded.value") })))
        .execute();
    },
    async drop() {
      await Promise.all(opened.map((s) => s.close()));
      await ownerPool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** The real time, without the clocks the code under test uses. */
export function realNow(): Date {
  return new Date(performance.timeOrigin + performance.now());
}

/** Polls `probe` until it returns a value (not null, undefined or false) or `timeout_ms` of real time passes. */
export async function eventually<T>(
  probe: () => Promise<T | null | undefined | false>,
  timeout_ms = 15_000,
): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = await probe();
    if (v !== null && v !== undefined && v !== false) {
      return v;
    }
    if (performance.now() - start > timeout_ms) {
      throw AppError.internal(`condition not met within ${String(timeout_ms)} ms`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

/** A handler for every kind: those in `fakes`, and for the rest one that finishes at once. */
export function handlersWith(...fakes: JobHandler[]): JobHandler[] {
  const doneAtOnce = (kind: JobHandler["kind"]): JobHandler => ({
    kind,
    run: () => Promise.resolve<JobOutcome>({ kind: "done" }),
  });
  return registry.map((r) => fakes.find((f) => f.kind === r.kind) ?? doneAtOnce(r.kind));
}

export interface Started {
  signal: AbortController;
  /** Resolves when `runWorker` has returned after a graceful stop. */
  finished: Promise<void>;
  stop(): Promise<void>;
}

/** Starts `runWorker` in the background (poll interval 100 ms so tests need no long waits). */
export function startRuntime(
  stores: Stores,
  handlers: readonly JobHandler[],
  opts: Partial<Omit<RuntimeOptions, "signal">> = {},
): Started {
  const signal = new AbortController();
  const finished = runWorker(
    stores,
    createGithubClient(stores.config, stores.clock),
    {
      concurrency: 4,
      worker_id: `test-${newId()}`,
      poll_interval_ms: 100,
      stale_after_ms: 35 * 60_000,
      ...opts,
      signal: signal.signal,
    },
    handlers,
  );
  return {
    signal,
    finished,
    async stop() {
      signal.abort();
      await finished;
    },
  };
}

/** A queue row by id, read as the schema owner. */
export async function jobRow(t: TestEnv, id: Uuid): Promise<Selectable<Database["jobs"]>> {
  return t.owner.selectFrom("jobs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

/** Enqueues one job for `org` as the runtime login would (inside `withOrg`); fails when it was a duplicate. */
export async function enqueueFor(t: TestEnv, org: Uuid, job: NewJob, now: Date): Promise<Uuid> {
  const id = await db.withOrg(t.stores, org, (tx) => jobs.enqueue(tx, org, job, now));
  if (id === null) {
    throw AppError.internal(`enqueue of ${job.kind} was a duplicate`);
  }
  return id;
}
