import { expect, it } from "vitest";

it("skeleton_imports", async () => {
  await expect(import("./index.js")).resolves.toBeDefined();
});
