// Schedules (09 section 6.4, PLT-008): the `job_schedules` rows are seeded at startup and checked every 10 s.
import { db, jobs, newId, type NewJob, type Stores, type Tx, type Uuid } from "@gitai/core";
import { syncTestClock } from "./test-clock.js";
import { sleep } from "./timing.js";

const TICK_MS = 10_000;
const { newJob, enqueue } = jobs;

interface OrgSchedule {
  name: string;
  scope: "org";
  interval_seconds: number;
  run(tx: Tx, org: Uuid, now: Date): Promise<void>;
}
interface DeploymentSchedule {
  name: string;
  scope: "deployment";
  interval_seconds: number;
  run(tx: Tx, now: Date): Promise<void>;
}

function everyOrg(name: string, interval_seconds: number, make: (org: Uuid) => NewJob): OrgSchedule {
  return {
    name,
    scope: "org",
    interval_seconds,
    run: async (tx, org, now) => {
      await enqueue(tx, org, make(org), now);
    },
  };
}

function deploymentWide(name: string, interval_seconds: number, make: () => NewJob): DeploymentSchedule {
  return {
    name,
    scope: "deployment",
    interval_seconds,
    run: async (tx, now) => {
      await enqueue(tx, null, make(), now);
    },
  };
}

/** One row per org for `org` schedules, one row with a NULL `org_id` for `deployment` schedules (09 section 6.4). */
const SCHEDULES: readonly (OrgSchedule | DeploymentSchedule)[] = [
  everyOrg("sweep", 900, () => newJob.sweep()),
  deploymentWide("facts_sync", 120, () => newJob.factsSync()),
  everyOrg("identity_sync", 86_400, () => newJob.identitySync("all")),
  deploymentWide("otel_source_discovery", 3_600, () => newJob.otelSourceDiscovery()),
  everyOrg("retention_enforce", 86_400, () => newJob.retentionEnforce()),
  everyOrg("seat_sync", 86_400, () => newJob.seatSync()),
  {
    name: "repo_sync_all",
    scope: "org",
    interval_seconds: 86_400,
    run: async (tx, org, now) => {
      const repos = await tx
        .selectFrom("repos")
        .select("id")
        .where("org_id", "=", org)
        .where("archived", "=", false)
        .where("active", "=", true)
        .execute();
      for (const repo of repos) {
        await enqueue(tx, org, newJob.repoSync(repo.id), now);
      }
    },
  },
  deploymentWide("platform_rollup", 3_600, () => newJob.platformRollup()),
  everyOrg("join_request_expiry", 3_600, (org) => newJob.joinRequestExpiry(org)),
  everyOrg("cost_allocation", 3_600, (org) => newJob.costAllocation(org)),
  everyOrg("budget_check", 3_600, (org) => newJob.budgetCheck(org)),
];

/**
 * Upserts the schedule rows for every existing org plus the deployment-level ones. An existing row keeps its
 * `next_run_at`; only the interval is refreshed. T47 creates the per-org rows of later orgs. Returns the rows upserted.
 */
export async function seedSchedules(stores: Stores): Promise<number> {
  const now = stores.clock.now();
  return db.withPlatform(stores, async (tx) => {
    const orgs = await tx.selectFrom("orgs").select("id").execute();
    let rows = 0;
    for (const def of SCHEDULES) {
      const owners: (Uuid | null)[] = def.scope === "org" ? orgs.map((o) => o.id) : [null];
      for (const org_id of owners) {
        await tx
          .insertInto("job_schedules")
          .values({
            id: newId(),
            org_id,
            name: def.name,
            interval_seconds: def.interval_seconds,
            next_run_at: now,
          })
          .onConflict((oc) =>
            oc
              .columns(["org_id", "name"])
              .doUpdateSet((eb) => ({ interval_seconds: eb.ref("excluded.interval_seconds") })),
          )
          .execute();
        rows += 1;
      }
    }
    return rows;
  });
}

/** A schedule whose enqueue failed is tried again after this, so one poison schedule cannot hold the others back. */
const FAILURE_BACKOFF_MS = 60_000;

/** Fires one due schedule in its own transaction. False when another replica took it or it failed. */
async function fireSchedule(
  stores: Stores,
  due: { id: Uuid; org_id: Uuid | null; name: string },
  now: Date,
): Promise<boolean> {
  try {
    return await db.withPlatform(stores, async (tx) => {
      // The row lock (SKIP LOCKED) plus the dedupe key mean two replicas never enqueue one due schedule twice
      // (PLT-008 acceptance 3); the due check is repeated under the lock.
      const s = await tx
        .selectFrom("job_schedules")
        .select(["interval_seconds"])
        .where("id", "=", due.id)
        .where("next_run_at", "<=", now)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (s === undefined) {
        return false;
      }
      const def = SCHEDULES.find((d) => d.name === due.name);
      if (def?.scope === "org" && due.org_id !== null) {
        await def.run(tx, due.org_id, now);
      } else if (def?.scope === "deployment" && due.org_id === null) {
        await def.run(tx, now);
      } else {
        stores.log.warn(
          { org_id: due.org_id ?? "platform", schedule: due.name },
          "schedule row matches no known schedule",
        );
      }
      await tx
        .updateTable("job_schedules")
        .set({ last_run_at: now, next_run_at: new Date(now.getTime() + s.interval_seconds * 1000) })
        .where("id", "=", due.id)
        .execute();
      return true;
    });
  } catch (e) {
    stores.log.error(
      {
        org_id: due.org_id ?? "platform",
        schedule: due.name,
        err: e instanceof Error ? e.message : String(e),
      },
      "schedule failed; backing off",
    );
    await db.withPlatform(stores, (tx) =>
      tx
        .updateTable("job_schedules")
        .set({ next_run_at: new Date(now.getTime() + FAILURE_BACKOFF_MS) })
        .where("id", "=", due.id)
        .execute(),
    );
    return false;
  }
}

/**
 * Enqueues every due schedule and moves its `next_run_at` on, each schedule in its own transaction, so a schedule
 * that throws is logged and backed off while the others still fire. Returns the number of schedules fired.
 */
export async function tickSchedules(stores: Stores, now: Date): Promise<number> {
  const due = await db.withPlatform(stores, (tx) =>
    tx
      .selectFrom("job_schedules")
      .select(["id", "org_id", "name"])
      .where("next_run_at", "<=", now)
      .orderBy("next_run_at")
      .execute(),
  );
  let fired = 0;
  for (const s of due) {
    if (await fireSchedule(stores, s, now)) {
      fired += 1;
    }
  }
  return fired;
}

/** The scheduler task: one tick every 10 s (a timer loop, so ticks never overlap) until `signal` aborts. */
export async function runScheduler(stores: Stores, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await syncTestClock(stores);
      const fired = await tickSchedules(stores, stores.clock.now());
      if (fired > 0) {
        stores.log.debug({ org_id: "platform", fired }, "schedules fired");
      }
    } catch (e) {
      stores.log.error(
        { org_id: "platform", err: e instanceof Error ? e.message : String(e) },
        "scheduler tick failed",
      );
    }
    await sleep(TICK_MS, signal);
  }
}
