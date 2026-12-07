// T05 integration tests: the Postgres job queue against a real, migrated database (stores running).
// The file gets its own database `gitai_t_<hex>` (migrated with T04's runner, queried as the runtime login so
// row-level security applies) and drops it at the end. Requirements: PLT-001 to PLT-009, NFR-007.
import { randomBytes } from "node:crypto";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as dbm from "../src/db/index.js";
import type { DB } from "../src/db/schema.generated.js";
import { AppError } from "../src/error.js";
import { newId, type Uuid } from "../src/ids.js";
import {
  claim,
  complete,
  defaultBackoffMs,
  enqueue,
  failUnknownKind,
  isJobKind,
  newJob,
  PARK_RECHECK_MS,
  reclaimStaleRunning,
  release,
  requeueExpiredParked,
  wake,
  type ClaimedJob,
  type JobOutcome,
} from "../src/jobs.js";
import { ensureLogin, runPostgres } from "../src/migrate.js";
import { createLogger } from "../src/telemetry.js";
import { testConfig } from "./fixtures.js";
import { ownerUrl, runtimeUrl } from "./support.js";

const MIGRATIONS_DIR = testConfig().migrations_dir;
const T0 = new Date("2026-01-01T00:00:00Z");
const after = (base: Date, ms: number): Date => new Date(base.getTime() + ms);

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

const warnings: string[] = [];
const log = createLogger("gitai", "warn", {
  write(line: string) {
    warnings.push(line);
  },
});

let admin: pg.Pool;
let dbName: string;
let ownerPool: pg.Pool;
let appPool: pg.Pool;
let owner: Kysely<DB>;
/** The runtime login: row-level security applies, exactly like the worker. */
let stores: { pg: Kysely<DB>; log: typeof log };

const orgOf = (): Uuid => newId();
const asOrg = <T>(org: Uuid, fn: (tx: dbm.Tx) => Promise<T>): Promise<T> => dbm.withOrg(stores, org, fn);
const asPlatform = <T>(fn: (tx: dbm.Tx) => Promise<T>): Promise<T> => dbm.withPlatform(stores, fn);

async function row(id: Uuid) {
  return owner.selectFrom("jobs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function enqueueIn(org: Uuid, job: Parameters<typeof enqueue>[2], now = T0) {
  return asOrg(org, (tx) => enqueue(tx, org, job, now));
}

async function mustEnqueue(org: Uuid, job: Parameters<typeof enqueue>[2], now = T0): Promise<Uuid> {
  const id = await enqueueIn(org, job, now);
  if (id === null) {
    throw AppError.internal("enqueue returned null");
  }
  return id;
}

async function mustClaim(now = T0, worker = "w1"): Promise<ClaimedJob> {
  const job = await claim(stores, worker, now);
  if (job === null) {
    throw AppError.internal("nothing to claim");
  }
  return job;
}

const done = (job: ClaimedJob, outcome: JobOutcome, now = T0): Promise<number> =>
  complete(stores, job, outcome, now);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ownerUrl(), max: 2 });
  dbName = `gitai_t_${randomBytes(4).toString("hex")}`;
  await admin.query(`CREATE DATABASE ${dbName}`);
  ownerPool = new pg.Pool({ connectionString: withDatabase(ownerUrl(), dbName), max: 3 });
  ownerPool.on("error", () => undefined);
  owner = new Kysely<DB>({ dialect: new PostgresDialect({ pool: ownerPool }) });
  await runPostgres(owner, MIGRATIONS_DIR);
  const login = new URL(runtimeUrl());
  await ensureLogin(
    owner,
    decodeURIComponent(login.username),
    decodeURIComponent(login.password),
    "gitai_app_rw",
  );
  appPool = new pg.Pool({ connectionString: withDatabase(runtimeUrl(), dbName), max: 12 });
  appPool.on("error", () => undefined);
  stores = { pg: new Kysely<DB>({ dialect: new PostgresDialect({ pool: appPool }) }), log };
}, 120_000);

afterAll(async () => {
  await appPool.end();
  await ownerPool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
}, 60_000);

beforeEach(async () => {
  // `claim` looks at every org, so each test starts from an empty queue
  await owner.deleteFrom("jobs").execute();
  warnings.length = 0;
});

