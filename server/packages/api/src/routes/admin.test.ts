// T40 unit tests: the per-key validators behind PUT /v1/admin/settings/{key} (ADM-002, RET-012, PRV-009, ADM-010).
// The behaviour of the routes is covered by tests/e2e/test_T40_*.py.
import { AppError, settings, type JsonValue } from "@gitai/core";
import { describe, expect, it } from "vitest";
import { validateSetting } from "./admin.js";

async function rejection(key: string, value: JsonValue): Promise<AppError> {
  const e = await validateSetting(key, value).then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(AppError);
  if (!(e instanceof AppError)) {
    throw AppError.internal("not an AppError");
  }
  return e;
}

describe("validateSetting", () => {
  // ADM-002
  it("accepts a valid value for each key", async () => {
    const valid: [string, JsonValue][] = [
      ["per_person_views", true],
      ["privacy.per_line_agent_visible", true],
      ["min_team_size", 7],
      ["untracked_grace_hours", 1],
      ["late_note_reconcile_days", 30],
      ["github_backfill_days", 540],
      ["personal_key_days", 90],
      ["retention_days.transcripts", 180],
      ["retention_days.review_bodies", null],
      ["retention_days.raw_uploads", 35],
      ["retention_days.quarantine", 90],
      ["leaver_processing_days", 60],
      ["leaver_processing_days", null],
      ["low_coverage_threshold", 0],
      ["low_coverage_threshold", 0.8],
      ["low_coverage_threshold", 1],
      ["production_environments", ["production", "prod"]],
      ["prompt_exclusion_patterns", ["*/acme/secret*"]],
      ["pending_upload_hold_days", 0],
      ["pending_upload_quota_mb", 10_000],
      ["join_request_retry_days", 365],
      ["cost_allocation_days", 7],
      ["cost_allocation_days", 400],
      ["unlanded_settle_days", 90],
      ["auth.email_code_enabled", false],
      ["github.identity_pat_enabled", true],
      ["seat_costs", [{ product: "claude", monthly_price: 25, currency: "USD", licence_group_id: null }]],
      ["seat_costs", []],
    ];
    for (const [key, value] of valid) {
      await expect(validateSetting(key, value), `${key}=${JSON.stringify(value)}`).resolves.toBeUndefined();
    }
  });

  // ADM-002, RET-012
  it("rejects values of the wrong type or range with invalid_request", async () => {
    const invalid: [string, JsonValue][] = [
      ["per_person_views", "yes"],
      ["privacy.per_line_agent_visible", "yes"],
      ["min_team_size", "seven"],
      ["auth.email_code_enabled", "no"],
      ["github.identity_pat_enabled", 1],
      ["min_team_size", 0],
      ["min_team_size", 2.5],
      ["untracked_grace_hours", -1],
      ["retention_days.transcripts", 0],
      ["retention_days.transcripts", "180"],
      ["retention_days.review_bodies", 1.5],
      ["leaver_processing_days", 0],
      ["leaver_processing_days", 61],
      ["leaver_processing_days", 2.5],
      ["low_coverage_threshold", 1.1],
      ["low_coverage_threshold", -0.1],
      ["production_environments", ["prod", ""]],
      ["production_environments", "prod"],
      ["prompt_exclusion_patterns", [""]],
      ["prompt_exclusion_patterns", [1]],
      ["prompt_exclusion_patterns", ["a".repeat(2049)]],
      ["prompt_exclusion_patterns", Array.from({ length: 201 }, (_, i) => `*/p${String(i)}/*`)],
      ["pending_upload_hold_days", 61],
      ["pending_upload_quota_mb", 0],
      ["pending_upload_quota_mb", 10_001],
      ["join_request_retry_days", 366],
      ["cost_allocation_days", 6],
      ["cost_allocation_days", 401],
      ["unlanded_settle_days", 0],
      ["unlanded_settle_days", 91],
      ["seat_costs", "free"],
      ["seat_costs", [{ product: "", monthly_price: 25 }]],
    ];
    for (const [key, value] of invalid) {
      const e = await rejection(key, value);
      expect(e.kind, `${key}=${JSON.stringify(value)}`).toBe("invalid_request");
      expect(e.status).toBe(400);
    }
  });

  // ADM-002: an unknown key is not_found, not invalid_request
  it("rejects an unknown key with not_found", async () => {
    const e = await rejection("foo", 1);
    expect(e.kind).toBe("not_found");
    expect(e.status).toBe(404);
  });

  // ADM-002: every known key has a validator, so a PUT can never store an unchecked value
  it("covers every known settings key and accepts its built-in default", async () => {
    for (const key of settings.KNOWN_KEYS) {
      const value = settings.defaultFor(key);
      expect(value, key).not.toBeUndefined();
      await expect(validateSetting(key, value ?? null), key).resolves.toBeUndefined();
    }
  });
});
