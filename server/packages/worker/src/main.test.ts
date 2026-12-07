import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";
import { retryTransient, settlesWithin, sleep } from "./timing.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("worker main", () => {
  // PLT-013 acceptance 1: a missing variable is named on stderr and the exit status is 1
  it("main_exits_nonzero_on_a_config_error", async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    const status = await main({ APP_ENV: "test" }, new AbortController().signal);
    expect(status).toBe(1);
    expect(written.join("")).toContain("DATABASE_URL");
  });
});

describe("timing helpers", () => {
  it("sleep_ends_early_when_aborted", async () => {
    const controller = new AbortController();
    const pending = sleep(60_000, controller.signal);
    controller.abort();
    await pending;
    await sleep(60_000, controller.signal); // already aborted: returns at once
  });

  // T05-R4
  it("retry_transient_retries_then_gives_up", async () => {
    let calls = 0;
    const flaky = (failures: number) => (): Promise<string> => {
      calls += 1;
      return calls <= failures ? Promise.reject(new Error(`fail ${String(calls)}`)) : Promise.resolve("ok");
    };
    expect(await retryTransient(flaky(2), [1, 1])).toBe("ok");
    expect(calls).toBe(3);
    calls = 0;
    await expect(retryTransient(flaky(5), [1, 1])).rejects.toThrow("fail 3");
    expect(calls).toBe(3);
  });

  it("settles_within_reports_a_slow_promise", async () => {
    expect(await settlesWithin(Promise.resolve(1), 1000)).toBe(true);
    expect(await settlesWithin(Promise.reject(new Error("x")), 1000)).toBe(true);
    expect(await settlesWithin(new Promise<void>(() => undefined), 20)).toBe(false);
  });
});
