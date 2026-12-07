// Keeps the worker's test clock in step with the api's (PLT-009, 09 section 10 G2 and G36 item 4). Only in
// `APP_ENV=test`: `stores.test_clock` is null elsewhere and the `test.clock_now` row is never read.
import { db, toJsonValue, type Stores } from "@gitai/core";

const TEST_CLOCK_KEY = "test.clock_now";
/** A clock that moves back by more than this was reset by a test (the `clock` fixture does that). */
const BACKWARDS_MS = 5_000;

/** The stored value: an RFC 3339 string, JSON null or no row; anything else is ignored. */
function parseClock(value: unknown): Date | null | undefined {
  const v = value === undefined ? null : toJsonValue(value);
  if (v === null) {
    return null;
  }
  if (typeof v === "string") {
    const at = new Date(v);
    return Number.isNaN(at.getTime()) ? undefined : at;
  }
  return undefined;
}

/**
 * Copies `deployment_settings.test.clock_now` into `stores.test_clock`. When the clock moved backwards, every
 * schedule and every queued or parked job that was pushed into the future by the old clock is brought back to
 * the new now, in all orgs (09 section 10 G39), so a test that advanced time 25 hours does not leave the next
 * tests waiting for it.
 */
export async function syncTestClock(stores: Stores): Promise<void> {
  const clock = stores.test_clock;
  if (clock === null) {
    return;
  }
  const before = clock.now();
  const row = await db.withPlatform(stores, (tx) =>
    tx.selectFrom("deployment_settings").select("value").where("key", "=", TEST_CLOCK_KEY).executeTakeFirst(),
  );
  const next = parseClock(row?.value);
  if (next === undefined) {
    stores.log.warn({ org_id: "platform" }, "test.clock_now is not an RFC 3339 string or null; ignored");
    return;
  }
  clock.set(next);
  const now = clock.now();
  if (before.getTime() - now.getTime() > BACKWARDS_MS) {
    await db.withPlatform(stores, async (tx) => {
      await tx
        .updateTable("job_schedules")
        .set({ next_run_at: now })
        .where("next_run_at", ">", now)
        .execute();
      await tx
        .updateTable("jobs")
        .set({ run_after: now })
        .where("status", "in", ["queued", "parked"])
        .where("run_after", ">", now)
        .execute();
    });
    stores.log.info(
      { org_id: "platform", now: now.toISOString() },
      "test clock moved back; schedules rewound",
    );
  }
}
