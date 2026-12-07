// Owned by T50 (09 section 6.2, 10 G40 item 4; SPECS CST-012, MET-052). `budget_check {}` (per org, every 3600 s): for every
// budget, the calendar month's API-equivalent cost so far (M30 from `fact_session_cost`, by the UTC month of a session's
// last activity) against `monthly_usd`. For each threshold in `alert_percents` that the spend has reached, the first run
// claims a `budget_alerts` row (budget, month, percent) and emails the recipients once: the org admins for every budget,
// the team's managers for a team budget, the person for their own budget. A manager never gets a person's alert.
import { db, email, type Stores, type Tx, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

const payload = z.object({}).strict();
const num = z.coerce.number();

/** `YYYY-MM-DD HH:MM:SS.mmm`, the form ClickHouse reads for a `DateTime64(3, 'UTC')`. */
const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

interface Budget {
  id: Uuid;
  scope_kind: "org" | "team" | "person";
  scope_id: Uuid | null;
  monthly_usd: string;
  alert_percents: number[];
}

/** The UTC calendar month containing `now`: `[start, end)`. */
export function monthRange(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

/** The people of a team and of its sub-teams (cycle safe). */
async function teamPeople(tx: Tx, org: Uuid, team: Uuid): Promise<Uuid[]> {
  const r = await sql<{ person_id: Uuid }>`
    WITH RECURSIVE tree(id) AS (
      SELECT ${team}::uuid
      UNION SELECT t.id FROM teams t JOIN tree ON t.parent_team_id = tree.id WHERE t.org_id = ${org})
    SELECT DISTINCT m.person_id FROM team_members m WHERE m.org_id = ${org} AND m.team_id IN (SELECT id FROM tree)`.execute(
    tx,
  );
  return r.rows.map((x) => x.person_id);
}

/** Month-to-date API-equivalent cost of the budget's scope. */
async function spentUsd(
  stores: Stores,
  org: Uuid,
  b: Budget,
  people: Uuid[] | null,
  now: Date,
): Promise<number> {
  const { start, end } = monthRange(now);
  const scoped = b.scope_kind !== "org";
  const who = b.scope_kind === "person" ? (b.scope_id === null ? [] : [b.scope_id]) : (people ?? []);
  if (scoped && who.length === 0) {
    return 0;
  }
  const res = await stores.ch.query({
    query: `SELECT sum(cost_usd) AS spent FROM fact_session_cost FINAL
            WHERE org_id = {org:UUID} AND last_ts >= toDateTime64({from:String}, 3, 'UTC')
              AND last_ts < toDateTime64({to:String}, 3, 'UTC')${scoped ? " AND person_id IN {people:Array(UUID)}" : ""}`,
    query_params: { org, from: chTime(start), to: chTime(end), ...(scoped ? { people: who } : {}) },
    format: "JSONEachRow",
  });
  const [row] = z.array(z.object({ spent: num })).parse(await res.json());
  return row?.spent ?? 0;
}

interface Recipient {
  person_id: Uuid;
  primary_email: string;
}

/** Org admins always; a team's managers for a team budget; the person for their own budget (CST-012). */
async function recipients(tx: Tx, org: Uuid, b: Budget): Promise<Recipient[]> {
  const r = await sql<Recipient>`
    SELECT DISTINCT p.id AS person_id, p.primary_email FROM people p WHERE p.active AND (
      p.id IN (SELECT person_id FROM org_memberships WHERE org_id = ${org} AND role = 'admin')
      OR (${b.scope_kind} = 'team' AND p.id IN (SELECT person_id FROM team_managers WHERE org_id = ${org} AND team_id = ${b.scope_id}))
      OR (${b.scope_kind} = 'person' AND p.id = ${b.scope_id}))
    ORDER BY p.primary_email`.execute(tx);
  return r.rows;
}

async function scopeName(tx: Tx, org: Uuid, b: Budget): Promise<string> {
  if (b.scope_kind === "org") {
    const o = await tx.selectFrom("orgs").select("name").where("id", "=", org).executeTakeFirst();
    return o?.name ?? "the organisation";
  }
  if (b.scope_kind === "team") {
    const t = await tx
      .selectFrom("teams")
      .select("name")
      .where("id", "=", b.scope_id ?? org)
      .executeTakeFirst();
    return t?.name ?? "a team";
  }
  const p = await tx
    .selectFrom("people")
    .select("display_name")
    .where("id", "=", b.scope_id ?? org)
    .executeTakeFirst();
  return p?.display_name ?? "a person";
}

const usd = (n: number): string => n.toFixed(2);

async function run(ctx: JobCtx, raw: unknown): Promise<JobOutcome> {
  const org = ctx.job.org_id;
  if (org === null || !payload.safeParse(raw).success) {
    return { kind: "fail", reason: "budget_check takes an org and an empty payload" };
  }
  const { stores, log } = ctx;
  const now = stores.clock.now();
  const month = monthRange(now).start.toISOString().slice(0, 10);
  const budgets = await db.withOrg(stores, org, async (tx) => {
    const r =
      await sql<Budget>`SELECT id, scope_kind, scope_id, monthly_usd::text AS monthly_usd, alert_percents
      FROM budgets WHERE org_id = ${org} ORDER BY created_at, id`.execute(tx);
    return r.rows;
  });
  let alerts = 0;
  let mails = 0;
  for (const b of budgets) {
    const people =
      b.scope_kind === "team" && b.scope_id !== null
        ? await db.withOrg(stores, org, (tx) => teamPeople(tx, org, b.scope_id ?? org))
        : null;
    const spent = await spentUsd(stores, org, b, people, now);
    const spentMicro = Math.round(spent * 1_000_000);
    const budgetMicro = Math.round(Number(b.monthly_usd) * 1_000_000);
    for (const percent of [...b.alert_percents].sort((x, y) => x - y)) {
      if (spentMicro * 100 < percent * budgetMicro) {
        continue;
      }
      // the claim: only the run that inserts the row sends the emails (once per budget, month and threshold)
      const sent = await db.withOrg(stores, org, async (tx) => {
        const claimed = await tx
          .insertInto("budget_alerts")
          .values({ org_id: org, budget_id: b.id, month, percent, sent_at: now })
          .onConflict((oc) => oc.columns(["budget_id", "month", "percent"]).doNothing())
          .returning("percent")
          .executeTakeFirst();
        if (claimed === undefined) {
          return null;
        }
        return { to: await recipients(tx, org, b), name: await scopeName(tx, org, b) };
      });
      if (sent === null) {
        continue;
      }
      alerts += 1;
      const subject = `Budget alert: ${sent.name} reached ${String(percent)}% of its monthly budget`;
      const body =
        `${sent.name} has used ${usd(spent)} USD of its ${usd(Number(b.monthly_usd))} USD monthly budget ` +
        `for ${month.slice(0, 7)} (${String(percent)}% threshold). Figures are API-equivalent cost, not actual spend.`;
      for (const r of sent.to) {
        try {
          await email.send(r.primary_email, subject, body);
          mails += 1;
        } catch (e) {
          log.warn(
            { budget_id: b.id, percent, err: e instanceof Error ? e.message : "unknown" },
            "budget alert email failed",
          );
        }
      }
      log.info(
        { budget_id: b.id, scope_kind: b.scope_kind, month, percent, recipients: sent.to.length },
        "budget alert sent",
      );
    }
  }
  log.info({ budgets: budgets.length, alerts, emails: mails }, "budget_check run");
  return { kind: "done" };
}

export const handler: JobHandler = { kind: "budget_check", run };
