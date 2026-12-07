// Shared machinery of `facts_sync` (T30, 09 section 6.2, section 10 G36 item 5): the incremental copy of one source table.
// A source is read page by page ordered by `(eff, k)`: `eff` is the newest `updated_at` of the row and of everything its
// ClickHouse row is derived from (Postgres sets `updated_at` at transaction start, so a run reads from the watermark minus
// 5 minutes), `k` is the primary key as text. ClickHouse versions are `updated_at` (`ReplacingMergeTree`, G12), so a
// re-read row replaces itself and the overlap never double counts. The watermark moves only after every insert of the run.
import { ch, db, type Stores, type Tx } from "@gitai/core";
import { sql, type RawBuilder } from "kysely";

export interface FactsCtx {
  stores: Stores;
  log: Stores["log"];
  signal: AbortSignal;
}

export interface Limits {
  /** Source rows per page. */
  page: number;
  /** Fresh source rows (past the watermark) per source and run; the rest waits for the next run. */
  max_rows: number;
}
export const DEFAULT_LIMITS: Limits = { page: 5000, max_rows: 50_000 };

const EPOCH = "1970-01-01T00:00:00.000000Z";

/** Where a page starts: `ts` is an ISO time with microseconds and a `Z`, `k` the key as text. */
export interface Cursor {
  ts: string;
  k: string;
}

export interface Insert {
  table: string;
  rows: Record<string, unknown>[];
}
export interface Deletion {
  sql: string;
  params: Record<string, unknown>;
}

/** One page: the source rows it covers (in order), the rows to insert and the ClickHouse rows to delete. */
export interface Page {
  keys: Cursor[];
  inserts: Insert[];
  deletes: Deletion[];
}

export interface Source {
  /** The Postgres source table and the key of its `facts_sync_watermarks` row. */
  name: string;
  /** Smaller pages than `Limits.page`, when one source row fans out into many ClickHouse rows. */
  max_page?: number;
  page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page>;
  /** Run once after the copy, for removals the watermark cannot see. Returns the tombstones it wrote. */
  reconcile?(ctx: FactsCtx): Promise<number>;
}

export interface SourceRun {
  copied: Record<string, number>;
  aborted: boolean;
  /** Age of the oldest row copied for the first time, in ms (0 when nothing was new). */
  lag_ms: number;
}

