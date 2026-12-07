// T39 integration tests for `seat_sync` against Postgres and ClickHouse of the test stack. The Graph is a fake `fetch`.
// Implements CST-002, CST-003, CST-005, MET-037 (data half).
import { generateKeyPairSync } from "node:crypto";
import {
  AppError,
  directory,
  newId,
  type JsonValue,
  type Stores,
  type TestClock,
  type Uuid,
} from "@gitai/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { GithubClient } from "../src/github/index.js";
import { handler, licenceGroup, monthStart, seatSync } from "../src/jobs/seat_sync.js";
import type { JobCtx, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const NOW = new Date("2026-11-20T10:00:00.000Z");
const THIS_MONTH = "2026-11-01";
const LAST_MONTH = "2026-10-01";

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let github: GithubClient;
let counter = 0;
const orgs: Uuid[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  github = new GithubClient({
    app_id: "39",
    private_key_pem: PEM,
    api_base_url: "http://github.invalid",
    graphql_url: "http://github.invalid/graphql",
    git_url_template: "file:///nowhere/{full_name}.git",
    fetch: () => Promise.reject(AppError.internal("no network in this test")),
    clock,
  });
});

afterAll(async () => {
  for (const org of orgs) {
    await stores.ch.command({
      query: "ALTER TABLE fact_seat_cost DELETE WHERE org_id = {org:UUID}",
      query_params: { org },
      clickhouse_settings: { mutations_sync: "2" },
    });
  }
  await env.drop();
});

beforeEach(() => {
  clock.set(NOW);
});

// ---- a fake Graph ----------------------------------------------------------------------------------------------------

interface FakeGraph {
  client: directory.GraphClient;
  /** Group id to the mail addresses of its members. */
  groups: Map<string, string[]>;
  calls: string[];
  flags: { fail: boolean };
}

function fakeGraph(): FakeGraph {
  const groups = new Map<string, string[]>();
  const calls: string[] = [];
  const flags = { fail: false };
  const json = (body: unknown, status = 200): Promise<Response> =>
    Promise.resolve(
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    );
  const fetchFake = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.pathname);
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      return json({ token_endpoint: "http://login.test/token" });
    }
    if (url.pathname === "/token") {
      return json({ access_token: "t", expires_in: 3600 });
    }
    const m = /\/groups\/([^/]+)\/transitiveMembers\/microsoft\.graph\.user$/.exec(url.pathname);
    if (m !== null) {
      if (flags.fail) {
        return json({ error: "boom" }, 500);
      }
      const mails = groups.get(decodeURIComponent(m[1] ?? ""));
      if (mails === undefined) {
        return json({ error: "no group" }, 404);
      }
      return json({
        value: mails.map((mail) => ({
          id: `oid-${mail}`,
          mail: mail.toUpperCase(),
          userPrincipalName: mail,
          displayName: mail,
          accountEnabled: true,
        })),
      });
    }
    return json({ error: "unexpected" }, 500);
  };
  const client = new directory.GraphClient({
    base_url: "http://graph.test/v1.0",
    authority: "http://login.test/tenant/v2.0",
    client_id: "c",
    secret: "s",
    fetch: fetchFake,
    sleep: () => Promise.resolve(),
  });
  return { client, groups, calls, flags };
}

// ---- rows ------------------------------------------------------------------------------------------------------------

async function person(label: string): Promise<{ id: Uuid; email: string }> {
  counter += 1;
  const id = newId();
  const email = `${label}-${String(counter)}-${id.slice(-6)}@t39.test`;
  await env.owner.insertInto("people").values({ id, display_name: label, primary_email: email }).execute();
  return { id, email };
}

async function newOrg(seat_costs: JsonValue, directory_source: "entra" | "manual" = "entra"): Promise<Uuid> {
  const id = newId();
  orgs.push(id);
  await env.owner
    .insertInto("orgs")
    .values({ id, name: "t39", slug: `t39-${id.slice(-8)}`, directory_source })
    .execute();
  await env.owner
    .insertInto("settings")
    .values({ org_id: id, key: "seat_costs", value: JSON.stringify(seat_costs) })
    .execute();
  return id;
}

