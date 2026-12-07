// T41 integration tests: `retention_enforce` and `person_erasure` against real Postgres, ClickHouse and Azurite (needs the stores).
// Implements GH-030, TRN-007, RET-002, RET-003, RET-004, RET-005, RET-006, RET-007, RET-008, RET-009, RET-010, RET-012, PRV-018.
import { createHash } from "node:crypto";
import {
  AppError,
  audit,
  db,
  newId,
  settings,
  type JsonValue,
  type Stores,
  type TestClock,
  type Uuid,
} from "@gitai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createGithubClient } from "../src/github/index.js";
import { handler as personErasure, pseudonym, uuidV5 } from "../src/jobs/person_erasure.js";
import { handler as retention } from "../src/jobs/retention_enforce.js";
import type { JobCtx, JobHandler, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");
const DAY_MS = 86_400_000;
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY_MS);
const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");
const sha = (c: string): string => c.repeat(40);

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
const orgs: Uuid[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
});

afterAll(async () => {
  for (const o of orgs) {
    for (const table of [
      "fact_session_events",
      "fact_checkpoint",
      "fact_cc_cost",
      "gitai_events_raw",
      "repo_commits",
      "note_sessions",
    ]) {
      await stores.ch.command({
        query: `DELETE FROM gitai.${table} WHERE org_id = {o:UUID}`,
        query_params: { o },
      });
    }
    await stores.ch.command({
      query: "DELETE FROM gitai.otel_metrics_sum WHERE ResourceAttributes['gitai.org_id'] = {o:String}",
      query_params: { o },
    });
    await stores.ch.command({
      query:
        "DELETE FROM otel_quarantine.otel_metrics_sum WHERE ResourceAttributes['gitai.org_id'] = {o:String}",
      query_params: { o },
    });
  }
  await env.drop();
}, 120_000);

beforeEach(() => {
  clock.set(NOW);
});

function ctxFor(org: Uuid, kind: JobHandler["kind"], sc: Stores = stores): JobCtx {
  return {
    stores: sc,
    job: { id: newId(), org_id: org, kind },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(sc.config, clock),
    mirrors_root: "",
    log: sc.log,
    signal: new AbortController().signal,
  };
}

const run = (h: JobHandler, org: Uuid, payload: JsonValue = {}, sc: Stores = stores): Promise<JobOutcome> =>
  h.run(ctxFor(org, h.kind, sc), payload);

async function newOrg(slug: string, isDefault = false): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id, name: slug, slug: `${slug}-${id.slice(-6)}`, is_default: isDefault })
    .execute();
  orgs.push(id);
  return id;
}

async function newPerson(
  org: Uuid | null,
  name: string,
  opts: { role?: "member" | "admin"; home?: boolean; active?: boolean; deactivated_at?: Date | null } = {},
): Promise<{ id: Uuid; email: string }> {
  const id = newId();
  const email = `${name}-${id.slice(-8)}@acme.test`;
  await env.owner
    .insertInto("people")
    .values({
      id,
      display_name: name,
      primary_email: email,
      active: opts.active ?? true,
      deactivated_at: opts.deactivated_at ?? null,
    })
    .execute();
  if (org !== null) {
    await env.owner
      .insertInto("org_memberships")
      .values({
        org_id: org,
        person_id: id,
        role: opts.role ?? "member",
        role_source: "manual",
        is_home: opts.home ?? true,
      })
      .execute();
  }
  return { id, email };
}

async function chRows<T>(query: string, params: Record<string, unknown>): Promise<T[]> {
  const rs = await stores.ch.query({ query, query_params: params, format: "JSONEachRow" });
  return rs.json<T>();
}

async function chCount(query: string, params: Record<string, unknown>): Promise<number> {
  const [r] = await chRows<{ n: string }>(query, params);
  return Number(r?.n ?? 0);
}

async function insertCh(table: string, values: Record<string, unknown>[]): Promise<void> {
  await stores.ch.insert({
    table: `gitai.${table}`,
    format: "JSONEachRow",
    values,
    clickhouse_settings: { date_time_input_format: "best_effort", async_insert: 0 },
  });
}

async function newRepo(org: Uuid): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("repos")
    .values({
      id,
      org_id: org,
      provider: "github",
      external_id: id,
      full_name: `acme/r-${id}`,
      url_normalized: `https://github.com/acme/r-${id}`,
      url_key: `https://github.com/acme/r-${id}`,
    })
    .execute();
  return id;
}

async function putRaw(
  org: Uuid,
  principal: Uuid | null,
  receivedAt: Date,
  held: Uuid | null = null,
): Promise<{ id: Uuid; key: string }> {
  const id = await db.withOrg(stores, org, (tx) =>
    stores.raw.put(tx, org, "metrics", principal, new TextEncoder().encode(`{"v":1,"n":"${id0()}"}`)),
  );
  const row = await env.owner
    .selectFrom("raw_batches")
    .select("blob_key")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  await env.owner
    .updateTable("raw_batches")
    .set({ received_at: receivedAt, held_for_person_id: held, held_until: held === null ? null : ago(-7) })
    .where("id", "=", id)
    .execute();
  return { id, key: row.blob_key };
}
const id0 = (): string => newId();

async function setSetting(org: Uuid, key: string, value: JsonValue): Promise<void> {
  const admin = await newPerson(org, "setter", { role: "admin" });
  await db.withOrg(stores, org, (tx) => settings.set(tx, org, key, value, admin.id));
}

async function request(
  org: Uuid,
  person: Uuid,
  mode: "leaver" | "erasure",
  over: { scope?: "org" | "all"; trigger?: "admin" | "auto"; status?: string; variant?: string } = {},
): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("erasure_requests")
    .values({
      id,
      org_id: org,
      person_id: person,
      mode,
      scope: over.scope ?? "org",
      status: over.status ?? "queued",
      trigger: over.trigger ?? "admin",
      requested_by: null,
      report: over.variant === undefined ? null : JSON.stringify({ variant: over.variant }),
    })
    .execute();
  return id;
}

const reqRow = (id: Uuid) =>
  env.owner.selectFrom("erasure_requests").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

const reportSchema = z.object({
  postgres: z.record(z.string(), z.union([z.number(), z.string()])),
  clickhouse: z.object({
    fact_session_events_deleted: z.number(),
    otel_raw_rows_deleted: z.number(),
    quarantine_rows_deleted: z.number(),
    emails_pseudonymised: z.record(z.string(), z.number()),
  }),
  blob: z.object({
    raw_uploads: z.string(),
    raw_batches_deleted: z.number(),
    cas_objects_deleted: z.number(),
    bundles_deleted: z.number(),
  }),
  variant: z.string().optional(),
  notes_untouched: z.object({ note_sessions_referencing_person: z.number() }),
  error: z.object({ step: z.string(), message: z.string() }).nullable(),
  skipped: z.string().optional(),
});
async function report(id: Uuid): Promise<z.infer<typeof reportSchema>> {
  return reportSchema.parse((await reqRow(id)).report);
}

// ---- retention_enforce --------------------------------------------------------------------------------

