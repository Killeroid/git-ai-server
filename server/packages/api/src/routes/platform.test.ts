// T47 unit tests for the OTel onboarding check (OTL-009, OTL-014, ADM-009; TS30 item 7, docs/questions/T40-q5.md).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowList, collectorSnippet, CONTENT_EXEMPT } from "./platform.js";

const base = {
  resource: ["service.name"],
  metrics: ["session.id"],
  logs: ["event.name"],
  traces: ["span.type"],
  keep_log_body: false,
};

describe("checkAllowList", () => {
  it("passes the allow-list that ships for Claude Code", () => {
    const shipped: unknown = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../../../../../deploy/otel-collector/allowlist.json"),
        "utf8",
      ),
    );
    expect(() => checkAllowList(shipped)).not.toThrow();
  });

  it("exempts exactly the opaque ids and the size counters", () => {
    expect([...CONTENT_EXEMPT].sort()).toEqual(
      [
        "event.sequence",
        "prompt.id",
        "request_id",
        "tool_input_size_bytes",
        "tool_result_size_bytes",
        "tool_use_id",
      ].sort(),
    );
    for (const key of CONTENT_EXEMPT) {
      expect(() => checkAllowList({ ...base, logs: [key] })).not.toThrow();
    }
    // the exemption is exact, never a prefix or a case variant
    for (const key of ["prompt.id2", "prompt.ID", "tool_input_size_bytes_x", "my_prompt.id", "tool_input"]) {
      expect(() => checkAllowList({ ...base, logs: [key] }), key).toThrow(/content/);
    }
  });

  it("refuses the substring rule of OTL-009, case-insensitively, in every signal", () => {
    for (const key of [
      "prompt",
      "user_prompt",
      "Response",
      "gen_ai.response.text",
      "tool_input",
      "tool_output",
      "tool_content",
      "raw_body",
      "body",
      "http.RequestBody",
    ]) {
      for (const signal of ["resource", "metrics", "logs", "traces"] as const) {
        expect(() => checkAllowList({ ...base, [signal]: [key] }), `${signal}:${key}`).toThrow(/content/);
      }
    }
  });

  it("always refuses keep_log_body true", () => {
    expect(() => checkAllowList({ ...base, keep_log_body: true })).toThrow(/keep_log_body/);
  });

  it("refuses reserved gitai keys other than the two the collector stamps, and characters that could break the snippet", () => {
    expect(() => checkAllowList({ ...base, logs: ["gitai.org_id", "gitai.auth.subject"] })).not.toThrow();
    for (const key of ["gitai.evil", "gitai.org_id.x", "GITAI.thing"]) {
      expect(() => checkAllowList({ ...base, logs: [key] }), key).toThrow(/reserved/);
    }
    for (const key of ['a"b', "a b", "a]", "", "a\nb", "x".repeat(129)]) {
      expect(() => checkAllowList({ ...base, logs: [key] }), JSON.stringify(key)).toThrow();
    }
  });

  it("refuses unknown fields and wrong types", () => {
    expect(() => checkAllowList({ ...base, extra: [] })).toThrow();
    expect(() => checkAllowList({ ...base, logs: "event.name" })).toThrow();
    expect(() => checkAllowList(null)).toThrow();
  });
});

describe("collectorSnippet", () => {
  it("names the service in a routing entry per signal and keeps only the allow-listed keys", () => {
    const snippet = collectorSnippet("codex-cli", { ...base, logs: ["event.name", "tool_name"] });
    expect(snippet).toContain('attributes["service.name"] == "codex-cli"');
    expect(snippet).toContain('keep_keys(attributes, ["event.name","tool_name","gitai.auth.subject"])');
    expect(snippet).toContain("transform/codex_cli_allowlist");
    expect(snippet.match(/routing\/(metrics|logs|traces)/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it("always keeps the stamps the collector adds: gitai.org_id in resource, gitai.auth.subject in every signal", () => {
    const snippet = collectorSnippet("codex-cli", base);
    expect(snippet).toContain('keep_keys(attributes, ["service.name","gitai.org_id"])');
    expect(snippet).toContain('keep_keys(attributes, ["session.id","gitai.auth.subject"])');
    expect(snippet).toContain('keep_keys(attributes, ["event.name","gitai.auth.subject"])');
    expect(snippet).toContain('keep_keys(attributes, ["span.type","gitai.auth.subject"])');
    // not repeated when the list already names them
    const named = collectorSnippet("x", {
      ...base,
      resource: ["gitai.org_id"],
      logs: ["gitai.auth.subject"],
    });
    expect(named).toContain('keep_keys(attributes, ["gitai.org_id"])');
    expect(named).toContain('keep_keys(attributes, ["gitai.auth.subject"])');
  });
});

describe("checkAllowList size", () => {
  it("accepts 200 entries per signal and refuses 201", () => {
    const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `attr_${String(i)}`);
    expect(() => checkAllowList({ ...base, logs: many(200) })).not.toThrow();
    expect(() => checkAllowList({ ...base, logs: many(201) })).toThrow();
  });
});
