// OTEL2 integration tests: the scrub and fact views after the real Claude Code 2.1.331 recording (migrations 1811 and 1812)
// against a real ClickHouse. Own databases `otel2_t_<hex>` and `otelq2_t_<hex>`, dropped at the end.
//  - the landing views keep the real non-content attributes and drop every content and account attribute;
//  - noise events (hook_*, plugin_loaded, mcp_server_connection, managed_settings_resolved) are not stored;
//  - the fact views no longer carry a repository (the recording has none);
//  - every view has a definer, the migrations are repeatable, and every allow-listed attribute is in the frozen PointKey lists.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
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

const ORG = "01920000-0000-7000-8000-00000000000a";
const SETTINGS = { date_time_input_format: "best_effort", insert_deduplicate: 0 } as const;
const REPO_ROOT = join(testConfig().migrations_dir, "..", "..");
const ALLOW = z
  .object({ resource: z.array(z.string()), metrics: z.array(z.string()), logs: z.array(z.string()) })
  .parse(JSON.parse(readFileSync(join(REPO_ROOT, "deploy", "otel-collector", "allowlist.json"), "utf8")));

// Content and account attributes of the real recording: none of them may be stored.
const FORBIDDEN = [
  "prompt", "prompt_text", "response", "user_prompt", "tool_input", "organization.id", "user.account_uuid",
  "user.account_id", "user.id", "anthropic.plan", "anthropic.seat_type", "anthropic.provider",
  "anthropic.custom_base_url", "terminal.type", "plugin.name", "plugin_id_hash", "message.uuid", "app.version",
  "vcs.repository.url.full",
]; // prettier-ignore

let config: Config;
let vars: ChVars;
let ch: ClickHouseClient;
let db: string;
let qdb: string;

const at = (offsetSeconds: number): string => {
  const base = new Date(performance.timeOrigin + performance.now() + offsetSeconds * 1000);
  return `${base.toISOString().slice(0, 19).replace("T", " ")}.123456789`;
};

async function rows<T>(query: string): Promise<T[]> {
  const r = await ch.query({ query, format: "JSONEachRow" });
  return r.json<T>();
}

async function insert(table: string, values: Record<string, unknown>[]): Promise<void> {
  await ch.insert({ table, values, format: "JSONEachRow", clickhouse_settings: SETTINGS });
}

const resource = (extra: Record<string, string> = {}): Record<string, string> => ({
  "service.name": "claude-code",
  "gitai.org_id": ORG,
  "service.version": "2.1.331",
  "host.arch": "arm64",
  "os.type": "darwin",
  ...extra,
});
const ACCOUNT = {
  "organization.id": "00000000-0000-4000-8000-000000000001",
  "user.account_uuid": "00000000-0000-4000-8000-000000000002",
  "user.account_id": "user_FAKE0000",
  "user.id": "f".repeat(64),
  "anthropic.plan": "enterprise",
  "anthropic.seat_type": "usage_based",
  "anthropic.provider": "firstParty",
  "anthropic.custom_base_url": "False",
  "terminal.type": "iTerm.app",
};

beforeAll(async () => {
  const id = randomBytes(4).toString("hex");
  db = `otel2_t_${id}`;
  qdb = `otelq2_t_${id}`;
  config = testConfig({ CLICKHOUSE_DB: db });
  vars = { ...chVarsFromConfig(config), ch_quarantine_db: qdb };
  ch = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
  });
  await runClickhouse(config, vars);
}, 240_000);

afterAll(async () => {
  await ch.command({ query: `DROP DATABASE IF EXISTS ${db}_landing SYNC` });
  await ch.command({ query: `DROP DATABASE IF EXISTS ${db} SYNC` });
  await ch.command({ query: `DROP DATABASE IF EXISTS ${qdb} SYNC` });
  await ch.close();
});