describe("retention_enforce", () => {
  async function events(org: Uuid, rows: { key: string; at: Date }[]): Promise<void> {
    await insertCh(
      "fact_session_events",
      rows.map((r) => ({
        org_id: org,
        event_ts: chTime(r.at),
        received_at: chTime(r.at),
        session_id: "s1",
        tool: "claude",
        event_key: r.key,
        raw_json: "{}",
      })),
    );
  }
  const remaining = (org: Uuid): Promise<number> =>
    chCount("SELECT count() AS n FROM gitai.fact_session_events FINAL WHERE org_id = {o:UUID}", { o: org });

  it("test_T41_transcripts_retention deletes transcripts older than the setting only (RET-003, TRN-007)", async () => {
    const org = await newOrg("ret-tr");
    await setSetting(org, "retention_days.transcripts", 1);
    await events(org, [
      { key: "old", at: ago(2) },
      { key: "new", at: new Date(NOW.getTime() - 12 * 3_600_000) },
    ]);
    expect(await run(retention, org)).toEqual({ kind: "done" });
    const left = await chRows<{ event_key: string }>(
      "SELECT event_key FROM gitai.fact_session_events FINAL WHERE org_id = {o:UUID}",
      { o: org },
    );
    expect(left.map((r) => r.event_key)).toEqual(["new"]);
  });

  it("test_T41_null_keeps keeps everything when the setting is null (RET-003)", async () => {
    const org = await newOrg("ret-null");
    await events(org, [{ key: "ancient", at: ago(900) }]);
    expect(await run(retention, org)).toEqual({ kind: "done" });
    expect(await remaining(org)).toBe(1);
  });

  it("test_T41_retention_idempotent: the second run deletes nothing (RET-003)", async () => {
    const org = await newOrg("ret-idem");
    await setSetting(org, "retention_days.transcripts", 1);
    await events(org, [
      { key: "old", at: ago(5) },
      { key: "new", at: ago(0) },
    ]);
    await run(retention, org);
    const stamp = await reqCount();
    await run(retention, org);
    expect(await remaining(org)).toBe(1);
    expect(await reqCount()).toBe(stamp);
  });

  async function reqCount(): Promise<number> {
    const r = await env.owner
      .selectFrom("erasure_requests")
      .select((eb) => eb.fn.countAll().as("n"))
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  it("test_T41_review_bodies sets old bodies to NULL and keeps the row (RET-004)", async () => {
    const org = await newOrg("ret-rev");
    await setSetting(org, "retention_days.review_bodies", 30);
    const repo = await newRepo(org);
    const pr = newId();
    await env.owner
      .insertInto("pull_requests")
      .values({
        id: pr,
        org_id: org,
        repo_id: repo,
        number: 1,
        external_id: pr,
        base_ref: "main",
        head_ref: "f",
        state: "open",
        opened_at: NOW,
      })
      .execute();
    const base = Number.parseInt(org.slice(-8), 16) * 10;
    for (const [n, days] of [
      [1, 31],
      [2, 5],
    ] as const) {
      await env.owner
        .insertInto("pr_review_comments")
        .values({
          org_id: org,
          github_comment_id: String(base + n),
          pr_id: pr,
          path: "a.ts",
          commit_id: sha("a"),
          line: 3,
          body: "text",
          github_created_at: ago(days),
        })
        .execute();
    }
    await env.owner
      .insertInto("pr_reviews")
      .values([
        {
          org_id: org,
          github_review_id: String(base + 3),
          pr_id: pr,
          state: "commented",
          body: "old",
          submitted_at: ago(40),
        },
        {
          org_id: org,
          github_review_id: String(base + 4),
          pr_id: pr,
          state: "commented",
          body: "new",
          submitted_at: ago(3),
        },
      ])
      .execute();
    await run(retention, org);
    const comments = await env.owner
      .selectFrom("pr_review_comments")
      .select(["github_comment_id", "body", "path", "line"])
      .where("org_id", "=", org)
      .orderBy("github_comment_id")
      .execute();
    expect(comments).toEqual([
      { github_comment_id: String(base + 1), body: null, path: "a.ts", line: 3 },
      { github_comment_id: String(base + 2), body: "text", path: "a.ts", line: 3 },
    ]);
    const reviews = await env.owner
      .selectFrom("pr_reviews")
      .select("body")
      .where("org_id", "=", org)
      .orderBy("submitted_at")
      .execute();
    expect(reviews.map((r) => r.body)).toEqual([null, "new"]);
    await run(retention, org);
    expect(
      (
        await env.owner.selectFrom("pr_review_comments").select("body").where("org_id", "=", org).execute()
      ).filter((r) => r.body !== null),
    ).toHaveLength(1);
  });

  it("test_T41_raw_uploads deletes the Blob object and row of old, not held, batches (RET-003)", async () => {
    const org = await newOrg("ret-raw");
    const old = await putRaw(org, null, ago(36));
    const fresh = await putRaw(org, null, ago(34));
    const held = await putRaw(org, null, ago(60), newId());
    const blobs = stores.blobContainer("raw");
    await run(retention, org);
    expect(await blobs.exists(old.key)).toBe(false);
    expect(await blobs.exists(fresh.key)).toBe(true);
    expect(await blobs.exists(held.key)).toBe(true);
    const rows = await env.owner.selectFrom("raw_batches").select("id").where("org_id", "=", org).execute();
    expect(rows.map((r) => r.id).sort()).toEqual([fresh.id, held.id].sort());
    await run(retention, org);
    expect(
      await env.owner.selectFrom("raw_batches").select("id").where("org_id", "=", org).execute(),
    ).toHaveLength(2);
  });

  it("test_T41_quarantine deletes old quarantine rows in the default org's run only (RET-003)", async () => {
    const defaultOrg = await newOrg("ret-qd", true);
    const other = await newOrg("ret-qo");
    const service = `t41-${id0().slice(-8)}`;
    const row = (at: Date) => ({ ServiceName: service, MetricName: "m", TimeUnix: chTime(at), Value: 1 });
    await stores.ch.insert({
      table: "otel_quarantine.otel_metrics_sum",
      format: "JSONEachRow",
      values: [row(ago(100)), row(ago(10))],
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
    const left = () =>
      chCount("SELECT count() AS n FROM otel_quarantine.otel_metrics_sum WHERE ServiceName = {s:String}", {
        s: service,
      });
    await run(retention, other);
    // the table's own 90-day TTL may already have merged the old row away: this run (not the default org) must keep the new one
    expect(await left()).toBeGreaterThanOrEqual(1);
    await run(retention, defaultOrg);
    expect(await left()).toBe(1);
    await run(retention, defaultOrg);
    expect(await left()).toBe(1);
    await stores.ch.command({
      query: "DELETE FROM otel_quarantine.otel_metrics_sum WHERE ServiceName = {s:String}",
      query_params: { s: service },
    });
  });

  it("test_T41_webhook_deliveries deletes deliveries older than 14 days (RET-002, GH-030)", async () => {
    const org = await newOrg("ret-wh");
    await env.owner
      .insertInto("webhook_deliveries")
      .values([
        {
          id: newId(),
          org_id: org,
          delivery_id: `d-${id0()}`,
          event: "push",
          payload: "{}",
          received_at: ago(15),
        },
        {
          id: newId(),
          org_id: org,
          delivery_id: `d-${id0()}`,
          event: "push",
          payload: "{}",
          received_at: ago(13),
        },
      ])
      .execute();
    await run(retention, org);
    const left = await env.owner
      .selectFrom("webhook_deliveries")
      .select("received_at")
      .where("org_id", "=", org)
      .execute();
    expect(left.map((r) => r.received_at.toISOString())).toEqual([ago(13).toISOString()]);
  });

  it("test_T41_auto_leaver creates one auto request per due person, once (RET-012)", async () => {
    const org = await newOrg("ret-auto");
    await setSetting(org, "leaver_processing_days", 30);
    const bob = await newPerson(org, "bob", { active: false, deactivated_at: ago(31) });
    const carol = await newPerson(org, "carol", { active: false, deactivated_at: ago(29) });
    // a deactivated person whose memberships the directory sync deleted: the audit row names the home org
    const dave = await newPerson(null, "dave", { active: false, deactivated_at: ago(40) });
    await db.withOrg(stores, org, (tx) => audit.record(tx, org, null, "person.deactivated", dave.id, {}));
    const list = () =>
      env.owner
        .selectFrom("erasure_requests")
        .select(["person_id", "mode", "trigger", "status", "requested_by"])
        .where("org_id", "=", org)
        .orderBy("person_id")
        .execute();
    await run(retention, org);
    await run(retention, org);
    const rows = await list();
    expect(rows.map((r) => r.person_id).sort()).toEqual([bob.id, dave.id].sort());
    expect(
      rows.every(
        (r) =>
          r.mode === "leaver" && r.trigger === "auto" && r.status === "queued" && r.requested_by === null,
      ),
    ).toBe(true);
    expect(rows.some((r) => r.person_id === carol.id)).toBe(false);
    const queued = await env.owner
      .selectFrom("jobs")
      .select("dedupe_key")
      .where("org_id", "=", org)
      .where("kind", "=", "person_erasure")
      .execute();
    expect(queued).toHaveLength(2);
    const audited = await env.owner
      .selectFrom("audit_log")
      .select("action")
      .where("org_id", "=", org)
      .where("action", "=", "erasure.auto_request")
      .execute();
    expect(audited).toHaveLength(2);
  });

  it("test_T41_auto_leaver creates nothing when leaver_processing_days is null (RET-012)", async () => {
    const org = await newOrg("ret-auto-null");
    await setSetting(org, "leaver_processing_days", null);
    await newPerson(org, "bob", { active: false, deactivated_at: ago(400) });
    await run(retention, org);
    expect(
      await env.owner.selectFrom("erasure_requests").select("id").where("org_id", "=", org).execute(),
    ).toHaveLength(0);
  });

  it("fails a payload that is not an object and a job without an org", async () => {
    const org = await newOrg("ret-bad");
    expect(await run(retention, org, 5)).toMatchObject({ kind: "fail" });
    expect(
      await retention.run(
        {
          ...ctxFor(org, "retention_enforce"),
          job: { id: newId(), org_id: null, kind: "retention_enforce" },
        },
        {},
      ),
    ).toMatchObject({ kind: "fail" });
  });
});

// ---- person_erasure -----------------------------------------------------------------------------------

interface Bob {
  casHash: string;
  casKey: string;
  otherCasKey: string;
  bundleKey: string;
  otherBundleKey: string;
  org: Uuid;
  id: Uuid;
  email: string;
  alt: string;
  session: string;
  noteChecksum: string;
  raw: { id: Uuid; key: string };
  held: { id: Uuid; key: string };
  keyId: Uuid;
  repo: Uuid;
  team: Uuid;
}

let githubIds = Math.floor(Math.random() * 1e9);

async function seedBob(org: Uuid, opts: { person?: { id: Uuid; email: string } } = {}): Promise<Bob> {
  const person = opts.person ?? (await newPerson(org, "bob"));
  const alt = `bobby-${person.id.slice(-8)}@home.test`;
  const exists = await env.owner
    .selectFrom("person_emails")
    .select("email")
    .where("email", "=", alt)
    .executeTakeFirst();
  if (exists === undefined) {
    await env.owner
      .insertInto("person_emails")
      .values({ email: alt, person_id: person.id, source: "git" })
      .execute();
  }
  const session = `s-${person.id.slice(-8)}-${org.slice(-4)}`;
  const repo = await newRepo(org);
  const team = newId();
  await env.owner
    .insertInto("teams")
    .values({ id: team, org_id: org, name: `team-${team.slice(-6)}`, source: "manual" })
    .execute();
  await env.owner
    .insertInto("team_members")
    .values({ org_id: org, team_id: team, person_id: person.id })
    .execute();
  await env.owner
    .insertInto("seat_assignments")
    .values({ org_id: org, product: "claude", person_id: person.id, source: "manual" })
    .execute();
  await env.owner
    .insertInto("repo_commits")
    .values([
      {
        org_id: org,
        repo_id: repo,
        commit_sha: sha("a"),
        author_email: person.email.toUpperCase(),
        committer_email: alt,
        tracking: "tracked",
      },
      {
        org_id: org,
        repo_id: repo,
        commit_sha: sha("b"),
        author_email: "other@acme.test",
        committer_email: "other@acme.test",
        tracking: "tracked",
      },
    ])
    .execute();
  const note = `{"note":"${person.email}"}`;
  await env.owner
    .insertInto("notes")
    .values({
      org_id: org,
      commit_sha: sha("a"),
      current_version: 1,
      content: note,
      content_sha256: "x",
      parse_status: "ok",
    })
    .execute();
  await env.owner
    .insertInto("note_versions")
    .values({
      org_id: org,
      commit_sha: sha("a"),
      version: 1,
      content: note,
      content_sha256: "x",
      principal_type: "user",
      source: "client",
    })
    .execute();
  await env.owner
    .insertInto("note_sessions")
    .values({
      org_id: org,
      commit_sha: sha("a"),
      session_key: session,
      human_author: `Bob <${person.email}>`,
    })
    .execute();
  await env.owner
    .insertInto("web_sessions")
    .values({ id_hash: `ws-${id0()}`, person_id: person.id, expires_at: ago(-1) })
    .execute();
  await env.owner
    .insertInto("oauth_tokens")
    .values({
      id: newId(),
      person_id: person.id,
      access_hash: `a-${id0()}`,
      refresh_hash: `r-${id0()}`,
      access_expires_at: ago(-1),
      refresh_expires_at: ago(-1),
    })
    .execute();
  const keyId = newId();
  await env.owner
    .insertInto("api_keys")
    .values({
      id: keyId,
      org_id: org,
      name: "personal",
      key_hash: `k-${id0()}`,
      key_prefix: "abcd1234",
      principal_type: "personal",
      person_id: person.id,
      scopes: ["notes:write"],
    })
    .execute();
  await env.owner
    .insertInto("install_nonces")
    .values({ nonce_hash: `n-${id0()}`, person_id: person.id, expires_at: ago(-1) })
    .execute();
  githubIds += 1;
  await env.owner
    .insertInto("github_accounts")
    .values({
      github_user_id: String(githubIds),
      login: `bob-${String(githubIds)}`,
      person_id: person.id,
      link_source: "saml",
      linked_at: NOW,
    })
    .execute();
  const raw = await putRaw(org, person.id, ago(1));
  const held = await putRaw(org, person.id, ago(1), person.id);
  // CAS objects and bundles of the person and of someone else
  const putCas = async (uploader: Uuid): Promise<{ hash: string; key: string }> => {
    const hash = createHash("sha256").update(`cas-${id0()}`).digest("hex");
    const key = `cas/${org}/${hash.slice(0, 2)}/${hash}`;
    await stores.blob.put(key, new TextEncoder().encode("prompt text"));
    await env.owner
      .insertInto("cas_objects")
      .values({ org_id: org, hash, size_bytes: 11, blob_key: key, uploaded_by: uploader })
      .execute();
    return { hash, key };
  };
  const putBundle = async (creator: Uuid): Promise<string> => {
    const key = `bundles/${org}/${id0()}`;
    await stores.blob.put(key, new TextEncoder().encode(JSON.stringify({ created_by: creator, title: "x" })));
    return key;
  };
  const mine = await putCas(person.id);
  const theirs = await putCas(newId());
  const bundleKey = await putBundle(person.id);
  const otherBundleKey = await putBundle(newId());
  await env.owner
    .insertInto("client_installs")
    .values({ org_id: org, install_id: `i-${id0()}`, person_id: person.id })
    .execute();
  await stores.ch.insert({
    table: "otel_quarantine.otel_metrics_sum",
    format: "JSONEachRow",
    clickhouse_settings: { date_time_input_format: "best_effort" },
    values: [
      {
        ServiceName: "claude-code",
        MetricName: "q",
        TimeUnix: chTime(ago(2)),
        Value: 1,
        ResourceAttributes: { "gitai.org_id": org, "user.email": person.email },
      },
      {
        ServiceName: "claude-code",
        MetricName: "q",
        TimeUnix: chTime(ago(2)),
        Value: 2,
        ResourceAttributes: { "gitai.org_id": org, "user.email": "other@acme.test" },
      },
    ],
  });
  // ClickHouse
  await insertCh("fact_session_events", [
    {
      org_id: org,
      event_ts: chTime(ago(2)),
      received_at: chTime(ago(2)),
      person_id: person.id,
      session_id: session,
      tool: "claude",
      event_key: "e1",
      raw_json: '{"text":"secret"}',
    },
    {
      org_id: org,
      event_ts: chTime(ago(2)),
      received_at: chTime(ago(2)),
      person_id: null,
      session_id: session,
      tool: "claude",
      event_key: "e2",
      raw_json: "{}",
    },
    {
      org_id: org,
      event_ts: chTime(ago(2)),
      received_at: chTime(ago(2)),
      person_id: null,
      session_id: `other-${session}`,
      tool: "claude",
      event_key: "e3",
      raw_json: "{}",
    },
  ]);
  await insertCh("fact_checkpoint", [
    {
      org_id: org,
      event_ts: chTime(ago(2)),
      received_at: chTime(ago(2)),
      checkpoint_ts: chTime(ago(2)),
      person_id: person.id,
      author: `Bob <${person.email}>`,
      session_id: session,
      file_path: "a.ts",
      tool: "claude",
    },
    {
      org_id: org,
      event_ts: chTime(ago(2)),
      received_at: chTime(ago(2)),
      checkpoint_ts: chTime(ago(2)),
      person_id: null,
      author: "Someone <other@acme.test>",
      session_id: "zzz",
      file_path: "a.ts",
      tool: "claude",
    },
  ]);
  await insertCh("fact_cc_cost", [
    {
      org_id: org,
      ts: chTime(ago(2)),
      email: person.email,
      session_id: session,
      tool: "claude",
      cost_usd: 1.5,
    },
  ]);
  await insertCh("gitai_events_raw", [
    {
      org_id: org,
      received_at: chTime(ago(2)),
      event_ts: chTime(ago(2)),
      event_id: 1,
      event_hash: "a".repeat(64),
      install_id: "i",
      attrs: `{"author":"Bob <${person.email}>","repo":"x","pair":"${person.email} ${alt}"}`,
      values: "{}",
    },
  ]);
  await insertCh("otel_metrics_sum", [
    {
      ServiceName: "claude-code",
      MetricName: "m",
      TimeUnix: chTime(ago(2)),
      Value: 1,
      ResourceAttributes: { "gitai.org_id": org, "user.email": person.email },
    },
    {
      ServiceName: "claude-code",
      MetricName: "m",
      TimeUnix: chTime(ago(2)),
      Value: 2,
      ResourceAttributes: { "gitai.org_id": org },
      Attributes: { "gitai.auth.subject": person.id },
    },
    {
      ServiceName: "claude-code",
      MetricName: "m",
      TimeUnix: chTime(ago(2)),
      Value: 3,
      ResourceAttributes: { "gitai.org_id": org, "user.email": "other@acme.test" },
    },
  ]);
  return {
    casHash: mine.hash,
    casKey: mine.key,
    otherCasKey: theirs.key,
    bundleKey,
    otherBundleKey,
    org,
    id: person.id,
    email: person.email,
    alt,
    session,
    noteChecksum: createHash("sha256").update(note).digest("hex"),
    raw,
    held,
    keyId,
    repo,
    team,
  };
}

const sessionEvents = (org: Uuid, session: string): Promise<number> =>
  chCount(
    "SELECT count() AS n FROM gitai.fact_session_events FINAL WHERE org_id = {o:UUID} AND session_id = {s:String}",
    { o: org, s: session },
  );
const otelRows = (org: Uuid): Promise<number> =>
  chCount(
    "SELECT count() AS n FROM gitai.otel_metrics_sum FINAL WHERE ResourceAttributes['gitai.org_id'] = {o:String}",
    { o: org },
  );
const noteVersions = (org: Uuid) =>
  env.owner
    .selectFrom("note_versions")
    .select(["content", "content_sha256"])
    .where("org_id", "=", org)
    .execute();

async function credentialsRevoked(person: Uuid): Promise<{ sessions: number; tokens: number; keys: number }> {
  const count = async (table: "web_sessions" | "oauth_tokens" | "api_keys"): Promise<number> =>
    (await env.owner.selectFrom(table).select("revoked_at").where("person_id", "=", person).execute()).filter(
      (r) => r.revoked_at !== null,
    ).length;
  return {
    sessions: await count("web_sessions"),
    tokens: await count("oauth_tokens"),
    keys: await count("api_keys"),
  };
}

describe("person_erasure", () => {
  it("pseudonym is the v5 uuid of erased:<person_id> in the fixed namespace", () => {
    // RFC 4122 appendix B vector, to prove uuidV5 against the standard
    expect(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
    const id = "01920000-0000-7000-8000-0000000000aa";
    const a = pseudonym(id);
    expect(a).toEqual(pseudonym(id));
    expect(a.email).toBe(`erased-${a.pseudo_id.slice(0, 8)}@invalid`);
  });

  it("test_T41_leaver revokes credentials only and changes nothing else (RET-005, RET-006, RET-007)", async () => {
    const org = await newOrg("er-leaver");
    const bob = await seedBob(org);
    const before = await noteVersions(org);
    const id = await request(org, bob.id, "leaver", { scope: "all" });
    expect(await run(personErasure, org, { erasure_request_id: id })).toEqual({ kind: "done" });
    const row = await reqRow(id);
    expect(row.status).toBe("done");
    expect(row.completed_at).not.toBeNull();
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 1, tokens: 1, keys: 1 });
    const r = await report(id);
    expect(r.postgres).toMatchObject({
      web_sessions_revoked: 1,
      oauth_tokens_revoked: 1,
      api_keys_revoked: 1,
      install_nonces_deleted: 1,
      people_row: "unchanged",
      person_emails_deleted: 0,
      github_accounts_unlinked: 0,
      repo_commits_emails_pseudonymised: 0,
      team_members_deleted: 0,
    });
    expect(r.blob).toEqual({
      raw_uploads: "not_touched",
      raw_batches_deleted: 0,
      cas_objects_deleted: 0,
      bundles_deleted: 0,
    });
    expect(r.clickhouse).toEqual({
      fact_session_events_deleted: 0,
      otel_raw_rows_deleted: 0,
      quarantine_rows_deleted: 0,
      emails_pseudonymised: {},
    });
    expect(r.notes_untouched.note_sessions_referencing_person).toBe(1);
    expect(await sessionEvents(org, bob.session)).toBe(2);
    expect(await otelRows(org)).toBe(3);
    const person = await env.owner
      .selectFrom("people")
      .select(["display_name", "primary_email", "active"])
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(person).toEqual({ display_name: "bob", primary_email: bob.email, active: true });
    expect(
      await env.owner.selectFrom("person_emails").select("email").where("person_id", "=", bob.id).execute(),
    ).toHaveLength(1);
    const gh = await env.owner
      .selectFrom("github_accounts")
      .select("person_id")
      .where("person_id", "=", bob.id)
      .execute();
    expect(gh).toHaveLength(1);
    expect(
      await env.owner.selectFrom("team_members").select("team_id").where("person_id", "=", bob.id).execute(),
    ).toHaveLength(1);
    expect(await noteVersions(org)).toEqual(before);
    expect(await stores.blobContainer("raw").exists(bob.raw.key)).toBe(true);
  });

  it("test_T41_auto_leaver: an auto request for a person who is active again is skipped (RET-012)", async () => {
    const org = await newOrg("er-auto-skip");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "leaver", { trigger: "auto" });
    expect(await run(personErasure, org, { erasure_request_id: id })).toEqual({ kind: "done" });
    expect((await report(id)).skipped).toBe("person active");
    expect((await reqRow(id)).status).toBe("done");
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 0, tokens: 0, keys: 0 });
  });

  it("test_T41_auto_leaver: an auto request for an inactive person revokes credentials (RET-012, G31)", async () => {
    const org = await newOrg("er-auto-run");
    const bob = await seedBob(org);
    await env.owner
      .updateTable("people")
      .set({ active: false, deactivated_at: ago(31) })
      .where("id", "=", bob.id)
      .execute();
    const id = await request(org, bob.id, "leaver", { trigger: "auto" });
    await run(personErasure, org, { erasure_request_id: id });
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 1, tokens: 1, keys: 1 });
    expect(
      await env.owner
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toHaveLength(1);
  });

  it("test_T41_erasure_full removes or pseudonymises the person everywhere except notes (RET-005, RET-006, RET-007, RET-008)", async () => {
    const org = await newOrg("er-full");
    const bob = await seedBob(org);
    const before = await noteVersions(org);
    const { email: pseudo } = pseudonym(bob.id);
    const id = await request(org, bob.id, "erasure", { scope: "all" });
    expect(await run(personErasure, org, { erasure_request_id: id })).toEqual({ kind: "done" });
    expect((await reqRow(id)).status).toBe("done");
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 1, tokens: 1, keys: 1 });
    expect(await sessionEvents(org, bob.session)).toBe(0);
    expect(await sessionEvents(org, `other-${bob.session}`)).toBe(1);
    expect(await otelRows(org)).toBe(1);
    // no table of the database except the note copies still holds bob's emails
    for (const email of [bob.email, bob.alt]) {
      const tables = await chRows<{ table: string; name: string }>(
        `SELECT c.table AS table, c.name AS name FROM system.columns c JOIN system.tables t ON t.database = c.database AND t.name = c.table
         WHERE c.database = 'gitai' AND c.name IN ('email','author_email','committer_email','author') AND t.engine NOT IN ('View','MaterializedView','Dictionary')
           AND c.table NOT IN ('note_sessions','note_ranges')`,
        {},
      );
      for (const t of tables) {
        const n = await chCount(
          `SELECT count() AS n FROM gitai.\`${t.table}\` WHERE org_id = {o:UUID} AND positionCaseInsensitive(\`${t.name}\`, {e:String}) > 0`,
          { o: org, e: email },
        );
        expect({ table: t.table, column: t.name, n }).toMatchObject({ n: 0 });
      }
    }
    expect(
      await chCount(
        "SELECT count() AS n FROM gitai.gitai_events_raw WHERE org_id = {o:UUID} AND positionCaseInsensitive(attrs, {e:String}) > 0",
        { o: org, e: bob.email },
      ),
    ).toBe(0);
    expect(
      await chCount(
        "SELECT count() AS n FROM gitai.fact_cc_cost WHERE org_id = {o:UUID} AND email = {p:String}",
        { o: org, p: pseudo },
      ),
    ).toBe(1);
    expect(
      await chCount(
        "SELECT count() AS n FROM gitai.fact_checkpoint WHERE org_id = {o:UUID} AND author = 'Someone <other@acme.test>'",
        { o: org },
      ),
    ).toBe(1);
    const person = await env.owner
      .selectFrom("people")
      .select(["display_name", "primary_email", "active"])
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(person).toEqual({ display_name: "Former member", primary_email: pseudo, active: false });
    expect(
      await env.owner.selectFrom("person_emails").select("email").where("person_id", "=", bob.id).execute(),
    ).toHaveLength(0);
    expect(
      (
        await env.owner
          .selectFrom("github_accounts")
          .select(["person_id", "link_source"])
          .where("login", "=", pseudo.replace("@invalid", ""))
          .where("person_id", "is", null)
          .execute()
      ).length,
    ).toBeGreaterThanOrEqual(1);
    const commits = await env.owner
      .selectFrom("repo_commits")
      .select(["commit_sha", "author_email", "committer_email"])
      .where("org_id", "=", org)
      .orderBy("commit_sha")
      .execute();
    expect(commits).toEqual([
      { commit_sha: sha("a"), author_email: pseudo, committer_email: pseudo },
      { commit_sha: sha("b"), author_email: "other@acme.test", committer_email: "other@acme.test" },
    ]);
    for (const table of ["team_members", "seat_assignments", "org_memberships"] as const) {
      expect(
        await env.owner.selectFrom(table).select("person_id").where("person_id", "=", bob.id).execute(),
      ).toHaveLength(0);
    }
    expect(await noteVersions(org)).toEqual(before);
    // CAS objects and bundles of the person are gone with their blobs, someone else's stay
    expect(await stores.blob.exists(bob.casKey)).toBe(false);
    expect(await stores.blob.exists(bob.otherCasKey)).toBe(true);
    expect(await stores.blob.exists(bob.bundleKey)).toBe(false);
    expect(await stores.blob.exists(bob.otherBundleKey)).toBe(true);
    expect(
      await env.owner.selectFrom("cas_objects").select("hash").where("org_id", "=", org).execute(),
    ).toHaveLength(1);
    expect(
      await env.owner
        .selectFrom("client_installs")
        .select("install_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toHaveLength(0);
    expect(
      await chCount(
        "SELECT count() AS n FROM otel_quarantine.otel_metrics_sum WHERE ResourceAttributes['gitai.org_id'] = {o:String}",
        { o: org },
      ),
    ).toBe(1);
    expect(
      await chCount(
        "SELECT count() AS n FROM gitai.gitai_events_raw WHERE org_id = {o:UUID} AND positionCaseInsensitive(attrs, 'bobby-') > 0",
        { o: org },
      ),
    ).toBe(0);
    const notes = await env.owner
      .selectFrom("note_sessions")
      .select("human_author")
      .where("org_id", "=", org)
      .execute();
    expect(notes[0]?.human_author).toBe(`Bob <${bob.email}>`);
    const r = await report(id);
    expect(r.postgres).toMatchObject({
      web_sessions_revoked: 1,
      person_emails_deleted: 1,
      github_accounts_unlinked: 1,
      repo_commits_emails_pseudonymised: 1,
      seat_assignments_deleted: 1,
      team_members_deleted: 1,
      people_row: "pseudonymised",
    });
    expect(r.clickhouse.fact_session_events_deleted).toBe(2);
    expect(r.clickhouse.otel_raw_rows_deleted).toBe(2);
    expect(r.clickhouse.emails_pseudonymised["fact_cc_cost.email"]).toBe(1);
    expect(r.clickhouse.emails_pseudonymised["fact_checkpoint.author"]).toBe(1);
    expect(r.notes_untouched.note_sessions_referencing_person).toBe(1);
    expect(r.blob).toMatchObject({ raw_uploads: "deleted", raw_batches_deleted: 2 });
    expect(r.error).toBeNull();
  });

  it("test_T41_erasure_removes_raw deletes the person's raw batches and held uploads (RET-007)", async () => {
    const org = await newOrg("er-raw");
    const bob = await seedBob(org);
    const other = await putRaw(org, newId(), ago(1));
    const id = await request(org, bob.id, "erasure", { scope: "org" });
    await run(personErasure, org, { erasure_request_id: id });
    const blobs = stores.blobContainer("raw");
    expect(await blobs.exists(bob.raw.key)).toBe(false);
    expect(await blobs.exists(bob.held.key)).toBe(false);
    expect(await blobs.exists(other.key)).toBe(true);
    expect(
      await env.owner
        .selectFrom("raw_batches")
        .select("id")
        .where("id", "in", [bob.raw.id, bob.held.id])
        .execute(),
    ).toHaveLength(0);
    expect((await report(id)).blob).toMatchObject({ raw_uploads: "deleted", raw_batches_deleted: 2 });
  });

  it("test_T41_idempotent_and_audited: the second run changes nothing (RET-009, PRV-018)", async () => {
    const org = await newOrg("er-idem");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "erasure", { scope: "all" });
    await run(personErasure, org, { erasure_request_id: id });
    const personAfterFirst = await env.owner
      .selectFrom("people")
      .selectAll()
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    await run(personErasure, org, { erasure_request_id: id });
    const r = await report(id);
    expect((await reqRow(id)).status).toBe("done");
    for (const [k, v] of Object.entries(r.postgres)) {
      if (k !== "people_row") {
        expect({ k, v }).toEqual({ k, v: 0 });
      }
    }
    expect(r.postgres.people_row).toBe("unchanged");
    expect(r.clickhouse).toEqual({
      fact_session_events_deleted: 0,
      otel_raw_rows_deleted: 0,
      quarantine_rows_deleted: 0,
      emails_pseudonymised: {},
    });
    expect(r.blob.raw_batches_deleted).toBe(0);
    expect(r.blob.cas_objects_deleted).toBe(0);
    const personAfterSecond = await env.owner
      .selectFrom("people")
      .selectAll()
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(personAfterSecond.primary_email).toBe(personAfterFirst.primary_email);
    const actions = await env.owner
      .selectFrom("audit_log")
      .select("action")
      .where("target", "=", id)
      .execute();
    expect(actions.filter((a) => a.action === "erasure.done")).toHaveLength(2);
  });

  // PRV2: access windows are access-control state that can name the erased person
  it("erasure_scrubs_access_windows: the person's own windows go, their id leaves named-people windows, a leaver changes nothing", async () => {
    const acme = await newOrg("er-win");
    const bob = await seedBob(acme);
    const admin = await newPerson(acme, "admin", { role: "admin", home: false });
    const other = await newPerson(acme, "other", { home: false });
    const window = async (actor: Uuid, ids: Uuid[] | null): Promise<Uuid> => {
      const id = newId();
      await env.owner
        .insertInto("person_access_windows")
        .values({
          id,
          org_id: acme,
          actor_person_id: actor,
          reason: "erasure test window",
          person_ids: ids,
          starts_at: new Date("2026-01-01T00:00:00Z"),
          ends_at: new Date("2099-01-01T00:00:00Z"),
        })
        .execute();
      return id;
    };
    const own = await window(bob.id, null);
    const named = await window(admin.id, [bob.id, other.id]);
    const everyone = await window(admin.id, null);
    const rows = () =>
      env.owner
        .selectFrom("person_access_windows")
        .select(["id", "person_ids"])
        .where("org_id", "=", acme)
        .orderBy("id")
        .execute();
    const leaver = await request(acme, bob.id, "leaver", { scope: "all" });
    expect(await run(personErasure, acme, { erasure_request_id: leaver })).toEqual({ kind: "done" });
    expect(await rows()).toHaveLength(3);
    for (let i = 0; i < 2; i += 1) {
      // twice: the second run changes nothing
      const id = await request(acme, bob.id, "erasure", { scope: "org" });
      expect(await run(personErasure, acme, { erasure_request_id: id })).toEqual({ kind: "done" });
      const left = await rows();
      expect(left.map((r) => r.id).sort()).toEqual([named, everyone].sort());
      expect(left.find((r) => r.id === named)?.person_ids).toEqual([other.id]);
      expect(left.find((r) => r.id === everyone)?.person_ids).toBeNull();
      expect(left.map((r) => r.id)).not.toContain(own);
    }
  });

  it("erasure_org_scope_leaves_other_orgs touches only the request org (RET-007)", async () => {
    const acme = await newOrg("er-acme");
    const globex = await newOrg("er-globex");
    const bob = await seedBob(acme);
    await env.owner
      .insertInto("org_memberships")
      .values({ org_id: globex, person_id: bob.id, role: "member", role_source: "manual", is_home: false })
      .execute();
    const g = await seedBob(globex, { person: { id: bob.id, email: bob.email } });
    const emailsBefore = await env.owner
      .selectFrom("person_emails")
      .select("email")
      .where("person_id", "=", bob.id)
      .execute();
    const id = await request(acme, bob.id, "erasure", { scope: "org" });
    expect(await run(personErasure, acme, { erasure_request_id: id })).toEqual({ kind: "done" });
    const { email: pseudo } = pseudonym(bob.id);
    // Acme: gone or pseudonymised
    expect(await sessionEvents(acme, bob.session)).toBe(0);
    expect(
      await env.owner
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toEqual([{ org_id: globex }]);
    const acmeCommit = await env.owner
      .selectFrom("repo_commits")
      .select("author_email")
      .where("org_id", "=", acme)
      .where("commit_sha", "=", sha("a"))
      .executeTakeFirstOrThrow();
    expect(acmeCommit.author_email).toBe(pseudo);
    // Globex and the deployment-level rows are unchanged
    expect(await sessionEvents(globex, g.session)).toBe(2);
    const globexCommit = await env.owner
      .selectFrom("repo_commits")
      .select("author_email")
      .where("org_id", "=", globex)
      .where("commit_sha", "=", sha("a"))
      .executeTakeFirstOrThrow();
    expect(globexCommit.author_email).toBe(bob.email.toUpperCase());
    expect(await stores.blobContainer("raw").exists(g.raw.key)).toBe(true);
    expect(await stores.blobContainer("raw").exists(bob.raw.key)).toBe(false);
    const person = await env.owner
      .selectFrom("people")
      .select(["display_name", "primary_email", "active"])
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(person).toEqual({ display_name: "bob", primary_email: bob.email, active: true });
    expect(
      await env.owner.selectFrom("person_emails").select("email").where("person_id", "=", bob.id).execute(),
    ).toEqual(emailsBefore);
    expect(
      await env.owner
        .selectFrom("github_accounts")
        .select("person_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toHaveLength(2);
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 0, tokens: 0, keys: 0 });
  });

  it("erasure_all_requires_platform_approval: a request awaiting the platform is not run (RET-007)", async () => {
    const org = await newOrg("er-await");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "erasure", { scope: "all", status: "awaiting_platform" });
    expect(await run(personErasure, org, { erasure_request_id: id })).toMatchObject({ kind: "fail" });
    expect((await reqRow(id)).status).toBe("awaiting_platform");
    expect(await sessionEvents(org, bob.session)).toBe(2);
    // once a platform superuser has approved it (T47 sets it to queued), the deployment-wide erasure runs
    await env.owner.updateTable("erasure_requests").set({ status: "queued" }).where("id", "=", id).execute();
    expect(await run(personErasure, org, { erasure_request_id: id })).toEqual({ kind: "done" });
    const person = await env.owner
      .selectFrom("people")
      .select("display_name")
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(person.display_name).toBe("Former member");
  });

  it("test_T41_membership_leaver removes the org's rows and revokes only when no membership is left (RET-012)", async () => {
    const acme = await newOrg("er-ml-acme");
    const globex = await newOrg("er-ml-globex");
    const bob = await seedBob(acme);
    await env.owner
      .insertInto("org_memberships")
      .values({ org_id: globex, person_id: bob.id, role: "member", role_source: "manual", is_home: false })
      .execute();
    const g = await seedBob(globex, { person: { id: bob.id, email: bob.email } });
    const first = await request(globex, bob.id, "leaver", { variant: "membership_removal" });
    await run(personErasure, globex, { erasure_request_id: first });
    expect(
      await env.owner
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toEqual([{ org_id: acme }]);
    expect(
      await env.owner
        .selectFrom("team_members")
        .select("team_id")
        .where("person_id", "=", bob.id)
        .where("team_id", "=", g.team)
        .execute(),
    ).toHaveLength(0);
    expect(
      await env.owner
        .selectFrom("team_members")
        .select("team_id")
        .where("person_id", "=", bob.id)
        .where("team_id", "=", bob.team)
        .execute(),
    ).toHaveLength(1);
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 0, tokens: 0, keys: 0 });
    const second = await request(acme, bob.id, "leaver", { variant: "membership_removal" });
    await run(personErasure, acme, { erasure_request_id: second });
    expect(
      await env.owner
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toHaveLength(0);
    expect((await credentialsRevoked(bob.id)).sessions).toBe(2);
  });

  it("erasure_failure_sets_failed: a ClickHouse outage fails the request and retries (RET-010)", async () => {
    const org = await newOrg("er-fail");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "erasure", { scope: "org" });
    // ClickHouse at a closed port: every call of the client fails the way a refused connection does
    const refused = (): Promise<never> => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:1"));
    const ch = new Proxy(stores.ch, { get: () => refused });
    const closed: Stores = { ...stores, ch };
    const outcome = await run(personErasure, org, { erasure_request_id: id }, closed);
    expect(outcome).toMatchObject({ kind: "retry" });
    const row = await reqRow(id);
    expect(row.status).toBe("failed");
    const r = await report(id);
    expect(r.error?.step).toBe("clickhouse");
    expect(JSON.stringify(r)).not.toContain(bob.email);
    // the retry with a working ClickHouse resumes and finishes
    expect(await run(personErasure, org, { erasure_request_id: id })).toEqual({ kind: "done" });
    expect((await reqRow(id)).status).toBe("done");
    expect(await sessionEvents(org, bob.session)).toBe(0);
  });

  it("fails an unknown request and an invalid payload", async () => {
    const org = await newOrg("er-unknown");
    expect(await run(personErasure, org, { erasure_request_id: newId() })).toMatchObject({ kind: "fail" });
    expect(await run(personErasure, org, { nope: true })).toMatchObject({ kind: "fail" });
  });
});

