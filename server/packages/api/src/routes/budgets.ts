// Owned by T50 (09 section 4.2, 10 G40 item 4; SPECS CST-011, MET-052).
//   GET    /v1/admin/budgets                 the org's budgets with names (org admins)
//   PUT    /v1/admin/budgets                 set or change the budget of the org, a team or a person (org admins, audit-logged)
//   DELETE /v1/admin/budgets/:id             remove one (org admins, audit-logged)
//   GET    /v1/budgets/status?month=YYYY-MM  M44: the calendar month's API-equivalent cost against each budget the caller may see
// Status rows: the org row for every member; team rows when the team is at least `min_team_size` people (PRV-009; org
// admins and platform analysts always); person rows under the person-level rule (09 G34 item 10), the caller's own row
// always. A read of someone else's row is audit-logged. Spend is `fact_session_cost` by the UTC month of a session's last
// activity. Keep `routes` and `onStartup` exported.
import { AppError, audit, db, newId, personId, policy, settings, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, requireOrgAdmin, webPrincipal, type RequestCtx } from "../route.js";

const EMPTY = Buffer.alloc(0);
const num = z.coerce.number();
const MAX_USD = 9_999_999_999.99;

const budgetBody = z
  .object({
    scope_kind: z.enum(["org", "team", "person"]),
    scope_id: z.uuid().nullish(),
    monthly_usd: z
      .number()
      .positive()
      .max(MAX_USD)
      .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, "at most two decimals"),
    alert_percents: z.array(z.int().min(1).max(1000)).min(1).max(10).optional(),
  })
  .refine((b) => (b.scope_kind === "org") === (b.scope_id === undefined || b.scope_id === null), {
    error: "an org budget has no scope_id; a team or person budget needs one",
  });
const idParams = z.object({ id: z.uuid() });
const statusQuery = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month is YYYY-MM")
    .optional(),
});

interface BudgetRow {
  id: Uuid;
  scope_kind: "org" | "team" | "person";
  scope_id: Uuid | null;
  name: string;
  monthly_usd: number;
  alert_percents: number[];
  created_at: string;
  updated_at: string;
}

interface StatusRow {
  scope_kind: "org" | "team" | "person";
  scope_id: Uuid | null;
  name: string;
  budget_usd: number;
  spent_usd: number;
  ratio: number;
  by_model: { model: string; spent_usd: number }[];
}

/** Budgets with the name of their scope (org, team or person). */
async function loadBudgets(tx: Tx, org_id: Uuid): Promise<BudgetRow[]> {
  const rows = await tx
    .selectFrom("budgets")
    .select(["id", "scope_kind", "scope_id", "monthly_usd", "alert_percents", "created_at", "updated_at"])
    .where("org_id", "=", org_id)
    .execute();
  const teamIds = rows.flatMap((b) => (b.scope_kind === "team" && b.scope_id !== null ? [b.scope_id] : []));
  const personIds = rows.flatMap((b) =>
    b.scope_kind === "person" && b.scope_id !== null ? [b.scope_id] : [],
  );
  const teams =
    teamIds.length === 0
      ? []
      : await tx
          .selectFrom("teams")
          .select(["id", "name"])
          .where("org_id", "=", org_id)
          .where("id", "in", teamIds)
          .execute();
  const people =
    personIds.length === 0
      ? []
      : await tx.selectFrom("people").select(["id", "display_name"]).where("id", "in", personIds).execute();
  const orgRow = await tx.selectFrom("orgs").select("name").where("id", "=", org_id).executeTakeFirst();
  const names = new Map<string, string>([
    ...teams.map((t): [string, string] => [t.id, t.name]),
    ...people.map((p): [string, string] => [p.id, p.display_name]),
  ]);
  const kindRank = { org: 0, team: 1, person: 2 } as const;
  return rows
    .map((b) => {
      const kind = z.enum(["org", "team", "person"]).parse(b.scope_kind);
      return {
        id: b.id,
        scope_kind: kind,
        scope_id: b.scope_id,
        name: kind === "org" ? (orgRow?.name ?? "") : (names.get(b.scope_id ?? "") ?? ""),
        monthly_usd: Number(b.monthly_usd),
        alert_percents: b.alert_percents,
        created_at: b.created_at.toISOString(),
        updated_at: b.updated_at.toISOString(),
      };
    })
    .sort(
      (x, y) =>
        kindRank[x.scope_kind] - kindRank[y.scope_kind] ||
        x.name.localeCompare(y.name) ||
        (x.id < y.id ? -1 : 1),
    );
}