describe("enqueue and claim", () => {
  it("enqueue_and_claim (PLT-001)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.sweep());
    const job = await mustClaim();
    expect(job).toMatchObject({ id, org_id: org, kind: "sweep", payload: {}, attempts: 0, max_attempts: 10 });
    expect(job.deadline_passed).toBe(false);
    expect(job.lock_token.startsWith("w1:")).toBe(true);
    const r = await row(id);
    expect(r.status).toBe("running");
    expect(r.locked_by).toBe(job.lock_token);
    expect(r.locked_at).not.toBeNull();
  });

  it("dedupe_active (PLT-001 AC1, NFR-007)", async () => {
    const org = orgOf();
    const repo = newId();
    const first = await enqueueIn(org, newJob.repoSync(repo));
    expect(first).not.toBeNull();
    expect(await enqueueIn(org, newJob.repoSync(repo))).toBeNull();
    const rows = await owner.selectFrom("jobs").selectAll().where("org_id", "=", org).execute();
    expect(rows).toHaveLength(1);
  });

  it("dedupe_is_per_org_and_covers_deployment_level_jobs (PLT-001)", async () => {
    const a = orgOf();
    const b = orgOf();
    expect(await enqueueIn(a, newJob.sweep())).not.toBeNull();
    expect(await enqueueIn(b, newJob.sweep())).not.toBeNull();
    const first = await asPlatform((tx) => enqueue(tx, null, newJob.factsSync(), T0));
    expect(first).not.toBeNull();
    expect(await asPlatform((tx) => enqueue(tx, null, newJob.factsSync(), T0))).toBeNull();
    const rows = await owner.selectFrom("jobs").select("org_id").where("kind", "=", "facts_sync").execute();
    expect(rows).toEqual([{ org_id: null }]);
  });

  it("concurrent_enqueue_of_one_key_inserts_once (PLT-001, NFR-007)", async () => {
    const org = orgOf();
    const ids = await Promise.all(Array.from({ length: 10 }, () => enqueueIn(org, newJob.noteArrived("c1"))));
    expect(ids.filter((id) => id !== null)).toHaveLength(1);
    expect(await owner.selectFrom("jobs").selectAll().where("org_id", "=", org).execute()).toHaveLength(1);
  });

  it("dedupe_after_done (PLT-001 AC2)", async () => {
    const org = orgOf();
    const repo = newId();
    const first = await mustEnqueue(org, newJob.repoSync(repo));
    await done(await mustClaim(), { kind: "done" });
    const second = await enqueueIn(org, newJob.repoSync(repo));
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect((await row(first)).status).toBe("done");
  });

  it("rerun_requested_when_running (PLT-001, NFR-007)", async () => {
    const org = orgOf();
    const repo = newId();
    const id = await mustEnqueue(org, newJob.attributionFact(repo, "s1"));
    const job = await mustClaim();
    expect(await enqueueIn(org, newJob.attributionFact(repo, "s1"))).toBeNull();
    expect((await row(id)).rerun_requested).toBe(true);
    expect(await done(job, { kind: "done" })).toBe(1);
    const r = await row(id);
    expect(r).toMatchObject({ status: "queued", rerun_requested: false, locked_by: null, locked_at: null });
    expect(await owner.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
    // the second run is a normal one and finishes for good
    await done(await mustClaim(), { kind: "done" });
    expect((await row(id)).status).toBe("done");
  });

  it("enqueue_uses_injected_now (PLT-009 AC1)", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const id = await mustEnqueue(orgOf(), newJob.sweep(), now);
    const r = await row(id);
    expect(r.created_at.getTime()).toBe(now.getTime());
    expect(r.run_after.getTime()).toBe(now.getTime());
    const later = await mustEnqueue(orgOf(), { ...newJob.sweep(), run_after: after(now, 5000) }, now);
    expect((await row(later)).run_after.getTime()).toBe(after(now, 5000).getTime());
  });

  it("enqueue_in_transaction (PLT-001)", async () => {
    const org = orgOf();
    await expect(
      asOrg(org, async (tx) => {
        expect(await enqueue(tx, org, newJob.sweep(), T0)).not.toBeNull();
        expect(await enqueue(tx, org, newJob.sweep(), T0)).toBeNull();
        throw AppError.coded(500, "internal", "roll back");
      }),
    ).rejects.toThrow("roll back");
    expect(await owner.selectFrom("jobs").selectAll().where("kind", "=", "sweep").execute()).toHaveLength(0);
  });

  it("enqueue_on_a_plain_connection_runs_in_its_own_transaction (PLT-001)", async () => {
    // Outside withOrg the runtime login cannot insert (row-level security), so use the owner here.
    const org = orgOf();
    const id = await enqueue(owner, org, newJob.sweep(), T0);
    expect(id).not.toBeNull();
    expect(await enqueue(owner, org, newJob.sweep(), T0)).toBeNull();
  });
});

