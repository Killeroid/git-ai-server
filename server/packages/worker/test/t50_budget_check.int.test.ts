// T50 integration tests for `budget_check`: month-to-date API-equivalent cost (`fact_session_cost`) against budgets, one alert
// per budget, month and threshold, and who gets the email. `email.send` is replaced by a recorder.
// Implements CST-012, MET-052.
import { generateKeyPairSync } from "node:crypto";
import { AppError, ch, newId, type JsonValue, type Stores, type TestClock, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubClient } from "../src/github/index.js";
import { handler } from "../src/jobs/budget_check.js";
import type { JobCtx, JobOutcome } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; body: string }[], fail: false }));

vi.mock("@gitai/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gitai/core")>();
  return {
    ...actual,
    email: {
      ...actual.email,
      send: (to: string, subject: string, body: string): Promise<void> => {
        if (mail.fail) {
          return Promise.reject(new Error("smtp down"));
        }
        mail.sent.push({ to, subject, body });
        return Promise.resolve();
      },
    },
  };
});

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const NOW = new Date("2026-11-20T10:00:00.000Z");

let env: TestEnv;
let stores: Stores;
let clock: TestClock;
let github: GithubClient;
let counter = 0;

beforeAll(async () => {
  env = await createTestEnv();
  stores = env.stores;
  if (stores.test_clock === null) {
    throw AppError.internal("the test stores need APP_ENV=test");
  }
  clock = stores.test_clock;
  github = new GithubClient({
    app_id: "50",
    private_key_pem: PEM,
    api_base_url: "http://github.invalid",
    graphql_url: "http://github.invalid/graphql",
    git_url_template: "file:///nowhere/{full_name}.git",
    fetch: () => Promise.reject(AppError.internal("no network in this test")),
    clock,
  });
});

afterAll(async () => {
  await env.drop();
});

beforeEach(() => {
  clock.set(NOW);
  mail.sent.length = 0;
  mail.fail = false;
});

// ---- rows ----------------------------------------------------------------------------------------------------------

interface World {
  org: Uuid;
  admin: Uuid;
  manager: Uuid;
  p1: Uuid;
  p2: Uuid;
  team: Uuid;
  email: (id: Uuid) => string;
}

async function person(label: string, active = true): Promise<{ id: Uuid; email: string }> {
  counter += 1;
  const id = newId();
  const email = `${label}-${String(counter)}-${id.slice(-6)}@t50.test`;
  await env.owner
    .insertInto("people")
    .values({ id, display_name: label, primary_email: email, active })
    .execute();
  return { id, email };
}

/** An org with an admin, a manager of team `team`, and two members of it. */
async function world(): Promise<World> {
  const org = newId();
  await env.owner
    .insertInto("orgs")
    .values({ id: org, name: "t50", slug: `t50-${org.slice(-8)}` })
    .execute();
  const emails = new Map<Uuid, string>();
  const make = async (label: string, role: "admin" | "manager" | "member"): Promise<Uuid> => {
    const p = await person(label);
    emails.set(p.id, p.email);
    await env.owner
      .insertInto("org_memberships")
      .values({ org_id: org, person_id: p.id, role, role_source: "manual" })
      .execute();
    return p.id;
  };
  const admin = await make("admin", "admin");
  const manager = await make("manager", "manager");
  const p1 = await make("p1", "member");
  const p2 = await make("p2", "member");
  const team = newId();
  await env.owner
    .insertInto("teams")
    .values({ id: team, org_id: org, name: "Platform", idp_group_id: `g-${team}`, source: "manual" })
    .execute();
  for (const id of [p1, p2]) {
    await env.owner
      .insertInto("team_members")
      .values({ org_id: org, team_id: team, person_id: id })
      .execute();
  }
  await env.owner
    .insertInto("team_managers")
    .values({ org_id: org, team_id: team, person_id: manager, source: "manual" })
    .execute();
  return { org, admin, manager, p1, p2, team, email: (id) => emails.get(id) ?? "" };
}

