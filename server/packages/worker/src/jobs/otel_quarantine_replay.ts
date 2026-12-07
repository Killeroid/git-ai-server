// Job `otel_quarantine_replay {service_name}` (T18, 09 section 6.2, OTL-014): copies an onboarded source's quarantined rows into the
// main `gitai.otel_*` tables through the same deny-by-default scrub as the live Claude Code path (migration 1804), then deletes
// exactly the rows it copied from quarantine. Deployment-level (org NULL): Postgres work runs in `db.withPlatform`.
//
// Scrub (T18-R2): only the allow-listed attribute keys survive (values must be short single tokens, `error` is classified),
// plus the fixed keys `gitai.org_id`/`gitai.replay_job`/`gitai.replay_src` (resource) and `gitai.auth.subject` (signal). Scope data,
// descriptions, exemplars, severity text, span names, status messages, trace state, events and links are not copied.
//
// Race and retry safety (T18-R5): rows are moved only when they reached quarantine before a cutoff taken from ClickHouse's clock
// minus a margin (so an insert still in flight is never purged uncopied); the purge uses the same cutoff. Each copied row records the
// source row's `IngestedAt` in `gitai.replay_src`; before copying, copies whose source rows are still in quarantine (an earlier
// attempt that did not finish, whatever its job id) are deleted. A run that finds nothing to move changes nothing.
import { audit, db, jobs, type JsonValue } from "@gitai/core";
import { allowListSchema, type AllowList } from "../otel-allowlist.js";
import type { JobHandler, JobOutcome } from "./types.js";

/** Rows younger than this are left for the next run: an exporter insert takes at most its 10 s timeout. */
export const CUTOFF_MARGIN_SECONDS = 15;

const q = (name: string): string => `\`${name}\``;
const VALUE = "'^[A-Za-z0-9_.:/@+-]{0,128}$'";
const HEX = "'^[0-9a-f]{0,32}$'";
const NAME = "'^[a-z][a-z0-9_.]{0,63}$'";

const resourceExpr =
  "mapUpdate(mapFilter((k, v) -> " +
  `(has({resource:Array(String)}, k) OR k = 'gitai.org_id') AND match(v, ${VALUE}), ResourceAttributes), ` +
  "map('gitai.replay_job', {tag:String}, 'gitai.replay_src', toString(IngestedAt)))";
const signalExpr = (col: string): string =>
  "mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), " +
  `mapFilter((k, v) -> (has({signal_keys:Array(String)}, k) OR k = 'gitai.auth.subject') AND (k = 'error' OR match(v, ${VALUE})), ${q(col)}))`;
const hex = (col: string): string => `if(match(${q(col)}, ${HEX}), ${q(col)}, '')`;

type Col = [name: string, expr: string];
const same = (...names: string[]): Col[] => names.map((n): Col => [n, q(n)]);

const METRIC_HEAD: Col[] = [
  ["ResourceAttributes", resourceExpr],
  ...same("ServiceName"),
  ["MetricName", `if(match(MetricName, ${NAME}), MetricName, '')`],
  ["Attributes", signalExpr("Attributes")],
  ...same("StartTimeUnix", "TimeUnix"),
];

/** The columns that are copied, and how. Every other column of the exporter's table keeps its default (empty). */
export const REPLAY_TABLES: readonly { table: string; cols: Col[] }[] = [
  {
    table: "otel_metrics_sum",
    cols: [...METRIC_HEAD, ...same("Value", "Flags", "AggregationTemporality", "IsMonotonic")],
  },
  { table: "otel_metrics_gauge", cols: [...METRIC_HEAD, ...same("Value", "Flags")] },
  {
    table: "otel_metrics_histogram",
    cols: [
      ...METRIC_HEAD,
      ...same(
        "Count",
        "Sum",
        "BucketCounts",
        "ExplicitBounds",
        "Flags",
        "Min",
        "Max",
        "AggregationTemporality",
      ),
    ],
  },
  {
    table: "otel_metrics_exponential_histogram",
    cols: [
      ...METRIC_HEAD,
      ...same(
        "Count",
        "Sum",
        "Scale",
        "ZeroCount",
        "PositiveOffset",
        "PositiveBucketCounts",
        "NegativeOffset",
        "NegativeBucketCounts",
        "Flags",
        "Min",
        "Max",
        "AggregationTemporality",
      ),
    ],
  },
  {
    table: "otel_metrics_summary",
    cols: [
      ...METRIC_HEAD,
      ...same("Count", "Sum", "ValueAtQuantiles.Quantile", "ValueAtQuantiles.Value", "Flags"),
    ],
  },
  {
    table: "otel_logs",
    cols: [
      ...same("Timestamp"),
      ["TraceId", hex("TraceId")],
      ["SpanId", hex("SpanId")],
      ...same("TraceFlags", "SeverityNumber", "ServiceName"),
      ["Body", "if({keep_body:UInt8} = 1, `Body`, '')"],
      ["ResourceAttributes", resourceExpr],
      ["LogAttributes", signalExpr("LogAttributes")],
    ],
  },
  {
    table: "otel_traces",
    cols: [
      ...same("Timestamp"),
      ["TraceId", hex("TraceId")],
      ["SpanId", hex("SpanId")],
      ["ParentSpanId", hex("ParentSpanId")],
      [
        "SpanKind",
        "if(has(['Unspecified', 'Internal', 'Server', 'Client', 'Producer', 'Consumer'], SpanKind), SpanKind, '')",
      ],
      ...same("ServiceName"),
      ["ResourceAttributes", resourceExpr],
      ["SpanAttributes", signalExpr("SpanAttributes")],
      ...same("Duration"),
      ["StatusCode", "if(has(['Unset', 'Ok', 'Error'], StatusCode), StatusCode, '')"],
    ],
  },
];

