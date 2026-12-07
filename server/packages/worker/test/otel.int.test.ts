// T18 integration: otel_source_discovery and otel_quarantine_replay against real Postgres and ClickHouse (needs `task stack:stores`
// and a migrated ClickHouse, `task migrate`). Each test uses its own service name and removes its rows afterwards.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, newId, type Uuid } from "@gitai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGithubClient } from "../src/github/index.js";
import { handler as discovery, MAX_NEW_PER_RUN, PAGE_SIZE } from "../src/jobs/otel_source_discovery.js";
import { handler as replay } from "../src/jobs/otel_quarantine_replay.js";
import type { JobCtx, JobHandler } from "../src/jobs/types.js";
import { createTestEnv, realNow, type TestEnv } from "./support.js";

const ALLOWLIST = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "deploy",
  "otel-collector",
  "allowlist.json",
);
const ORG = "01920000-0000-7000-8000-000000000001";

let t: TestEnv;
const services: string[] = [];

beforeAll(async () => {
  t = await createTestEnv();
});
afterAll(async () => {
  // in chunks: one lightweight delete per name would take minutes for the paging test's thousand names
  for (let i = 0; i < services.length; i += 200) {
    const names = services.slice(i, i + 200);
    for (const db of ["gitai", "otel_quarantine"]) {
      await t.stores.ch.command({
        query: `DELETE FROM ${db}.otel_logs WHERE ServiceName IN {names:Array(String)}`,
        query_params: { names },
      });
    }
  }
  await t.drop();
}, 120_000);

function ctx(kind: JobHandler["kind"], id: Uuid = newId()): JobCtx {
  const stores = { ...t.stores, config: { ...t.stores.config, otel_allowlist_path: ALLOWLIST } };
  return {
    stores,
    job: { id, org_id: null, kind },
    attempt: 0,
    deadline_passed: false,
    github: createGithubClient(stores.config, stores.clock),
    mirrors_root: "",
    log: stores.log,
    signal: new AbortController().signal,
  };
}

function newService(): string {
  const s = `svc-${randomBytes(4).toString("hex")}`;
  services.push(s);
  return s;
}

const HOUR_AGO = "2026-12-01 09:00:00.000";

async function seedQuarantine(
  service: string,
  ingestedAt = HOUR_AGO,
  rows = 2,
  stamped = true,
): Promise<void> {
  await t.stores.ch.insert({
    table: "otel_quarantine.otel_logs",
    format: "JSONEachRow",
    clickhouse_settings: { date_time_input_format: "best_effort" },
    values: Array.from({ length: rows }, (_, n) => n + 1).map((i) => ({
      Timestamp: `2026-12-01 10:00:${String(i).padStart(2, "0")}`,
      ServiceName: service,
      IngestedAt: ingestedAt,
      Body: "FAKE-BODY-CONTENT",
      ResourceAttributes: {
        "service.name": service,
        ...(stamped ? { "gitai.org_id": ORG } : {}),
        "host.arch": "arm64",
      },
      LogAttributes: { "event.name": "e", prompt: "FAKE-PROMPT", "gitai.auth.subject": "dev2@example.com" },
    })),
  });
}

const count = async (db: string, service: string): Promise<number> => {
  const r = await t.stores.ch.query({
    query: `SELECT count() AS n FROM ${db}.otel_logs WHERE ServiceName = {s:String}`,
    query_params: { s: service },
    format: "JSONEachRow",
  });
  return Number((await r.json<{ n: string }>())[0]?.n ?? 0);
};

