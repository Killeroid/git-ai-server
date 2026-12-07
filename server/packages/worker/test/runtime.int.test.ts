// T05 integration tests: the worker runtime, scheduler and test-clock sync over a real, migrated database
// (stores running), with fake handlers and the DB-backed test clock (09 section 8.1). Requirements: PLT-001 to
// PLT-009, NFR-020, NFR-007, FCT-001, PLT-013.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "kysely";
import { AppError, createLogger, db, jobs, newId, type JobOutcome, type Uuid } from "@gitai/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGithubClient } from "../src/github/index.js";
import { registry } from "../src/jobs/index.js";
import type { JobCtx, JobHandler } from "../src/jobs/types.js";
import { runWorker } from "../src/runtime.js";
import { seedSchedules, tickSchedules } from "../src/scheduler.js";
import {
  createTestEnv,
  enqueueFor,
  eventually,
  handlersWith,
  jobRow,
  realNow,
  startRuntime,
  type Started,
  type TestEnv,
} from "./support.js";

const { newJob } = jobs;
const T0 = new Date("2026-02-01T00:00:00Z");
const after = (base: Date, ms: number): Date => new Date(base.getTime() + ms);
const finish: JobOutcome = { kind: "done" };

let t: TestEnv;
const running: Started[] = [];

function fake(kind: JobHandler["kind"], run: JobHandler["run"], timeout_ms?: number): JobHandler {
  return timeout_ms === undefined ? { kind, run } : { kind, run, timeout_ms };
}

function start(handlers: readonly JobHandler[], opts: Parameters<typeof startRuntime>[2] = {}): Started {
  const s = startRuntime(t.stores, handlers, opts);
  running.push(s);
  return s;
}

function latch(): { open(): void; opened: Promise<void> } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    open: () => {
      open();
    },
    opened,
  };
}

async function insertOrg(id: Uuid): Promise<void> {
  await t.owner
    .insertInto("orgs")
    .values({ id, name: `org ${id}`, slug: `o-${id}` })
    .execute();
}

const countJobs = async (kind: JobHandler["kind"], org?: Uuid | null): Promise<number> => {
  let q = t.owner
    .selectFrom("jobs")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("kind", "=", kind);
  if (org !== undefined) {
    q = org === null ? q.where("org_id", "is", null) : q.where("org_id", "=", org);
  }
  return Number((await q.executeTakeFirstOrThrow()).n);
};

beforeAll(async () => {
  t = await createTestEnv();
}, 120_000);

afterAll(async () => {
  await t.drop();
}, 60_000);

beforeEach(async () => {
  await t.reset();
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.stop()));
});