const TS_FORMAT = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`);

/** A timestamptz as UTC text with microseconds, so no precision is lost on the way to the cursor and watermark. */
export const tsText = (expr: RawBuilder<unknown>): RawBuilder<string> =>
  sql`to_char((${expr}) AT TIME ZONE 'UTC', ${TS_FORMAT})`;

/** `ts`: the paging time; `vts`: the ClickHouse version, never older than the copy itself (see `keyset`). */
export interface Keyed {
  ts: string;
  k: string;
  vts: string;
}

/**
 * One keyset page over `inner`, a select that yields the row's columns plus `eff` (timestamptz) and `k` (text). Paging and
 * the watermark use `eff`. The ClickHouse version is `GREATEST(eff, clock_timestamp())` of the same read: `updated_at` is the
 * transaction start, so two overlapping writers can commit the later state with the older `updated_at`; the copy always holds
 * the current Postgres state, so a copy-time version (Postgres clock, immune to worker skew) makes the later copy win.
 */
export function keyset<R>(inner: RawBuilder<unknown>, after: Cursor, limit: number): RawBuilder<R & Keyed> {
  return sql`SELECT x.*, ${tsText(sql`x.eff`)} AS ts, ${tsText(sql`GREATEST(x.eff, clock_timestamp())`)} AS vts FROM (${inner}) x
    WHERE (x.eff, x.k) > (${after.ts}::timestamptz, ${after.k}::text) ORDER BY x.eff, x.k LIMIT ${limit}`;
}

/** The columns of a Postgres table that exist now (T29 and T34 add some in migrations that may not be merged yet). */
export async function columnsOf(tx: Tx, table: string): Promise<Set<string>> {
  const { rows } = await sql<{ column_name: string }>`SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table}`.execute(tx);
  return new Set(rows.map((r) => r.column_name));
}

/** `alias.name::type` when the column exists, else a typed NULL (the value is copied as soon as its migration is applied). */
export function optionalColumn(
  cols: Set<string>,
  alias: string,
  name: string,
  type: string,
): RawBuilder<unknown> {
  return sql.raw(cols.has(name) ? `${alias}.${name}::${type}` : `NULL::${type}`);
}

/** ClickHouse `DateTime64(3)`: the Postgres microseconds cut to milliseconds. */
export const chTime = (ts: string): string => `${ts.slice(0, 23)}Z`;
/** Postgres' clock in ms, for versions of rows that only ClickHouse knows (tombstones): never the worker's clock. */
export async function pgNowMs(ctx: FactsCtx): Promise<number> {
  const { rows } = await db.withPlatform(ctx.stores, (tx) =>
    sql<{ ms: string }>`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS ms`.execute(tx),
  );
  return Number(rows[0]?.ms);
}

export const chDate = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export async function chQuery<T>(
  ctx: FactsCtx,
  query: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  const result = await ctx.stores.ch.query({
    query,
    query_params: params,
    format: "JSONEachRow",
    abort_signal: ctx.signal,
  });
  return result.json<T>();
}

const IN_SLICE = 1000;

/** `chQuery` over `values` bound to `{name:Array(...)}` in slices: a query parameter has a size limit (1000 ids is about 40 KB). */
export async function chQueryIn<T>(
  ctx: FactsCtx,
  query: string,
  name: string,
  values: readonly string[],
  extra: Record<string, unknown> = {},
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += IN_SLICE) {
    out.push(...(await chQuery<T>(ctx, query, { ...extra, [name]: values.slice(i, i + IN_SLICE) })));
  }
  return out;
}

/** The slices a long list is split into for a bound ClickHouse parameter. */
export const slices = <T>(values: readonly T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += IN_SLICE) {
    out.push(values.slice(i, i + IN_SLICE));
  }
  return out;
};

async function readWatermark(ctx: FactsCtx, table: string): Promise<{ mark: string | null; start: string }> {
  const { rows } = await db.withPlatform(ctx.stores, (tx) =>
    sql<{ mark: string; start: string }>`SELECT ${tsText(sql`watermark`)} AS mark,
      ${tsText(sql`watermark - interval '5 minutes'`)} AS start
      FROM facts_sync_watermarks WHERE table_name = ${table}`.execute(tx),
  );
  const row = rows[0];
  return row === undefined ? { mark: null, start: EPOCH } : { mark: row.mark, start: row.start };
}

/** The watermark never moves back. */
async function writeWatermark(ctx: FactsCtx, table: string, ts: string): Promise<void> {
  await db.withPlatform(ctx.stores, (tx) =>
    sql`INSERT INTO facts_sync_watermarks (table_name, watermark) VALUES (${table}, ${ts}::timestamptz)
      ON CONFLICT (table_name) DO UPDATE SET watermark = GREATEST(facts_sync_watermarks.watermark, excluded.watermark)`.execute(
      tx,
    ),
  );
}

/** Copies one source: pages from `watermark - 5 min` until a short page or the row cap, then stores the new watermark. */
export async function syncSource(ctx: FactsCtx, source: Source, limits: Limits): Promise<SourceRun> {
  const { mark, start } = await readWatermark(ctx, source.name);
  const run: SourceRun = { copied: {}, aborted: false, lag_ms: 0 };
  const pageSize = Math.min(limits.page, source.max_page ?? limits.page);
  let cursor: Cursor = { ts: start, k: "" };
  let newest: string | null = null;
  let fresh = 0;
  let oldestFresh: string | null = null;
  for (;;) {
    if (ctx.signal.aborted) {
      run.aborted = true;
      return run;
    }
    const page = await source.page(ctx, cursor, pageSize);
    const last = page.keys.at(-1);
    if (last === undefined) {
      break;
    }
    for (const insert of page.inserts) {
      if (insert.rows.length > 0) {
        await ch.insertRows(ctx.stores, insert.table, insert.rows);
        run.copied[insert.table] = (run.copied[insert.table] ?? 0) + insert.rows.length;
      }
    }
    for (const del of page.deletes) {
      await ch.exec(ctx.stores, del.sql, del.params);
    }
    for (const key of page.keys) {
      if (mark === null || key.ts > mark) {
        fresh += 1;
        oldestFresh ??= key.ts;
      }
    }
    cursor = last;
    newest = last.ts;
    if (page.keys.length < pageSize) {
      break;
    }
    if (fresh >= limits.max_rows) {
      ctx.log.info(
        { table: source.name, fresh },
        "facts_sync row cap reached; the backlog continues next run",
      );
      break;
    }
  }
  if (newest !== null && (mark === null || newest > mark)) {
    await writeWatermark(ctx, source.name, newest);
  }
  if (oldestFresh !== null) {
    run.lag_ms = Math.max(0, ctx.stores.clock.now().getTime() - Date.parse(oldestFresh));
  }
  if (source.reconcile !== undefined) {
    const tombstones = await source.reconcile(ctx);
    if (tombstones > 0) {
      run.copied[`${source.name}.tombstones`] = tombstones;
    }
  }
  return run;
}