describe("otel jobs", () => {
  // OTL-013, OTL-015
  const sourceNames = async (): Promise<string[]> =>
    (await t.owner.selectFrom("otel_sources").select("service_name").execute())
      .map((r) => r.service_name)
      .sort();

  /** Runs discovery until a run changes nothing: the 100-per-run cap and other tests' leftovers in the shared quarantine cannot matter. */
  async function converge(): Promise<void> {
    for (let run = 0; run < 400; run++) {
      const before = (await sourceNames()).length;
      await discovery.run(ctx("otel_source_discovery"), {});
      if ((await sourceNames()).length === before) {
        return;
      }
    }
    throw AppError.internal("discovery did not converge");
  }

  it("discovery_creates_pending_once_and_seeds_claude_code", async () => {
    const service = newService();
    await seedQuarantine(service);
    await converge();
    const rows = () => t.owner.selectFrom("otel_sources").selectAll().orderBy("service_name").execute();
    const first = await rows();
    expect(first.find((r) => r.service_name === service)?.status).toBe("pending");
    const cc = first.find((r) => r.service_name === "claude-code");
    expect(cc).toMatchObject({ status: "onboarded", cost_source: "otel", person_attribute: "user.email" });
    await discovery.run(ctx("otel_source_discovery"), {});
    expect(await rows()).toEqual(first);
  });

  // OTEL2: an existing deployment's claude-code row holds the pre-OTEL2 list; discovery refreshes only the allow_list, once
  it("discovery_refreshes_a_stale_claude_code_allow_list_and_nothing_else", async () => {
    await converge();
    const stale = {
      resource: ["service.name"],
      metrics: ["terminal.type", "app.version", "vcs.repository.url.full"],
      logs: [],
      traces: [],
      keep_log_body: false,
    };
    await t.owner
      .updateTable("otel_sources")
      .set({ allow_list: JSON.stringify(stale), person_attribute: "admin.chosen" })
      .where("service_name", "=", "claude-code")
      .execute();
    await discovery.run(ctx("otel_source_discovery"), {});
    const row = () =>
      t.owner
        .selectFrom("otel_sources")
        .selectAll()
        .where("service_name", "=", "claude-code")
        .executeTakeFirstOrThrow();
    const refreshed = await row();
    const current: unknown = JSON.parse(readFileSync(ALLOWLIST, "utf8"));
    expect(refreshed.allow_list).toEqual(current);
    expect(refreshed.person_attribute).toBe("admin.chosen"); // admin-edited fields are never touched
    await discovery.run(ctx("otel_source_discovery"), {});
    expect(await row()).toEqual(refreshed); // run twice: nothing changes, not even updated_at
    await t.owner
      .updateTable("otel_sources")
      .set({ person_attribute: "user.email" })
      .where("service_name", "=", "claude-code")
      .execute();
  });

  // T18-V3: client-chosen names that are too long or hold whitespace or control characters never become rows
  it("discovery_skips_implausible_service_names", async () => {
    const good = newService();
    const bad = ["x".repeat(129), `has ${good}`, `ctrl\u0001${good}`, `tab\t${good}`];
    services.push(...bad);
    for (const name of [good, ...bad]) {
      await seedQuarantine(name);
    }
    await converge();
    const names = await sourceNames();
    expect(names).toContain(good);
    for (const name of bad) {
      expect(names).not.toContain(name);
    }
  });

  // T18-V4: names that are already registered do not hide newer ones (paging, not a LIMIT before the filter)
  it("discovery_finds_new_names_behind_many_registered_ones", async () => {
    const prefix = `v4-${randomBytes(3).toString("hex")}`;
    const known = Array.from({ length: PAGE_SIZE + 5 }, (_, n) => `${prefix}-${String(n).padStart(5, "0")}`);
    const fresh = `${prefix}-99999`;
    services.push(...known, fresh);
    for (let i = 0; i < known.length; i += 500) {
      await t.owner
        .insertInto("otel_sources")
        .values(
          known
            .slice(i, i + 500)
            .map((service_name) => ({ service_name, status: "pending", first_seen_at: realNow() })),
        )
        .execute();
    }
    await t.stores.ch.insert({
      table: "otel_quarantine.otel_logs",
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
      values: [...known, fresh].map((ServiceName) => ({
        Timestamp: "2026-12-01 10:00:00",
        ServiceName,
        IngestedAt: HOUR_AGO,
      })),
    });
    await converge();
    expect(await sourceNames()).toContain(fresh);
  });

  // OTL-014
  it("replay_moves_and_filters_and_is_idempotent", async () => {
    const service = newService();
    await seedQuarantine(service);
    const allow = {
      resource: ["service.name"],
      logs: ["event.name"],
      metrics: [],
      traces: [],
      keep_log_body: false,
    };
    await t.owner
      .insertInto("otel_sources")
      .values({
        service_name: service,
        status: "onboarded",
        allow_list: JSON.stringify(allow),
        first_seen_at: realNow(),
        onboarded_at: realNow(),
      })
      .execute();
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: service })).toEqual({
      kind: "done",
    });
    expect(await count("otel_quarantine", service)).toBe(0);
    expect(await count("gitai", service)).toBe(2);
    const r = await t.stores.ch.query({
      query:
        "SELECT Body, ResourceAttributes AS ra, LogAttributes AS la FROM gitai.otel_logs WHERE ServiceName = {s:String}",
      query_params: { s: service },
      format: "JSONEachRow",
    });
    for (const row of await r.json<{
      Body: string;
      ra: Record<string, string>;
      la: Record<string, string>;
    }>()) {
      expect(row.Body).toBe("");
      expect(Object.keys(row.la).sort()).toEqual(["event.name", "gitai.auth.subject"]);
      expect(Object.keys(row.ra).sort()).toEqual([
        "gitai.org_id",
        "gitai.replay_job",
        "gitai.replay_src",
        "service.name",
      ]);
    }
    const audits = () => t.owner.selectFrom("audit_log").selectAll().where("target", "=", service).execute();
    const before = await audits();
    const src = () =>
      t.owner
        .selectFrom("otel_sources")
        .select("replayed_at")
        .where("service_name", "=", service)
        .executeTakeFirstOrThrow();
    const replayedAt = (await src()).replayed_at;
    expect(replayedAt).not.toBeNull();
    // a second job for the same source moves nothing and changes nothing
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: service })).toEqual({
      kind: "done",
    });
    expect(await count("gitai", service)).toBe(2);
    expect(await audits()).toEqual(before);
    expect((await src()).replayed_at).toEqual(replayedAt);
  });

  async function onboard(service: string): Promise<void> {
    const allow = {
      resource: ["service.name"],
      logs: ["event.name"],
      metrics: [],
      traces: [],
      keep_log_body: false,
    };
    await t.owner
      .insertInto("otel_sources")
      .values({
        service_name: service,
        status: "onboarded",
        allow_list: JSON.stringify(allow),
        first_seen_at: realNow(),
        onboarded_at: realNow(),
      })
      .execute();
  }

  // T18-R5: a row that lands in quarantine while a replay runs is not copied, so it must not be purged
  it("replay_leaves_rows_newer_than_the_cutoff", async () => {
    const service = newService();
    await seedQuarantine(service);
    await seedQuarantine(service, realNow().toISOString().replace("T", " ").replace("Z", ""), 1);
    await onboard(service);
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: service })).toEqual({
      kind: "done",
    });
    expect(await count("gitai", service)).toBe(2);
    expect(await count("otel_quarantine", service)).toBe(1);
  });

  // T18-R5: copies left by an earlier attempt (another job id) whose sources are still in quarantine are replaced, not doubled
  it("replay_replaces_a_partial_copy_of_an_earlier_job", async () => {
    const service = newService();
    await seedQuarantine(service);
    await onboard(service);
    await t.stores.ch.insert({
      table: "gitai.otel_logs",
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
      values: [
        {
          Timestamp: "2026-12-01 10:00:01",
          ServiceName: service,
          ResourceAttributes: { "gitai.replay_job": newId(), "gitai.replay_src": HOUR_AGO },
        },
      ],
    });
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: service })).toEqual({
      kind: "done",
    });
    expect(await count("gitai", service)).toBe(2);
    expect(await count("otel_quarantine", service)).toBe(0);
  });

  // T18-R6: a flood of made-up service names creates at most MAX_NEW_PER_RUN pending rows per run
  it("discovery_caps_new_sources_per_run", async () => {
    const prefix = `cap-${randomBytes(3).toString("hex")}`;
    const names = Array.from({ length: 105 }, (_, n) => `${prefix}-${String(n)}`);
    services.push(...names);
    await t.stores.ch.insert({
      table: "otel_quarantine.otel_logs",
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
      values: names.map((ServiceName) => ({
        Timestamp: "2026-12-01 10:00:00",
        ServiceName,
        IngestedAt: HOUR_AGO,
      })),
    });
    const total = async (): Promise<number> =>
      (await t.owner.selectFrom("otel_sources").select("service_name").execute()).length;
    const mine = async (): Promise<number> =>
      (await t.owner.selectFrom("otel_sources").select("service_name").execute()).filter((r) =>
        r.service_name.startsWith(prefix),
      ).length;
    for (let run = 0; run < 6 && (await mine()) < 105; run++) {
      const before = await total();
      await discovery.run(ctx("otel_source_discovery"), {});
      expect((await total()) - before).toBeLessThanOrEqual(MAX_NEW_PER_RUN);
    }
    expect(await mine()).toBe(105);
  });

  // T18-V2: a row without a valid org stamp is neither copied nor purged
  it("replay_leaves_unstamped_rows_in_quarantine", async () => {
    const service = newService();
    await seedQuarantine(service, HOUR_AGO, 2, true);
    await seedQuarantine(service, HOUR_AGO, 1, false);
    await onboard(service);
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: service })).toEqual({
      kind: "done",
    });
    expect(await count("gitai", service)).toBe(2);
    expect(await count("otel_quarantine", service)).toBe(1);
  });

  it("replay_fails_for_a_source_that_is_not_onboarded", async () => {
    const service = newService();
    await t.owner
      .insertInto("otel_sources")
      .values({ service_name: service, status: "pending", first_seen_at: realNow() })
      .execute();
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: service })).toEqual({
      kind: "fail",
      reason: "source not onboarded",
    });
    expect(await replay.run(ctx("otel_quarantine_replay"), { service_name: "no-such-source" })).toMatchObject(
      { kind: "fail" },
    );
  });

  it("replay_rejects_a_bad_payload", async () => {
    expect(await replay.run(ctx("otel_quarantine_replay"), {})).toEqual({
      kind: "fail",
      reason: "invalid payload",
    });
  });
});
