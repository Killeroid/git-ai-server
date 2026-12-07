// T48 integration tests for `pending_release`, `pending_purge` and `join_request_expiry` (09 section 6.2, 10 G35 items 8
// and 9, G36 items 5 and 10, G39 item 16). The api is a loopback fake of `POST /internal/held-batches/{id}/release`:
// it records the calls (order, key) and does what the real route does, deleting the row and the blob. The real route and
// the real worker run together in tests/e2e/test_T48_join_flow.py.
// Implements ORG-022 (release in order, idempotent), ORG-023 (purge, expiry and the audit counts), ORG-021 (what is
// held is only ever removed by these jobs, G39 item 16).
import { createServer, type Server } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { AppError, newId, Secret, type JsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GithubClient } from "../src/github/index.js";
import { handler as expiry } from "../src/jobs/join_request_expiry.js";
import { handler as purge } from "../src/jobs/pending_purge.js";
import { handler as release } from "../src/jobs/pending_release.js";
import type { JobCtx, JobHandler, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, eventually, type TestEnv } from "./support.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const NOW = new Date("2026-12-02T10:00:00.000Z");
const KEY = `gai_${"a".repeat(40)}`;
const HOUR = 3_600_000;

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let github: GithubClient;
let server: Server;
let calls: { id: string; key: string | undefined }[] = [];
/** batch ids the fake api answers 500 for (until removed) */
const failing = new Set<string>();
/** batch ids the fake api answers 404 for, as the real route does for a batch another run already released */
const gone = new Set<string>();
/** batch id to the status the fake api answers with (any status) */
const answer = new Map<string, number>();
/** requests to any other path (what a followed redirect would reach) */
const strays: string[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  if (env.stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = env.stores.test_clock;
  stores = { ...env.stores, config: { ...env.stores.config, gitai_service_api_key: new Secret(KEY) } };
  github = new GithubClient({
    app_id: "48",
    private_key_pem: PEM,
    api_base_url: "http://github.invalid",
    graphql_url: "http://github.invalid/graphql",
    git_url_template: "file:///nowhere/{full_name}.git",
    fetch: () => Promise.reject(AppError.internal("no network in this test")),
    clock,
  });
  server = createServer((req, res) => {
    const match = /^\/internal\/held-batches\/([0-9a-f-]{36})\/release$/.exec(req.url ?? "");
    if (req.method !== "POST" || match?.[1] === undefined) {
      strays.push(req.url ?? "");
      res.writeHead(404).end();
      return;
    }
    const id = match[1];
    const key = req.headers["x-api-key"];
    calls.push({ id, key: typeof key === "string" ? key : undefined });
    if (key !== KEY) {
      res.writeHead(401).end("{}");
      return;
    }
    const fixed = answer.get(id);
    if (fixed !== undefined) {
      res
        .writeHead(fixed, {
          "content-type": "application/json",
          ...(fixed >= 300 && fixed < 400 ? { location: "/elsewhere" } : {}),
        })
        .end("{}");
      return;
    }
    if (gone.has(id)) {
      res.writeHead(404, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (failing.has(id)) {
      res.writeHead(500, { "content-type": "application/json" }).end("{}");
      return;
    }
    void (async () => {
      const row = await env.owner
        .selectFrom("raw_batches")
        .select("blob_key")
        .where("id", "=", id)
        .where("held_for_person_id", "is not", null)
        .executeTakeFirst();
      if (row === undefined) {
        res.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      await env.owner.deleteFrom("raw_batches").where("id", "=", id).execute();
      await stores.blobContainer("raw").delete(row.blob_key);
      res.writeHead(200, { "content-type": "application/json" }).end('{"events":1}');
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  process.env.GITAI_API_INTERNAL_URL = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
});

afterAll(async () => {
  delete process.env.GITAI_API_INTERNAL_URL;
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  await env.drop();
});

beforeEach(() => {
  clock.set(NOW);
  calls = [];
  failing.clear();
  gone.clear();
  answer.clear();
  strays.length = 0;
});

// ---- fixtures ------------------------------------------------------------------------------------------------------

let n = 0;
async function org(): Promise<Uuid> {
  n += 1;
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({
      id,
      name: `o${String(n)}`,
      slug: `o${String(n)}-${id.slice(-6)}`,
      is_default: false,
      directory_source: "manual",
    })
    .execute();
  return id;
}

async function person(): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("people")
    .values({ id, display_name: "P", primary_email: `${id}@t48.test`, active: true })
    .execute();
  return id;
}

async function request(
  o: Uuid,
  p: Uuid,
  status: "pending" | "approved" | "rejected" | "expired",
  decided_at: Date | null = null,
): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("org_join_requests")
    .values({
      id,
      org_id: o,
      person_id: p,
      status,
      requested_at: new Date(NOW.getTime() - 5 * HOUR),
      decided_at,
    })
    .execute();
  return id;
}

async function batch(
  o: Uuid,
  p: Uuid,
  opts: {
    kind?: "metrics" | "notes" | "otlp_logs" | "cas";
    received?: Date;
    until?: Date;
    size?: number;
  } = {},
): Promise<{ id: Uuid; key: string }> {
  const id = newId();
  const kind = opts.kind ?? "metrics";
  const key = `raw/pending/${p}/${kind}/2026/12/02/${id}.json.gz`;
  await stores.blobContainer("raw").put(key, new Uint8Array(opts.size ?? 8).fill(1), {
    content_type: "application/json",
    content_encoding: "gzip",
  });
  await env.owner
    .insertInto("raw_batches")
    .values({
      id,
      org_id: o,
      kind,
      blob_key: key,
      size_bytes: opts.size ?? 8,
      principal_id: p,
      received_at: opts.received ?? NOW,
      held_for_person_id: p,
      held_until: opts.until ?? new Date(NOW.getTime() + 7 * 24 * HOUR),
    })
    .execute();
  return { id, key };
}

function ctxFor(h: JobHandler, o: Uuid | null): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: o, kind: h.kind },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root: "/nonexistent",
    log: stores.log,
    signal: new AbortController().signal,
  };
}

function run(h: JobHandler, o: Uuid | null, payload: JsonValue): Promise<JobOutcome> {
  return h.run(ctxFor(h, o), payload);
}

const held = async (p: Uuid): Promise<string[]> =>
  (await env.owner.selectFrom("raw_batches").select("id").where("held_for_person_id", "=", p).execute()).map(
    (r) => r.id,
  );
const blobExists = (key: string): Promise<boolean> => stores.blobContainer("raw").exists(key);

// ---- pending_release -----------------------------------------------------------------------------------------------

describe("pending_release", () => {
  // ORG-022
  it("release_replays_in_order_and_is_idempotent", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b3 = await batch(o, p, { received: new Date(NOW.getTime() + 3000) });
    const b1 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
    const b2 = await batch(o, p, { received: new Date(NOW.getTime() + 2000), kind: "otlp_logs" });
    // another person in the same org and another org's batch of the same person are never touched
    const other = await person();
    const theirs = await batch(o, other);
    const o2 = await org();
    const elsewhere = await batch(o2, p);
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls.map((c) => c.id)).toEqual([b1.id, b2.id, b3.id]);
    expect(calls.every((c) => c.key === KEY)).toBe(true);
    expect(await held(p)).toEqual([elsewhere.id]);
    expect(await blobExists(b1.key)).toBe(false);
    expect(await blobExists(b3.key)).toBe(false);
    expect(await held(other)).toEqual([theirs.id]);
    expect(await blobExists(theirs.key)).toBe(true);
    expect(await blobExists(elsewhere.key)).toBe(true);
    const audits = await env.owner
      .selectFrom("audit_log")
      .select("details")
      .where("action", "=", "pending.release")
      .where("org_id", "=", o)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ released: 3 });
    // run twice: nothing left to call, nothing new in the audit log
    calls = [];
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls).toEqual([]);
    expect(
      await env.owner
        .selectFrom("audit_log")
        .select("id")
        .where("action", "=", "pending.release")
        .where("org_id", "=", o)
        .execute(),
    ).toHaveLength(1);
  });

  // ORG-022: T15 answers 404 for a batch that is already released; that counts as released
  it("a_404_from_the_route_means_already_released", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b = await batch(o, p);
    const b2 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
    gone.add(b.id); // another run released it between the job's read and its call
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls.map((c) => c.id)).toEqual([b.id, b2.id]);
    expect(await held(p)).toEqual([b.id]); // the fake leaves the "gone" row; the real route has deleted it
  });

  // ORG-022: a failing batch keeps itself and every later one held, so a retry resumes in order
  it("a_failure_keeps_the_rest_held_and_a_retry_resumes", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b1 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
    const b2 = await batch(o, p, { received: new Date(NOW.getTime() + 2000) });
    const b3 = await batch(o, p, { received: new Date(NOW.getTime() + 3000) });
    failing.add(b2.id);
    const out = await run(release, o, { join_request_id: r });
    expect(out.kind).toBe("retry");
    expect(calls.map((c) => c.id)).toEqual([b1.id, b2.id]);
    expect(new Set(await held(p))).toEqual(new Set([b2.id, b3.id]));
    expect(await blobExists(b2.key)).toBe(true);
    failing.clear();
    calls = [];
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls.map((c) => c.id)).toEqual([b2.id, b3.id]);
    expect(await held(p)).toEqual([]);
  });

  // ORG-022: a held CAS or bundle batch has no replay path (T15); it stays held and is not called
  it("cas_and_bundle_batches_are_left_held", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const cas = await batch(o, p, { kind: "cas" });
    const m = await batch(o, p, { kind: "metrics", received: new Date(NOW.getTime() + 1000) });
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls.map((c) => c.id)).toEqual([m.id]);
    expect(await held(p)).toEqual([cas.id]);
  });

  // ORG-022: only an approved request releases anything; nothing happens for a missing or other org's request
  it("release_ignores_requests_that_are_not_approved_in_this_org", async () => {
    const o = await org();
    const p = await person();
    const pending = await request(o, p, "pending");
    await batch(o, p);
    expect(await run(release, o, { join_request_id: pending })).toEqual({ kind: "done" });
    const rejected = await request(o, await person(), "rejected", NOW);
    expect(await run(release, o, { join_request_id: rejected })).toEqual({ kind: "done" });
    expect(await run(release, o, { join_request_id: newId() })).toEqual({ kind: "done" });
    const o2 = await org();
    const q = await person();
    const approvedElsewhere = await request(o2, q, "approved", NOW);
    await batch(o2, q);
    expect(await run(release, o, { join_request_id: approvedElsewhere })).toEqual({ kind: "done" });
    expect(calls).toEqual([]);
    expect(await held(q)).toHaveLength(1);
  });

  it("a_bad_payload_fails", async () => {
    const o = await org();
    expect((await run(release, o, { join_request_id: "nope" })).kind).toBe("fail");
    expect((await run(release, null, { join_request_id: newId() })).kind).toBe("fail");
  });
});

