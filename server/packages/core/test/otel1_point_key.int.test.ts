// OTEL1 integration tests: the per-data-point key of the OTel tables (migrations 1806 to 1808) against a real ClickHouse.
// Every test environment gets its own databases `otel1_t_<hex>` and `otelq1_t_<hex>`, dropped at the end.
//  - the migration on a database that already holds data keeps every row and every sum (old schema up to 1805, rows loaded
//    through the landing views, then 1806 and later);
//  - the key of each of the seven signals: equal points collapse under FINAL, different points do not.
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Config } from "../src/config.js";
import {
  chVarsFromConfig,
  loadMigrations,
  renderPlaceholders,
  runClickhouse,
  splitStatements,
} from "../src/migrate.js";
import type { ChVars } from "../src/migrate.js";
import { testConfig } from "./fixtures.js";

const ORG_A = "01920000-0000-7000-8000-00000000000a";
const ORG_B = "01920000-0000-7000-8000-00000000000b";
const SETTINGS = { date_time_input_format: "best_effort", insert_deduplicate: 0 } as const;
const OTEL = [
  "otel_logs", "otel_traces", "otel_metrics_sum", "otel_metrics_gauge", "otel_metrics_histogram",
  "otel_metrics_exponential_histogram", "otel_metrics_summary",
]; // prettier-ignore
const FACTS = ["fact_edit_decisions", "fact_cc_cost", "fact_active_time", "fact_cc_api_errors"];

interface Env {
  config: Config;
  vars: ChVars;
  ch: ClickHouseClient;
  db: string;
  qdb: string;
}
const envs: Env[] = [];
const dirs: string[] = [];

function createEnv(): Env {
  const id = randomBytes(4).toString("hex");
  const db = `otel1_t_${id}`;
  const config = testConfig({ CLICKHOUSE_DB: db });
  const ch = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
  });
  const env = {
    config,
    vars: { ...chVarsFromConfig(config), ch_quarantine_db: `otelq1_t_${id}` },
    ch,
    db,
    qdb: `otelq1_t_${id}`,
  };
  envs.push(env);
  return env;
}

async function rows<T>(env: Env, query: string): Promise<T[]> {
  const r = await env.ch.query({ query, format: "JSONEachRow" });
  return r.json<T>();
}

async function n(env: Env, query: string): Promise<number> {
  return Number((await rows<{ n: string }>(env, query))[0]?.n);
}

/** A copy of the repository's ClickHouse migrations with only the files up to and including `max`. */
async function migrationsUpTo(max: number, min = 0): Promise<string> {
  const source = join(testConfig().migrations_dir, "clickhouse");
  const dir = await mkdtemp(join(tmpdir(), "otel1-mig-"));
  dirs.push(dir);
  await mkdir(join(dir, "clickhouse"));
  for (const name of await readdir(source)) {
    const version = Number(name.slice(0, 4));
    if (version <= max && version >= min) {
      await cp(join(source, name), join(dir, "clickhouse", name));
    }
  }
  return dir;
}

const at = (offsetSeconds: number, nanos = "123456789"): string => {
  const base = new Date(performance.timeOrigin + performance.now() + offsetSeconds * 1000);
  return `${base.toISOString().slice(0, 19).replace("T", " ")}.${nanos}`;
};

const resource = (org = ORG_A): Record<string, string> => ({
  "service.name": "claude-code",
  "gitai.org_id": org,
});
const sumRow = (o: {
  metric: string;
  session: string;
  value: number;
  time: string;
  attrs?: Record<string, string>;
}): Record<string, unknown> => ({
  ResourceAttributes: resource(),
  ServiceName: "claude-code",
  MetricName: o.metric,
  Attributes: { "session.id": o.session, "user.email": "a@x.com", model: "m", type: "input", ...o.attrs },
  StartTimeUnix: at(-120),
  TimeUnix: o.time,
  Value: o.value,
  Flags: 0,
  AggregationTemporality: 1,
  IsMonotonic: true,
});

