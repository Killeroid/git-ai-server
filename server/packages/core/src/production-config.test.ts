// T38: `productionConfig.validate` (ADM-007).
import { describe, expect, it } from "vitest";
import { AppError } from "./error.js";
import type { JsonValue } from "./json.js";
import { validate } from "./production-config.js";

async function rejection(provider: string, params: JsonValue): Promise<AppError> {
  const error = await validate(provider, params).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  return AppError.from(error);
}

describe("productionConfig.validate", () => {
  // ADM-007
  it("validate_config_rules", async () => {
    await expect(validate("github_deployments", {})).resolves.toBeUndefined();
    await expect(validate("api", {})).resolves.toBeUndefined();
    await expect(validate("release_tag", { tag_pattern: "v*" })).resolves.toBeUndefined();
    await expect(validate("release_tag", { tag_pattern: "release-?.?/x_1" })).resolves.toBeUndefined();
    await expect(validate("branch", { branch: "release" })).resolves.toBeUndefined();
    await expect(validate("branch", { branch: "release/2026.1" })).resolves.toBeUndefined();

    const cases: [string, JsonValue, string][] = [
      ["jenkins", {}, "provider"],
      ["github_deployments", { x: 1 }, "params"],
      ["api", [], "params"],
      ["release_tag", {}, "tag_pattern"],
      ["release_tag", { tag_pattern: "" }, "tag_pattern"],
      ["release_tag", { tag_pattern: "a".repeat(101) }, "tag_pattern"],
      ["release_tag", { tag_pattern: "v[0-9]" }, "tag_pattern"],
      ["release_tag", { tag_pattern: "v*", extra: true }, "params"],
      ["branch", {}, "branch"],
      ["branch", { branch: "" }, "branch"],
      ["branch", { branch: "bad..name" }, "branch"],
      ["branch", { branch: "has space" }, "branch"],
      ["branch", { branch: "-dash" }, "branch"],
      ["branch", { branch: "@{-1}" }, "branch"],
      ["branch", { branch: "x.lock" }, "branch"],
    ];
    for (const [provider, params, field] of cases) {
      const error = await rejection(provider, params);
      const label = `${provider} ${JSON.stringify(params)}`;
      expect(error.code, label).toBe("invalid_request");
      expect(error.publicMessage(), label).toContain(field);
    }
  });
});