/** Makes `org` the home org of a new person who is in the given teams (created on first use). */
async function member(org: Uuid, label: string, teams: Uuid[] = [], home = true) {
  const p = await person(label);
  await env.owner
    .insertInto("org_memberships")
    .values({ org_id: org, person_id: p.id, role: "member", role_source: "manual", is_home: home })
    .execute();
  for (const team_id of teams) {
    await env.owner.insertInto("team_members").values({ org_id: org, team_id, person_id: p.id }).execute();
  }
  return p;
}

async function setSeatCosts(org: Uuid, value: JsonValue): Promise<void> {
  await env.owner
    .updateTable("settings")
    .set({ value: JSON.stringify(value) })
    .where("org_id", "=", org)
    .where("key", "=", "seat_costs")
    .execute();
}

async function team(org: Uuid, name: string): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("teams")
    .values({ id, org_id: org, name, idp_group_id: `g-${id}`, source: "manual" })
    .execute();
  return id;
}

async function seat(org: Uuid, product: string, person_id: Uuid, source: "entra_group" | "manual") {
  await env.owner
    .insertInto("seat_assignments")
    .values({ org_id: org, product, person_id, source })
    .execute();
}

async function assignments(org: Uuid) {
  return env.owner
    .selectFrom("seat_assignments")
    .selectAll()
    .where("org_id", "=", org)
    .orderBy("product")
    .orderBy("person_id")
    .execute();
}

const factRow = z.object({
  month: z.string(),
  product: z.string(),
  person_id: z.string(),
  team_id: z.string(),
  seats: z.coerce.number(),
  cost: z.string(),
  currency: z.string(),
});

async function facts(org: Uuid) {
  const res = await stores.ch.query({
    query: `SELECT toString(month) AS month, product, toString(person_id) AS person_id, toString(team_id) AS team_id,
                   seats, toString(cost) AS cost, currency
            FROM fact_seat_cost FINAL WHERE org_id = {org:UUID} ORDER BY month, product, person_id, team_id`,
    query_params: { org },
    format: "JSONEachRow",
  });
  return z.array(factRow).parse(await res.json());
}

function ctx(org: Uuid | null): JobCtx {
  return {
    stores,
    job: { id: newId(), org_id: org, kind: "seat_sync" },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root: "/nonexistent",
    log: stores.log,
    signal: new AbortController().signal,
  };
}

const sync = (org: Uuid, graph: FakeGraph | null): Promise<JobOutcome> =>
  seatSync(stores, org, graph?.client ?? null, stores.log);

// ---- tests -----------------------------------------------------------------------------------------------------------