describe("pending_release review findings", () => {
  const audits = async (o: Uuid, action: string): Promise<{ target: string }[]> =>
    env.owner
      .selectFrom("audit_log")
      .select("target")
      .where("org_id", "=", o)
      .where("action", "=", action)
      .execute();

  // F3: a batch the api keeps refusing (a poison batch) is skipped, counted and left held; later batches go on
  it("a_poison_batch_is_skipped_counted_and_retried_a_bounded_number_of_times", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b1 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
    const b2 = await batch(o, p, { received: new Date(NOW.getTime() + 2000) });
    const b3 = await batch(o, p, { received: new Date(NOW.getTime() + 3000) });
    answer.set(b2.id, 400);
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls.map((c) => c.id)).toEqual([b1.id, b2.id, b3.id]);
    expect(await held(p)).toEqual([b2.id]);
    expect(await blobExists(b2.key)).toBe(true); // kept until held_until like any other
    expect((await audits(o, "pending.release_skipped")).map((a) => a.target)).toEqual([b2.id]);
    // two more tries (the expiry sweep queues the job again) and then the batch is left alone
    await run(release, o, { join_request_id: r });
    await run(release, o, { join_request_id: r });
    expect(calls.filter((c) => c.id === b2.id)).toHaveLength(3);
    calls = [];
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls).toEqual([]);
    expect(await held(p)).toEqual([b2.id]);
    // the expiry job does not delete it inside its hold period
    expect(await run(expiry, o, {})).toEqual({ kind: "done" });
    expect(await held(p)).toEqual([b2.id]);
    expect(await blobExists(b2.key)).toBe(true);
    // past held_until it goes like any other held batch
    clock.set(new Date(NOW.getTime() + 8 * 24 * HOUR));
    await run(expiry, o, {});
    expect(await held(p)).toEqual([]);
  });

  // F3: these answers say "not now" or "not you", never "this batch is bad": stop and retry, later batches stay held
  for (const status of [409, 429, 500, 502, 401, 403]) {
    it(`status_${String(status)}_stops_and_retries`, async () => {
      const o = await org();
      const p = await person();
      const r = await request(o, p, "approved", NOW);
      const b1 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
      const b2 = await batch(o, p, { received: new Date(NOW.getTime() + 2000) });
      answer.set(b1.id, status);
      const out = await run(release, o, { join_request_id: r });
      expect(out.kind).toBe("retry");
      expect(calls.map((c) => c.id)).toEqual([b1.id]);
      expect(new Set(await held(p))).toEqual(new Set([b1.id, b2.id]));
      expect(await audits(o, "pending.release_skipped")).toEqual([]);
    });
  }

  // F12: the api address is checked when the job starts
  it("a_bad_api_address_fails_the_job_before_any_call", async () => {
    const good = process.env.GITAI_API_INTERNAL_URL;
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    await batch(o, p);
    try {
      for (const bad of [
        "ftp://api:8080",
        "http://user:secret@api:8080",
        "not a url",
        "http://",
        "javascript:alert(1)",
      ]) {
        process.env.GITAI_API_INTERNAL_URL = bad;
        const out = await run(release, o, { join_request_id: r });
        expect(out.kind, bad).toBe("fail");
        expect(JSON.stringify(out)).toContain("GITAI_API_INTERNAL_URL");
        expect(JSON.stringify(out)).not.toContain("secret");
      }
      expect(calls).toEqual([]);
    } finally {
      process.env.GITAI_API_INTERNAL_URL = good;
    }
  });
});