/** A team's people including its sub-teams (cycle safe). */
async function teamPeople(tx: Tx, org_id: Uuid, team: Uuid): Promise<Uuid[]> {
  const teams = await tx
    .selectFrom("teams")
    .select(["id", "parent_team_id"])
    .where("org_id", "=", org_id)
    .execute();
  const tree = new Set<Uuid>([team]);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of teams) {
      if (t.parent_team_id !== null && tree.has(t.parent_team_id) && !tree.has(t.id)) {
        tree.add(t.id);
        grew = true;
      }
    }
  }
  const members = await tx
    .selectFrom("team_members")
    .select("person_id")
    .distinct()
    .where("org_id", "=", org_id)
    .where("team_id", "in", [...tree])
    .execute();
  return members.map((m) => m.person_id);
}

/** Members of the org in a team (not counting sub-teams), for the minimum team size. */
async function memberCounts(tx: Tx, org_id: Uuid): Promise<Map<Uuid, number>> {
  const rows = await tx
    .selectFrom("team_members as m")
    .innerJoin("org_memberships as om", (j) =>
      j.onRef("om.org_id", "=", "m.org_id").onRef("om.person_id", "=", "m.person_id"),
    )
    .select("m.team_id")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("m.org_id", "=", org_id)
    .groupBy("m.team_id")
    .execute();
  return new Map(rows.map((x) => [x.team_id, Number(x.n)]));
}

