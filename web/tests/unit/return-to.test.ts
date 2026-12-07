import { describe, expect, it } from "vitest";
import { safeReturnTo } from "../../src/lib/return-to";

describe("safeReturnTo", () => {
  // IDN-036 (return to the page the person asked for)
  it("keeps a path with its query", () => {
    expect(safeReturnTo("/o/acme/repos")).toBe("/o/acme/repos");
    expect(safeReturnTo("/device?user_code=BCDF-GHJK")).toBe("/device?user_code=BCDF-GHJK");
  });

  // IDN-036 (never an open redirect)
  it("refuses every other origin and falls back to /", () => {
    for (const bad of [
      "https://evil.test/",
      "//evil.test/x",
      "/\\evil.test",
      "javascript:alert(1)",
      "o/acme",
      "/ok\nLocation: x",
      "",
    ]) {
      expect(safeReturnTo(bad)).toBe("/");
    }
    expect(safeReturnTo(null)).toBe("/");
    expect(safeReturnTo(undefined)).toBe("/");
  });
});