// ---- pending_purge -------------------------------------------------------------------------------------------------

describe("pending_purge", () => {
  // ORG-023: purge_and_expiry (purge half)
  it("purge_removes_the_blobs_and_rows_and_audits_the_counts", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "rejected", NOW);
    const a = await batch(o, p, { size: 100 });
    const b = await batch(o, p, { size: 250, kind: "notes" });
    const other = await person();
    const keep = await batch(o, other);
    const o2 = await org();
    const elsewhere = await batch(o2, p);
    expect(await run(purge, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(await held(p)).toEqual([elsewhere.id]);
    expect(await blobExists(a.key)).toBe(false);
    expect(await blobExists(b.key)).toBe(false);
    expect(await blobExists(keep.key)).toBe(true);
    expect(await blobExists(elsewhere.key)).toBe(true);
    const audits = await env.owner
      .selectFrom("audit_log")
      .select(["details", "target"])
      .where("action", "=", "pending.purge")
      .where("org_id", "=", o)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ batches: 2, bytes: 350 });
    // run twice: no second audit row
    expect(await run(purge, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(
      await env.owner
        .selectFrom("audit_log")
        .select("id")
        .where("action", "=", "pending.purge")
        .where("org_id", "=", o)
        .execute(),
    ).toHaveLength(1);
  });

  // ORG-023: a request still pending or approved is not purged by a stray job
  it("purge_only_for_rejected_or_expired_requests", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    await batch(o, p);
    expect(await run(purge, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(await held(p)).toHaveLength(1);
  });
});

// ---- join_request_expiry -------------------------------------------------------------------------------------------

describe("join_request_expiry", () => {
  // ORG-023: purge_and_expiry (expiry half)
  it("expiry_marks_the_request_expired_and_purges_what_is_held", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "pending");
    const old = await batch(o, p, { until: new Date(NOW.getTime() - HOUR), size: 40 });
    const fresh = await batch(o, p, { until: new Date(NOW.getTime() + 24 * HOUR), size: 60 });
    // a pending person with nothing held never expires
    const quiet = await person();
    const quietRequest = await request(o, quiet, "pending");
    // another org's overdue request is not this org's business
    const o2 = await org();
    const p2 = await person();
    const r2 = await request(o2, p2, "pending");
    const b2 = await batch(o2, p2, { until: new Date(NOW.getTime() - HOUR) });
    expect(await run(expiry, o, {})).toEqual({ kind: "done" });
    const status = async (id: Uuid): Promise<string> =>
      (
        await env.owner
          .selectFrom("org_join_requests")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).status;
    expect(await status(r)).toBe("expired");
    expect(await status(quietRequest)).toBe("pending");
    expect(await status(r2)).toBe("pending");
    expect(await held(p)).toEqual([]);
    expect(await blobExists(old.key)).toBe(false);
    expect(await blobExists(fresh.key)).toBe(false);
    expect(await held(p2)).toEqual([b2.id]);
    const audits = await env.owner
      .selectFrom("audit_log")
      .select("details")
      .where("action", "=", "pending.purge")
      .where("org_id", "=", o)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ batches: 2, bytes: 100, reason: "expired" });
    // run twice: nothing changes
    expect(await run(expiry, o, {})).toEqual({ kind: "done" });
    expect(
      await env.owner
        .selectFrom("audit_log")
        .select("id")
        .where("org_id", "=", o)
        .where("action", "like", "pending.%")
        .execute(),
    ).toHaveLength(1);
  });

  // ORG-023, G39 item 16: held data of people who are no longer pending is removed once it is past its date
  it("overdue_batches_of_decided_people_are_removed", async () => {
    const o = await org();
    const p = await person();
    await request(o, p, "approved", new Date(NOW.getTime() - 48 * HOUR));
    const cas = await batch(o, p, { kind: "cas", until: new Date(NOW.getTime() - HOUR) });
    const notYet = await batch(o, p, { kind: "cas", until: new Date(NOW.getTime() + HOUR) });
    expect(await run(expiry, o, {})).toEqual({ kind: "done" });
    expect(await held(p)).toEqual([notYet.id]);
    expect(await blobExists(cas.key)).toBe(false);
  });

  // T19-R6: batches sent while the person's old token was still pending are released by a later pass
  it("recently_approved_people_with_held_batches_get_another_release", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", new Date(NOW.getTime() - 30 * 60_000));
    await batch(o, p);
    const q = await person();
    await request(o, q, "approved", new Date(NOW.getTime() - 10 * HOUR));
    await batch(o, q);
    expect(await run(expiry, o, {})).toEqual({ kind: "done" });
    const queued = await env.owner
      .selectFrom("jobs")
      .select(["dedupe_key", "org_id"])
      .where("kind", "=", "pending_release")
      .where("org_id", "=", o)
      .execute();
    expect(queued).toEqual([{ dedupe_key: `prel:${r}`, org_id: o }]);
    // run twice: the dedupe key keeps it at one queued job
    await run(expiry, o, {});
    expect(
      await env.owner
        .selectFrom("jobs")
        .select("id")
        .where("kind", "=", "pending_release")
        .where("org_id", "=", o)
        .execute(),
    ).toHaveLength(1);
  });

  it("a_job_without_an_org_fails", async () => {
    expect((await run(expiry, null, {})).kind).toBe("fail");
  });
});

