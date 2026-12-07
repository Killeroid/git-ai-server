import { sql, type Kysely, type Transaction } from "kysely";
import type { Uuid } from "../ids.js";
import type { Stores } from "../stores.js";
import type { DB as Database } from "./schema.generated.js";

/** The typed query builder; a `Tx` is also a `Db`. */
export type Db = Kysely<Database>;
/** A transaction from `withOrg` or `withPlatform`. */
export type Tx = Transaction<Database>;

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

async function scoped<T>(
  stores: Pick<Stores, "pg">,
  org: Uuid,
  scope: "" | "all",
  fn: (tx: Tx) => Promise<T>,
  opts?: { isolation?: "repeatable read" },
): Promise<T> {
  const builder = stores.pg.transaction();
  const configured = opts?.isolation === undefined ? builder : builder.setIsolationLevel(opts.isolation);
  return configured.execute(async (tx) => {
    // Both settings are always set: after SET LOCAL ends Postgres leaves the setting as '' (not unset) on the
    // pooled connection, and the policies read it through NULLIF (09 section 10 G53).
    await sql`select set_config('app.org_id', ${org}, true), set_config('app.org_scope', ${scope}, true)`.execute(
      tx,
    );
    return fn(tx);
  });
}

/**
 * Opens a transaction scoped to one org (row-level security shows only that org's rows), runs `fn`, commits when it
 * resolves and rolls back when it throws. The isolation level, when given, is set before the settings (T31).
 */
export function withOrg<T>(
  stores: Pick<Stores, "pg">,
  org: Uuid,
  fn: (tx: Tx) => Promise<T>,
  opts?: { isolation?: "repeatable read" },
): Promise<T> {
  return scoped(stores, org, "", fn, opts);
}

/** Like `withOrg` with `app.org_scope = 'all'`: platform routes and deployment-level jobs (09 section 10 G34 item 11). */
export function withPlatform<T>(stores: Pick<Stores, "pg">, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return scoped(stores, NIL_UUID, "all", fn);
}
