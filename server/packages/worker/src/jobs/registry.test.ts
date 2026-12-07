import { jobs } from "@gitai/core";
import { describe, expect, it } from "vitest";
import { registry } from "./index.js";

describe("job registry", () => {
  // PLT-007
  it("registry_is_exhaustive", () => {
    const kinds = registry.map((h) => h.kind);
    expect(kinds).toHaveLength(33);
    expect(new Set(kinds).size).toBe(33);
    expect([...kinds].sort()).toEqual([...jobs.JOB_KINDS].sort());
  });

  // T05-R8: there is no heartbeat, so a handler running past the stale window would be reclaimed mid-run
  it("handler_timeouts_stay_below_the_stale_window", () => {
    for (const h of registry) {
      expect(h.timeout_ms ?? 600_000, h.kind).toBeLessThan(35 * 60_000);
    }
  });
});