describe("claim order", () => {
  it("priority_order (PLT-002 AC1)", async () => {
    const org = orgOf();
    await mustEnqueue(org, newJob.repoSync(newId()), T0);
    const b = await mustEnqueue(org, { ...newJob.repoSync(newId()), priority: 5 }, after(T0, 1000));
    expect((await mustClaim(after(T0, 2000))).id).toBe(b);
  });

  it("older_run_after_first_at_equal_priority (PLT-002)", async () => {
    const org = orgOf();
    const first = await mustEnqueue(org, newJob.repoSync(newId()), T0);
    await mustEnqueue(org, newJob.repoSync(newId()), after(T0, 1000));
    expect((await mustClaim(after(T0, 2000))).id).toBe(first);
  });

  it("run_after_respected (PLT-002 AC3)", async () => {
    const id = await mustEnqueue(orgOf(), { ...newJob.sweep(), run_after: after(T0, 60_000) });
    expect(await claim(stores, "w1", T0)).toBeNull();
    expect((await mustClaim(after(T0, 61_000))).id).toBe(id);
  });

  it("skip_locked_concurrency (PLT-002 AC2, NFR-007)", async () => {
    const org = orgOf();
    await asOrg(org, async (tx) => {
      for (let i = 0; i < 200; i++) {
        await enqueue(tx, org, newJob.repoSync(newId()), T0);
      }
    });
    const claimed: Uuid[] = [];
    const worker = async (n: number): Promise<void> => {
      for (;;) {
        const job = await claim(stores, `w${String(n)}`, T0);
        if (job === null) {
          return;
        }
        claimed.push(job.id);
      }
    };
    await Promise.all(Array.from({ length: 8 }, (_, n) => worker(n)));
    expect(claimed).toHaveLength(200);
    expect(new Set(claimed).size).toBe(200);
  });
});

describe("outcomes", () => {
  it("retry_backoff (PLT-003 AC1)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    const job = await mustClaim();
    expect(await done(job, { kind: "retry", after_ms: 30_000, reason: "slow" })).toBe(1);
    const r = await row(id);
    expect(r).toMatchObject({ status: "queued", attempts: 1, last_error: "slow", locked_by: null });
    expect(r.run_after.getTime()).toBe(after(T0, 30_000).getTime());
    expect(await claim(stores, "w1", after(T0, 29_000))).toBeNull();
    expect((await mustClaim(after(T0, 30_000))).attempts).toBe(1);
  });

  it("retry_keeps_rerun_requested (PLT-003)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.sweep());
    const job = await mustClaim();
    await enqueueIn(org, newJob.sweep());
    await done(job, { kind: "retry", after_ms: 1000, reason: "x" });
    expect((await row(id)).rerun_requested).toBe(true);
  });

  it("retry_exhausts (PLT-003 AC2)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    await owner.updateTable("jobs").set({ attempts: 9 }).where("id", "=", id).execute();
    const job = await mustClaim();
    await done(job, { kind: "retry", after_ms: 1000, reason: "still failing" });
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed", attempts: 10, last_error: "still failing" });
    expect(r.finished_at?.getTime()).toBe(T0.getTime());
    expect(await claim(stores, "w1", after(T0, 86_400_000))).toBeNull();
  });

  it("default_backoff_values (PLT-003)", () => {
    expect(defaultBackoffMs(0)).toBe(30_000);
    expect(defaultBackoffMs(1)).toBe(60_000);
    expect(defaultBackoffMs(10)).toBe(3_600_000);
  });

  it("fail_is_permanent_unless_rerun_requested (PLT-003)", async () => {
    const org = orgOf();
    const a = await mustEnqueue(org, newJob.sweep());
    await done(await mustClaim(), { kind: "fail", reason: "bad payload" });
    expect(await row(a)).toMatchObject({ status: "failed", last_error: "bad payload" });
    expect((await row(a)).finished_at?.getTime()).toBe(T0.getTime());

    const b = await mustEnqueue(org, newJob.sweep());
    const job = await mustClaim();
    await enqueueIn(org, newJob.sweep());
    await done(job, { kind: "fail", reason: "stale input" });
    expect(await row(b)).toMatchObject({
      status: "queued",
      rerun_requested: false,
      last_error: "stale input",
    });
  });

  it("complete_twice_changes_nothing (NFR-007)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    const job = await mustClaim();
    expect(await done(job, { kind: "done" })).toBe(1);
    const before = await row(id);
    expect(await done(job, { kind: "done" }, after(T0, 5000))).toBe(0);
    expect(await row(id)).toEqual(before);
    expect(warnings.join("")).toContain("stale claim");
  });

  it("deployment_level_job_completes (PLT-001)", async () => {
    const id = await asPlatform((tx) => enqueue(tx, null, newJob.factsSync(), T0));
    const job = await mustClaim();
    expect(job).toMatchObject({ id, org_id: null, kind: "facts_sync" });
    expect(await done(job, { kind: "done" })).toBe(1);
    expect((await row(job.id)).status).toBe("done");
  });
});

