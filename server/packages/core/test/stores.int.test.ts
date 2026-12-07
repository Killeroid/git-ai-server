import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { AppError } from "../src/error.js";
import { connectStores } from "../src/stores.js";
import { testConfig, testEnv } from "./fixtures.js";
import { ensureRuntimeLogin, ownerUrl } from "./support.js";

beforeAll(async () => {
  const owner = new pg.Pool({ connectionString: ownerUrl(), max: 1 });
  await ensureRuntimeLogin(owner);
  await owner.end();
});

describe("connectStores", () => {
  it("stores_connect_dev", async () => {
    const stores = await connectStores(testConfig());
    try {
      expect((await stores.pool.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
      const rs = await stores.ch.query({ query: "SELECT 1 AS one", format: "JSONEachRow" });
      expect(await rs.json()).toEqual([{ one: 1 }]);
      for await (const blob of stores.blob.list("")) {
        expect(typeof blob.key).toBe("string");
        break;
      }
      for (const name of ["raw", "cas", "backups", "downloads", "cache"] as const) {
        const found: string[] = [];
        for await (const blob of stores.blobContainer(name).list("zz-no-such-prefix/")) {
          found.push(blob.key);
        }
        expect(found, name).toEqual([]);
      }
      // @ts-expect-error the name is deliberately not a container
      expect(() => stores.blobContainer("nope")).toThrow(AppError);
      expect(stores.test_clock).not.toBeNull();
      expect(stores.test_clock).toBe(stores.clock);
      expect(stores.blob).toBe(stores.blobContainer("cas"));
    } finally {
      await stores.close();
    }
  });

  it("stores_have_no_test_clock_outside_test", async () => {
    const stores = await connectStores(loadConfig(testEnv({ APP_ENV: "dev" })));
    try {
      expect(stores.test_clock).toBeNull();
      expect(stores.clock.now()).toBeInstanceOf(Date);
    } finally {
      await stores.close();
    }
  });

  it("stores_reject_a_bad_blob_container", async () => {
    const error = await connectStores(testConfig({ BLOB_CONTAINER_RAW: "no-such-container" })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError ? error.message : "").toBe(
      "blob container no-such-container does not exist",
    );
  });

  it("stores_reject_unreachable_clickhouse", async () => {
    const error = await connectStores(testConfig({ CLICKHOUSE_URL: "http://localhost:1" })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError ? error.message : "").toContain("ClickHouse is not reachable");
  });

  // NFR-026
  it("stores_reject_privileged_runtime_login", async () => {
    const owner = ownerUrl();
    const superuser = {
      ...testConfig({ DATABASE_URL: owner, MIGRATE_DATABASE_URL: undefined }),
      app_env: "prod" as const,
    };
    const error = await connectStores(superuser).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError ? error.publicMessage() : "").toContain("gitai");
    expect(error instanceof AppError ? error.publicMessage() : "").toContain("rolsuper");

    const runtime = { ...testConfig(), app_env: "prod" as const };
    const stores = await connectStores(runtime);
    await stores.close();
  });
});