afterAll(async () => {
  for (const env of envs) {
    await env.ch.command({ query: `DROP DATABASE IF EXISTS ${env.db}_landing SYNC` });
    await env.ch.command({ query: `DROP DATABASE IF EXISTS ${env.db} SYNC` });
    await env.ch.command({ query: `DROP DATABASE IF EXISTS ${env.qdb} SYNC` });
    await env.ch.close();
  }
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe("migration 1806 to 1808 on a database that already has data", () => {
  it("keeps every distinct row and every sum, collapses duplicates, and leaves no helper table (OTL-012)", async () => {
    const env = createEnv();
    const old = await migrationsUpTo(1805);
    expect((await runClickhouse(env.config, env.vars, old)).applied.at(-1)).toBe(
      "1805_otel_quarantine_ingested_at.sql",
    );
    const landing = `${env.db}_landing`;
    const insert = async (table: string, values: Record<string, unknown>[]): Promise<void> => {
      await env.ch.insert({ table, values, format: "JSONEachRow", clickhouse_settings: SETTINGS });
    };
    const t1 = at(-60);
    const t2 = at(-50);
    const tokens = [
      sumRow({ metric: "claude_code.token.usage", session: "s1", value: 100, time: t1 }),
      sumRow({ metric: "claude_code.token.usage", session: "s1", value: 250, time: t2 }),
    ];
    const cost = [sumRow({ metric: "claude_code.cost.usage", session: "s1", value: 0.25, time: t1 })];
    const edits = [
      sumRow({
        metric: "claude_code.code_edit_tool.decision",
        session: "s1",
        value: 1,
        time: t1,
        attrs: { tool_name: "Edit", decision: "accept", source: "config", language: "TS" },
      }),
    ];
    const active = [
      sumRow({ metric: "claude_code.active_time.total", session: "s1", value: 12.5, time: t1 }),
    ];
    // the live path, each batch twice as two separate blocks: before this change the copies are stored twice
    for (const batch of [tokens, cost, edits, active, tokens]) {
      await insert(`${landing}.otel_metrics_sum`, batch);
    }
    await insert(`${landing}.otel_logs`, [
      {
        Timestamp: t1,
        TraceId: "",
        SpanId: "",
        TraceFlags: 0,
        SeverityNumber: 9,
        ServiceName: "claude-code",
        Body: "",
        ResourceAttributes: resource(),
        LogAttributes: {
          "event.name": "api_error",
          "session.id": "s1",
          "user.email": "a@x.com",
          model: "m",
          status_code: "429",
          error: "rate_limit",
          attempt: "2",
        },
      },
    ]);
    // tables the live path does not feed in the fixtures: rows straight into the old tables
    const direct = env.db;
    await insert(`${direct}.otel_metrics_gauge`, [
      {
        ResourceAttributes: resource(),
        ServiceName: "claude-code",
        MetricName: "claude_code.g",
        Attributes: { a: "1" },
        StartTimeUnix: t1,
        TimeUnix: t1,
        Value: 1,
        Flags: 0,
      },
    ]);
    await insert(`${direct}.otel_traces`, [
      {
        Timestamp: t1,
        TraceId: "0a",
        SpanId: "0b",
        ServiceName: "claude-code",
        ResourceAttributes: resource(),
        SpanAttributes: { "session.id": "s1" },
        Duration: 5,
        StatusCode: "Ok",
      },
    ]);

    const snapshot = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      for (const t of [...OTEL, ...FACTS]) {
        out[t] = await n(env, `SELECT count() AS n FROM ${env.db}.${t}`);
      }
      out.input_tokens = await n(env, `SELECT sum(input_tokens) AS n FROM ${env.db}.fact_cc_cost`);
      out.cost = await n(env, `SELECT sum(cost_usd) AS n FROM ${env.db}.fact_cc_cost`);
      out.seconds = await n(env, `SELECT sum(seconds) AS n FROM ${env.db}.fact_active_time`);
      out.value_sum = await n(env, `SELECT sum(Value) AS n FROM ${env.db}.otel_metrics_sum`);
      return out;
    };
    const before = await snapshot();
    // the duplicate tokens batch sits in the old tables twice
    expect(before.otel_metrics_sum).toBe(7);
    expect(before.fact_cc_cost).toBe(5);
    expect(before.fact_edit_decisions).toBe(1);

    const applied = await runClickhouse(env.config, env.vars);
    expect(applied.applied).toEqual(
      expect.arrayContaining([
        "1806_otel_point_key_tables.sql",
        "1807_otel_point_key_backfill.sql",
        "1808_otel_point_key_swap.sql",
      ]),
    );
    // every distinct row was carried over; the copy inserts one block per table, which a ReplacingMergeTree already collapses
    // (optimize_on_insert), so the exact duplicates of the old tables are gone and all sums are those of the distinct rows
    expect(await snapshot()).toEqual({
      ...before,
      otel_metrics_sum: 5,
      fact_cc_cost: 3,
      input_tokens: 350,
      value_sum: 363.75,
    });
    // the exact copies collapse under FINAL (and nothing else does)
    const finalCount = (t: string): Promise<number> =>
      n(env, `SELECT count() AS n FROM ${env.db}.${t} FINAL`);
    expect(await finalCount("otel_metrics_sum")).toBe(5);
    expect(await finalCount("fact_cc_cost")).toBe(3);
    expect(await finalCount("fact_edit_decisions")).toBe(1);
    expect(await finalCount("fact_active_time")).toBe(1);
    expect(await finalCount("fact_cc_api_errors")).toBe(1);
    expect(await finalCount("otel_logs")).toBe(1);
    expect(await finalCount("otel_metrics_gauge")).toBe(1);
    expect(await finalCount("otel_traces")).toBe(1);
    expect(await n(env, `SELECT sum(input_tokens) AS n FROM ${env.db}.fact_cc_cost FINAL`)).toBe(350);
    // one more landing batch reaches the new tables and the fact tables through the unchanged views; a resend still collapses
    const late = [sumRow({ metric: "claude_code.token.usage", session: "s2", value: 7, time: at(-40) })];
    await insert(`${landing}.otel_metrics_sum`, late);
    await insert(`${landing}.otel_metrics_sum`, [...late, ...cost]);
    expect(await finalCount("otel_metrics_sum")).toBe(6);
    expect(await n(env, `SELECT sum(input_tokens) AS n FROM ${env.db}.fact_cc_cost FINAL`)).toBe(357);
    // the swap left no helper table; the old tables are kept as <name>_pre_otel1 (recovery path) with the old rows
    const names = (
      await rows<{ name: string }>(env, `SELECT name FROM system.tables WHERE database = '${env.db}'`)
    ).map((r) => r.name);
    expect(names.filter((x) => x.endsWith("_v2"))).toEqual([]);
    expect(names.filter((x) => x.endsWith("_pre_otel1")).sort()).toEqual(
      [...OTEL, ...FACTS].map((t) => `${t}_pre_otel1`).sort(),
    );
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.otel_metrics_sum_pre_otel1`)).toBe(7);
    const engines = await rows<{ name: string; engine: string }>(
      env,
      `SELECT name, engine FROM system.tables WHERE database = '${env.db}' AND name IN (${[...OTEL, ...FACTS].map((t) => `'${t}'`).join(", ")})`,
    );
    expect(engines.map((e) => e.engine)).toEqual(
      Array(OTEL.length + FACTS.length).fill("ReplacingMergeTree"),
    );
    // a second run applies nothing
    expect((await runClickhouse(env.config, env.vars)).applied).toEqual([]);
    // after a merge the stored rows are the collapsed ones
    for (const t of [...OTEL, ...FACTS]) {
      await env.ch.command({ query: `OPTIMIZE TABLE ${env.db}.${t} FINAL` });
    }
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.otel_metrics_sum`)).toBe(6);
  }, 180_000);

  it("the backfill step can run twice before the swap without changing what FINAL returns (idempotent re-run)", async () => {
    const env = createEnv();
    await runClickhouse(env.config, env.vars, await migrationsUpTo(1805));
    await env.ch.insert({
      table: `${env.db}_landing.otel_metrics_sum`,
      values: [sumRow({ metric: "claude_code.token.usage", session: "s1", value: 100, time: at(-60) })],
      format: "JSONEachRow",
      clickhouse_settings: SETTINGS,
    });
    await runClickhouse(env.config, env.vars, await migrationsUpTo(1807, 1806));
    const backfill = (await loadMigrations(testConfig().migrations_dir, "clickhouse")).find(
      (f) => f.version === 1807,
    );
    expect(backfill).toBeDefined();
    for (const statement of splitStatements(renderPlaceholders(backfill?.sql ?? "", env.vars))) {
      await env.ch.command({ query: `${statement} SETTINGS insert_deduplicate = 0` }); // the same copy again, as a retry after a crash would
    }
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.fact_cc_cost_v2`)).toBe(2);
    await runClickhouse(env.config, env.vars, await migrationsUpTo(1808, 1808));
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.fact_cc_cost FINAL`)).toBe(1);
    expect(await n(env, `SELECT sum(Value) AS n FROM ${env.db}.otel_metrics_sum FINAL`)).toBe(100);
  }, 180_000);
});

