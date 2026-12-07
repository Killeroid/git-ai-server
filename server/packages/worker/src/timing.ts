// Small timer helpers shared by the runtime and the scheduler. Real timers only: they pace the loops and never
// decide business time (that is `stores.clock`).
import { setTimeout as delay } from "node:timers/promises";

/** Resolves after `ms`, or as soon as `signal` aborts. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (e) {
    if (!signal.aborted) {
      throw e;
    }
  }
}

/** Runs `op`; on a throw waits each of `delays_ms` in turn and tries again, then rethrows the last error. */
export async function retryTransient<T>(op: () => Promise<T>, delays_ms: readonly number[]): Promise<T> {
  for (const delay_ms of delays_ms) {
    try {
      return await op();
    } catch {
      await delay(delay_ms);
    }
  }
  return op();
}

/** True when `p` settles (either way) within `ms`; the timer is always cleared. */
export async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, ms);
  });
  try {
    return await Promise.race([
      p.then(
        () => true as const,
        () => true as const,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
