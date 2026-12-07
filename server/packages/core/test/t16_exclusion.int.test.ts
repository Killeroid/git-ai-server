// T16: the exclusion matcher reads the org's effective prompt_exclusion_patterns and caches it for 60 s on `now`.
// ING-011 (changes apply to new uploads within 60 s), PRV-017 (mechanism).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "../src/db/index.js";
import { currentMatcher } from "../src/exclusion.js";
import { newId } from "../src/ids.js";
import { set } from "../src/settings.js";
import { createTestSchema, newOrg, type TestSchema } from "./support.js";

let t: TestSchema;
const actor = newId();
const T0 = new Date("2026-12-03T10:00:00.000Z");
const plus = (s: number): Date => new Date(T0.getTime() + s * 1000);

beforeAll(async () => {
  t = await createTestSchema();
});
afterAll(async () => {
  await t.drop();
});

describe("exclusion cache", () => {
  // ING-011
  it("exclusion_cache_refresh", async () => {
    const org = newOrg();
    const url = "https://github.com/acme/secret-x";
    expect((await currentMatcher(t, org, T0)).isExcluded(url)).toBe(false);
    await withOrg(t, org, (tx) =>
      set(
        tx,
        org,
        "prompt_exclusion_patterns",
        { add: ["https://github.com/acme/secret-*"], remove: [] },
        actor,
      ),
    );
    // 30 s later the old (empty) list is still used
    expect((await currentMatcher(t, org, plus(30))).isExcluded(url)).toBe(false);
    // 61 s later the new list is used
    expect((await currentMatcher(t, org, plus(61))).isExcluded(url)).toBe(true);
  });

  // ING-011, G37 item 7: each org has its own list
  it("exclusion_lists_are_per_org", async () => {
    const a = newOrg();
    const b = newOrg();
    await withOrg(t, a, (tx) =>
      set(tx, a, "prompt_exclusion_patterns", { add: ["*/only-a"], remove: [] }, actor),
    );
    expect((await currentMatcher(t, a, T0)).isExcluded("https://github.com/x/only-a")).toBe(true);
    expect((await currentMatcher(t, b, T0)).isExcluded("https://github.com/x/only-a")).toBe(false);
  });
});