describe("partial swap (1808)", () => {
  it("a run that stopped after one table fails loudly, loses nothing, and the documented recovery finishes it", async () => {
    const env = createEnv();
    await runClickhouse(env.config, env.vars, await migrationsUpTo(1805));
    await env.ch.insert({
      table: `${env.db}_landing.otel_metrics_sum`,
      values: [sumRow({ metric: "claude_code.token.usage", session: "s1", value: 100, time: at(-60) })],
      format: "JSONEachRow",
      clickhouse_settings: SETTINGS,
    });
    await runClickhouse(env.config, env.vars, await migrationsUpTo(1807, 1806));
    const swap = (await loadMigrations(testConfig().migrations_dir, "clickhouse")).find(
      (f) => f.version === 1808,
    );
    const statements = splitStatements(renderPlaceholders(swap?.sql ?? "", env.vars));
    expect(statements).toHaveLength(2 * (OTEL.length + FACTS.length));
    for (const statement of statements.slice(0, 2)) {
      await env.ch.command({ query: statement }); // the first table is swapped, then the process dies
    }
    // a re-run stops at the first statement, before touching anything else
    await expect(runClickhouse(env.config, env.vars)).rejects.toThrow(/1808_otel_point_key_swap/);
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.fact_cc_cost`)).toBe(1); // the live table still holds its rows
    // recovery: run the statements of the tables whose <name>_v2 still exists, then record the version
    for (const [i, statement] of statements.entries()) {
      if (i >= 2) {
        await env.ch.command({ query: statement });
      }
    }
    await env.ch.command({
      query: `INSERT INTO ${env.db}._migrations (version, name, applied_at) SELECT 1808, '1808_otel_point_key_swap.sql', now64(3)`,
    });
    // later migrations (1810 definers, 3001) apply; the recovered 1806 to 1808 do not run again
    const applied = (await runClickhouse(env.config, env.vars)).applied;
    expect(applied).toContain("3001_facts_versions.sql");
    expect(applied.filter((name) => /^180[6-8]_/.test(name))).toEqual([]);
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.fact_cc_cost FINAL`)).toBe(1);
    expect(await n(env, `SELECT sum(Value) AS n FROM ${env.db}.otel_metrics_sum FINAL`)).toBe(100);
    // a post-swap delta re-copy from the kept old table changes nothing (the documented runbook statement)
    await env.ch.command({
      query: `INSERT INTO ${env.db}.otel_metrics_sum SELECT * FROM ${env.db}.otel_metrics_sum_pre_otel1 SETTINGS insert_deduplicate = 0`,
    });
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.otel_metrics_sum FINAL`)).toBe(1);
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.fact_cc_cost FINAL`)).toBe(1);
  }, 180_000);
});

