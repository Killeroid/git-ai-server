// Owned by T39 (09 section 6.2, 10 E1, G17, G35 item 1; SPECS CST-002, CST-003, MET-037). `seat_sync {}` (per org, daily):
// 1. keeps the `entra_group` rows of `seat_assignments` equal to the transitive members of each product's Entra licence
//    group (`entra` orgs only, and only when Entra is configured; `manual` rows are never touched, a `manual` org makes no
//    Graph call), matching members to people by email;
// 2. computes `fact_seat_cost`: a seat holder's monthly price split equally over the teams of this org they belong to
//    (seats are charged to the person's home org; a holder with no team has no row). The current month is recomputed on
//    every run; last month only once, when a product has no row for it; rows of a product no longer priced are removed.
// Idempotent: the assignment rows are diffed, so an unchanged group changes nothing, and a `fact_seat_cost` row is replaced
// by the identical row (ReplacingMergeTree). Money is computed in Postgres `numeric` and travels as text (T39 task notes).
// Logs carry counts only, never an email.
import {
  AppError,
  ch,
  db,
  directory,
  seatCosts,
  settings,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

const CLAUDE_CODE = "claude_code";
const RETRY_AFTER_MS = 15 * 60 * 1000;
const payload = z.object({}).strict();
const TEXT = z.string();

/** `YYYY-MM-DD HH:MM:SS.mmm` in UTC, the form ClickHouse reads for a `DateTime64(3, 'UTC')`. */
const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

/** The first day (UTC) of the month `back` months before the month of `now`, as `YYYY-MM-DD`. */
export function monthStart(now: Date, back: number): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 10);
}

interface OrgInfo {
  directory_source: string;
  is_default: boolean;
  seats: seatCosts.SeatCost[];
}

async function readOrg(stores: Stores, org: Uuid): Promise<OrgInfo | null> {
  return db.withOrg(stores, org, async (tx) => {
    const o = await tx
      .selectFrom("orgs")
      .select(["directory_source", "is_default"])
      .where("id", "=", org)
      .executeTakeFirst();
    if (o === undefined) {
      return null;
    }
    const seats = seatCosts.validate((await settings.get(tx, org, "seat_costs")).value);
    return { directory_source: o.directory_source, is_default: o.is_default, seats };
  });
}

/** The Entra group that lists a product's seat holders: the setting's, else `ENTRA_CLAUDE_LICENCE_GROUP_ID` for Claude Code in the default org. */
export function licenceGroup(
  seat: seatCosts.SeatCost,
  is_default: boolean,
  fallback: string | null,
): string | null {
  if (seat.licence_group_id !== null) {
    return seat.licence_group_id;
  }
  return seat.product === CLAUDE_CODE && is_default ? fallback : null;
}

/** Email (lowercase) to person: `person_emails` first, then `people.primary_email`; deactivated people never hold a seat. */
async function personsByEmail(tx: Tx, emails: string[]): Promise<Map<string, Uuid>> {
  const out = new Map<string, Uuid>();
  if (emails.length === 0) {
    return out;
  }
  const primary = await sql<{ email: string; person_id: Uuid }>`
    SELECT lower(primary_email) AS email, id AS person_id FROM people
    WHERE active AND lower(primary_email) = ANY(${emails}::text[])`.execute(tx);
  for (const r of primary.rows) {
    out.set(r.email, r.person_id);
  }
  const extra = await sql<{ email: string; person_id: Uuid }>`
    SELECT lower(e.email) AS email, e.person_id FROM person_emails e JOIN people p ON p.id = e.person_id
    WHERE p.active AND e.person_id IS NOT NULL AND lower(e.email) = ANY(${emails}::text[])`.execute(tx);
  for (const r of extra.rows) {
    out.set(r.email, r.person_id);
  }
  return out;
}

/** Makes the product's `entra_group` rows equal `members`, keeping `manual` rows. Returns [added, removed]. */
async function replaceEntraRows(
  tx: Tx,
  org: Uuid,
  product: string,
  members: ReadonlySet<Uuid>,
): Promise<[number, number]> {
  const current = await tx
    .selectFrom("seat_assignments")
    .select("person_id")
    .where("org_id", "=", org)
    .where("product", "=", product)
    .where("source", "=", "entra_group")
    .execute();
  const have = new Set(current.map((r) => r.person_id));
  const drop = [...have].filter((p) => !members.has(p));
  const add = [...members].filter((p) => !have.has(p));
  if (drop.length > 0) {
    await tx
      .deleteFrom("seat_assignments")
      .where("org_id", "=", org)
      .where("product", "=", product)
      .where("source", "=", "entra_group")
      .where("person_id", "in", drop)
      .execute();
  }
  if (add.length > 0) {
    await tx
      .insertInto("seat_assignments")
      .values(add.map((person_id) => ({ org_id: org, product, person_id, source: "entra_group" })))
      .onConflict((oc) => oc.columns(["org_id", "product", "person_id"]).doNothing())
      .execute();
  }
  return [add.length, drop.length];
}

