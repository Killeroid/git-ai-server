import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowListSchema, claudeCodeAllowList } from "./otel-allowlist.js";

const FILE = join(import.meta.dirname, "..", "..", "..", "..", "deploy", "otel-collector", "allowlist.json");

describe("otel allow-list", () => {
  // OTL-007, OTL-008
  it("allowlist_matches_collector_config", async () => {
    const loaded = await claudeCodeAllowList(FILE);
    expect(loaded).toEqual(JSON.parse(readFileSync(FILE, "utf8")));
    expect(loaded.keep_log_body).toBe(false);
  });

  // OTL-009: nothing content-bearing may be allow-listed for Claude Code
  it("never_allows_content_attributes", async () => {
    const a = await claudeCodeAllowList(FILE);
    const all = [...a.resource, ...a.metrics, ...a.logs, ...a.traces];
    for (const banned of [
      "prompt",
      "response",
      "tool_input",
      "tool_parameters",
      "tool_output",
      "body",
      "content",
    ]) {
      expect(all).not.toContain(banned);
    }
  });

  it("rejects_a_malformed_file", () => {
    expect(allowListSchema.safeParse({ resource: [], metrics: [] }).success).toBe(false);
  });
});