describe("parking", () => {
  const park = (waiting_on: string, deadline: Date): JobOutcome => ({ kind: "park", waiting_on, deadline });

  it("park_and_wake (PLT-005)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.reconcileMerge(newId()));
    await done(await mustClaim(), park("note:abc", after(T0, 3_600_000)));
    expect(await row(id)).toMatchObject({ status: "parked", waiting_on: "note:abc", deadline_passed: false });
    expect(await asOrg(org, (tx) => wake(tx, org, "note:def", T0))).toBe(0);
    expect((await row(id)).status).toBe("parked");
    expect(await asOrg(org, (tx) => wake(tx, org, "note:abc", after(T0, 10_000)))).toBe(1);
    const r = await row(id);
    expect(r).toMatchObject({ status: "queued", waiting_on: null });
    expect(r.run_after.getTime()).toBe(after(T0, 10_000).getTime());
    // waking again finds nothing
    expect(await asOrg(org, (tx) => wake(tx, org, "note:abc", T0))).toBe(0);
  });

  it("wake_only_touches_its_own_org (PLT-005)", async () => {
    const a = orgOf();
    const b = orgOf();
    const ja = await mustEnqueue(a, newJob.reconcileMerge(newId()));
    const jb = await mustEnqueue(b, newJob.reconcileMerge(newId()));
    await done(await mustClaim(), park("note:abc", after(T0, 3_600_000)));
    await done(await mustClaim(), park("note:abc", after(T0, 3_600_000)));
    expect(await asOrg(a, (tx) => wake(tx, a, "note:abc", T0))).toBe(1);
    expect((await row(ja)).status).toBe("queued");
    expect((await row(jb)).status).toBe("parked");
  });

  it("deadline_requeue (PLT-006)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.reconcileMerge(newId()));
    await done(await mustClaim(), park("note:abc", after(T0, 3_600_000)));
    const later = after(T0, 7_200_000);
    expect(await asOrg(org, (tx) => requeueExpiredParked(tx, org, later))).toBe(1);
    expect(await row(id)).toMatchObject({ status: "queued", deadline_passed: true, waiting_on: null });
    expect((await mustClaim(later)).deadline_passed).toBe(true);
  });

  it("park_recheck (PLT-005)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.reconcileMerge(newId()));
    await done(await mustClaim(), park("note:abc", after(T0, 86_400_000)));
    expect((await row(id)).run_after.getTime()).toBe(after(T0, PARK_RECHECK_MS).getTime());
    expect(await asOrg(org, (tx) => requeueExpiredParked(tx, org, after(T0, 600_000)))).toBe(0);
    expect(await asOrg(org, (tx) => requeueExpiredParked(tx, org, after(T0, 960_000)))).toBe(1);
    expect(await row(id)).toMatchObject({ status: "queued", deadline_passed: false });
  });

  it("requeue_expired_parked_is_scoped_to_its_org (PLT-006)", async () => {
    const a = orgOf();
    const b = orgOf();
    await mustEnqueue(a, newJob.reconcileMerge(newId()));
    const jb = await mustEnqueue(b, newJob.reconcileMerge(newId()));
    await done(await mustClaim(), park("note:x", after(T0, 1000)));
    await done(await mustClaim(), park("note:x", after(T0, 1000)));
    expect(await asOrg(a, (tx) => requeueExpiredParked(tx, a, after(T0, 5000)))).toBe(1);
    expect((await row(jb)).status).toBe("parked");
  });

  it("park_with_rerun_requeues (PLT-005)", async () => {
    const org = orgOf();
    const pr = newId();
    const id = await mustEnqueue(org, newJob.reconcileMerge(pr));
    const job = await mustClaim();
    expect(await enqueueIn(org, newJob.reconcileMerge(pr))).toBeNull();
    await done(job, park("note:abc", after(T0, 3_600_000)));
    expect(await row(id)).toMatchObject({ status: "queued", rerun_requested: false });
  });
});

