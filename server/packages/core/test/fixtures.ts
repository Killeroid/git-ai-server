import { loadConfig, type Config } from "../src/config.js";

/** Fake test key (32 bytes of 0x07, base64). Fixtures only; never a real secret. */
export const TEST_KEY_A = Buffer.alloc(32, 7).toString("base64");
export const TEST_KEY_B = Buffer.alloc(32, 8).toString("base64");

/** Azurite's well-known development account on localhost:10000 (the SDK expands this shorthand). */
const AZURITE = "UseDevelopmentStorage=true";

/**
 * The environment of an integration test: the `.env.test` values with host names replaced by localhost
 * (09 section 8.1; the `task test:integration` target exports the same variables).
 */
export function testEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const e = process.env;
  return {
    APP_ENV: "test",
    PUBLIC_BASE_URL: "https://gitai.localtest.me",
    ORG_ID: "01920000-0000-7000-8000-000000000001",
    ORG_NAME: "Acme (test)",
    SECRETS_ENCRYPTION_KEY: TEST_KEY_A,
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

export function testConfig(overrides: Record<string, string | undefined> = {}): Config {
  return loadConfig(testEnv(overrides));
}