describe("logs: allow-listed discriminators are in the key (OTL-012)", () => {
  it("two logs of the same millisecond differing only in duration_ms, tokens, cost or success stay separate", async () => {
    const env = createEnv();
    await runClickhouse(env.config, env.vars);
    const t = at(-20);
    const log = (attrs: Record<string, string>): Record<string, unknown> => ({
      Timestamp: t,
      TraceId: "",
      SpanId: "",
      TraceFlags: 0,
      SeverityNumber: 9,
      ServiceName: "claude-code",
      Body: "",
      ResourceAttributes: resource(),
      LogAttributes: { "event.name": "tool_result", "session.id": "s1", "user.email": "a@x.com", ...attrs },
    });
    const variants = [
      log({ duration_ms: "5" }),
      log({ duration_ms: "6" }),
      log({ duration_ms: "5", input_tokens: "10" }),
      log({ duration_ms: "5", input_tokens: "11", output_tokens: "1" }),
      log({ duration_ms: "5", cost_usd: "0.1" }),
      log({ duration_ms: "5", success: "true" }),
      log({ duration_ms: "5", success: "false" }),
      log({ duration_ms: "5", error: "rate_limit" }),
      log({ duration_ms: "5" }), // an exact repeat of the first
    ];
    await env.ch.insert({
      table: `${env.db}.otel_logs`,
      values: variants,
      format: "JSONEachRow",
      clickhouse_settings: SETTINGS,
    });
    expect(await n(env, `SELECT count() AS n FROM ${env.db}.otel_logs FINAL`)).toBe(8);
  }, 120_000);
});