/** Steps 1 to 3 of the task for every product with a group. Returns the products whose group could not be read. */
async function syncGroups(
  stores: Stores,
  org: Uuid,
  info: OrgInfo,
  graph: directory.GraphClient,
  log: Stores["log"],
): Promise<string[]> {
  const failed: string[] = [];
  for (const seat of info.seats) {
    const group = licenceGroup(seat, info.is_default, stores.config.entra_claude_licence_group_id);
    if (group === null) {
      continue;
    }
    let users: directory.DirectoryUser[];
    try {
      users = await graph.groupMemberUsers(group);
    } catch (e) {
      // a transient Graph failure must never empty the seat list: keep the rows, go on with the other products
      log.warn(
        { org_id: org, product: seat.product, err: e instanceof Error ? e.message : "graph" },
        "licence group not read",
      );
      failed.push(seat.product);
      continue;
    }
    const emails = [...new Set(users.filter((u) => u.account_enabled).map((u) => u.email.toLowerCase()))];
    const result = await db.withOrg(stores, org, async (tx) => {
      if (users.length === 0 && (await entraRowCount(tx, org, seat.product)) > 0) {
        return null;
      }
      const found = await personsByEmail(tx, emails);
      const counts = await replaceEntraRows(tx, org, seat.product, new Set(found.values()));
      return { matched: found.size, counts };
    });
    if (result === null) {
      // Graph answered with an empty group while seats exist: more likely a permission or sync slip than a real emptying
      log.warn({ org_id: org, product: seat.product }, "licence group is empty; entra_group seats kept");
      continue;
    }
    log.info(
      {
        org_id: org,
        product: seat.product,
        members: emails.length,
        unmatched: emails.length - result.matched,
        added: result.counts[0],
        removed: result.counts[1],
      },
      "seat assignments synced",
    );
  }
  return failed;
}