async function budget(
  w: World,
  scope_kind: "org" | "team" | "person",
  scope_id: Uuid | null,
  monthly_usd: number,
  alert_percents: number[] = [80, 100],
): Promise<Uuid> {
  const id = newId();
  await env.owner
    .insertInto("budgets")
    .values({ id, org_id: w.org, scope_kind, scope_id, monthly_usd, alert_percents })
    .execute();
  return id;
}

const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

/** One session's cost for a person, last active at `last_ts`. */
async function spend(w: World, person: Uuid | null, cost_usd: number, last_ts: Date = NOW): Promise<void> {
  counter += 1;
  await ch.insertRows(stores, "fact_session_cost", [
    {
      org_id: w.org,
      session_key: `s_t50_${String(counter)}`,
      external_session_id: "",
      person_id: person,
      tool: "claude",
      model: "claude-sonnet",
      cost_usd,
      first_ts: chTime(new Date(last_ts.getTime() - 3600_000)),
      last_ts: chTime(last_ts),
      computed_at: chTime(NOW),
    },
  ]);
}

function run(org: Uuid, payload: JsonValue = {}): Promise<JobOutcome> {
  const ctx: JobCtx = {
    stores,
    job: { id: newId(), org_id: org, kind: "budget_check" },
    attempt: 0,
    deadline_passed: false,
    github,
    mirrors_root: "/nonexistent",
    log: stores.log,
    signal: new AbortController().signal,
  };
  return handler.run(ctx, payload);
}

async function alerts(w: World): Promise<{ month: string; percent: number }[]> {
  const rows = await env.owner
    .selectFrom("budget_alerts")
    .select([sql<string>`to_char(month, 'YYYY-MM-DD')`.as("month"), "percent"])
    .where("org_id", "=", w.org)
    .orderBy("month")
    .orderBy("percent")
    .execute();
  return rows.map((r) => ({ month: r.month, percent: r.percent }));
}

const recipients = (): string[] => mail.sent.map((m) => m.to).sort();

// ---- tests ---------------------------------------------------------------------------------------------------------

