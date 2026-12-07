import { AppError } from "./error.js";
import type { Stores } from "./stores.js";

const CHUNK = 10_000;
const TABLE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/**
 * Inserts `rows` as JSONEachRow in chunks of 10 000. Each chunk is an async insert that the server answers only
 * once it is flushed (PLT-018), so the rows are visible to the next query. ISO timestamps are accepted for
 * `DateTime64` columns. `Int64` and `UInt64` columns come back as strings (09 section 5.0).
 */
export async function insertRows(
  stores: Pick<Stores, "ch">,
  table: string,
  rows: readonly Record<string, unknown>[],
): Promise<void> {
  if (!TABLE.test(table)) {
    throw AppError.internal(`invalid table name ${table}`);
  }
  try {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await stores.ch.insert({
        table,
        values: rows.slice(i, i + CHUNK),
        format: "JSONEachRow",
        clickhouse_settings: {
          async_insert: 1,
          wait_for_async_insert: 1,
          date_time_input_format: "best_effort",
        },
      });
    }
  } catch (e) {
    throw AppError.from(e);
  }
}

/** Runs a statement that returns no rows (DDL, `ALTER ... DELETE`); `params` bind `{name:Type}` placeholders. */
export async function exec(
  stores: Pick<Stores, "ch">,
  sql: string,
  params?: Record<string, unknown>,
): Promise<void> {
  try {
    await stores.ch.command({ query: sql, ...(params === undefined ? {} : { query_params: params }) });
  } catch (e) {
    throw AppError.from(e);
  }
}
