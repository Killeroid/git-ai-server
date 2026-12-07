// T29 unit tests for `production_mark` (PRD-009, PRD-010). The database and mirror cases are in
// test/production_mark.int.test.ts.
import { describe, expect, it } from "vitest";
import { isProductionEnvironment } from "./production_mark.js";

const DEFAULT = ["production", "prod"];

describe("production_mark", () => {
  it("environment_match_case_insensitive", () => {
    expect(isProductionEnvironment("Production", DEFAULT)).toBe(true);
    expect(isProductionEnvironment("PROD", DEFAULT)).toBe(true);
    expect(isProductionEnvironment("staging", DEFAULT)).toBe(false);
    expect(isProductionEnvironment("production-eu", DEFAULT)).toBe(false);
    expect(isProductionEnvironment("Live", ["live"])).toBe(true);
    expect(isProductionEnvironment("production", [])).toBe(false);
  });
});