async function entraRowCount(tx: Tx, org: Uuid, product: string): Promise<number> {
  const r = await tx
    .selectFrom("seat_assignments")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", org)
    .where("product", "=", product)
    .where("source", "=", "entra_group")
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

const costRow = z.object({ person_id: TEXT, team_id: TEXT, team_count: z.coerce.number(), cost: TEXT });
const holderRow = z.object({ person_id: TEXT });

/** Seat holders of the product whose home org is `org`, with each of their teams in `org` and the equal-split cost. */
async function allocation(tx: Tx, org: Uuid, product: string, price: string) {
  const holders = await sql<{ person_id: Uuid }>`
    SELECT a.person_id FROM seat_assignments a
    JOIN org_memberships m ON m.org_id = a.org_id AND m.person_id = a.person_id AND m.is_home
    WHERE a.org_id = ${org} AND a.product = ${product}`.execute(tx);
  const rows = await sql<{ person_id: Uuid; team_id: Uuid; team_count: string; cost: string }>`
    SELECT t.person_id, t.team_id, t.team_count,
           trunc(${price}::numeric / t.team_count, 6)::text AS cost
    FROM (SELECT tm.person_id, tm.team_id, count(*) OVER (PARTITION BY tm.person_id) AS team_count
          FROM team_members tm
          WHERE tm.org_id = ${org}
            AND tm.person_id IN (SELECT a.person_id FROM seat_assignments a
                                 JOIN org_memberships m ON m.org_id = a.org_id AND m.person_id = a.person_id AND m.is_home
                                 WHERE a.org_id = ${org} AND a.product = ${product})) t
    ORDER BY t.person_id, t.team_id`.execute(tx);
  return {
    holders: z
      .array(holderRow)
      .parse(holders.rows)
      .map((h) => h.person_id),
    rows: z.array(costRow).parse(rows.rows),
  };
}

const storedRow = z
  .object({ product: z.string(), month_text: z.string(), person_text: z.string(), team_text: z.string() })
  .transform((r) => ({
    product: r.product,
    month: r.month_text,
    person_id: r.person_text,
    team_id: r.team_text,
  }));

/** Rows of the recomputed months for holders who are still holders but no longer in that team (a team change). */
async function staleRows(
  stores: Stores,
  org: Uuid,
  months: string[],
  holders: ReadonlySet<string>,
  wanted: ReadonlySet<string>,
) {
  const res = await stores.ch.query({
    // the aliases differ from the column names: an alias named `month` would shadow the column in the WHERE clause
    query: `SELECT product, toString(month) AS month_text, toString(person_id) AS person_text, toString(team_id) AS team_text
            FROM fact_seat_cost FINAL WHERE org_id = {org:UUID} AND month IN {months:Array(Date)}`,
    query_params: { org, months },
    format: "JSONEachRow",
  });
  return z
    .array(storedRow)
    .parse(await res.json())
    .filter((r) => holders.has(`${r.product}|${r.person_id}`) && !wanted.has(rowKey(r)));
}

const rowKey = (r: { product: string; month: string; person_id: string; team_id: string }): string =>
  `${r.product}|${r.month}|${r.person_id}|${r.team_id}`;

const productRow = z.object({ product: z.string() });

/** The products that already have rows for `month` (a closed month is computed once, never rewritten). */
async function productsWithRows(stores: Stores, org: Uuid, month: string): Promise<Set<string>> {
  const res = await stores.ch.query({
    query: `SELECT DISTINCT product FROM fact_seat_cost WHERE org_id = {org:UUID} AND month = {month:Date}`,
    query_params: { org, month },
    format: "JSONEachRow",
  });
  return new Set(
    z
      .array(productRow)
      .parse(await res.json())
      .map((r) => r.product),
  );
}

/**
 * Step 4 and 5. The current month is recomputed on every run (price and team changes show at once); last month is
 * computed only for a product that has no row for it yet, so a closed month keeps the price and teams of its time.
 * Rows of a product that is no longer in `seat_costs` are removed for every month (clearing the prices clears the cost,
 * CST-005). Returns the number of rows written.
 */
async function computeCosts(stores: Stores, org: Uuid, info: OrgInfo, now: Date): Promise<number> {
  const current = monthStart(now, 0);
  const previous = monthStart(now, 1);
  const products = info.seats.map((s) => s.product);
  const orphans = await stores.ch.query({
    query: `SELECT count() AS n FROM fact_seat_cost WHERE org_id = {org:UUID} AND product NOT IN {products:Array(String)}`,
    query_params: { org, products },
    format: "JSONEachRow",
  });
  const [orphan] = z.array(z.object({ n: z.coerce.number() })).parse(await orphans.json());
  if ((orphan?.n ?? 0) > 0) {
    await ch.exec(
      stores,
      "DELETE FROM fact_seat_cost WHERE org_id = {org:UUID} AND product NOT IN {products:Array(String)}",
      { org, products },
    );
  }
  if (info.seats.length === 0) {
    return 0;
  }
  const done = await productsWithRows(stores, org, previous);
  const rows: Record<string, unknown>[] = [];
  const holders = new Set<string>();
  const wanted = new Set<string>();
  for (const seat of info.seats) {
    const a = await db.withOrg(stores, org, (tx) =>
      allocation(tx, org, seat.product, seat.monthly_price.toFixed(2)),
    );
    for (const h of a.holders) {
      holders.add(`${seat.product}|${h}`);
    }
    const months = done.has(seat.product) ? [current] : [current, previous];
    for (const month of months) {
      for (const r of a.rows) {
        wanted.add(rowKey({ product: seat.product, month, person_id: r.person_id, team_id: r.team_id }));
        rows.push({
          org_id: org,
          month,
          product: seat.product,
          person_id: r.person_id,
          team_id: r.team_id,
          seats: 1 / r.team_count,
          cost: r.cost,
          currency: seat.currency,
          computed_at: chTime(now),
        });
      }
    }
  }
  for (const s of await staleRows(stores, org, [current], holders, wanted)) {
    await ch.exec(
      stores,
      `DELETE FROM fact_seat_cost WHERE org_id = {org:UUID} AND month = {month:Date} AND product = {product:String}
       AND person_id = {person:UUID} AND team_id = {team:UUID}`,
      { org, month: s.month, product: s.product, person: s.person_id, team: s.team_id },
    );
  }
  await ch.insertRows(stores, "fact_seat_cost", rows);
  return rows.length;
}

/** The whole job for one org; `graph` is null when Entra is not configured. Exported for the integration test. */
export async function seatSync(
  stores: Stores,
  org: Uuid,
  graph: directory.GraphClient | null,
  log: Stores["log"],
): Promise<JobOutcome> {
  let info: OrgInfo | null;
  try {
    info = await readOrg(stores, org);
  } catch (e) {
    if (e instanceof AppError && e.kind === "invalid_request") {
      // a stored `seat_costs` that does not validate is an admin's to fix; retrying cannot help
      return { kind: "fail", reason: `seat_costs setting is invalid: ${e.message}` };
    }
    throw e;
  }
  if (info === null) {
    return { kind: "fail", reason: "the org of this job does not exist" };
  }
  const failed =
    info.directory_source === "entra" && graph !== null
      ? await syncGroups(stores, org, info, graph, log)
      : [];
  // costs come from the rows as they are, also when a group could not be read
  const written = await computeCosts(stores, org, info, stores.clock.now());
  log.info({ org_id: org, products: info.seats.length, rows: written }, "seat costs computed");
  if (failed.length > 0) {
    return {
      kind: "retry",
      after_ms: RETRY_AFTER_MS,
      reason: `licence group of ${failed.join(", ")} could not be read`,
    };
  }
  return { kind: "done" };
}

export const handler: JobHandler = {
  kind: "seat_sync",
  async run(ctx: JobCtx, body): Promise<JobOutcome> {
    if (!payload.safeParse(body).success) {
      return { kind: "fail", reason: "seat_sync takes an empty payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "seat_sync runs once per org" };
    }
    return seatSync(ctx.stores, org, directory.GraphClient.fromConfig(ctx.stores.config), ctx.log);
  },
};