describe("handlers and outcomes", () => {
  it("runtime_runs_job (PLT-002)", async () => {
    const org = newId();
    const seen: Uuid[] = [];
    const id = await enqueueFor(t, org, newJob.sweep(), realNow());
    start(
      handlersWith(
        fake("sweep", (ctx) => {
          seen.push(ctx.job.id);
          return Promise.resolve(finish);
        }),
      ),
    );
    await eventually(async () => (await jobRow(t, id)).status === "done");
    expect(seen).toContain(id);
    expect((await jobRow(t, id)).finished_at).not.toBeNull();
  });

  it("runtime_panic_becomes_retry (PLT-004)", async () => {
    const org = newId();
    await t.setClock(T0);
    const sweepId = await enqueueFor(t, org, newJob.sweep(), T0);
    const factsId = await enqueueFor(t, org, newJob.factsSync(), T0);
    start(
      handlersWith(
        fake("sweep", () => Promise.reject(AppError.coded(500, "internal", "boom"))),
        fake("facts_sync", () => Promise.resolve(finish)),
      ),
    );
    await eventually(async () => (await jobRow(t, factsId)).status === "done");
    const sweep = await eventually(async () => {
      const r = await jobRow(t, sweepId);
      return r.attempts === 1 ? r : null;
    });
    expect(sweep.status).toBe("queued");
    expect(sweep.last_error?.startsWith("panic:")).toBe(true);
    expect(sweep.run_after.getTime()).toBe(after(T0, 60_000).getTime());
  });

  it("runtime_timeout_becomes_retry (PLT-003)", async () => {
    const org = newId();
    await t.setClock(T0);
    const id = await enqueueFor(t, org, newJob.sweep(), T0);
    let ranToTheEnd = false;
    start(
      handlersWith(
        fake(
          "sweep",
          async (ctx) => {
            await delay(10_000, undefined, { signal: ctx.signal });
            ranToTheEnd = true;
            return finish;
          },
          100,
        ),
      ),
    );
    const r = await eventually(async () => {
      const row = await jobRow(t, id);
      return row.status === "queued" && row.attempts === 1 ? row : null;
    });
    expect(r.last_error).toBe("timeout");
    expect(r.run_after.getTime()).toBe(after(T0, jobs.defaultBackoffMs(0)).getTime());
    expect(ranToTheEnd).toBe(false);
  });

  it("runtime_concurrency_limit (PLT-002)", async () => {
    const org = newId();
    const now = realNow();
    const ids: Uuid[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await enqueueFor(t, org, newJob.repoSync(newId()), now));
    }
    const gate = latch();
    let current = 0;
    let max = 0;
    start(
      handlersWith(
        fake("repo_sync", async () => {
          current += 1;
          max = Math.max(max, current);
          await gate.opened;
          current -= 1;
          return finish;
        }),
      ),
      { concurrency: 2 },
    );
    await eventually(() => Promise.resolve(current === 2));
    await delay(500); // a third job would have been claimed by now
    const inDb = await t.owner
      .selectFrom("jobs")
      .select("id")
      .where("org_id", "=", org)
      .where("status", "=", "running")
      .execute();
    expect(inDb).toHaveLength(2);
    expect(max).toBe(2);
    gate.open();
    await eventually(async () => {
      const rows = await t.owner.selectFrom("jobs").select("status").where("org_id", "=", org).execute();
      return rows.length === ids.length && rows.every((r) => r.status === "done");
    });
    expect(max).toBe(2);
  });

  it("job_runs_in_its_org (PLT-001, 09 section 10 G34)", async () => {
    const a = newId();
    const b = newId();
    for (const org of [a, b]) {
      await t.owner
        .insertInto("settings")
        .values({ org_id: org, key: "k", value: JSON.stringify(1) })
        .execute();
    }
    const seen = new Map<Uuid | null, Uuid[]>();
    const readSettings = async (ctx: JobCtx): Promise<JobOutcome> => {
      const rows =
        ctx.job.org_id === null
          ? await db.withPlatform(ctx.stores, (tx) => tx.selectFrom("settings").select("org_id").execute())
          : await db.withOrg(ctx.stores, ctx.job.org_id, (tx) =>
              tx.selectFrom("settings").select("org_id").execute(),
            );
      seen.set(
        ctx.job.org_id,
        rows.map((r) => r.org_id),
      );
      return finish;
    };
    const now = realNow();
    const ja = await enqueueFor(t, a, newJob.sweep(), now);
    const jb = await enqueueFor(t, b, newJob.sweep(), now);
    const jp = await db.withPlatform(t.stores, (tx) => jobs.enqueue(tx, null, newJob.platformRollup(), now));
    start(handlersWith(fake("sweep", readSettings), fake("platform_rollup", readSettings)));
    await eventually(
      async () => (await jobRow(t, ja)).status === "done" && (await jobRow(t, jb)).status === "done",
    );
    expect(seen.get(a)).toEqual([a]);
    expect(seen.get(b)).toEqual([b]);
    await eventually(async () => jp !== null && (await jobRow(t, jp)).status === "done");
    expect([...(seen.get(null) ?? [])].sort()).toEqual([a, b].sort());
  });

  it("job_span_fields (NFR-020)", async () => {
    const org = newId();
    await insertOrg(org);
    const lines: string[] = [];
    const log = createLogger("gitai", "info", {
      write(line: string) {
        lines.push(line);
      },
    });
    const id = await enqueueFor(t, org, newJob.sweep(), realNow());
    const platformJob = await db.withPlatform(t.stores, (tx) =>
      jobs.enqueue(tx, null, newJob.platformRollup(), realNow()),
    );
    const talk = (ctx: JobCtx): Promise<JobOutcome> => {
      ctx.log.info({ detail: "x" }, "handler line");
      return Promise.resolve(finish);
    };
    const s = startRuntime(
      { ...t.stores, log },
      handlersWith(fake("sweep", talk), fake("platform_rollup", talk)),
    );
    running.push(s);
    await eventually(async () => (await jobRow(t, id)).status === "done");
    await eventually(async () => platformJob !== null && (await jobRow(t, platformJob)).status === "done");
    const parsed = lines.map((l): Record<string, unknown> => {
      const v: unknown = JSON.parse(l);
      return typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v)) : {};
    });
    const handlerLines = parsed.filter((l) => l.msg === "handler line");
    const mine = handlerLines.find((l) => l.job_id === id);
    expect(mine).toMatchObject({ org_id: org, job_id: id, kind: "sweep", attempt: 0 });
    expect(handlerLines.find((l) => l.job_id === platformJob)).toMatchObject({
      org_id: "platform",
      kind: "platform_rollup",
    });
    // 11 schedule rows for one org (3 deployment-level plus 8 per org), logged with the concurrency
    expect(parsed.find((l) => l.msg === "worker runtime started")).toMatchObject({
      org_id: "platform",
      concurrency: 4,
      schedules: 11,
    });
  });
});