describe("crash recovery and shutdown", () => {
  it("reclaim_stale (PLT-003)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    await mustClaim();
    expect(await reclaimStaleRunning(stores, 0, T0)).toBe(1);
    expect(await row(id)).toMatchObject({
      status: "queued",
      attempts: 1,
      last_error: "worker lost",
      locked_by: null,
      locked_at: null,
    });
  });

  it("reclaim_covers_deployment_level_jobs (PLT-003)", async () => {
    await asPlatform((tx) => enqueue(tx, null, newJob.factsSync(), T0));
    const job = await mustClaim();
    expect(await reclaimStaleRunning(stores, 0, T0)).toBe(1);
    expect((await row(job.id)).status).toBe("queued");
  });

  it("reclaim_exhausts (PLT-003)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    await owner.updateTable("jobs").set({ attempts: 1, max_attempts: 2 }).where("id", "=", id).execute();
    await mustClaim();
    await reclaimStaleRunning(stores, 0, T0);
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed", attempts: 2 });
    expect(r.finished_at?.getTime()).toBe(T0.getTime());
  });

  it("reclaim_ignores_test_clock (PLT-009)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    await mustClaim();
    expect(await reclaimStaleRunning(stores, 35 * 60_000, after(T0, 25 * 3_600_000))).toBe(0);
    expect((await row(id)).status).toBe("running");
  });

  it("late_complete_ignored (PLT-001)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    const a = await mustClaim(T0, "wa");
    await reclaimStaleRunning(stores, 0, T0);
    const b = await mustClaim(T0, "wb");
    expect(b.lock_token).not.toBe(a.lock_token);
    expect(await done(a, { kind: "done" })).toBe(0);
    expect(await row(id)).toMatchObject({ status: "running", locked_by: b.lock_token });
    expect(await done(b, { kind: "done" })).toBe(1);
    expect((await row(id)).status).toBe("done");
  });

  it("release_on_shutdown (PLT-004)", async () => {
    const id = await mustEnqueue(orgOf(), newJob.sweep());
    const job = await mustClaim();
    expect(await release(stores, job)).toBe(1);
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0, locked_by: null, locked_at: null });
    expect(await release(stores, job)).toBe(0);
  });
});

describe("unknown kinds", () => {
  it("unknown_kind_fails (PLT-007)", async () => {
    expect(isJobKind("nope")).toBe(false);
    // the seeded CHECK keeps such rows out in practice; drop it in this test's own database
    await owner.schema.alterTable("jobs").dropConstraint("jobs_kind_check").execute();
    const bad = newId();
    await owner
      .insertInto("jobs")
      .values({ id: bad, org_id: null, kind: "nope", payload: "{}", run_after: T0, created_at: T0 })
      .execute();
    await failUnknownKind(stores, bad, "nope", T0);
    expect(await row(bad)).toMatchObject({ status: "failed", last_error: "unknown kind: nope" });

    // the claim path skips such a row and returns the next valid job
    const bad2 = newId();
    await owner
      .insertInto("jobs")
      .values({
        id: bad2,
        org_id: null,
        kind: "nope",
        payload: "{}",
        priority: 9,
        run_after: T0,
        created_at: T0,
      })
      .execute();
    const good = await mustEnqueue(orgOf(), newJob.sweep());
    expect((await mustClaim()).id).toBe(good);
    expect(await row(bad2)).toMatchObject({ status: "failed", last_error: "unknown kind: nope" });
  });
});

