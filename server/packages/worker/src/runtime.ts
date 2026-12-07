// The worker runtime (T05): claim loop, outcome handling, timeouts, shutdown, maintenance. One Node process;
// `concurrency` claim loops run as async tasks, so the event loop is never blocked by the runtime (09 TS8).
import { AppError, db, jobs, type ClaimedJob, type JobOutcome, type Stores, type Uuid } from "@gitai/core";
import type { GithubClient } from "./github/index.js";
import { registry } from "./jobs/index.js";
import type { JobCtx, JobHandler } from "./jobs/types.js";
import { runScheduler, seedSchedules } from "./scheduler.js";
import { syncTestClock } from "./test-clock.js";
import { retryTransient, settlesWithin, sleep } from "./timing.js";

export interface RuntimeOptions {
  concurrency: number;
  worker_id: string;
  poll_interval_ms: number;
  stale_after_ms: number;
  /** Shutdown: aborted by SIGTERM or SIGINT. */
  signal: AbortSignal;
  /** On shutdown, in-flight jobs get this long to finish before they are aborted and released. Default 60 000. */
  drain_ms?: number;
  /** After a timeout the runtime waits this long for the handler to notice `ctx.signal`. Default 5 000. */
  abandon_wait_ms?: number;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const PANIC_RETRY_MS = 60_000;
/** After a timeout the runtime waits this long for the handler to notice `ctx.signal`, then moves on. */
const ABANDON_WAIT_MS = 5_000;
/** On shutdown, in-flight jobs get this long to finish before they are aborted and released. */
const DRAIN_MS = 60_000;
/** Pauses between the tries (4 in all, about 5 s) of recording a job outcome. */
const COMPLETE_RETRY_DELAYS_MS = [1_000, 4_000];
const MAINTENANCE_MS = 60_000;
const DONE_KEPT_MS = 7 * 86_400_000;
const FAILED_KEPT_MS = 30 * 86_400_000;

/** One in-process wake-up shared by the claim loops: a `LISTEN gitai_jobs` notification ends every wait early. */
class Waker {
  readonly #waiting = new Set<() => void>();

  notify(): void {
    for (const resume of [...this.#waiting]) {
      resume();
    }
  }

  wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const resume = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", resume);
        this.#waiting.delete(resume);
        resolve();
      };
      const timer = setTimeout(resume, ms);
      this.#waiting.add(resume);
      signal.addEventListener("abort", resume, { once: true });
      if (signal.aborted) {
        resume();
      }
    });
  }
}

