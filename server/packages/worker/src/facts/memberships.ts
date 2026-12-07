// `org_memberships` and `team_managers` -> ClickHouse copies for Cube's team and external-contributor dimensions (T30 step 8a,
// D63). Keys only. The watermark copies changed rows; a removed row cannot be seen that way, so after each copy the keys
// ClickHouse holds are compared with Postgres (both tables are small) and the missing ones get a tombstone.
import { ch, db } from "@gitai/core";
import { sql } from "kysely";
import {
  chQuery,
  chTime,
  pgNowMs,
  keyset,
  type Cursor,
  type FactsCtx,
  type Page,
  type Source,
} from "./common.js";

interface Spec {
  table: "org_memberships" | "team_managers";
  /** Key columns, all uuid. */
  key: readonly string[];
}
const ORG_MEMBERSHIPS: Spec = { table: "org_memberships", key: ["org_id", "person_id"] };
const TEAM_MANAGERS: Spec = { table: "team_managers", key: ["org_id", "team_id", "person_id"] };

type KeyRow = Record<string, string> & { ts: string };

function source(spec: Spec): Source {
  const columns = spec.key.map((c) => `m.${c}`).join(", ");
  const keyText = spec.key.map((c) => `m.${c}::text`).join(` || '/' || `);
  return {
    name: spec.table,
    async page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
      const rows = await db.withPlatform(ctx.stores, async (tx) => {
        const inner = sql`SELECT ${sql.raw(columns)}, m.updated_at AS eff, ${sql.raw(keyText)} AS k FROM ${sql.table(spec.table)} m`;
        return (await keyset<KeyRow>(inner, after, limit).execute(tx)).rows;
      });
      const out = rows.map((r) => ({
        ...Object.fromEntries(spec.key.map((c) => [c, r[c]])),
        updated_at: chTime(r.vts),
        is_deleted: 0,
      }));
      return { keys: rows, inserts: [{ table: spec.table, rows: out }], deletes: [] };
    },
    async reconcile(ctx: FactsCtx): Promise<number> {
      const { rows } = await db.withPlatform(ctx.stores, (tx) =>
        sql<
          Record<string, string>
        >`SELECT ${sql.raw(spec.key.map((c) => `${c}::text AS ${c}`).join(", "))} FROM ${sql.table(spec.table)}`.execute(
          tx,
        ),
      );
      const live = new Set(rows.map((r) => spec.key.map((c) => r[c]).join("/")));
      const held = await chQuery<Record<string, string>>(
        ctx,
        `SELECT ${spec.key.map((c) => `toString(${c}) AS ${c}`).join(", ")}, toString(toUnixTimestamp64Milli(updated_at)) AS u
         FROM ${spec.table} FINAL`,
      );
      const gone = held.filter((h) => !live.has(spec.key.map((c) => h[c]).join("/")));
      const now = gone.length > 0 ? await pgNowMs(ctx) : 0;
      await ch.insertRows(
        ctx.stores,
        spec.table,
        gone.map((h) => ({
          ...Object.fromEntries(spec.key.map((c) => [c, h[c]])),
          updated_at: new Date(Math.max(now, Number(h.u) + 1)).toISOString(),
          is_deleted: 1,
        })),
      );
      return gone.length;
    },
  };
}

export const orgMemberships = source(ORG_MEMBERSHIPS);
export const teamManagers = source(TEAM_MANAGERS);
