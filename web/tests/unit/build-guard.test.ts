import { describe, expect, it } from "vitest";
import { assertBuildEnv } from "../../src/lib/build-guard";

// Review note T13-R3: the dev login form must never be built into a production image.
describe("assertBuildEnv", () => {
  it("refuses NEXT_PUBLIC_DEV_AUTH=1 together with PROD_BUILD=1", () => {
    expect(() => assertBuildEnv({ NEXT_PUBLIC_DEV_AUTH: "1", PROD_BUILD: "1" })).toThrow(
      /NEXT_PUBLIC_DEV_AUTH/,
    );
  });

  it("allows the dev build, the production build and an unset environment", () => {
    expect(() => assertBuildEnv({ NEXT_PUBLIC_DEV_AUTH: "1" })).not.toThrow();
    expect(() => assertBuildEnv({ NEXT_PUBLIC_DEV_AUTH: "0", PROD_BUILD: "1" })).not.toThrow();
    expect(() => assertBuildEnv({ PROD_BUILD: "1" })).not.toThrow();
    expect(() => assertBuildEnv({})).not.toThrow();
  });
});