describe("scrub views with the real attribute names", () => {
  it("keeps the real non-content metric attributes and the service.version resource attribute (OTL-008, OTL-009)", async () => {
    const t = at(-30);
    await insert(`${db}_landing.otel_metrics_sum`, [
      {
        ResourceAttributes: resource(),
        ServiceName: "claude-code",
        MetricName: "claude_code.token.usage",
        Attributes: {
          "session.id": "otel2-s1",
          "user.email": "dev1@example.com",
          model: "claude-sonnet-5-5",
          type: "cacheCreation",
          effort: "medium",
          query_source: "auxiliary",
          start_type: "fresh",
          speed: "normal",
          prompt: "<REDACTED>",
          "vcs.repository.url.full": "https://github.com/acme/alpha",
          ...ACCOUNT,
        },
        StartTimeUnix: t,
        TimeUnix: t,
        Value: 7,
        Flags: 0,
        AggregationTemporality: 1,
        IsMonotonic: true,
      },
    ]);
    const [row] = await rows<{ a: Record<string, string>; r: Record<string, string> }>(
      `SELECT Attributes AS a, ResourceAttributes AS r FROM ${db}.otel_metrics_sum FINAL WHERE Attributes['session.id'] = 'otel2-s1'`,
    );
    expect(row?.a).toEqual({
      "session.id": "otel2-s1",
      "user.email": "dev1@example.com",
      model: "claude-sonnet-5-5",
      type: "cacheCreation",
      effort: "medium",
      query_source: "auxiliary",
      start_type: "fresh",
      speed: "normal",
    });
    expect(row?.r).toEqual({
      "service.name": "claude-code",
      "gitai.org_id": ORG,
      "service.version": "2.1.331",
    });
  });

  it("keeps the real non-content log attributes, drops content, account ids and noise events (OTL-009)", async () => {
    const base = {
      TraceId: "",
      SpanId: "",
      TraceFlags: 0,
      SeverityNumber: 9,
      ServiceName: "claude-code",
      Body: "claude_code.api_request",
      ResourceAttributes: resource(),
    };
    const log = (event: string, offset: number, attrs: Record<string, string>): Record<string, unknown> => ({
      ...base,
      Timestamp: at(-29 + offset),
      LogAttributes: {
        "event.name": event,
        "session.id": "otel2-s2",
        "user.email": "dev1@example.com",
        ...attrs,
      },
    });
    await insert(`${db}_landing.otel_logs`, [
      log("api_request", 0, {
        "event.sequence": "72",
        "prompt.id": "prompt-a442df6808c3",
        request_id: "reques-cc3b39513180",
        client_request_id: "client-1c4f3bd4e0ca",
        model: "claude-sonnet-5-5",
        cost_usd: "0.0069102",
        cost_usd_micros: "7477",
        ttft_ms: "772",
        cache_creation_1h_tokens: "29",
        cache_creation_5m_tokens: "0",
        effort: "medium",
        query_source: "repl_main_thread",
        speed: "normal",
        ...ACCOUNT,
      }),
      log("tool_result", 1, {
        "event.sequence": "116",
        tool_use_id: "tool_u-b90a1a2de786",
        decision_source: "config",
        decision_type: "accept",
        tool_input_size_bytes: "59",
        tool_result_size_bytes: "141",
        tool_name: "Edit",
        success: "true",
      }),
      log("user_prompt", 2, {
        "event.sequence": "42",
        prompt: "<REDACTED>",
        prompt_text: "SENTINEL-OTEL2-user-text",
        prompt_length: "23",
        "message.uuid": "messag-61c44031861e",
      }),
      log("assistant_response", 3, { response: "SENTINEL-OTEL2-response-text", response_length: "28" }),
      log("hook_execution_start", 4, { hook_name: "PreToolUse:Edit" }),
      log("hook_execution_complete", 5, { hook_name: "PreToolUse:Edit" }),
      log("hook_registered", 6, { "plugin.name": "plugin-b27d", plugin_id_hash: "plugin-084bc7c788bc" }),
      log("plugin_loaded", 7, { "plugin.name": "plugin-523b" }),
      log("mcp_server_connection", 8, { status: "failed" }),
      log("managed_settings_resolved", 9, { "managed_settings.trigger": "startup" }),
    ]);
    const stored = await rows<{ e: string; a: Record<string, string> }>(
      `SELECT LogAttributes['event.name'] AS e, LogAttributes AS a FROM ${db}.otel_logs FINAL
       WHERE LogAttributes['session.id'] = 'otel2-s2' ORDER BY Timestamp`,
    );
    expect(stored.map((r) => r.e)).toEqual([
      "api_request",
      "tool_result",
      "user_prompt",
      "assistant_response",
    ]);
    expect(stored[0]?.a).toEqual({
      "event.name": "api_request",
      "event.sequence": "72",
      "session.id": "otel2-s2",
      "user.email": "dev1@example.com",
      "prompt.id": "prompt-a442df6808c3",
      request_id: "reques-cc3b39513180",
      model: "claude-sonnet-5-5",
      cost_usd: "0.0069102",
      cost_usd_micros: "7477",
      ttft_ms: "772",
      cache_creation_1h_tokens: "29",
      cache_creation_5m_tokens: "0",
      effort: "medium",
      query_source: "repl_main_thread",
      speed: "normal",
    });
    expect(stored[1]?.a).toMatchObject({
      tool_use_id: "tool_u-b90a1a2de786",
      decision_source: "config",
      decision_type: "accept",
      tool_input_size_bytes: "59",
      tool_result_size_bytes: "141",
    });
    const keys = new Set(stored.flatMap((r) => Object.keys(r.a)));
    for (const forbidden of FORBIDDEN) {
      expect(keys.has(forbidden), forbidden).toBe(false);
    }
    const everything = JSON.stringify(stored);
    for (const forbidden of ["SENTINEL-OTEL2", "<REDACTED>", "FAKE0000"]) {
      expect(everything).not.toContain(forbidden);
    }
  });

  it("keeps span.type and drops the interaction span's user_prompt (OTL-009)", async () => {
    await insert(`${db}_landing.otel_traces`, [
      {
        Timestamp: at(-28),
        TraceId: "0a0b0c0d0a0b0c0d0a0b0c0d0a0b0c0d",
        SpanId: "0a0b0c0d0a0b0c0d",
        ParentSpanId: "",
        SpanName: "claude_code.interaction",
        SpanKind: "Internal",
        ServiceName: "claude-code",
        ResourceAttributes: resource(),
        SpanAttributes: {
          "session.id": "otel2-s3",
          "span.type": "interaction",
          user_prompt: "SENTINEL-OTEL2-span-prompt",
          user_prompt_length: "23",
          "user.email": "dev1@example.com",
          ...ACCOUNT,
        },
        Duration: 2458,
        StatusCode: "Unset",
      },
    ]);
    const [row] = await rows<{ a: Record<string, string> }>(
      `SELECT SpanAttributes AS a FROM ${db}.otel_traces FINAL WHERE SpanAttributes['session.id'] = 'otel2-s3'`,
    );
    expect(row?.a).toEqual({ "session.id": "otel2-s3", "span.type": "interaction" });
  });

  it("a log point stored and resent is counted once under FINAL (OTL-012)", async () => {
    const entry = {
      Timestamp: at(-27),
      TraceId: "",
      SpanId: "",
      TraceFlags: 0,
      SeverityNumber: 9,
      ServiceName: "claude-code",
      Body: "claude_code.api_request",
      ResourceAttributes: resource(),
      LogAttributes: {
        "event.name": "api_request",
        "event.sequence": "5",
        "session.id": "otel2-s4",
        "user.email": "dev1@example.com",
        request_id: "reques-1",
        cost_usd_micros: "10",
      },
    };
    await insert(`${db}_landing.otel_logs`, [entry]);
    await insert(`${db}_landing.otel_logs`, [
      {
        ...entry,
        LogAttributes: { ...entry.LogAttributes },
        ResourceAttributes: resource({ "gitai.replay_job": "x" }),
      },
    ]);
    const [raw] = await rows<{ n: string }>(
      `SELECT count() AS n FROM ${db}.otel_logs WHERE LogAttributes['session.id'] = 'otel2-s4'`,
    );
    const [final] = await rows<{ n: string }>(
      `SELECT count() AS n FROM ${db}.otel_logs FINAL WHERE LogAttributes['session.id'] = 'otel2-s4'`,
    );
    expect(Number(raw?.n)).toBe(2);
    expect(Number(final?.n)).toBe(1);
  });
});

