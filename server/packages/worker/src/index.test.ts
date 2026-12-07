import { expect, it } from "vitest";

it("skeleton_imports", async () => {
  await expect(import("./index.js")).resolves.toBeDefined();
});

// T05-R6: T38's card imports `production` from the package
it("production_namespace_is_exported", async () => {
  const m = await import("./index.js");
  expect(typeof m.production.onPush).toBe("function");
  expect(typeof m.runWorker).toBe("function");
});
