import { describe, expect, it } from "vitest";
import { DISCOVERY_SQL } from "./otel_source_discovery.js";
import { REPLAY_TABLES, replaySql, signalKeys } from "./otel_quarantine_replay.js";

describe("otel_quarantine_replay sql", () => {
  // OTL-014
  it("replay_sql_uses_parameters", () => {
    const statements = replaySql();
    expect(statements.map((s) => s.table)).toEqual([
      "otel_metrics_sum",
      "otel_metrics_gauge",
      "otel_metrics_histogram",
      "otel_metrics_exponential_histogram",
      "otel_metrics_summary",
      "otel_logs",
      "otel_traces",
    ]);
    for (const st of statements) {
      for (const text of [st.count, st.cleanup, st.insert, st.purge]) {
        expect(text).toContain("{s:String}");
        expect(text).not.toMatch(/codex|claude/i);
        expect(text).not.toContain("SELECT *");
        // no generic gitai.* pass-through at signal level (T18-R2): only the fixed keys are named
        expect(text).not.toMatch(/startsWith\(k, 'gitai\./);
      }
      // T18-V2: rows without a valid org stamp are not selected, not counted and not purged
      for (const text of [st.count, st.insert, st.purge]) {
        expect(text).toContain("toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL");
      }
      expect(st.insert).toContain("{resource:Array(String)}");
      expect(st.insert).toContain("{tag:String}");
    }
  });

  // OTL-009: the log body is dropped unless the allow-list keeps it
  it("logs_body_is_conditional_and_other_tables_have_no_body", () => {
    const logs = replaySql().find((s) => s.table === "otel_logs");
    expect(logs?.insert).toContain("if({keep_body:UInt8} = 1, `Body`, '')");
    expect(replaySql().filter((s) => s.insert.includes("keep_body")).length).toBe(1);
  });

  // OTL-009, T18-R2: columns that can carry content are never in the copy
  it("replay_never_copies_free_text_columns", () => {
    for (const st of replaySql()) {
      for (const col of [
        "ScopeName",
        "ScopeVersion",
        "ScopeAttributes",
        "ScopeSchemaUrl",
        "ResourceSchemaUrl",
        "MetricDescription",
        "MetricUnit",
        "Exemplars",
        "SeverityText",
        "SpanName",
        "StatusMessage",
        "TraceState",
        "Events",
        "Links",
      ]) {
        expect(st.insert.split(" FROM ")[0], `${st.table} ${col}`).not.toContain(col);
      }
    }
  });

  it("every_replayed_table_copies_service_name_and_a_filtered_resource_map", () => {
    for (const { table, cols } of REPLAY_TABLES) {
      expect(
        cols.map(([n]) => n),
        table,
      ).toContain("ServiceName");
      expect(cols.filter(([n]) => n === "ResourceAttributes").length, table).toBe(1);
    }
  });

  it("signal_keys_follow_the_table", () => {
    const allow = { resource: [], metrics: ["m"], logs: ["l"], traces: ["t"], keep_log_body: false };
    expect(signalKeys("otel_logs", allow)).toEqual(["l"]);
    expect(signalKeys("otel_traces", allow)).toEqual(["t"]);
    expect(signalKeys("otel_metrics_sum", allow)).toEqual(["m"]);
  });

  // OTL-013
  it("discovery_reads_every_quarantine_table", () => {
    for (const { table } of REPLAY_TABLES) {
      expect(DISCOVERY_SQL).toContain(`otel_quarantine.${table}`);
    }
  });
});