export interface ReplaySql {
  table: string;
  count: string;
  cleanup: string;
  insert: string;
  purge: string;
}

// Rows without a valid org stamp are never copied and never purged: they stay in quarantine (T18-V2).
const OLD_ENOUGH =
  "ServiceName = {s:String} AND IngestedAt <= {cutoff:DateTime64(3)} " +
  "AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL";

/** The statements for every table. Every value is a `{name:Type}` parameter; table and column names come from the fixed lists above. */
export function replaySql(): ReplaySql[] {
  return REPLAY_TABLES.map(({ table, cols }) => ({
    table,
    count: `SELECT count() AS n FROM otel_quarantine.${table} WHERE ${OLD_ENOUGH}`,
    cleanup:
      `DELETE FROM gitai.${table} WHERE ServiceName = {s:String} AND ResourceAttributes['gitai.replay_src'] != '' ` +
      `AND ResourceAttributes['gitai.replay_src'] IN (SELECT toString(IngestedAt) FROM otel_quarantine.${table} WHERE ServiceName = {s:String})`,
    insert:
      `INSERT INTO gitai.${table} (${cols.map(([n]) => q(n)).join(", ")}) ` +
      `SELECT ${cols.map(([, e]) => e).join(", ")} FROM otel_quarantine.${table} WHERE ${OLD_ENOUGH}`,
    purge: `DELETE FROM otel_quarantine.${table} WHERE ${OLD_ENOUGH}`,
  }));
}

/** The attribute keys to keep per signal table: metrics tables use `metrics`, `otel_logs` `logs`, `otel_traces` `traces`. */
export function signalKeys(table: string, allow: AllowList): string[] {
  if (table === "otel_logs") {
    return allow.logs;
  }
  return table === "otel_traces" ? allow.traces : allow.metrics;
}

export const handler: JobHandler = {
  kind: "otel_quarantine_replay",
  timeout_ms: 30 * 60_000 - 1,
  async run(ctx, payload): Promise<JobOutcome> {
    const parsed = jobs.otelQuarantineReplayPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid payload" };
    }
    const { service_name } = parsed.data;
    const { stores, log, signal } = ctx;
    const jobLog = log.child({ service_name });
    const row = await db.withPlatform(stores, (tx) =>
      tx
        .selectFrom("otel_sources")
        .select(["status", "allow_list", "replayed_at"])
        .where("service_name", "=", service_name)
        .executeTakeFirst(),
    );
    const allow = allowListSchema.safeParse(row?.allow_list);
    if (row?.status !== "onboarded" || !allow.success) {
      return { kind: "fail", reason: "source not onboarded" };
    }
    const clock = await stores.ch.query({
      query: "SELECT toString(now64(3) - toIntervalSecond({margin:UInt32})) AS cutoff",
      query_params: { margin: CUTOFF_MARGIN_SECONDS },
      format: "JSONEachRow",
      abort_signal: signal,
    });
    const cutoff = (await clock.json<{ cutoff: string }>())[0]?.cutoff;
    if (cutoff === undefined) {
      return { kind: "retry", after_ms: 60_000, reason: "no clickhouse time" };
    }
    const base = { s: service_name, tag: ctx.job.id, cutoff };
    const rows_per_table: Record<string, number> = {};
    const statements = replaySql();
    for (const st of statements) {
      const params = {
        ...base,
        resource: allow.data.resource,
        signal_keys: signalKeys(st.table, allow.data),
        keep_body: allow.data.keep_log_body ? 1 : 0,
      };
      const counted = await stores.ch.query({
        query: st.count,
        query_params: base,
        format: "JSONEachRow",
        abort_signal: signal,
      });
      const first = (await counted.json<{ n: string | number }>())[0];
      rows_per_table[st.table] = first === undefined ? 0 : Number(first.n);
      await stores.ch.command({ query: st.cleanup, query_params: base, abort_signal: signal });
      await stores.ch.command({ query: st.insert, query_params: params, abort_signal: signal });
    }
    for (const st of statements) {
      await stores.ch.command({ query: st.purge, query_params: base, abort_signal: signal });
    }
    if (row.replayed_at !== null && Object.values(rows_per_table).every((n) => n === 0)) {
      return { kind: "done" }; // an earlier run finished and nothing new was quarantined: change nothing
    }
    const now = stores.clock.now();
    await db.withPlatform(stores, async (tx) => {
      await tx
        .updateTable("otel_sources")
        .set({ replayed_at: now })
        .where("service_name", "=", service_name)
        .execute();
      await audit.record(tx, null, null, "otel_source.replayed", service_name, {
        rows_per_table,
      } satisfies JsonValue);
    });
    jobLog.info({ rows_per_table }, "otel quarantine replayed");
    return { kind: "done" };
  },
};