describe("expiry and purge belong to one request (review F4)", () => {
  // a rejected request's purge never takes what a newer request's person uploaded
  it("purge_removes_only_the_batches_of_its_own_request", async () => {
    const o = await org();
    const p = await person();
    const oldRequest = await request(o, p, "rejected", new Date(NOW.getTime() - 10 * 24 * HOUR));
    await env.owner
      .updateTable("org_join_requests")
      .set({ requested_at: new Date(NOW.getTime() - 40 * 24 * HOUR) })
      .where("id", "=", oldRequest)
      .execute();
    const newer = await request(o, p, "pending");
    await env.owner
      .updateTable("org_join_requests")
      .set({ requested_at: new Date(NOW.getTime() - 24 * HOUR) })
      .where("id", "=", newer)
      .execute();
    const first = await batch(o, p, { received: new Date(NOW.getTime() - 20 * 24 * HOUR) });
    const second = await batch(o, p, { received: new Date(NOW.getTime() - HOUR) });
    expect(await run(purge, o, { join_request_id: oldRequest })).toEqual({ kind: "done" });
    expect(await held(p)).toEqual([second.id]);
    expect(await blobExists(first.key)).toBe(false);
    expect(await blobExists(second.key)).toBe(true);
  });

  // an approval that commits while the expiry job waits for the row wins: nothing is purged, the request stays approved
  it("approval_racing_the_expiry_job_wins", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "pending");
    const b = await batch(o, p, { until: new Date(NOW.getTime() - HOUR) });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let locked: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // the "approval": holds the request row, then commits status approved
    const approval = env.owner.transaction().execute(async (trx) => {
      await trx.selectFrom("org_join_requests").select("id").where("id", "=", r).forUpdate().execute();
      locked();
      await gate;
      await trx
        .updateTable("org_join_requests")
        .set({ status: "approved", decided_at: NOW })
        .where("id", "=", r)
        .execute();
    });
    await holding;
    const job = run(expiry, o, {});
    // wait (by polling the lock table) until the job is blocked on the row, then let the approval commit
    await eventually(async () => {
      const r = await sql<{
        n: string;
      }>`select count(*) as n from pg_stat_activity where wait_event_type = 'Lock'`.execute(env.owner);
      return Number(r.rows[0]?.n ?? 0) > 0;
    });
    open();
    await approval;
    expect(await job).toEqual({ kind: "done" });
    const status = await env.owner
      .selectFrom("org_join_requests")
      .select("status")
      .where("id", "=", r)
      .executeTakeFirstOrThrow();
    expect(status.status).toBe("approved");
    // the expiry sweep may not purge on behalf of a request that is not pending: the overdue batch is only removed as an orphan
    const purged = await env.owner
      .selectFrom("audit_log")
      .select("details")
      .where("org_id", "=", o)
      .where("action", "=", "pending.purge")
      .execute();
    expect(purged.every((a) => JSON.stringify(a.details).includes("overdue"))).toBe(true);
    expect(
      await env.owner
        .selectFrom("audit_log")
        .select("id")
        .where("org_id", "=", o)
        .where("action", "=", "join_request.expire")
        .execute(),
    ).toEqual([]);
    expect(b.id).toBeTruthy();
  });

  // the request is marked expired before anything is deleted, and only the batches of that request are purged
  it("expiry_marks_first_and_purges_only_the_window_of_the_request", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "pending");
    await env.owner
      .updateTable("org_join_requests")
      .set({ requested_at: new Date(NOW.getTime() - 3 * HOUR) })
      .where("id", "=", r)
      .execute();
    const before = await batch(o, p, {
      received: new Date(NOW.getTime() - 2 * HOUR),
      until: new Date(NOW.getTime() - HOUR),
    });
    // an earlier life of this person (before the request) is not this request's data
    const earlier = await batch(o, p, {
      received: new Date(NOW.getTime() - 9 * HOUR),
      until: new Date(NOW.getTime() + 24 * HOUR),
    });
    expect(await run(expiry, o, {})).toEqual({ kind: "done" });
    const status = await env.owner
      .selectFrom("org_join_requests")
      .select("status")
      .where("id", "=", r)
      .executeTakeFirstOrThrow();
    expect(status.status).toBe("expired");
    expect(await blobExists(before.key)).toBe(false);
    expect(await held(p)).toEqual([earlier.id]);
  });
});

