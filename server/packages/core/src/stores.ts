import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import type { Logger } from "pino";
import { createBlobService, createBlobStore, type BlobStore } from "./blob.js";
import { SystemClock, TestClock, type Clock } from "./clock.js";
import { testClockEnabled, type Config } from "./config.js";
import type { Db } from "./db/index.js";
import type { DB as Database } from "./db/schema.generated.js";
import * as email from "./email.js";
import { AppError } from "./error.js";
import * as pending from "./pending.js";
import { createRawArchive, type RawArchive } from "./raw.js";
import { createLogger } from "./telemetry.js";

export type ContainerName = "raw" | "cas" | "backups" | "cache" | "downloads";

export interface Stores {
  /** The query builder. */
  pg: Db;
  /** Only for LISTEN, raw COPY and session advisory locks; use `pg` for everything else. */
  pool: pg.Pool;
  ch: ClickHouseClient;
  /** The `cas` container (09 section 10 A3). */
  blob: BlobStore;
  /** Throws `AppError.internal` for an unknown name (09 section 10 G7, A3). */
  blobContainer(name: ContainerName): BlobStore;
  raw: RawArchive;
  clock: Clock;
  /** Non-null only when `APP_ENV=test`; the same object as `clock`. */
  test_clock: TestClock | null;
  config: Config;
  log: Logger;
  close(): Promise<void>;
}

const CONTAINERS: readonly ContainerName[] = ["raw", "cas", "backups", "cache", "downloads"];

/**
 * A startup failure the binary prints before it exits 1 (09 section 10 G10). 09 section 4.1 has no startup code, so
 * this is `internal` with its own message (docs/questions/T03-q4.md); it never reaches an HTTP client.
 */
function startupFailed(message: string): AppError {
  return AppError.coded(500, "internal", message);
}

/** In `prod` the runtime login must not be able to change the schema or create roles (09 section 10 G24, NFR-026). */
async function refusePrivilegedLogin(db: Db): Promise<void> {
  const { rows } = await sql<{
    current_user: string;
    rolsuper: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
  }>`SELECT current_user, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user`.execute(
    db,
  );
  for (const row of rows) {
    const attribute = row.rolsuper
      ? "rolsuper"
      : row.rolcreaterole
        ? "rolcreaterole"
        : row.rolcreatedb
          ? "rolcreatedb"
          : null;
    if (attribute !== null) {
      throw startupFailed(`the runtime login ${row.current_user} must not have ${attribute}`);
    }
  }
}

export async function connectStores(config: Config): Promise<Stores> {
  const log = createLogger("gitai", config.log_level);

  const pool = new pg.Pool({
    connectionString: config.database_url.reveal(),
    max: 20,
    connectionTimeoutMillis: 5000,
  });
  // An idle client that loses its connection must not crash the process.
  pool.on("error", (e) => {
    log.error({ err: e.message }, "postgres pool error");
  });
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  let ch: ClickHouseClient | undefined;
  let containers: Map<string, BlobStore>;
  try {
    ch = createClient({
      url: config.clickhouse_url,
      username: config.clickhouse_user,
      password: config.clickhouse_password.reveal(),
      database: config.clickhouse_db,
    });
    const service = createBlobService(config);
    const names: Record<ContainerName, string> = {
      raw: config.blob_container_raw,
      cas: config.blob_container_cas,
      backups: config.blob_container_backups,
      cache: config.blob_container_cache,
      downloads: config.blob_container_downloads,
    };
    containers = new Map<string, BlobStore>();
    for (const logical of CONTAINERS) {
      containers.set(logical, createBlobStore(service.getContainerClient(names[logical])));
    }
    // Fail at startup on a bad Postgres, ClickHouse or Blob configuration. Containers are created by T02's
    // `blob-init`, never here.
    await sql`select 1`.execute(db);
    if (config.app_env === "prod") {
      await refusePrivilegedLogin(db);
    }
    const ping = await ch.ping();
    if (!ping.success) {
      throw startupFailed(`ClickHouse is not reachable: ${ping.error.message}`);
    }
    for (const logical of CONTAINERS) {
      if (!(await service.getContainerClient(names[logical]).exists())) {
        throw startupFailed(`blob container ${names[logical]} does not exist`);
      }
    }
  } catch (e) {
    await db.destroy();
    await ch?.close();
    throw e;
  }
  const chClient = ch;
  const blobContainer = (name: ContainerName): BlobStore => {
    const store = containers.get(name);
    if (store === undefined) {
      throw AppError.internal(`unknown blob container ${name}`);
    }
    return store;
  };
  const close = async (): Promise<void> => {
    await db.destroy();
    await chClient.close();
  };

  const test_clock = testClockEnabled(config) ? new TestClock() : null;
  const clock: Clock = test_clock ?? new SystemClock();
  const stores: Stores = {
    pg: db,
    pool,
    ch: chClient,
    blob: blobContainer("cas"),
    blobContainer,
    raw: createRawArchive(blobContainer("raw"), clock),
    clock,
    test_clock,
    config,
    log,
    close,
  };
  email.configure(config); // T48 startup hooks: `email.send` and `pending.hold` take no stores (09 section 10 G36 item 10)
  pending.configure(stores);
  return stores;
}
