import { expect, it } from "vitest";
import { METRICS_API_VERSION } from "./index.js";

// OPS-002: proves the addon loads and the pinned upstream git-ai crate links.
it("upstream_api_version_is_1", () => {
  expect(METRICS_API_VERSION).toBe(1);
});
