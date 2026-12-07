// `deployments` -> `fact_deployment` (T30 step 7). `status` is the latest `deployment_statuses.state` (else the deployment's own
// status); a new status re-copies its deployment. `commits_released` and `ai_lines_released` are T29's columns (09 section 10
// E3): copied as soon as they exist, 0 until then and when NULL.
import { db } from "@gitai/core";
import { sql } from "kysely";
import {
  chDate,
  chTime,
  columnsOf,
  keyset,
  optionalColumn,
  type Cursor,
  type FactsCtx,
  type Page,
  type Source,
} from "./common.js";

interface DeploymentRow {
  org_id: string;
  repo_id: string;
  id: string;
  provider: string;
  environment: string;
  is_production: boolean;
  sha: string;
  status: string;
  created_at: Date;
  succeeded_at: Date | null;
  commits_released: number | null;
  ai_lines_released: number | null;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const rows = await db.withPlatform(ctx.stores, async (tx) => {
    const cols = await columnsOf(tx, "deployments");
    const inner = sql`SELECT d.org_id, d.repo_id, d.id, d.provider, d.environment, d.is_production, d.sha,
        COALESCE(st.state, d.status, '') AS status, d.created_at, d.succeeded_at,
        ${optionalColumn(cols, "d", "commits_released", "int")} AS commits_released,
        ${optionalColumn(cols, "d", "ai_lines_released", "int")} AS ai_lines_released,
        GREATEST(d.updated_at, st.m) AS eff, d.id::text AS k
      FROM deployments d
      LEFT JOIN LATERAL (
        SELECT (SELECT l.state FROM deployment_statuses l WHERE l.deployment_id = d.id
                ORDER BY l.created_at DESC, l.github_status_id DESC LIMIT 1) AS state,
               max(s.updated_at) AS m
        FROM deployment_statuses s WHERE s.deployment_id = d.id) st ON true`;
    return (await keyset<DeploymentRow>(inner, after, limit).execute(tx)).rows;
  });
  const synced_at = ctx.stores.clock.now().toISOString();
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    deployment_id: r.id,
    provider: r.provider,
    environment: r.environment,
    is_production: r.is_production ? 1 : 0,
    sha: r.sha,
    status: r.status,
    created_at: chDate(r.created_at),
    succeeded_at: chDate(r.succeeded_at),
    commits_released: r.commits_released ?? 0,
    ai_lines_released: r.ai_lines_released ?? 0,
    updated_at: chTime(r.vts),
    synced_at,
  }));
  return { keys: rows, inserts: [{ table: "fact_deployment", rows: out }], deletes: [] };
}

export const deployments: Source = { name: "deployments", page };