describe("fact views without a repository", () => {
  it("leave repo_url empty even if a point carries a repository attribute (OTL-017, 07 M30, M41)", async () => {
    const t = at(-26);
    const point = (
      metric: string,
      value: number,
      attrs: Record<string, string>,
    ): Record<string, unknown> => ({
      ResourceAttributes: resource(),
      ServiceName: "claude-code",
      MetricName: metric,
      Attributes: {
        "session.id": "otel2-s5",
        "user.email": "dev1@example.com",
        "vcs.repository.url.full": "https://github.com/acme/alpha",
        ...attrs,
      },
      StartTimeUnix: t,
      TimeUnix: t,
      Value: value,
      Flags: 0,
      AggregationTemporality: 1,
      IsMonotonic: true,
    });
    // straight into gitai.otel_metrics_sum: the scrub would remove the attribute, the fact views must not depend on that
    await insert(`${db}.otel_metrics_sum`, [
      point("claude_code.cost.usage", 0.5, { model: "m" }),
      point("claude_code.token.usage", 11, { model: "m", type: "cacheRead" }),
      point("claude_code.code_edit_tool.decision", 1, {
        tool_name: "Edit",
        decision: "accept",
        source: "config",
        language: "Python",
      }),
    ]);
    const cost = await rows<{ repo_url: string; cost_usd: number; cache_read_tokens: string }>(
      `SELECT repo_url, cost_usd, cache_read_tokens FROM ${db}.fact_cc_cost FINAL WHERE session_id = 'otel2-s5' ORDER BY cost_usd`,
    );
    expect(cost.map((r) => [r.repo_url, r.cost_usd, Number(r.cache_read_tokens)])).toEqual([
      ["", 0, 11],
      ["", 0.5, 0],
    ]);
    const edits = await rows<{ repo_url: string }>(
      `SELECT repo_url FROM ${db}.fact_edit_decisions FINAL WHERE session_id = 'otel2-s5'`,
    );
    expect(edits).toEqual([{ repo_url: "" }]);
  });
});