describe("seat_sync", () => {
  // CST-002
  it("seat_sync_idempotent", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }]);
    const t1 = await team(org, "A");
    const alice = await member(org, "alice", [t1]);
    const bob = await member(org, "bob", [t1]);
    const graph = fakeGraph();
    graph.groups.set("grp", [alice.email, bob.email, "stranger@elsewhere.test"]);

    expect(await sync(org, graph)).toEqual({ kind: "done" });
    const first = await assignments(org);
    const firstFacts = await facts(org);
    expect(first.map((r) => r.person_id).sort()).toEqual([alice.id, bob.id].sort());
    expect(firstFacts).toHaveLength(4); // two people, two months

    expect(await sync(org, graph)).toEqual({ kind: "done" });
    expect(await assignments(org)).toEqual(first);
    expect(await facts(org)).toEqual(firstFacts);
  });

  // CST-002
  it("members_follow_the_group_and_manual_rows_stay", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }]);
    const [alice, bob, carol, dave] = [
      await member(org, "alice"),
      await member(org, "bob"),
      await member(org, "carol"),
      await member(org, "dave"),
    ];
    const graph = fakeGraph();
    graph.groups.set("grp", [alice.email, bob.email, carol.email]);
    await sync(org, graph);
    expect((await assignments(org)).filter((r) => r.source === "entra_group")).toHaveLength(3);

    graph.groups.set("grp", [alice.email, carol.email]);
    await seat(org, "claude_code", dave.id, "manual");
    await sync(org, graph);
    const rows = await assignments(org);
    expect(
      rows
        .filter((r) => r.source === "entra_group")
        .map((r) => r.person_id)
        .sort(),
    ).toEqual([alice.id, carol.id].sort());
    expect(rows.filter((r) => r.source === "manual").map((r) => r.person_id)).toEqual([dave.id]);
    expect(graph.calls.some((c) => c.includes("/groups/grp/"))).toBe(true);
  });

  // CST-002: a person is matched by any of their emails, case-insensitively
  it("members_match_by_secondary_email_and_skip_deactivated", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }]);
    const alice = await member(org, "alice");
    const gone = await member(org, "gone");
    await env.owner.updateTable("people").set({ active: false }).where("id", "=", gone.id).execute();
    await env.owner
      .insertInto("person_emails")
      .values({ email: "alice.alias@t39.test", person_id: alice.id, source: "manual" })
      .execute();
    const graph = fakeGraph();
    graph.groups.set("grp", ["Alice.Alias@T39.test", gone.email]);
    await sync(org, graph);
    expect((await assignments(org)).map((r) => r.person_id)).toEqual([alice.id]);
  });

  // CST-003, MET-037
  it("allocation_splits_equally_over_teams", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30 }], "manual");
    const [a, b] = [await team(org, "A"), await team(org, "B")];
    const p1 = await member(org, "p1", [a, b]);
    const p2 = await member(org, "p2", [a]);
    await seat(org, "claude_code", p1.id, "manual");
    await seat(org, "claude_code", p2.id, "manual");
    expect(await sync(org, null)).toEqual({ kind: "done" });

    const rows = (await facts(org)).filter((r) => r.month === THIS_MONTH);
    const get = (p: Uuid, t: Uuid) => rows.find((r) => r.person_id === p && r.team_id === t);
    expect(rows).toHaveLength(3);
    expect(get(p1.id, a)).toMatchObject({ cost: "15", seats: 0.5, currency: "USD", product: "claude_code" });
    expect(get(p1.id, b)).toMatchObject({ cost: "15", seats: 0.5 });
    expect(get(p2.id, a)).toMatchObject({ cost: "30", seats: 1 });
    expect((await facts(org)).filter((r) => r.month === LAST_MONTH)).toHaveLength(3);
  });

  // CST-003: SQL numeric, truncated at the sixth decimal
  it("allocation_truncates_at_six_decimals", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 100, currency: "EUR" }], "manual");
    const teams = [await team(org, "A"), await team(org, "B"), await team(org, "C")];
    const p = await member(org, "p", teams);
    await seat(org, "claude_code", p.id, "manual");
    await sync(org, null);
    const rows = (await facts(org)).filter((r) => r.month === THIS_MONTH);
    expect(rows.map((r) => r.cost)).toEqual(["33.333333", "33.333333", "33.333333"]);
    expect(rows.every((r) => r.currency === "EUR")).toBe(true);
  });

  // CST-003: a holder with no team has no row; a holder whose home org is another org is not charged here
  it("no_team_and_foreign_home_org_get_no_rows", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30 }], "manual");
    const other = await newOrg([], "manual");
    const t = await team(org, "A");
    const loner = await member(org, "loner");
    const visitor = await member(other, "visitor");
    await env.owner
      .insertInto("team_members")
      .values({ org_id: org, team_id: t, person_id: visitor.id })
      .execute();
    const inTeam = await member(org, "inteam", [t]);
    for (const p of [loner, visitor, inTeam]) {
      await seat(org, "claude_code", p.id, "manual");
    }
    await sync(org, null);
    expect(new Set((await facts(org)).map((r) => r.person_id))).toEqual(new Set([inTeam.id]));
  });

  // CST-005
  it("empty_seat_costs_write_nothing", async () => {
    const org = await newOrg([], "manual");
    const t = await team(org, "A");
    const p = await member(org, "p", [t]);
    await seat(org, "claude_code", p.id, "manual");
    expect(await sync(org, null)).toEqual({ kind: "done" });
    expect(await facts(org)).toEqual([]);
  });

  // CST-002: a manual org makes no Graph calls
  it("manual_org_makes_no_graph_calls", async () => {
    const org = await newOrg(
      [{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }],
      "manual",
    );
    const graph = fakeGraph();
    graph.groups.set("grp", ["x@t39.test"]);
    await sync(org, graph);
    expect(graph.calls).toEqual([]);
  });

  // CST-002: Entra not configured: manual rows only
  it("entra_org_without_graph_uses_manual_rows", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }]);
    const t = await team(org, "A");
    const p = await member(org, "p", [t]);
    await seat(org, "claude_code", p.id, "manual");
    await sync(org, null);
    expect(await facts(org)).toHaveLength(2);
  });

  // CST-002: a Graph failure keeps the rows and asks for a retry
  it("graph_failure_keeps_rows_and_retries", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }]);
    const alice = await member(org, "alice");
    const graph = fakeGraph();
    graph.groups.set("grp", [alice.email]);
    await sync(org, graph);
    graph.flags.fail = true;
    const outcome = await sync(org, graph);
    expect(outcome.kind).toBe("retry");
    expect((await assignments(org)).map((r) => r.person_id)).toEqual([alice.id]);
  });

  // CST-003: a team change inside the month does not leave the old allocation behind; leavers keep computed months
  it("team_change_replaces_rows_and_leavers_keep_them", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30 }], "manual");
    const [a, b] = [await team(org, "A"), await team(org, "B")];
    const mover = await member(org, "mover", [a]);
    const leaver = await member(org, "leaver", [a]);
    await seat(org, "claude_code", mover.id, "manual");
    await seat(org, "claude_code", leaver.id, "manual");
    await sync(org, null);

    await env.owner.deleteFrom("team_members").where("person_id", "=", mover.id).execute();
    await env.owner
      .insertInto("team_members")
      .values({ org_id: org, team_id: b, person_id: mover.id })
      .execute();
    await env.owner.deleteFrom("seat_assignments").where("person_id", "=", leaver.id).execute();
    await sync(org, null);

    const rows = (await facts(org)).filter((r) => r.month === THIS_MONTH);
    expect(rows.filter((r) => r.person_id === mover.id).map((r) => r.team_id)).toEqual([b]);
    expect(rows.filter((r) => r.person_id === leaver.id)).toHaveLength(1);
  });

  // CST-002: the licence group of the default org's Claude Code seat falls back to the environment value
  it("licence_group_rule", () => {
    const withGroup = { product: "claude_code", monthly_price: 1, currency: "USD", licence_group_id: "own" };
    const without = { ...withGroup, licence_group_id: null };
    expect(licenceGroup(withGroup, true, "env")).toBe("own");
    expect(licenceGroup(without, true, "env")).toBe("env");
    expect(licenceGroup(without, false, "env")).toBeNull();
    expect(licenceGroup({ ...without, product: "other" }, true, "env")).toBeNull();
    expect(monthStart(NOW, 0)).toBe(THIS_MONTH);
    expect(monthStart(new Date("2027-01-05T00:00:00Z"), 1)).toBe("2026-12-01");
  });

  it("handler_rejects_bad_payload_and_deployment_level_jobs", async () => {
    const org = await newOrg([], "manual");
    expect((await handler.run(ctx(org), { x: 1 })).kind).toBe("fail");
    expect((await handler.run(ctx(null), {})).kind).toBe("fail");
    expect(await handler.run(ctx(org), {})).toEqual({ kind: "done" });
  });

  it("an_invalid_seat_costs_setting_fails_the_job", async () => {
    const org = await newOrg([{ product: "x", monthly_price: -1 }], "manual");
    expect((await sync(org, null)).kind).toBe("fail");
  });
  // CST-005: removing a product, or clearing the prices, clears its cost rows
  it("clearing_prices_or_a_product_clears_cost_rows", async () => {
    const org = await newOrg(
      [
        { product: "claude_code", monthly_price: 30 },
        { product: "other", monthly_price: 10 },
      ],
      "manual",
    );
    const t = await team(org, "A");
    const p = await member(org, "p", [t]);
    await seat(org, "claude_code", p.id, "manual");
    await seat(org, "other", p.id, "manual");
    await sync(org, null);
    expect((await facts(org)).length).toBe(4);

    await setSeatCosts(org, [{ product: "claude_code", monthly_price: 30 }]);
    await sync(org, null);
    expect(new Set((await facts(org)).map((r) => r.product))).toEqual(new Set(["claude_code"]));

    await setSeatCosts(org, []);
    expect(await sync(org, null)).toEqual({ kind: "done" });
    expect(await facts(org)).toEqual([]);
  });

  // CST-002, CST-003: one unreadable group blocks neither the other products nor the new month
  it("graph_failure_still_computes_costs_and_rolls_the_month", async () => {
    const org = await newOrg([
      { product: "claude_code", monthly_price: 30, licence_group_id: "grp" },
      { product: "other", monthly_price: 10 },
    ]);
    const t = await team(org, "A");
    const alice = await member(org, "alice", [t]);
    const graph = fakeGraph();
    graph.groups.set("grp", [alice.email]);
    await seat(org, "other", alice.id, "manual");
    expect(await sync(org, graph)).toEqual({ kind: "done" });

    graph.flags.fail = true;
    clock.set(new Date("2026-12-03T10:00:00.000Z"));
    const outcome = await sync(org, graph);
    expect(outcome.kind).toBe("retry");
    const december = (await facts(org)).filter((r) => r.month === "2026-12-01");
    expect(december.map((r) => r.product).sort()).toEqual(["claude_code", "other"]);
    expect((await assignments(org)).filter((r) => r.product === "claude_code")).toHaveLength(1);
  });

  // CST-003: a closed month keeps the price and teams of its time
  it("price_and_team_changes_do_not_rewrite_last_month", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30 }], "manual");
    const [a, b] = [await team(org, "A"), await team(org, "B")];
    const p = await member(org, "p", [a]);
    await seat(org, "claude_code", p.id, "manual");
    await sync(org, null);

    await setSeatCosts(org, [{ product: "claude_code", monthly_price: 60 }]);
    await env.owner.insertInto("team_members").values({ org_id: org, team_id: b, person_id: p.id }).execute();
    await sync(org, null);

    const rows = await facts(org);
    const last = rows.filter((r) => r.month === LAST_MONTH);
    expect(last.map((r) => [r.team_id, r.cost])).toEqual([[a, "30"]]);
    const current = rows.filter((r) => r.month === THIS_MONTH);
    expect(current.map((r) => r.cost)).toEqual(["30", "30"]);

    // the month rolls over: November (now closed) keeps what the last November run wrote
    clock.set(new Date("2026-12-03T10:00:00.000Z"));
    await setSeatCosts(org, [{ product: "claude_code", monthly_price: 90 }]);
    await sync(org, null);
    const after = await facts(org);
    expect(after.filter((r) => r.month === THIS_MONTH).map((r) => r.cost)).toEqual(["30", "30"]);
    expect(after.filter((r) => r.month === "2026-12-01").map((r) => r.cost)).toEqual(["45", "45"]);
  });

  // CST-002: an empty answer from Graph does not wipe existing seats
  it("an_empty_group_answer_keeps_entra_group_rows", async () => {
    const org = await newOrg([{ product: "claude_code", monthly_price: 30, licence_group_id: "grp" }]);
    const alice = await member(org, "alice");
    const graph = fakeGraph();
    graph.groups.set("grp", [alice.email]);
    await sync(org, graph);
    graph.groups.set("grp", []);
    expect(await sync(org, graph)).toEqual({ kind: "done" });
    expect((await assignments(org)).map((r) => r.person_id)).toEqual([alice.id]);
    // a group of disabled or unmatched people is not empty: it does replace the rows
    graph.groups.set("grp", ["nobody@elsewhere.test"]);
    await sync(org, graph);
    expect(await assignments(org)).toEqual([]);
  });
});