describe("row-level security", () => {
  it("queue_rows_are_visible_only_in_their_scope (PLT-001, 09 section 10 G34)", async () => {
    const a = orgOf();
    const b = orgOf();
    const ja = await mustEnqueue(a, newJob.sweep());
    const shared = (await asPlatform((tx) => enqueue(tx, null, newJob.factsSync(), T0))) ?? "";
    const idsIn = (org: Uuid): Promise<Uuid[]> =>
      asOrg(org, async (tx) => (await tx.selectFrom("jobs").select("id").execute()).map((r) => r.id));
    expect(await idsIn(a)).toContain(ja);
    expect(await idsIn(b)).not.toContain(ja);
    // deployment-level rows (NULL org) are visible in every org scope
    expect(await idsIn(b)).toContain(shared);
    const all = await asPlatform(async (tx) =>
      (await tx.selectFrom("jobs").select("id").execute()).map((r) => r.id),
    );
    expect(all).toEqual(expect.arrayContaining([ja, shared]));
    // outside withOrg and withPlatform the runtime login sees nothing of an org and cannot insert for it
    expect(await stores.pg.selectFrom("jobs").select("id").where("id", "=", ja).execute()).toEqual([]);
    await expect(enqueue(stores.pg, a, newJob.repoSync(newId()), T0)).rejects.toThrow();
    // an org scope cannot insert a row for another org
    await expect(asOrg(b, (tx) => enqueue(tx, a, newJob.repoSync(newId()), T0))).rejects.toThrow();
  });
});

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

describe("T05 review fixes", () => {
  // T05-R1: a duplicate enqueue keeps the existing job from being claimed (or woken) until the caller commits
  it("duplicate_enqueue_of_a_queued_job_holds_it_until_commit (PLT-001, NFR-007)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.noteArrived("c9"));
    const duplicated = latch();
    const commit = latch();
    const open = asOrg(org, async (tx) => {
      expect(await enqueue(tx, org, newJob.noteArrived("c9"), T0)).toBeNull();
      duplicated.open();
      await commit.opened;
    });
    await duplicated.opened;
    expect(await claim(stores, "w1", T0)).toBeNull(); // locked by the duplicate's open transaction
    commit.open();
    await open;
    expect((await mustClaim()).id).toBe(id);
  });

  it("duplicate_enqueue_of_a_parked_job_holds_it_until_commit (PLT-005, NFR-007)", async () => {
    const org = orgOf();
    const id = await mustEnqueue(org, newJob.reconcileMerge(newId()));
    await done(await mustClaim(), { kind: "park", waiting_on: "note:x", deadline: after(T0, 3_600_000) });
    const duplicated = latch();
    const commit = latch();
    const open = asOrg(org, async (tx) => {
      const job = { ...newJob.reconcileMerge(newId()), dedupe_key: (await row(id)).dedupe_key };
      expect(await enqueue(tx, org, job, T0)).toBeNull();
      duplicated.open();
      await commit.opened;
    });
    await duplicated.opened;
    let woken = false;
    const wakeUp = asOrg(org, (tx) => wake(tx, org, "note:x", T0)).then((n) => {
      woken = true;
      return n;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    expect(woken).toBe(false); // the wake-up waits for the caller's transaction
    commit.open();
    await open;
    expect(await wakeUp).toBe(1);
    expect((await row(id)).status).toBe("queued");
  });

  // T05-R4: a NaN, negative or huge `after_ms` must not make the outcome unrecordable
  it("retry_after_ms_is_clamped_to_a_finite_value (PLT-003)", async () => {
    const cases: [number, number][] = [
      [Number.NaN, defaultBackoffMs(0)],
      [Number.POSITIVE_INFINITY, defaultBackoffMs(0)],
      [-5_000, 0],
      [1e20, 7 * 86_400_000],
    ];
    for (const [after_ms, expected] of cases) {
      await owner.deleteFrom("jobs").execute();
      const id = await mustEnqueue(orgOf(), newJob.sweep());
      expect(await done(await mustClaim(), { kind: "retry", after_ms, reason: "x" })).toBe(1);
      const r = await row(id);
      expect(r.status).toBe("queued");
      expect(r.run_after.getTime(), String(after_ms)).toBe(after(T0, expected).getTime());
    }
  });
});
