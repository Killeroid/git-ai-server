// `pushes` -> `fact_push` (T30 step 7). `is_default_branch` compares the ref with the repo's default branch.
import { db } from "@gitai/core";
import { sql } from "kysely";
import { chDate, chTime, keyset, type Cursor, type FactsCtx, type Page, type Source } from "./common.js";

interface PushRow {
  org_id: string;
  repo_id: string;
  id: string;
  ref: string;
  is_default_branch: boolean;
  forced: boolean;
  pusher_person_id: string | null;
  pushed_at: Date;
  commit_count: number;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const rows = await db.withPlatform(ctx.stores, async (tx) => {
    const inner = sql`SELECT pu.org_id, pu.repo_id, pu.id, pu.ref, (pu.ref = 'refs/heads/' || r.default_branch) AS is_default_branch,
        pu.forced, ga.person_id AS pusher_person_id, pu.pushed_at, pu.commit_count,
        GREATEST(pu.updated_at, ga.updated_at) AS eff, pu.id::text AS k
      FROM pushes pu
      JOIN repos r ON r.id = pu.repo_id
      LEFT JOIN github_accounts ga ON ga.github_user_id = pu.pusher_github_user_id`;
    return (await keyset<PushRow>(inner, after, limit).execute(tx)).rows;
  });
  const synced_at = ctx.stores.clock.now().toISOString();
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    push_id: r.id,
    ref: r.ref,
    is_default_branch: r.is_default_branch ? 1 : 0,
    forced: r.forced ? 1 : 0,
    pusher_person_id: r.pusher_person_id,
    pushed_at: chDate(r.pushed_at),
    commit_count: r.commit_count,
    updated_at: chTime(r.vts),
    synced_at,
  }));
  return { keys: rows, inserts: [{ table: "fact_push", rows: out }], deletes: [] };
}

export const pushes: Source = { name: "pushes", page };