describe("budget_check", () => {
  it("budget_alert_once", async () => {
    // CST-012: a team at 79 % that reaches 81 %: two runs send one 80 % email per recipient and leave one row
    const w = await world();
    await budget(w, "team", w.team, 100);
    await spend(w, w.p1, 79);
    expect(await run(w.org)).toEqual({ kind: "done" });
    expect(mail.sent).toHaveLength(0);
    expect(await alerts(w)).toEqual([]);

    await spend(w, w.p2, 2);
    await run(w.org);
    await run(w.org);
    expect(await alerts(w)).toEqual([{ month: "2026-11-01", percent: 80 }]);
    // recipients: the org admin and the team's manager, each once
    expect(recipients()).toEqual([w.email(w.admin), w.email(w.manager)].sort());
    expect(mail.sent[0]?.subject).toContain("80%");
    expect(mail.sent[0]?.body).toContain("API-equivalent");

    // crossing 100 % later sends that threshold once
    await spend(w, w.p1, 20);
    await run(w.org);
    await run(w.org);
    expect(await alerts(w)).toEqual([
      { month: "2026-11-01", percent: 80 },
      { month: "2026-11-01", percent: 100 },
    ]);
    expect(mail.sent).toHaveLength(4);
  });

  it("first_sight_over_both_thresholds_sends_both", async () => {
    const w = await world();
    await budget(w, "org", null, 50);
    await spend(w, null, 60);
    await run(w.org);
    expect(await alerts(w)).toEqual([
      { month: "2026-11-01", percent: 80 },
      { month: "2026-11-01", percent: 100 },
    ]);
    // an org budget goes to the admins only
    expect(recipients()).toEqual([w.email(w.admin), w.email(w.admin)]);
  });

  it("manager_never_gets_a_persons_alert", async () => {
    // CST-012 edge case: the manager of p1's team is not told about p1's own budget; p1 and the admin are
    const w = await world();
    await budget(w, "person", w.p1, 10);
    await spend(w, w.p1, 9);
    await spend(w, w.p2, 500);
    await run(w.org);
    expect(await alerts(w)).toEqual([{ month: "2026-11-01", percent: 80 }]);
    expect(recipients()).toEqual([w.email(w.admin), w.email(w.p1)].sort());
  });

  it("team_spend_counts_sub_teams_and_only_this_month", async () => {
    // MET-052: calendar month of UTC; last month's sessions and people outside the team do not count
    const w = await world();
    const sub = newId();
    await env.owner
      .insertInto("teams")
      .values({
        id: sub,
        org_id: w.org,
        name: "Sub",
        idp_group_id: `g-${sub}`,
        parent_team_id: w.team,
        source: "manual",
      })
      .execute();
    const q = await person("sub-member");
    await env.owner
      .insertInto("team_members")
      .values({ org_id: w.org, team_id: sub, person_id: q.id })
      .execute();
    await budget(w, "team", w.team, 100, [50]);
    await spend(w, q.id, 40);
    await spend(w, w.p1, 100, new Date("2026-10-31T23:59:59.000Z"));
    await spend(w, null, 100);
    await run(w.org);
    expect(await alerts(w)).toEqual([]);
    await spend(w, q.id, 10);
    await run(w.org);
    expect(await alerts(w)).toEqual([{ month: "2026-11-01", percent: 50 }]);
  });

  it("a_new_month_alerts_again", async () => {
    const w = await world();
    await budget(w, "org", null, 10, [100]);
    await spend(w, w.p1, 10);
    await run(w.org);
    // December starts at zero: November's spend does not count and its alert row stays
    const december = new Date("2026-12-02T08:00:00.000Z");
    clock.set(december);
    await run(w.org);
    expect(await alerts(w)).toEqual([{ month: "2026-11-01", percent: 100 }]);
    await spend(w, w.p1, 10, december);
    await run(w.org);
    expect(await alerts(w)).toEqual([
      { month: "2026-11-01", percent: 100 },
      { month: "2026-12-01", percent: 100 },
    ]);
    expect(mail.sent).toHaveLength(2);
  });

  it("a_failing_email_does_not_fail_the_job_or_repeat", async () => {
    const w = await world();
    await budget(w, "org", null, 10, [100]);
    await spend(w, w.p1, 10);
    mail.fail = true;
    expect(await run(w.org)).toEqual({ kind: "done" });
    mail.fail = false;
    await run(w.org);
    expect(mail.sent).toHaveLength(0);
    expect(await alerts(w)).toEqual([{ month: "2026-11-01", percent: 100 }]);
  });

  it("deactivated_people_get_no_email", async () => {
    const w = await world();
    await env.owner.updateTable("people").set({ active: false }).where("id", "=", w.admin).execute();
    await budget(w, "team", w.team, 10, [100]);
    await spend(w, w.p1, 10);
    await run(w.org);
    expect(recipients()).toEqual([w.email(w.manager)]);
  });

  it("one_orgs_budget_ignores_another_orgs_spend", async () => {
    const a = await world();
    const b = await world();
    await budget(a, "org", null, 10, [100]);
    await spend(b, b.p1, 1000);
    await run(a.org);
    expect(await alerts(a)).toEqual([]);
    expect(mail.sent).toHaveLength(0);
  });

  it("rejects_a_payload_and_a_missing_org", async () => {
    const w = await world();
    expect((await run(w.org, { x: 1 })).kind).toBe("fail");
    const ctx: JobCtx = {
      stores,
      job: { id: newId(), org_id: null, kind: "budget_check" },
      attempt: 0,
      deadline_passed: false,
      github,
      mirrors_root: "/nonexistent",
      log: stores.log,
      signal: new AbortController().signal,
    };
    expect((await handler.run(ctx, {})).kind).toBe("fail");
  });
});