describe("startup and shutdown", () => {
  it("startup_fails_for_a_missing_handler (PLT-007)", async () => {
    const controller = new AbortController();
    const error = await runWorker(
      t.stores,
      createGithubClient(t.config, t.stores.clock),
      {
        concurrency: 1,
        worker_id: "w",
        poll_interval_ms: 100,
        stale_after_ms: 1000,
        signal: controller.signal,
      },
      registry.filter((h) => h.kind !== "sweep"),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError ? error.message : "").toContain("sweep");
  });

  it("graceful_shutdown_drains (PLT-004)", async () => {
    const org = newId();
    const now = realNow();
    const first = await enqueueFor(t, org, { ...newJob.repoSync(newId()), priority: 5 }, now);
    const second = await enqueueFor(t, org, newJob.repoSync(newId()), now);
    const started = latch();
    const s = start(
      handlersWith(
        fake("repo_sync", async () => {
          started.open();
          await delay(300);
          return finish;
        }),
      ),
      { concurrency: 1 },
    );
    await started.opened;
    s.signal.abort();
    await s.finished;
    expect((await jobRow(t, first)).status).toBe("done");
    expect((await jobRow(t, second)).status).toBe("queued");
  });
});

describe("registry", () => {
  const OWNERS: Record<string, string> = {
    repo_sync: "T23", github_backfill: "T26", push_record: "T25", landed_scan: "T24", attribution_fact: "T24",
    note_arrived: "T24", pr_upsert: "T25", review_upsert: "T25", review_comment_upsert: "T25",
    comment_attribution: "T28", check_upsert: "T25", deployment_upsert: "T25", production_mark: "T29",
    identity_sync: "T27", reconcile_sync: "T33", reconcile_merge: "T33", pr_snapshot: "T34", pr_final: "T34",
    facts_sync: "T30", sweep: "T24", otel_quarantine_replay: "T18", otel_source_discovery: "T18",
    person_erasure: "T41", retention_enforce: "T41", pr_attribution_render: "T36", seat_sync: "T39",
    org_remap: "T47", platform_rollup: "T47", pending_release: "T48", pending_purge: "T48",
    join_request_expiry: "T48", cost_allocation: "T50", budget_check: "T50",
  }; // prettier-ignore

  it("stubs_fail_not_implemented (PLT-007)", async () => {
    for (const handler of registry) {
      // an owner replaces a stub by rewriting its file (the stub header is `// Stub. Owned by Txx.`): only stubs are checked
      const source = await readFile(
        join(import.meta.dirname, "..", "src", "jobs", `${handler.kind}.ts`),
        "utf8",
      );
      if (!source.startsWith("// Stub.")) continue;
      const ctx: JobCtx = {
        stores: t.stores,
        job: { id: newId(), org_id: null, kind: handler.kind },
        attempt: 0,
        deadline_passed: false,
        github: createGithubClient(t.config, t.stores.clock),
        mirrors_root: t.config.mirror_root,
        log: t.stores.log,
        signal: new AbortController().signal,
      };
      expect(await handler.run(ctx, {}), handler.kind).toEqual({
        kind: "fail",
        reason: `not implemented: ${handler.kind} (owner ${OWNERS[handler.kind] ?? "?"})`,
      });
    }
  });
});

