import { describe, expect, it } from "vitest";
import { KNOWN_KEYS, defaultFor } from "./settings.js";

describe("settings defaults", () => {
  // PLT-019 AC1, PRV-001, TRN-007
  it("settings_defaults_complete", () => {
    expect(KNOWN_KEYS).toHaveLength(24);
    expect(defaultFor("privacy.per_line_agent_visible")).toBe(false);
    for (const k of KNOWN_KEYS) {
      expect(defaultFor(k), k).not.toBeUndefined();
    }
    expect(defaultFor("per_person_views")).toBe(false);
    expect(defaultFor("privacy.admin_access_requires_reason")).toBe(true); // PRV2
    expect(defaultFor("min_team_size")).toBe(5);
    expect(defaultFor("github_backfill_days")).toBe(540);
    expect(defaultFor("retention_days.transcripts")).toBeNull();
    expect(defaultFor("retention_days.raw_uploads")).toBe(35);
    expect(defaultFor("production_environments")).toEqual(["production", "prod"]);
    expect(defaultFor("pending_upload_hold_days")).toBe(7);
    expect(defaultFor("cost_allocation_days")).toBe(35);
    expect(defaultFor("unlanded_settle_days")).toBe(14);
    expect(defaultFor("auth.email_code_enabled")).toBe(true);
    expect(defaultFor("github.identity_pat_enabled")).toBe(true);
  });

  it("test_clock_now_is_not_a_known_key", () => {
    expect(KNOWN_KEYS).not.toContain("test.clock_now");
    expect(defaultFor("test.clock_now")).toBeUndefined();
    expect(defaultFor("nope")).toBeUndefined();
    expect(defaultFor("toString")).toBeUndefined();
  });
});