// ---- review round: CAS and bundles, token matching, leaver variants, quarantine, pseudonym guard ----------

describe("person_erasure review round", () => {
  it("erasure_cas_and_bundles: scope org removes the org's objects, scope all every org's; counts in the report (RET-007)", async () => {
    const acme = await newOrg("er-cas-acme");
    const globex = await newOrg("er-cas-globex");
    const bob = await seedBob(acme);
    await env.owner
      .insertInto("org_memberships")
      .values({ org_id: globex, person_id: bob.id, role: "member", role_source: "manual", is_home: false })
      .execute();
    const g = await seedBob(globex, { person: { id: bob.id, email: bob.email } });
    // a second person who uploaded the same content has no row (T21 keeps one uploaded_by), so the object goes with the first uploader's row
    const org1 = await request(acme, bob.id, "erasure", { scope: "org" });
    await run(personErasure, acme, { erasure_request_id: org1 });
    const r1 = await report(org1);
    expect(r1.blob).toMatchObject({ cas_objects_deleted: 1, bundles_deleted: 1 });
    expect(r1.clickhouse.quarantine_rows_deleted).toBe(1);
    expect(await stores.blob.exists(bob.casKey)).toBe(false);
    expect(await stores.blob.exists(bob.bundleKey)).toBe(false);
    expect(await stores.blob.exists(g.casKey)).toBe(true);
    expect(await stores.blob.exists(g.bundleKey)).toBe(true);
    expect(await stores.blob.exists(bob.otherCasKey)).toBe(true);

    const all = await request(acme, bob.id, "erasure", { scope: "all" });
    await run(personErasure, acme, { erasure_request_id: all });
    expect((await report(all)).blob).toMatchObject({ cas_objects_deleted: 1, bundles_deleted: 1 });
    expect(await stores.blob.exists(g.casKey)).toBe(false);
    expect(await stores.blob.exists(g.bundleKey)).toBe(false);
    expect(await stores.blob.exists(g.otherCasKey)).toBe(true);
    expect(await stores.blob.exists(g.otherBundleKey)).toBe(true);
    expect(
      await env.owner.selectFrom("cas_objects").select("hash").where("uploaded_by", "=", bob.id).execute(),
    ).toHaveLength(0);
    await run(personErasure, acme, { erasure_request_id: all });
    expect((await report(all)).blob).toMatchObject({ cas_objects_deleted: 0, bundles_deleted: 0 });
  });

  it("note matching is token based: bo@x.com is not rebo@x.com or bo@x.com.au (RET-008)", async () => {
    const org = await newOrg("er-token");
    const person = await newPerson(org, "bo");
    await env.owner
      .updateTable("people")
      .set({ primary_email: "bo@x.com" })
      .where("id", "=", person.id)
      .execute();
    const authors = ["Bo <bo@x.com>", "rebo@x.com", "bo@x.com.au", "BO@X.COM"];
    for (const [i, human_author] of authors.entries()) {
      const commit_sha = sha(String(i + 1));
      await env.owner
        .insertInto("notes")
        .values({
          org_id: org,
          commit_sha,
          current_version: 1,
          content: "c",
          content_sha256: "x",
          parse_status: "ok",
        })
        .execute();
      await env.owner
        .insertInto("note_sessions")
        .values({ org_id: org, commit_sha, session_key: `k${String(i)}`, human_author })
        .execute();
      await insertCh("fact_session_events", [
        {
          org_id: org,
          event_ts: chTime(ago(2)),
          received_at: chTime(ago(2)),
          person_id: null,
          session_id: `k${String(i)}`,
          tool: "claude",
          event_key: "e",
          raw_json: "{}",
        },
      ]);
    }
    const id = await request(org, person.id, "erasure", { scope: "org" });
    await run(personErasure, org, { erasure_request_id: id });
    expect((await report(id)).notes_untouched.note_sessions_referencing_person).toBe(2);
    expect(await sessionEvents(org, "k0")).toBe(0);
    expect(await sessionEvents(org, "k3")).toBe(0);
    expect(await sessionEvents(org, "k1")).toBe(1);
    expect(await sessionEvents(org, "k2")).toBe(1);
  });

  it("a route-style leaver (no variant) revokes credentials and keeps the memberships (UI promise)", async () => {
    const org = await newOrg("er-lv-route");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "leaver", { scope: "org" });
    await run(personErasure, org, { erasure_request_id: id });
    expect(await credentialsRevoked(bob.id)).toEqual({ sessions: 1, tokens: 1, keys: 1 });
    expect(
      await env.owner
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", bob.id)
        .execute(),
    ).toHaveLength(1);
    expect(
      await env.owner.selectFrom("team_members").select("team_id").where("person_id", "=", bob.id).execute(),
    ).toHaveLength(1);
    const r = await report(id);
    expect(r.variant).toBeUndefined();
    expect(r.postgres.org_memberships_deleted).toBe(0);
  });

  it("the membership-removal variant stays in the report and writes the home-org audit row", async () => {
    const org = await newOrg("er-lv-var");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "leaver", { variant: "membership_removal" });
    await run(personErasure, org, { erasure_request_id: id });
    expect((await report(id)).variant).toBe("membership_removal");
    const rows = await env.owner
      .selectFrom("audit_log")
      .select("org_id")
      .where("action", "=", "erasure.org_done")
      .where("target", "=", bob.id)
      .execute();
    expect(rows).toEqual([{ org_id: org }]);
  });

  it("an org-scope erasure leaves an audit row that names the home org", async () => {
    const org = await newOrg("er-home");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "erasure", { scope: "org" });
    await run(personErasure, org, { erasure_request_id: id });
    const rows = await env.owner
      .selectFrom("audit_log")
      .select("org_id")
      .where("action", "=", "erasure.org_done")
      .where("target", "=", bob.id)
      .execute();
    expect(rows).toEqual([{ org_id: org }]);
  });

  it("erasure_github_login: the unlinked account gets an erased-<hex> login", async () => {
    const org = await newOrg("er-login");
    const bob = await seedBob(org);
    const id = await request(org, bob.id, "erasure", { scope: "all" });
    await run(personErasure, org, { erasure_request_id: id });
    const login = pseudonym(bob.id).email.replace("@invalid", "");
    const accounts = await env.owner
      .selectFrom("github_accounts")
      .select(["login", "person_id", "link_source"])
      .where("login", "=", login)
      .execute();
    expect(accounts).toEqual([{ login, person_id: null, link_source: "manual" }]);
  });

  it("pseudonym_collision_uses_a_longer_suffix when another person holds the 8-hex address", async () => {
    const org = await newOrg("er-collide");
    const bob = await seedBob(org);
    const squatter = await newPerson(org, "squatter");
    await env.owner
      .updateTable("people")
      .set({ primary_email: pseudonym(bob.id).email })
      .where("id", "=", squatter.id)
      .execute();
    const id = await request(org, bob.id, "erasure", { scope: "all" });
    expect(await run(personErasure, org, { erasure_request_id: id })).toEqual({ kind: "done" });
    const person = await env.owner
      .selectFrom("people")
      .select("primary_email")
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(person.primary_email).toBe(pseudonym(bob.id, 12).email);
    const commit = await env.owner
      .selectFrom("repo_commits")
      .select("author_email")
      .where("org_id", "=", org)
      .where("commit_sha", "=", sha("a"))
      .executeTakeFirstOrThrow();
    expect(commit.author_email).toBe(person.primary_email);
    await run(personErasure, org, { erasure_request_id: id });
    const again = await env.owner
      .selectFrom("people")
      .select("primary_email")
      .where("id", "=", bob.id)
      .executeTakeFirstOrThrow();
    expect(again.primary_email).toBe(person.primary_email);
  });

  it("retention steps are isolated: a failing transcripts step still deletes deliveries, starts leavers and retries", async () => {
    const org = await newOrg("ret-iso");
    await setSetting(org, "retention_days.transcripts", 1);
    await env.owner
      .insertInto("webhook_deliveries")
      .values({
        id: newId(),
        org_id: org,
        delivery_id: `d-${id0()}`,
        event: "push",
        payload: "{}",
        received_at: ago(20),
      })
      .execute();
    const bob = await newPerson(org, "bob", { active: false, deactivated_at: ago(40) });
    const ch = new Proxy(stores.ch, {
      get: (target, prop, receiver) => {
        const value: unknown = Reflect.get(target, prop, receiver);
        if ((prop !== "query" && prop !== "command") || typeof value !== "function") {
          return value;
        }
        return (args: { query?: string }): unknown =>
          args.query?.includes("fact_session_events") === true
            ? Promise.reject(new Error("transcripts unreachable"))
            : Reflect.apply(value, target, [args]);
      },
    });
    await expect(run(retention, org, {}, { ...stores, ch })).rejects.toBeInstanceOf(AppError);
    expect(
      await env.owner.selectFrom("webhook_deliveries").select("id").where("org_id", "=", org).execute(),
    ).toHaveLength(0);
    expect(
      await env.owner.selectFrom("erasure_requests").select("person_id").where("org_id", "=", org).execute(),
    ).toEqual([{ person_id: bob.id }]);
  });
});