// One column that varies the point, per table: [table, value/time column(s), attribute map column].
interface Spec {
  table: string;
  attrs: "Attributes" | "LogAttributes" | "SpanAttributes";
  time: string;
  value: [column: string, a: unknown, b: unknown];
  base: Record<string, unknown>;
}
const t0 = at(-30);
const head = {
  ResourceAttributes: resource(),
  ServiceName: "claude-code",
  MetricName: "claude_code.m",
  StartTimeUnix: t0,
  TimeUnix: t0,
};
const SPECS: Spec[] = [
  {
    table: "otel_metrics_sum",
    attrs: "Attributes",
    time: "TimeUnix",
    value: ["Value", 1, 2],
    base: {
      ...head,
      Attributes: { "session.id": "s1", type: "input" },
      Value: 1,
      Flags: 0,
      AggregationTemporality: 1,
      IsMonotonic: true,
    },
  },
  {
    table: "otel_metrics_gauge",
    attrs: "Attributes",
    time: "TimeUnix",
    value: ["Value", 1, 2],
    base: { ...head, Attributes: { "session.id": "s1", type: "input" }, Value: 1, Flags: 0 },
  },
  {
    table: "otel_metrics_histogram",
    attrs: "Attributes",
    time: "TimeUnix",
    value: ["Count", 3, 4],
    base: {
      ...head,
      Attributes: { "session.id": "s1", type: "input" },
      Count: 3,
      Sum: 6,
      BucketCounts: [1, 2],
      ExplicitBounds: [1.5],
      Flags: 0,
      Min: 1,
      Max: 3,
      AggregationTemporality: 1,
    },
  },
  {
    table: "otel_metrics_exponential_histogram",
    attrs: "Attributes",
    time: "TimeUnix",
    value: ["Count", 3, 4],
    base: {
      ...head,
      Attributes: { "session.id": "s1", type: "input" },
      Count: 3,
      Sum: 6,
      Scale: 1,
      ZeroCount: 0,
      PositiveOffset: 0,
      PositiveBucketCounts: [1, 2],
      NegativeOffset: 0,
      NegativeBucketCounts: [],
      Flags: 0,
      Min: 1,
      Max: 3,
      AggregationTemporality: 1,
    },
  },
  {
    table: "otel_metrics_summary",
    attrs: "Attributes",
    time: "TimeUnix",
    value: ["Count", 3, 4],
    base: {
      ...head,
      Attributes: { "session.id": "s1", type: "input" },
      Count: 3,
      Sum: 6,
      "ValueAtQuantiles.Quantile": [0.5],
      "ValueAtQuantiles.Value": [1],
      Flags: 0,
    },
  },
  {
    table: "otel_logs",
    attrs: "LogAttributes",
    time: "Timestamp",
    value: ["Body", "x", "y"],
    base: {
      Timestamp: t0,
      TraceId: "",
      SpanId: "",
      TraceFlags: 0,
      SeverityNumber: 9,
      ServiceName: "claude-code",
      Body: "x",
      ResourceAttributes: resource(),
      LogAttributes: { "session.id": "s1", type: "input" },
    },
  },
  {
    table: "otel_traces",
    attrs: "SpanAttributes",
    time: "Timestamp",
    value: ["Duration", 5, 6],
    base: {
      Timestamp: t0,
      TraceId: "0a",
      SpanId: "0b",
      ParentSpanId: "",
      SpanKind: "Client",
      ServiceName: "claude-code",
      ResourceAttributes: resource(),
      SpanAttributes: { "session.id": "s1", type: "input" },
      Duration: 5,
      StatusCode: "Ok",
    },
  },
];