describe("round 3 (R5, R6)", () => {
  // R5: a redirect is never followed (the key travels in a header)
  it("a_redirect_is_not_followed", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b = await batch(o, p);
    answer.set(b.id, 302);
    const out = await run(release, o, { join_request_id: r });
    expect(out.kind).toBe("retry");
    expect(strays).toEqual([]);
    expect(await held(p)).toEqual([b.id]);
  });

  // R6: every batch answered 404 is suspicious (the row is still there): retry, three times, then give up and say so
  it("all_404_is_retried_a_bounded_number_of_times", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b1 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
    const b2 = await batch(o, p, { received: new Date(NOW.getTime() + 2000) });
    gone.add(b1.id);
    gone.add(b2.id);
    const actions = async (a: string): Promise<number> =>
      (
        await env.owner
          .selectFrom("audit_log")
          .select("id")
          .where("org_id", "=", o)
          .where("action", "=", a)
          .execute()
      ).length;
    expect((await run(release, o, { join_request_id: r })).kind).toBe("retry");
    expect((await run(release, o, { join_request_id: r })).kind).toBe("retry");
    expect(await actions("pending.release_all_gone")).toBe(2);
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(await actions("pending.release_gave_up")).toBe(1);
    expect(new Set(await held(p))).toEqual(new Set([b1.id, b2.id])); // left held until they expire
    calls = [];
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
    expect(calls).toEqual([]);
    expect(await actions("pending.release_gave_up")).toBe(1);
  });

  // R6: a mix of 404 and released is a normal run
  it("some_404_among_released_is_done", async () => {
    const o = await org();
    const p = await person();
    const r = await request(o, p, "approved", NOW);
    const b1 = await batch(o, p, { received: new Date(NOW.getTime() + 1000) });
    await batch(o, p, { received: new Date(NOW.getTime() + 2000) });
    gone.add(b1.id);
    expect(await run(release, o, { join_request_id: r })).toEqual({ kind: "done" });
  });
});
