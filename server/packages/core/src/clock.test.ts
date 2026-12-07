import { describe, expect, it } from "vitest";
import { SystemClock, TestClock } from "./clock.js";

describe("clocks", () => {
  // PLT-009
  it("test_clock_set_and_reset", () => {
    const clock = new TestClock();
    const t = new Date("2026-01-02T03:04:05.000Z");
    expect(clock.get()).toBeNull();
    clock.set(t);
    expect(clock.now()).toEqual(t);
    expect(clock.get()).toEqual(t);
    clock.set(null);
    expect(clock.get()).toBeNull();
    expect(Math.abs(clock.now().getTime() - new SystemClock().now().getTime())).toBeLessThan(1000);
  });

  it("test_clock_returns_a_copy", () => {
    const clock = new TestClock();
    clock.set(new Date("2026-01-02T03:04:05.000Z"));
    clock.now().setUTCFullYear(1999);
    expect(clock.now().toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });
});