describe("the point key of each signal (OTL-012, OTL-014)", () => {
  let env: Env;
  beforeAll(async () => {
    env = createEnv();
    await runClickhouse(env.config, env.vars);
  }, 120_000);

  /** Inserts every variant as its own block (block-level dedupe is off) and returns the FINAL count of the table. */
  async function distinct(spec: Spec, variants: Record<string, unknown>[]): Promise<number> {
    await env.ch.command({ query: `TRUNCATE TABLE ${env.db}.${spec.table}` });
    for (const v of variants) {
      await env.ch.insert({
        table: `${env.db}.${spec.table}`,
        values: [{ ...spec.base, ...v }],
        format: "JSONEachRow",
        clickhouse_settings: SETTINGS,
      });
    }
    return n(env, `SELECT count() AS n FROM ${env.db}.${spec.table} FINAL`);
  }

  describe.each(SPECS)("$table", (spec) => {
    const attrsOf = (extra: Record<string, string>, reversed = false): Record<string, unknown> => {
      const base = Object.entries(z.record(z.string(), z.string()).parse(spec.base[spec.attrs]));
      const entries = [...base, ...Object.entries(extra)];
      return { [spec.attrs]: Object.fromEntries(reversed ? entries.reverse() : entries) };
    };
    it("an equal point sent again, with its attributes in another order, is one point", async () => {
      expect(await distinct(spec, [{}, {}, attrsOf({ "gitai.auth.subject": "" }, true)])).toBe(1);
    });
    it("an attribute the allow-list gains later does not change the key", async () => {
      expect(await distinct(spec, [{}, attrsOf({ "app.version": "2.1.331", "anthropic.plan": "max" })])).toBe(
        1,
      );
    });
    it("an attribute of the frozen list that differs makes another point (a series dimension at the same instant)", async () => {
      const dimension =
        spec.attrs === "LogAttributes" ? "speed" : spec.attrs === "Attributes" ? "effort" : "session.id";
      expect(
        await distinct(spec, [
          {},
          attrsOf({ [dimension]: "high" }),
          attrsOf({ [dimension]: "low" }),
          attrsOf({ [dimension]: "low" }),
        ]),
      ).toBe(3);
    });
    it("the replay's own markers do not enter the key (a replayed copy of a live row is the same point)", async () => {
      const replayed = {
        ResourceAttributes: {
          ...resource(),
          "gitai.replay_job": "j1",
          "gitai.replay_src": "2026-01-01 00:00:00.000",
        },
      };
      expect(
        await distinct(spec, [
          {},
          replayed,
          { ResourceAttributes: { ...resource(), "gitai.replay_job": "j2", "gitai.replay_src": "x" } },
        ]),
      ).toBe(1);
    });
    it("another person (gitai.auth.subject) is another point", async () => {
      const as = (subject: string): Record<string, unknown> => attrsOf({ "gitai.auth.subject": subject });
      expect(
        await distinct(spec, [as("alice@example.com"), as("alice@example.com"), as("bob@example.com")]),
      ).toBe(2);
    });
    it("another session is another point", async () => {
      expect(await distinct(spec, [{}, attrsOf({ "session.id": "s2" })])).toBe(2);
    });
    it("another org is another point", async () => {
      expect(await distinct(spec, [{}, { ResourceAttributes: resource(ORG_B) }])).toBe(2);
    });
    it("another instant, even one nanosecond later, is another point", async () => {
      expect(await distinct(spec, [{}, { [spec.time]: at(-30, "123456790") }])).toBe(2);
    });
    it(`another ${spec.value[0]} is another point`, async () => {
      expect(
        await distinct(spec, [{ [spec.value[0]]: spec.value[1] }, { [spec.value[0]]: spec.value[2] }]),
      ).toBe(2);
    });
  });
});
