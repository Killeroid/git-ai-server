// `check_runs` -> `fact_check_run` (T30 step 7). `pr_id` is the latest PR (by opening time) whose commits contain the head
// SHA, NULL while none does; the run is re-copied when `pr_commits` links it later.
import { db } from "@gitai/core";
import { sql } from "kysely";
import { chDate, chTime, keyset, type Cursor, type FactsCtx, type Page, type Source } from "./common.js";

interface CheckRunRow {
  org_id: string;
  repo_id: string;
  github_check_run_id: string;
  head_sha: string;
  pr_id: string | null;
  name: string;
  conclusion: string;
  run_attempt: number;
  started_at: Date | null;
  completed_at: Date | null;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const rows = await db.withPlatform(ctx.stores, async (tx) => {
    const inner = sql`SELECT c.org_id, c.repo_id, c.github_check_run_id, c.head_sha, pr.id AS pr_id, c.name,
        COALESCE(c.conclusion, '') AS conclusion, COALESCE(c.run_attempt, 1) AS run_attempt, c.started_at, c.completed_at,
        GREATEST(c.updated_at, pr.m) AS eff, c.github_check_run_id::text AS k
      FROM check_runs c
      LEFT JOIN LATERAL (
        SELECT p.id, pc.updated_at AS m FROM pr_commits pc JOIN pull_requests p ON p.id = pc.pr_id
        WHERE pc.org_id = c.org_id AND pc.commit_sha = c.head_sha AND p.repo_id = c.repo_id
        ORDER BY p.opened_at DESC, p.id DESC LIMIT 1) pr ON true`;
    return (await keyset<CheckRunRow>(inner, after, limit).execute(tx)).rows;
  });
  const synced_at = ctx.stores.clock.now().toISOString();
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    check_run_id: r.github_check_run_id,
    head_sha: r.head_sha,
    pr_id: r.pr_id,
    name: r.name,
    conclusion: r.conclusion,
    run_attempt: r.run_attempt,
    started_at: chDate(r.started_at),
    completed_at: chDate(r.completed_at),
    updated_at: chTime(r.vts),
    synced_at,
  }));
  return { keys: rows, inserts: [{ table: "fact_check_run", rows: out }], deletes: [] };
}

export const checkRuns: Source = { name: "check_runs", page };
