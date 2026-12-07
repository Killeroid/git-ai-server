// Owned by T48 (09 section 6.2, 6.4, 10 G35 item 9, G36 item 5, G39 item 16; ORG-023, T19-R6). `join_request_expiry {}` runs
// hourly per org (dedupe `jrexp:{org_id}`) and does three things for the job's org:
//   1. a pending join request whose person has a held batch past its `held_until` is purged (`purgeHeld`) and marked
//      `expired`; a request with nothing held never expires (the person simply waits for a decision);
//   2. held batches past `held_until` of people who are no longer pending (an approved person's CAS or bundle batch, which
//      the release route cannot replay, or a release that never finished) are deleted: nothing stays held for ever;
//   3. a person approved in the last 3 hours who still has replayable held batches gets `pending_release` again: their OTel
//      token stays `pending` for up to an hour after approval (T19-R6), so the proxy can hold a batch after the first
//      release ran. The dedupe key keeps it at one queued job.
// Idempotent: a second run finds nothing to change. Approving an expired request adds the member and releases nothing (the
// api says so). Logs carry ids and counts only.
import { audit, db, jobs, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { purgeHeld } from "./pending_purge.js";
import type { JobHandler } from "./types.js";

const RELEASE_WINDOW_MS = 3 * 3_600_000;

export const handler: JobHandler = {
  kind: "join_request_expiry",
  timeout_ms: 10 * 60_000,
  async run(ctx, payload) {
    const org = ctx.job.org_id;
    if (!jobs.emptyPayload.safeParse(payload).success || org === null) {
      return { kind: "fail", reason: "invalid join_request_expiry payload or no org" };
    }
    const { stores } = ctx;
    const now = stores.clock.now();

    // 1. overdue requests
    const overdue = await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("org_join_requests as r")
        .select(["r.id", "r.person_id"])
        .where("r.org_id", "=", org)
        .where("r.status", "=", "pending")
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("raw_batches as b")
              .select("b.id")
              .whereRef("b.held_for_person_id", "=", "r.person_id")
              .whereRef("b.org_id", "=", "r.org_id")
              .whereRef("b.received_at", ">=", "r.requested_at")
              .where("b.held_until", "<=", now),
          ),
        )
        .execute(),
    );
    let expired = 0;
    for (const r of overdue) {
      // mark first, under a lock on the row and only while it is still pending: an approval that commits first wins and
      // nothing is purged for it; a purge follows only for a request this run really expired (and a backup job is queued)
      const marked = await db.withOrg(stores, org, async (tx) => {
        const row = await tx
          .selectFrom("org_join_requests")
          .select(["id", "requested_at"])
          .where("id", "=", r.id)
          .where("org_id", "=", org)
          .where("status", "=", "pending")
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined) {
          return null;
        }
        await tx
          .updateTable("org_join_requests")
          .set({ status: "expired", decided_at: now })
          .where("id", "=", r.id)
          .execute();
        await audit.record(tx, org, null, "join_request.expire", r.id, { person_id: r.person_id });
        await jobs.enqueue(tx, org, jobs.newJob.pendingPurge(r.id), now);
        return row.requested_at;
      });
      if (marked !== null) {
        expired += 1;
        await purgeHeld(
          stores,
          org,
          r.person_id,
          "expired",
          { join_request_id: r.id },
          { from: marked, to: now },
        );
      }
    }

    // 2. overdue batches of people who are not waiting for a decision
    const orphans = await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("raw_batches as b")
        .select("b.held_for_person_id")
        .distinct()
        .where("b.org_id", "=", org)
        .where("b.held_for_person_id", "is not", null)
        .where("b.held_until", "<=", now)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("org_join_requests as r")
                .select("r.id")
                .whereRef("r.person_id", "=", "b.held_for_person_id")
                .where("r.org_id", "=", org)
                .where("r.status", "=", "pending"),
            ),
          ),
        )
        .execute(),
    );
    let removed = 0;
    for (const o of orphans) {
      if (o.held_for_person_id !== null) {
        const person: Uuid = o.held_for_person_id;
        removed += (await purgeHeld(stores, org, person, "overdue", {}, { before: now })).batches;
      }
    }

    // 3. a later release for people approved a moment ago
    const since = new Date(now.getTime() - RELEASE_WINDOW_MS);
    const again = await db.withOrg(stores, org, async (tx) => {
      const rows = await tx
        .selectFrom("org_join_requests as r")
        .select("r.id")
        .where("r.org_id", "=", org)
        .where("r.status", "=", "approved")
        .where("r.decided_at", ">", since)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("raw_batches as b")
              .select("b.id")
              .whereRef("b.held_for_person_id", "=", "r.person_id")
              .whereRef("b.org_id", "=", "r.org_id")
              .where(sql<boolean>`b.kind NOT IN ('cas', 'bundle')`),
          ),
        )
        .execute();
      let queued = 0;
      for (const r of rows) {
        if ((await jobs.enqueue(tx, org, jobs.newJob.pendingRelease(r.id), now)) !== null) {
          queued += 1;
        }
      }
      return queued;
    });
    ctx.log.info({ expired, removed_batches: removed, release_jobs: again }, "join request expiry");
    return { kind: "done" };
  },
};