describe("scheduler and test clock", () => {
  it("scheduler_seeds_and_fires (PLT-008, FCT-001)", async () => {
    const org = newId();
    await insertOrg(org);
    await t.setClock(T0);
    start(handlersWith());
    const expected: [string | null, string, number][] = [
      [null, "facts_sync", 120],
      [null, "otel_source_discovery", 3600],
      [null, "platform_rollup", 3600],
      ...(
        [
          ["sweep", 900],
          ["identity_sync", 86400],
          ["retention_enforce", 86400],
          ["seat_sync", 86400],
          ["repo_sync_all", 86400],
          ["join_request_expiry", 3600],
          ["cost_allocation", 3600],
          ["budget_check", 3600],
        ] as const
      ).map(([name, interval]): [string | null, string, number] => [org, name, interval]),
    ];
    const rows = await eventually(async () => {
      const r = await t.owner
        .selectFrom("job_schedules")
        .select(["org_id", "name", "interval_seconds"])
        .execute();
      return r.length === 11 ? r : null;
    });
    expect(rows.map((r) => [r.org_id, r.name, r.interval_seconds]).sort()).toEqual(expected.sort());
    await eventually(async () => (await countJobs("facts_sync", null)) === 1);
    await t.setClock(after(T0, 121_000));
    await eventually(async () => (await countJobs("facts_sync", null)) >= 2, 40_000);
  }, 90_000);

  it("scheduler_two_runtimes_one_job (PLT-008 AC3, NFR-007)", async () => {
    const org = newId();
    await insertOrg(org);
    await t.setClock(T0);
    const second = await t.newStores();
    start(handlersWith());
    running.push(startRuntime(second, handlersWith()));
    await eventually(async () => (await countJobs("sweep", org)) === 1);
    await eventually(async () => {
      const rows = await t.owner.selectFrom("job_schedules").select("last_run_at").execute();
      return rows.length === 11 && rows.every((r) => r.last_run_at !== null);
    });
    await delay(1500);
    const dup = await t.owner
      .selectFrom("jobs")
      .select(["org_id", "kind"])
      .groupBy(["org_id", "kind"])
      .having((eb) => eb.fn.countAll(), ">", 1)
      .execute();
    expect(dup).toEqual([]);
    expect(await countJobs("sweep", org)).toBe(1);
    expect(await countJobs("facts_sync", null)).toBe(1);
  }, 60_000);

  it("repo_sync_all_enqueues_per_repo (PLT-008, NFR-007)", async () => {
    const org = newId();
    await insertOrg(org);
    const repo = (n: number, flags: { archived?: boolean; active?: boolean }) =>
      t.owner
        .insertInto("repos")
        .values({
          id: newId(),
          org_id: org,
          provider: "github",
          external_id: `ext-${org}-${String(n)}`,
          full_name: `acme/r${String(n)}`,
          url_normalized: `github.com/acme/r${org}${String(n)}`,
          url_key: `github.com/acme/r${org}${String(n)}`,
          ...flags,
        })
        .execute();
    await repo(1, {});
    await repo(2, {});
    await repo(3, { archived: true });
    await repo(4, { active: false });
    expect(await seedSchedules(t.stores)).toBe(11);
    expect(await seedSchedules(t.stores)).toBe(11); // seeding twice keeps one row per schedule
    expect(await t.owner.selectFrom("job_schedules").select("id").execute()).toHaveLength(11);
    const now = after(realNow(), 1000);
    expect(await tickSchedules(t.stores, now)).toBe(11);
    expect(await countJobs("repo_sync", org)).toBe(2);
    expect(await tickSchedules(t.stores, now)).toBe(0);
    expect(await countJobs("repo_sync", org)).toBe(2);
  });

  it("worker_follows_db_test_clock (PLT-009)", async () => {
    const org = newId();
    const march = new Date("2026-03-01T00:00:00Z");
    await t.setClock(march);
    const seen: Date[] = [];
    const first = await enqueueFor(t, org, newJob.sweep(), march);
    start(
      handlersWith(
        fake("sweep", (ctx) => {
          if (ctx.job.org_id === org) {
            seen.push(ctx.stores.clock.now());
          }
          return Promise.resolve(finish);
        }),
      ),
    );
    await eventually(async () => (await jobRow(t, first)).status === "done");
    expect(seen[0]?.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    await t.setClock(null);
    await enqueueFor(t, org, newJob.sweep(), realNow());
    await eventually(() => Promise.resolve(seen.length === 2));
    expect(Math.abs((seen[1]?.getTime() ?? 0) - realNow().getTime())).toBeLessThan(5000);
  });

  it("clock_reset_rewinds_schedules (PLT-008, PLT-009)", async () => {
    const org = newId();
    await insertOrg(org);
    const future = after(realNow(), 25 * 3_600_000);
    await t.setClock(future);
    start(handlersWith());
    // the first tick runs at the moved clock: every schedule is pushed 25 hours out
    await eventually(async () => {
      const rows = await t.owner.selectFrom("job_schedules").select(["next_run_at", "last_run_at"]).execute();
      return rows.length === 11 && rows.every((r) => r.last_run_at !== null && r.next_run_at > future);
    });
    expect(await countJobs("facts_sync", null)).toBe(1);
    await t.setClock(null);
    await eventually(async () => (await countJobs("facts_sync", null)) >= 2, 40_000);
    const rows = await t.owner
      .selectFrom("job_schedules")
      .select(["interval_seconds", "next_run_at"])
      .execute();
    const horizon = realNow().getTime();
    for (const r of rows) {
      expect(r.next_run_at.getTime()).toBeLessThanOrEqual(horizon + r.interval_seconds * 1000 + 60_000);
    }
  }, 90_000);

  // T05-R3
  it("poison_schedule_does_not_block_the_others (PLT-008)", async () => {
    const org = newId();
    await insertOrg(org);
    await seedSchedules(t.stores);
    // a constraint that makes the seat_sync enqueue fail, in this test's own database
    await sql
      .raw("ALTER TABLE jobs ADD CONSTRAINT poison CHECK (dedupe_key IS DISTINCT FROM 'seat_sync')")
      .execute(t.owner);
    try {
      const now = after(realNow(), 1000);
      expect(await tickSchedules(t.stores, now)).toBe(10); // 11 due, the poisoned one is skipped
      expect(await countJobs("sweep", org)).toBe(1);
      expect(await countJobs("seat_sync", org)).toBe(0);
      const poisoned = await t.owner
        .selectFrom("job_schedules")
        .select("next_run_at")
        .where("name", "=", "seat_sync")
        .executeTakeFirstOrThrow();
      expect(poisoned.next_run_at.getTime()).toBeGreaterThan(now.getTime()); // backed off, not retried at once
      expect(await tickSchedules(t.stores, now)).toBe(0);
    } finally {
      await sql.raw("ALTER TABLE jobs DROP CONSTRAINT poison").execute(t.owner);
    }
  });
});

describe("review fixes", () => {
  // T05-R2: a handler that ignores ctx.signal keeps its slot until it really settles
  it("abandoned_handler_keeps_its_slot (PLT-002, 09 section 10 G22 item 4)", async () => {
    const org = newId();
    const now = realNow();
    const slow = await enqueueFor(t, org, { ...newJob.repoSync(newId()), priority: 5 }, now);
    const quick = await enqueueFor(t, org, newJob.repoSync(newId()), now);
    const events: string[] = [];
    let current = 0;
    let max = 0;
    start(
      handlersWith(
        fake(
          "repo_sync",
          async (ctx) => {
            current += 1;
            max = Math.max(max, current);
            events.push(`start ${ctx.job.id === slow ? "slow" : "quick"}`);
            if (ctx.job.id === slow) {
              await delay(1500); // ignores ctx.signal on purpose
            }
            events.push(`end ${ctx.job.id === slow ? "slow" : "quick"}`);
            current -= 1;
            return finish;
          },
          100,
        ),
      ),
      { concurrency: 1, abandon_wait_ms: 200 },
    );
    await eventually(async () => (await jobRow(t, quick)).status === "done");
    expect(max).toBe(1);
    expect(events).toEqual(["start slow", "end slow", "start quick", "end quick"]);
    const r = await jobRow(t, slow);
    expect(r).toMatchObject({ status: "queued", attempts: 1, last_error: "timeout" });
  });

  // T05-R8
  it("startup_fails_when_a_handler_timeout_reaches_the_stale_window (PLT-003)", async () => {
    const error = await runWorker(
      t.stores,
      createGithubClient(t.config, t.stores.clock),
      {
        concurrency: 1,
        worker_id: "w",
        poll_interval_ms: 100,
        stale_after_ms: 60_000,
        signal: new AbortController().signal,
      },
      handlersWith(fake("sweep", () => Promise.resolve(finish), 60_000)),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError ? error.message : "").toContain("sweep");
  });

  // T05-R9
  it("forced_release_after_the_drain_timeout (PLT-004)", async () => {
    const org = newId();
    const id = await enqueueFor(t, org, newJob.repoSync(newId()), realNow());
    const started = latch();
    let sawAbort = false;
    const s = start(
      handlersWith(
        fake("repo_sync", async (ctx) => {
          started.open();
          try {
            await delay(30_000, undefined, { signal: ctx.signal });
          } catch {
            sawAbort = true;
          }
          return finish;
        }),
      ),
      { concurrency: 1, drain_ms: 300 },
    );
    await started.opened;
    s.signal.abort();
    await s.finished;
    expect(await jobRow(t, id)).toMatchObject({
      status: "queued",
      attempts: 0,
      locked_by: null,
      locked_at: null,
    });
    await eventually(() => Promise.resolve(sawAbort));
  });
});