/** Month-to-date cost per model for a scope; `people` null means the whole org. */
async function spendByModel(
  ctx: RequestCtx,
  org_id: Uuid,
  month: string,
  people: Uuid[] | null,
): Promise<{ model: string; spent_usd: number }[]> {
  if (people !== null && people.length === 0) {
    return [];
  }
  const [y, m] = month.split("-").map(Number);
  const from = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, 1));
  const to = new Date(Date.UTC(y ?? 1970, m ?? 1, 1));
  const fmt = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");
  const res = await ctx.stores.ch.query({
    query: `SELECT model, sum(cost_usd) AS spent_usd FROM fact_session_cost FINAL
            WHERE org_id = {org:UUID} AND last_ts >= toDateTime64({from:String}, 3, 'UTC')
              AND last_ts < toDateTime64({to:String}, 3, 'UTC')${people === null ? "" : " AND person_id IN {people:Array(UUID)}"}
            GROUP BY model ORDER BY spent_usd DESC, model`,
    query_params: { org: org_id, from: fmt(from), to: fmt(to), ...(people === null ? {} : { people }) },
    format: "JSONEachRow",
  });
  return z
    .array(z.object({ model: z.string(), spent_usd: num }))
    .parse(await res.json())
    .map((r) => ({ model: r.model, spent_usd: Math.round(r.spent_usd * 1e6) / 1e6 }));
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/budgets",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return { budgets: await db.withOrg(ctx.stores, o.org_id, (tx) => loadBudgets(tx, o.org_id)) };
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/budgets",
    errorShape: "api",
    schema: { body: budgetBody },
    handler: async (ctx, { body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const scope_id = body.scope_id ?? null;
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        if (body.scope_kind === "team") {
          const t = await tx
            .selectFrom("teams")
            .select("id")
            .where("org_id", "=", o.org_id)
            .where("id", "=", scope_id ?? o.org_id)
            .executeTakeFirst();
          if (t === undefined) {
            throw AppError.notFound("team not found");
          }
        }
        if (body.scope_kind === "person") {
          const m = await tx
            .selectFrom("org_memberships")
            .select("person_id")
            .where("org_id", "=", o.org_id)
            .where("person_id", "=", scope_id ?? o.org_id)
            .executeTakeFirst();
          if (m === undefined) {
            throw AppError.notFound("person not found in this organisation");
          }
        }
        const percents =
          body.alert_percents === undefined
            ? undefined
            : [...new Set(body.alert_percents)].sort((x, y) => x - y);
        const saved = await tx
          .insertInto("budgets")
          .values({
            id: newId(),
            org_id: o.org_id,
            scope_kind: body.scope_kind,
            scope_id,
            monthly_usd: body.monthly_usd,
            ...(percents === undefined ? {} : { alert_percents: percents }),
            created_by: personId(p),
          })
          .onConflict((oc) =>
            oc.columns(["org_id", "scope_kind", "scope_id"]).doUpdateSet({
              monthly_usd: body.monthly_usd,
              ...(percents === undefined ? {} : { alert_percents: percents }),
            }),
          )
          .returning("id")
          .executeTakeFirstOrThrow();
        await audit.record(tx, o.org_id, personId(p), "budget.set", saved.id, {
          scope_kind: body.scope_kind,
          scope_id,
          monthly_usd: body.monthly_usd,
        });
        const found = (await loadBudgets(tx, o.org_id)).find((b) => b.id === saved.id);
        if (found === undefined) {
          throw AppError.internal("budget vanished after it was saved");
        }
        return found;
      });
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/budgets/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const gone = await tx
          .deleteFrom("budgets")
          .where("org_id", "=", o.org_id)
          .where("id", "=", params.id)
          .returning(["scope_kind", "scope_id"])
          .executeTakeFirst();
        if (gone === undefined) {
          throw AppError.notFound("budget not found");
        }
        await audit.record(tx, o.org_id, personId(p), "budget.delete", params.id, {
          scope_kind: gone.scope_kind,
          scope_id: gone.scope_id,
        });
      });
      return { status: 204, body: EMPTY };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/budgets/status",
    errorShape: "api",
    schema: { query: statusQuery },
    handler: async (ctx, { query }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const month = query.month ?? ctx.stores.clock.now().toISOString().slice(0, 7);
      const shown = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const viewable = await policy.viewablePeople(tx, o.org_id, p);
        const min = await settings.value(tx, o.org_id, "min_team_size", z.number().int().min(1));
        const sizes = await memberCounts(tx, o.org_id);
        const self = personId(p);
        const visible = (await loadBudgets(tx, o.org_id)).filter((b) => {
          if (b.scope_kind === "org") {
            return true;
          }
          if (b.scope_kind === "team") {
            return viewable.kind === "all" || (sizes.get(b.scope_id ?? o.org_id) ?? 0) >= min;
          }
          return (
            b.scope_id === self ||
            viewable.kind === "all" ||
            (b.scope_id !== null && viewable.person_ids.includes(b.scope_id))
          );
        });
        const teams = new Map<Uuid, Uuid[]>();
        for (const b of visible) {
          if (b.scope_kind === "team" && b.scope_id !== null) {
            teams.set(b.scope_id, await teamPeople(tx, o.org_id, b.scope_id));
          }
        }
        const others = visible.filter((b) => b.scope_kind === "person" && b.scope_id !== self);
        if (others.length > 0) {
          await audit.record(tx, o.org_id, self, "budgets.person_status", month, {
            person_ids: others.map((b) => b.scope_id),
          });
        }
        return { visible, teams };
      });
      const rows: StatusRow[] = [];
      for (const b of shown.visible) {
        const people =
          b.scope_kind === "org"
            ? null
            : b.scope_kind === "team"
              ? (shown.teams.get(b.scope_id ?? o.org_id) ?? [])
              : [b.scope_id ?? o.org_id];
        const by_model = await spendByModel(ctx, o.org_id, month, people);
        const spent_usd = Math.round(by_model.reduce((a, m) => a + m.spent_usd, 0) * 1e6) / 1e6;
        rows.push({
          scope_kind: b.scope_kind,
          scope_id: b.scope_id,
          name: b.name,
          budget_usd: b.monthly_usd,
          spent_usd,
          ratio: Math.round((spent_usd / b.monthly_usd) * 1e6) / 1e6,
          by_model,
        });
      }
      return { month, rows };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
