// T50 integration tests for the budget routes: admin CRUD, the status rows each caller may see, the person-level rule, the
// minimum team size and org isolation. Spend is `fact_session_cost` rows of the scratch ClickHouse database.
// Implements CST-011, MET-052.
import { AppError, ch, db, newId, settings, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { routes } from "../src/routes/budgets.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, openWindow, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

let scratch: Scratch;
let app: FastifyInstance;
let counter = 0;

beforeAll(async () => {
  scratch = await createScratch();
  app = await createApp(createAppState(scratch.stores));
  routes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

const MONTH = "2026-11";
const IN_MONTH = "2026-11-10 12:00:00.000";

interface World {
  id: Uuid;
  slug: string;
  admin: Person;
  manager: Person;
  member: Person;
  other: Person;
  team: Uuid;
}

function unique(label: string): string {
  counter += 1;
  return `${label}${String(counter)}`;
}

/** An org with an admin, a manager of team Platform, and five Platform members (the minimum team size), one of them `member`. */
async function world(): Promise<World> {
  const slug = unique("o");
  const id = await scratch.insertOrg(slug);
  const admin = await signIn(scratch.stores, {
    email: uniqueEmail("admin"),
    orgs: [{ slug, role: "admin" }],
  });
  await openWindow(scratch, admin.id, id); // PRV2: an admin reads other people's rows only inside an access window
  const manager = await signIn(scratch.stores, {
    email: uniqueEmail("mgr"),
    orgs: [{ slug, role: "manager", manages: ["Platform"] }],
  });
  const member = await signIn(scratch.stores, {
    email: uniqueEmail("member"),
    orgs: [{ slug, role: "member", teams: ["Platform"] }],
  });
  const other = await signIn(scratch.stores, {
    email: uniqueEmail("other"),
    orgs: [{ slug, role: "member", teams: ["Platform"] }],
  });
  for (let i = 0; i < 3; i += 1) {
    await signIn(scratch.stores, {
      email: uniqueEmail("p"),
      orgs: [{ slug, role: "member", teams: ["Platform"] }],
    });
  }
  const team = await teamId(id, "Platform");
  return { id, slug, admin, manager, member, other, team };
}

async function teamId(org: Uuid, name: string): Promise<Uuid> {
  const r = await scratch.owner.query<{ id: Uuid }>("SELECT id FROM teams WHERE org_id = $1 AND name = $2", [
    org,
    name,
  ]);
  const id = r.rows[0]?.id;
  if (id === undefined) {
    throw AppError.internal(`team ${name} missing`);
  }
  return id;
}

async function spend(
  org: Uuid,
  person: Uuid | null,
  cost_usd: number,
  model = "claude-sonnet",
): Promise<void> {
  counter += 1;
  await ch.insertRows(scratch.stores, "fact_session_cost", [
    {
      org_id: org,
      session_key: `s_api_${String(counter)}`,
      external_session_id: "",
      person_id: person,
      tool: "claude",
      model,
      cost_usd,
      first_ts: IN_MONTH,
      last_ts: IN_MONTH,
      computed_at: IN_MONTH,
    },
  ]);
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function call(
  w: { slug: string },
  who: Person | null,
  method: "GET" | "PUT" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
): Promise<Res> {
  return app.inject({
    method,
    url,
    headers: who === null ? {} : { cookie: `gitai_session=${who.cookie}`, "x-gitai-org": w.slug, ...CSRF },
    ...(payload === undefined ? {} : { payload }),
  });
}

const statusBody = z.object({
  month: z.string(),
  rows: z.array(
    z.object({
      scope_kind: z.string(),
      scope_id: z.string().nullable(),
      name: z.string(),
      budget_usd: z.number(),
      spent_usd: z.number(),
      ratio: z.number(),
      by_model: z.array(z.object({ model: z.string(), spent_usd: z.number() })),
    }),
  ),
});

async function status(
  w: World,
  who: Person | null,
  month = MONTH,
): Promise<z.infer<typeof statusBody>["rows"]> {
  const res = await call(w, who, "GET", `/v1/budgets/status?month=${month}`);
  expect(res.statusCode).toBe(200);
  return statusBody.parse(res.json()).rows;
}

const budgetBody = z.object({
  id: z.string(),
  scope_kind: z.string(),
  scope_id: z.string().nullable(),
  name: z.string(),
  monthly_usd: z.number(),
  alert_percents: z.array(z.number()),
});

function errorCode(res: Res): string {
  return z.object({ error: z.object({ code: z.string() }) }).parse(res.json()).error.code;
}

async function auditCount(org: Uuid, action: string): Promise<number> {
  const r = await scratch.owner.query<{ n: string }>(
    "SELECT count(*) AS n FROM audit_log WHERE org_id = $1 AND action = $2",
    [org, action],
  );
  return Number(r.rows[0]?.n ?? 0);
}

describe("budget routes", () => {
  it("budget_crud_and_status", async () => {
    // CST-011 and MET-052: an admin sets a 2,880 USD team budget; a member of the team sees spend 2,690 and ratio 0.934
    const w = await world();

    // a member cannot set, list or delete (CST-011 criterion 2)
    const put = { scope_kind: "team", scope_id: w.team, monthly_usd: 2880 };
    expect((await call(w, w.member, "PUT", "/v1/admin/budgets", put)).statusCode).toBe(403);
    expect((await call(w, w.member, "GET", "/v1/admin/budgets")).statusCode).toBe(403);
    expect((await call(w, w.manager, "PUT", "/v1/admin/budgets", put)).statusCode).toBe(403);
    expect((await call(w, null, "GET", "/v1/admin/budgets")).statusCode).toBe(401);

    const set = await call(w, w.admin, "PUT", "/v1/admin/budgets", put);
    expect(set.statusCode).toBe(200);
    const team = budgetBody.parse(set.json());
    expect(team).toMatchObject({
      scope_kind: "team",
      scope_id: w.team,
      name: "Platform",
      monthly_usd: 2880,
      alert_percents: [80, 100],
    });
    expect(await auditCount(w.id, "budget.set")).toBe(1);

    // the same scope again changes the row (one row per scope) and keeps the thresholds it was not told to change
    const again = await call(w, w.admin, "PUT", "/v1/admin/budgets", {
      ...put,
      monthly_usd: 3000.5,
      alert_percents: [50, 90, 90],
    });
    expect(budgetBody.parse(again.json())).toMatchObject({
      id: team.id,
      monthly_usd: 3000.5,
      alert_percents: [50, 90],
    });
    await call(w, w.admin, "PUT", "/v1/admin/budgets", { ...put, monthly_usd: 2880 });
    const kept = await call(w, w.admin, "GET", "/v1/admin/budgets");
    const listed = z.object({ budgets: z.array(budgetBody) }).parse(kept.json()).budgets;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: team.id, monthly_usd: 2880, alert_percents: [50, 90] });

    await call(w, w.admin, "PUT", "/v1/admin/budgets", { scope_kind: "org", monthly_usd: 10000 });
    await call(w, w.admin, "PUT", "/v1/admin/budgets", {
      scope_kind: "person",
      scope_id: w.member.id,
      monthly_usd: 100,
    });
    await call(w, w.admin, "PUT", "/v1/admin/budgets", {
      scope_kind: "person",
      scope_id: w.other.id,
      monthly_usd: 100,
    });

    await spend(w.id, w.member.id, 1000, "claude-opus");
    await spend(w.id, w.other.id, 1690, "claude-sonnet");
    await spend(w.id, null, 300);

    // a member: org row, the team row (five people), their own person row and not the other person's
    const rows = await status(w, w.member);
    expect(rows.map((r) => `${r.scope_kind}:${r.name}`).sort()).toEqual([
      `org:${w.slug}`,
      "person:" + (await personName(w.member.id)),
      "team:Platform",
    ]);
    const teamRow = rows.find((r) => r.scope_kind === "team");
    expect(teamRow).toMatchObject({ budget_usd: 2880, spent_usd: 2690 });
    expect(teamRow?.ratio).toBeCloseTo(0.934, 3);
    expect(teamRow?.by_model).toEqual([
      { model: "claude-sonnet", spent_usd: 1690 },
      { model: "claude-opus", spent_usd: 1000 },
    ]);
    expect(rows.find((r) => r.scope_kind === "org")).toMatchObject({ budget_usd: 10000, spent_usd: 2990 });
    expect(rows.find((r) => r.scope_kind === "person")).toMatchObject({ spent_usd: 1000, budget_usd: 100 });
    expect(await auditCount(w.id, "budgets.person_status")).toBe(0);

    // an admin also gets the other person's row, and that read is audit-logged
    expect(await status(w, w.admin)).toHaveLength(4);
    expect(await auditCount(w.id, "budgets.person_status")).toBe(1);
  });

  it("status_follows_the_person_level_rule", async () => {
    const w = await world();
    await call(w, w.admin, "PUT", "/v1/admin/budgets", {
      scope_kind: "person",
      scope_id: w.other.id,
      monthly_usd: 50,
    });
    await spend(w.id, w.other.id, 25);
    const names = async (who: Person): Promise<string[]> => (await status(w, who)).map((r) => r.scope_kind);

    // flag off (the default): a manager sees nobody else's row, a member neither
    expect(await names(w.manager)).toEqual([]);
    expect(await names(w.member)).toEqual([]);
    expect(await names(w.other)).toEqual(["person"]);

    // flag on: the manager sees people of the team they manage; the member still does not
    await db.withOrg(scratch.stores, w.id, (tx) =>
      settings.set(tx, w.id, "per_person_views", true, w.admin.id),
    );
    expect(await names(w.manager)).toEqual(["person"]);
    expect(await names(w.member)).toEqual([]);
    expect(await auditCount(w.id, "budgets.person_status")).toBe(1);
  });

  it("small_teams_are_hidden_from_non_admins", async () => {
    // PRV-009: a team below min_team_size is not shown on its own to a member; the admin sees it
    const w = await world();
    const slug = w.slug;
    const tiny = await signIn(scratch.stores, {
      email: uniqueEmail("tiny"),
      orgs: [{ slug, role: "member", teams: ["Tiny"] }],
    });
    const tinyTeam = await teamId(w.id, "Tiny");
    await call(w, w.admin, "PUT", "/v1/admin/budgets", {
      scope_kind: "team",
      scope_id: tinyTeam,
      monthly_usd: 10,
    });
    expect((await status(w, tiny)).filter((r) => r.scope_kind === "team")).toEqual([]);
    expect((await status(w, w.admin)).filter((r) => r.scope_kind === "team")).toHaveLength(1);
    await db.withOrg(scratch.stores, w.id, (tx) => settings.set(tx, w.id, "min_team_size", 1, w.admin.id));
    expect((await status(w, tiny)).filter((r) => r.scope_kind === "team")).toHaveLength(1);
  });

  it("budget_delete_and_validation", async () => {
    const w = await world();
    const bad = async (payload: Record<string, unknown>, code: number): Promise<void> => {
      const res = await call(w, w.admin, "PUT", "/v1/admin/budgets", payload);
      expect(res.statusCode).toBe(code);
    };
    await bad({ scope_kind: "org", scope_id: w.team, monthly_usd: 10 }, 400);
    await bad({ scope_kind: "team", monthly_usd: 10 }, 400);
    await bad({ scope_kind: "team", scope_id: w.team, monthly_usd: 0 }, 400);
    await bad({ scope_kind: "team", scope_id: w.team, monthly_usd: -5 }, 400);
    await bad({ scope_kind: "team", scope_id: w.team, monthly_usd: 10.001 }, 400);
    await bad({ scope_kind: "team", scope_id: w.team, monthly_usd: 10, alert_percents: [] }, 400);
    await bad({ scope_kind: "team", scope_id: w.team, monthly_usd: 10, alert_percents: [0] }, 400);
    await bad({ scope_kind: "team", scope_id: newId(), monthly_usd: 10 }, 404);
    await bad({ scope_kind: "person", scope_id: newId(), monthly_usd: 10 }, 404);
    expect((await call(w, w.admin, "GET", "/v1/budgets/status?month=2026-13")).statusCode).toBe(400);

    const ok = await call(w, w.admin, "PUT", "/v1/admin/budgets", { scope_kind: "org", monthly_usd: 10 });
    const { id } = budgetBody.parse(ok.json());
    expect((await call(w, w.member, "DELETE", `/v1/admin/budgets/${id}`)).statusCode).toBe(403);
    expect((await call(w, w.admin, "DELETE", `/v1/admin/budgets/${id}`)).statusCode).toBe(204);
    expect(await auditCount(w.id, "budget.delete")).toBe(1);
    const second = await call(w, w.admin, "DELETE", `/v1/admin/budgets/${id}`);
    expect(second.statusCode).toBe(404);
    expect(errorCode(second)).toBe("not_found");
    // a scope without a budget has no row (M44 is null, never 0)
    expect(await status(w, w.admin)).toEqual([]);
  });

  it("budgets_are_isolated_between_orgs", async () => {
    const a = await world();
    const b = await world();
    const made = await call(a, a.admin, "PUT", "/v1/admin/budgets", { scope_kind: "org", monthly_usd: 10 });
    const { id } = budgetBody.parse(made.json());
    await spend(a.id, null, 5);
    // b's admin sees none of a's budgets, cannot delete it, and a's spend does not show up in b's own org row
    expect(
      z
        .object({ budgets: z.array(budgetBody) })
        .parse((await call(b, b.admin, "GET", "/v1/admin/budgets")).json()).budgets,
    ).toEqual([]);
    expect((await call(b, b.admin, "DELETE", `/v1/admin/budgets/${id}`)).statusCode).toBe(404);
    await call(b, b.admin, "PUT", "/v1/admin/budgets", { scope_kind: "org", monthly_usd: 10 });
    expect(await status(b, b.admin)).toMatchObject([{ spent_usd: 0, ratio: 0 }]);
    // a's admin cannot reach b's team
    const cross = await call(a, a.admin, "PUT", "/v1/admin/budgets", {
      scope_kind: "team",
      scope_id: b.team,
      monthly_usd: 10,
    });
    expect(cross.statusCode).toBe(404);
  });
});

async function personName(id: Uuid): Promise<string> {
  const r = await scratch.owner.query<{ display_name: string }>(
    "SELECT display_name FROM people WHERE id = $1",
    [id],
  );
  return r.rows[0]?.display_name ?? "";
}