/** One dedicated connection for `LISTEN`; a failure only costs the early wake-up (polling still works). */
async function listen(stores: Stores, waker: Waker): Promise<() => void> {
  try {
    const client = await stores.pool.connect();
    client.on("notification", () => {
      waker.notify();
    });
    client.on("error", (e) => {
      stores.log.warn(
        { org_id: "platform", err: e.message },
        "job notification connection lost; polling only",
      );
    });
    await client.query("LISTEN gitai_jobs");
    return () => {
      client.release(true);
    };
  } catch (e) {
    stores.log.warn({ org_id: "platform", err: errorText(e) }, "cannot LISTEN for jobs; polling only");
    return () => undefined;
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type Settled = { ok: true; outcome: JobOutcome } | { ok: false; error: unknown };

interface Running {
  job: ClaimedJob;
  abort: AbortController;
  /** Set when shutdown released the job, so the late finish of its handler is not reported. */
  released: boolean;
}

interface Executed {
  outcome: JobOutcome;
  /** Settles (never rejects) when the handler really returned or threw, even after an abandoned timeout. */
  settled: Promise<unknown>;
}

/** Runs the handler against its timeout; a throw becomes a 60 s retry, a timeout a backoff retry (PLT-004). */
async function execute(
  handler: JobHandler,
  ctx: JobCtx,
  job: ClaimedJob,
  abort: AbortController,
  abandon_wait_ms: number,
): Promise<Executed> {
  const timeout_ms = handler.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const settled = (async (): Promise<Settled> => {
    try {
      return { ok: true, outcome: await handler.run(ctx, job.payload) };
    } catch (error) {
      return { ok: false, error };
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, timeout_ms);
  });
  const first = await Promise.race([settled, timeout]);
  clearTimeout(timer);
  if (first === "timeout") {
    abort.abort();
    const stopped = await settlesWithin(settled, abandon_wait_ms);
    ctx.log.warn({ timeout_ms, stopped }, "job timed out");
    return {
      outcome: { kind: "retry", after_ms: jobs.defaultBackoffMs(job.attempts), reason: "timeout" },
      settled,
    };
  }
  if (first.ok) {
    return { outcome: first.outcome, settled };
  }
  const message = errorText(first.error);
  ctx.log.error(
    { err: message, stack: first.error instanceof Error ? first.error.stack : undefined },
    "job handler threw",
  );
  return { outcome: { kind: "retry", after_ms: PANIC_RETRY_MS, reason: `panic: ${message}` }, settled };
}

/** Every 60 s: give stale `running` jobs back and delete old finished ones (7 days done, 30 days failed). */
async function runMaintenance(stores: Stores, opts: RuntimeOptions): Promise<void> {
  while (!opts.signal.aborted) {
    try {
      const now = stores.clock.now();
      const reclaimed = await jobs.reclaimStaleRunning(stores, opts.stale_after_ms, now);
      if (reclaimed > 0) {
        stores.log.warn(
          { org_id: "platform", reclaimed },
          "jobs of a lost worker were returned to the queue",
        );
      }
      await db.withPlatform(stores, async (tx) => {
        await tx
          .deleteFrom("jobs")
          .where("status", "=", "done")
          .where("finished_at", "<", new Date(now.getTime() - DONE_KEPT_MS))
          .execute();
        await tx
          .deleteFrom("jobs")
          .where("status", "=", "failed")
          .where("finished_at", "<", new Date(now.getTime() - FAILED_KEPT_MS))
          .execute();
      });
    } catch (e) {
      stores.log.error({ org_id: "platform", err: errorText(e) }, "job maintenance failed");
    }
    await sleep(MAINTENANCE_MS, opts.signal);
  }
}

/**
 * Claims and runs jobs until `opts.signal` aborts, then drains: in-flight jobs get 60 s, after that they are
 * aborted and released back to the queue. `handlers` defaults to the registry; tests pass fakes, but every job
 * kind must have one (a missing kind is a startup error, PLT-007).
 */
export async function runWorker(
  stores: Stores,
  github: GithubClient,
  opts: RuntimeOptions,
  handlers: readonly JobHandler[] = registry,
): Promise<void> {
  const byKind = new Map(handlers.map((h) => [h.kind, h]));
  const missing = jobs.JOB_KINDS.filter((k) => !byKind.has(k));
  if (missing.length > 0) {
    stores.log.error({ org_id: "platform", missing }, "job kinds without a handler");
    throw AppError.coded(500, "internal", `no handler registered for job kinds: ${missing.join(", ")}`);
  }
  // There is no heartbeat: a handler that may run past the stale window would be reclaimed while still running.
  const tooLong = handlers
    .filter((h) => (h.timeout_ms ?? DEFAULT_TIMEOUT_MS) >= opts.stale_after_ms)
    .map((h) => h.kind);
  if (tooLong.length > 0) {
    stores.log.error({ org_id: "platform", kinds: tooLong }, "handler timeout reaches the stale window");
    throw AppError.coded(
      500,
      "internal",
      `handler timeout_ms must stay below stale_after_ms (${String(opts.stale_after_ms)}): ${tooLong.join(", ")}`,
    );
  }
  const waker = new Waker();
  const stopListening = await listen(stores, waker);
  const inFlight = new Map<Uuid, Running>();

  async function runJob(job: ClaimedJob): Promise<void> {
    const log = stores.log.child({
      org_id: job.org_id ?? "platform",
      job_id: job.id,
      kind: job.kind,
      attempt: job.attempts,
    });
    const handler = byKind.get(job.kind);
    const running: Running = { job, abort: new AbortController(), released: false };
    inFlight.set(job.id, running);
    let settled: Promise<unknown> = Promise.resolve();
    try {
      const executed: Executed =
        handler === undefined
          ? { outcome: { kind: "fail", reason: `no handler for job kind ${job.kind}` }, settled }
          : await execute(
              handler,
              {
                stores,
                job: { id: job.id, org_id: job.org_id, kind: job.kind },
                attempt: job.attempts,
                deadline_passed: job.deadline_passed,
                github,
                mirrors_root: stores.config.mirror_root,
                log,
                signal: running.abort.signal,
              },
              job,
              running.abort,
              opts.abandon_wait_ms ?? ABANDON_WAIT_MS,
            );
      settled = executed.settled;
      if (!running.released) {
        // a transient database error must not lose the outcome: the job would sit `running` until it is reclaimed
        await retryTransient(
          () => jobs.complete(stores, job, executed.outcome, stores.clock.now()),
          COMPLETE_RETRY_DELAYS_MS,
        );
      }
    } catch (e) {
      log.error({ err: errorText(e) }, "cannot record the job outcome");
    } finally {
      // The slot is free only when the handler really settled: an abandoned (timed out, signal ignored) handler
      // keeps its slot, so the number of running handlers never exceeds `concurrency`.
      await settled;
      inFlight.delete(job.id);
    }
  }

  async function claimLoop(): Promise<void> {
    while (!opts.signal.aborted) {
      let job: ClaimedJob | null = null;
      try {
        await syncTestClock(stores);
        job = await jobs.claim(stores, opts.worker_id, stores.clock.now());
      } catch (e) {
        stores.log.error({ org_id: "platform", err: errorText(e) }, "claim failed");
      }
      if (job === null) {
        await waker.wait(opts.poll_interval_ms, opts.signal);
      } else {
        await runJob(job);
      }
    }
  }

  await syncTestClock(stores);
  const schedules = await seedSchedules(stores);
  stores.log.info(
    { org_id: "platform", worker_id: opts.worker_id, concurrency: opts.concurrency, schedules },
    "worker runtime started",
  );
  const background = [runScheduler(stores, opts.signal), runMaintenance(stores, opts)];
  const loops = Promise.all(Array.from({ length: opts.concurrency }, claimLoop));

  await new Promise<void>((resolve) => {
    opts.signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
    if (opts.signal.aborted) {
      resolve();
    }
  });
  stores.log.info({ org_id: "platform", in_flight: inFlight.size }, "worker draining");
  if (!(await settlesWithin(loops, opts.drain_ms ?? DRAIN_MS))) {
    for (const running of [...inFlight.values()]) {
      running.released = true;
      running.abort.abort();
      await jobs.release(stores, running.job);
    }
    stores.log.warn({ org_id: "platform" }, "drain timed out; running jobs were aborted and released");
  }
  await Promise.allSettled(background);
  stopListening();
}
