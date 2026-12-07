// ADM1 item 1: the transcript retention is per org, audit-logged and idempotent (RET-003, RET-012). The default (null)
// keeps everything. Needs the stores (Postgres, ClickHouse, Azurite).
import { newId, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGithubClient } from "../src/github/index.js";
import { handler } from "../src/jobs/retention_enforce.js";
import type { JobCtx } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const DAY_MS = 86_400_000;
let t: TestEnv;
const A: Uuid = newId();
const B: Uuid = newId();

const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

function ctxFor(org: Uuid): JobCtx {
  return {
    stores: t.stores,
    job: { id: newId(), org_id: org, kind: "retention_enforce" },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(t.stores.config, t.stores.clock),
    mirrors_root: "/tmp",
    log: t.stores.log,
    signal: new AbortController().signal,
  };
}

async function seedEvents(org: Uuid): Promise<void> {
  const now = t.stores.clock.now();
  const row = (age_days: number, key: string) => ({
    org_id: org,
    event_ts: chTime(new Date(now.getTime() - age_days * DAY_MS)),
    received_at: chTime(now),
    person_id: null,
    session_id: `s-${key}`,
    external_session_id: "",
    parent_session_id: "",
    external_parent_session_id: "",
    tool: "claude_code",
    repo_url: "",
    event_key: key,
    external_event_id: "",
    external_parent_event_id: "",
    external_tool_use_id: "",
    trace_id: "",
    excluded: 0,
    raw_json: "{}",
  });
  await t.stores.ch.insert({
    table: "fact_session_events",
    values: [row(400, `${org}-old1`), row(300, `${org}-old2`), row(2, `${org}-new`)],
    format: "JSONEachRow",
  });
}

async function eventCount(org: Uuid): Promise<number> {
  const rs = await t.stores.ch.query({
    query: "SELECT count() AS n FROM fact_session_events FINAL WHERE org_id = {org:UUID}",
    query_params: { org },
    format: "JSONEachRow",
  });
  const rows = await rs.json<{ n: string | number }>();
  return Number(rows[0]?.n ?? 0);
}

async function purgeAudits(org: Uuid): Promise<number> {
  const r = await sql<{ n: string }>`SELECT count(*) AS n FROM audit_log
    WHERE org_id = ${org} AND action = 'retention.transcripts_purged'`.execute(t.owner);
  return Number(r.rows[0]?.n ?? 0);
}

beforeAll(async () => {
  t = await createTestEnv();
  await t.owner
    .insertInto("orgs")
    .values([
      { id: A, name: "A", slug: `a-${A.slice(-8)}`, is_default: false, directory_source: "manual" },
      { id: B, name: "B", slug: `b-${B.slice(-8)}`, is_default: false, directory_source: "manual" },
    ])
    .execute();
  await seedEvents(A);
  await seedEvents(B);
});
afterAll(async () => {
  for (const org of [A, B]) {
    await t.stores.ch.command({
      query: "DELETE FROM fact_session_events WHERE org_id = {org:UUID}",
      query_params: { org },
      clickhouse_settings: { mutations_sync: "2" },
    });
  }
  await t.drop();
});

describe("transcript retention (ADM1, RET-012)", () => {
  it("the default keeps every transcript and writes no audit row", async () => {
    expect(await handler.run(ctxFor(A), {})).toEqual({ kind: "done" });
    expect(await eventCount(A)).toBe(3);
    expect(await purgeAudits(A)).toBe(0);
  });

  it("a finite value of one org purges only that org, audit-logged once, and a second run changes nothing", async () => {
    await t.owner
      .insertInto("settings")
      .values({ org_id: A, key: "retention_days.transcripts", value: sql`'180'::jsonb` })
      .execute();
    expect(await handler.run(ctxFor(A), {})).toEqual({ kind: "done" });
    expect(await eventCount(A)).toBe(1);
    expect(await eventCount(B)).toBe(3);
    expect(await purgeAudits(A)).toBe(1);
    expect(await purgeAudits(B)).toBe(0);
    const details = await sql<{
      details: { retention_days: number; events_found: number };
    }>`SELECT details FROM audit_log
      WHERE org_id = ${A} AND action = 'retention.transcripts_purged'`.execute(t.owner);
    expect(details.rows[0]?.details).toMatchObject({ retention_days: 180, events_found: 2 });
    expect(await handler.run(ctxFor(A), {})).toEqual({ kind: "done" });
    expect(await eventCount(A)).toBe(1);
    expect(await purgeAudits(A)).toBe(1);
  });

  it("the preview count is the count of the next purge", async () => {
    const { retention } = await import("@gitai/core");
    const now = t.stores.clock.now();
    expect(await retention.countTranscriptsOlderThan(t.stores, B, retention.cutoffFor(now, 180))).toBe(2);
    expect(await retention.countTranscriptsOlderThan(t.stores, B, retention.cutoffFor(now, 350))).toBe(1);
    expect(await retention.countTranscriptsOlderThan(t.stores, B, retention.cutoffFor(now, 1000))).toBe(0);
  });
});