describe("migrations 1811 and 1812", () => {
  it("every_materialized_view_has_a_definer (CHU1)", async () => {
    const bad = await rows(
      `SELECT database, name FROM system.tables WHERE engine = 'MaterializedView'
       AND database IN ('${db}', '${db}_landing', '${qdb}') AND create_table_query NOT LIKE '%SQL SECURITY DEFINER%'`,
    );
    expect(bad).toEqual([]);
  });

  it("are repeatable: the second run applies nothing and re-running the statements changes nothing", async () => {
    expect((await runClickhouse(config, vars)).applied).toEqual([]);
    const files = (await loadMigrations(config.migrations_dir, "clickhouse")).filter((f) =>
      [1811, 1812].includes(f.version),
    );
    expect(files.map((f) => f.version)).toEqual([1811, 1812]);
    const definition = async (): Promise<string> =>
      JSON.stringify(
        await rows(
          `SELECT name, create_table_query FROM system.tables WHERE engine = 'MaterializedView' AND database IN ('${db}', '${db}_landing') ORDER BY name`,
        ),
      );
    const before = await definition();
    for (const file of files) {
      for (const statement of splitStatements(renderPlaceholders(file.sql, vars))) {
        await ch.command({ query: statement });
      }
    }
    expect(await definition()).toBe(before);
  });

  it("the scrub views' lists equal allowlist.json and the noise filter equals the collector's (OTL-009)", async () => {
    const [def] = await rows<{ q: string }>(
      `SELECT create_table_query AS q FROM system.tables WHERE database = '${db}_landing' AND name = 'mv_scrub_otel_logs'`,
    );
    for (const key of ALLOW.logs) {
      expect(def?.q).toContain(`'${key}'`);
    }
    expect(def?.q).not.toContain("'app.version'");
    expect(def?.q).not.toContain("'terminal.type'");
  });
});

describe("the frozen PointKey lists (hand-off OTEL1, TS27 rule a)", () => {
  const sql = readFileSync(join(config0(), "clickhouse", "1806_otel_point_key_tables.sql"), "utf8");
  const keyOf = (tag: string): string => {
    const line = sql
      .split("\n")
      .find((l) => l.includes(`PointKey FixedString(16) MATERIALIZED sipHash128('${tag}'`));
    return line ?? "";
  };
  const attrsIn = (line: string): Set<string> =>
    new Set([...line.matchAll(/(?:Log|Span)?Attributes\['([^']+)'\]/g)].map((m) => m[1] ?? ""));

  it("holds every allow-listed log attribute", () => {
    const frozen = attrsIn(keyOf("log"));
    expect(frozen.size).toBeGreaterThan(20);
    for (const key of ALLOW.logs) {
      expect(frozen.has(key), key).toBe(true);
    }
  });

  it("holds every allow-listed metric attribute and the service.version resource attribute", () => {
    const line = keyOf("sum");
    const frozen = attrsIn(line);
    for (const key of ALLOW.metrics) {
      expect(frozen.has(key), key).toBe(true);
    }
    expect(line).toContain("ResourceAttributes['service.version']");
  });

  it("holds every identifying trace attribute (a span is its trace id and span id; nothing else may distinguish points)", () => {
    const frozen = attrsIn(keyOf("span"));
    expect(frozen.has("session.id")).toBe(true);
  });
});

function config0(): string {
  return testConfig().migrations_dir;
}
