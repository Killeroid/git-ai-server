import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exec, insertRows } from "../src/ch.js";
import { AppError } from "../src/error.js";
import { testConfig } from "./fixtures.js";

const config = testConfig();
let ch: ClickHouseClient;
const table = `t_${randomBytes(6).toString("hex")}`;

async function count(): Promise<number> {
  const rs = await ch.query({ query: `SELECT count() AS n FROM ${table}`, format: "JSONEachRow" });
  const rows = await rs.json<{ n: string }>();
  return Number(rows[0]?.n);
}

beforeAll(async () => {
  ch = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
    database: config.clickhouse_db,
  });
  await exec(
    { ch },
    `CREATE TABLE ${table} (id UInt32, at DateTime64(3, 'UTC'), name String) ENGINE = MergeTree ORDER BY id`,
  );
});
afterAll(async () => {
  await exec({ ch }, `DROP TABLE IF EXISTS ${table}`);
  await ch.close();
});

describe("ch helpers", () => {
  // PLT-018 AC2
  it("ch_insert_visible_immediately", async () => {
    await insertRows({ ch }, table, [
      { id: 1, at: "2026-01-02T03:04:05.678Z", name: "a" },
      { id: 2, at: "2026-01-02T03:04:06.000Z", name: "b" },
      { id: 3, at: "2026-01-02T03:04:07.000Z", name: "c" },
    ]);
    expect(await count()).toBe(3);
    const rs = await ch.query({
      query: `SELECT toString(at) AS at FROM ${table} WHERE id = 1`,
      format: "JSONEachRow",
    });
    expect((await rs.json<{ at: string }>())[0]?.at).toBe("2026-01-02 03:04:05.678");
  });

  it("ch_insert_splits_large_batches", async () => {
    const rows = Array.from({ length: 10_001 }, (_, i) => ({
      id: 100 + i,
      at: "2026-01-02T00:00:00Z",
      name: "x",
    }));
    await insertRows({ ch }, table, rows);
    expect(await count()).toBe(3 + 10_001);
  });

  it("ch_helpers_map_errors_to_app_error", async () => {
    await expect(insertRows({ ch }, "bad name; drop", [{ id: 1 }])).rejects.toThrow(AppError);
    await expect(exec({ ch }, "SELECT * FROM no_such_table_here")).rejects.toThrow(AppError);
    await expect(insertRows({ ch }, "no_such_table_here", [{ id: 1 }])).rejects.toThrow(AppError);
  });

  it("ch_exec_binds_parameters", async () => {
    await exec({ ch }, `ALTER TABLE ${table} DELETE WHERE id = {id:UInt32} SETTINGS mutations_sync = 2`, {
      id: 1,
    });
    expect(await count()).toBe(3 - 1 + 10_001);
  });
});
