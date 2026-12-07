// Job `org_remap {installation_id, to_org}` (T47, 09 section 10 G34 item 13, G39 item 14; ORG-013). Deployment-level
// (org NULL): moves one GitHub installation, its repos and every repo-scoped row to another org.
//   1. Postgres, one `withPlatform` transaction: the installation, its repos, every table keyed by `repo_id` or `pr_id`
//      (list in `BY_REPO` and `BY_PR` below), the webhook deliveries of the installation and the queued jobs that name
//      them move to `to_org`; one `audit_log` row (org NULL). The rebuilds are queued in `to_org` by a second transaction after step 2.
//   2. ClickHouse, after the commit (ClickHouse has no transaction): rows of the moved repos under any other org are
//      deleted from the tables that `facts_sync` and the attribution jobs rebuild; upload-only tables copy the rows with
//      the new `org_id` (INSERT ... SELECT * REPLACE) and delete the old ones, because `org_id` is in their sort key.
// Jobs: queued and parked jobs that name a moved repo, PR, delivery or review comment follow the repo; a RUNNING job keeps its
// org and finishes there (its writes for the moved repo land in the old org and are rebuilt by the queued rebuilds below).
// Idempotent: step 2 finds its rows by "org_id is not `to_org`", not by the old org, so a run that stopped between the two
// steps (or a repeat) finishes the job, and a finished remap changes nothing. Notes, transcripts, OTel, cost and people stay.
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import { audit, db, jobs, newId, sql, type Stores, type Tx, type Uuid } from "@gitai/core";
import { z } from "zod";
import type { JobHandler } from "./types.js";

/** Postgres tables with a `repo_id` column (moved with `WHERE repo_id = ANY(repos)`). */
const BY_REPO = [
  "repo_aliases",
  "repo_commits",
  "pull_requests",
  "pushes",
  "check_runs",
  "deployments",
  "repo_production_config",
  "backfill_progress",
] as const;
/** Tables with a `pr_id` column. */
const BY_PR = [
  "pr_commits",
  "pr_events",
  "pr_landed_commits",
  "pr_review_comments",
  "pr_reviews",
  "pr_review_threads",
] as const;

/** ClickHouse tables with a `repo_id` that facts_sync or the attribution and cost jobs rebuild under the new org. */
const CH_REBUILT = [
  "fact_pr",
  "fact_pr_review",
  "fact_pr_review_comment",
  "fact_check_run",
  "fact_push",
  "fact_deployment",
  "fact_landed_attribution",
  "fact_line_birth",
  "fact_line_death",
  "fact_commit_cost",
  "repo_commits",
] as const;
/**
 * ClickHouse tables with a `repo_id` that cannot be rebuilt from Postgres: copied with the new `org_id`, then deleted.
 * `fact_pr_snapshot` is the history of a PR's head (peaks come from it) and `fact_pr_final` is computed from it and from git,
 * so deleting either would lose history that `pr_final` can no longer recompute.
 */
const CH_COPIED_BY_ID = [
  "fact_committed",
  "fact_rewrite_committed",
  "fact_pr_snapshot",
  "fact_pr_final",
] as const;
/** Upload-only tables matched by the normalised `repo_url` (rows written while the repo was unknown have no `repo_id`). Raw events are routed by repo for events 1, 4 and 7 only. */
const CH_COPIED_BY_URL = [
  { table: "fact_committed", extra: "" },
  { table: "fact_rewrite_committed", extra: "" },
  { table: "fact_checkpoint", extra: "" },
  { table: "gitai_events_raw", extra: "AND event_id IN (1, 4, 7)" },
] as const;

const CHUNK = 5000;
const payloadSchema = z.object({ installation_id: z.uuid(), to_org: z.uuid() });

interface Moved {
  installation: { id: Uuid; external_id: string; from_org: Uuid };
  repo_ids: Uuid[];
  url_keys: Set<string>;
  changed: boolean;
  /** The audit id of a move whose rebuilds are not queued yet; null when nothing is pending. */
  remap_id: string | null;
}

/** Bulk `enqueue` into `org` for one kind: duplicates of a queued, running or parked job are skipped (09 section 6.1 dedupe). */
async function enqueueMany(
  tx: Tx,
  org: Uuid,
  kind: string,
  list: { key: string; payload: string }[],
  now: Date,
) {
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    await sql`
      INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, priority, run_after, created_at)
      SELECT t.id, ${org}::uuid, ${kind}, t.dedupe_key, t.payload::jsonb, 'queued', 0, ${now}, ${now}
      FROM unnest(${part.map(() => newId())}::uuid[], ${part.map((p) => p.key)}::text[], ${part.map((p) => p.payload)}::text[])
        AS t(id, dedupe_key, payload)
      ON CONFLICT (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running', 'parked')
      DO NOTHING`.execute(tx);
  }
  if (list.length > 0) {
    await sql`SELECT pg_notify('gitai_jobs', ${kind})`.execute(tx);
  }
}

async function movePostgres(stores: Stores, installation_id: Uuid, to: Uuid): Promise<Moved | string> {
  return db.withPlatform(stores, async (tx) => {
    const inst = await tx
      .selectFrom("git_installations")
      .select(["id", "external_id", "org_id"])
      .where("id", "=", installation_id)
      .executeTakeFirst();
    if (inst === undefined) {
      return "installation not found";
    }
    const target = await tx.selectFrom("orgs").select("id").where("id", "=", to).executeTakeFirst();
    if (target === undefined) {
      return "target org not found";
    }
    const repos = await tx
      .selectFrom("repos")
      .select(["id", "url_key", "external_id"])
      .where("installation_id", "=", inst.id)
      .execute();
    const repo_ids = repos.map((r) => r.id);
    const aliases =
      repo_ids.length === 0
        ? []
        : await tx.selectFrom("repo_aliases").select("url_key").where("repo_id", "in", repo_ids).execute();
    const url_keys = new Set([...repos.map((r) => r.url_key), ...aliases.map((a) => a.url_key)]);
    const moved: Moved = {
      installation: { id: inst.id, external_id: inst.external_id, from_org: inst.org_id },
      repo_ids,
      url_keys,
      changed: inst.org_id !== to,
      remap_id: null,
    };
    if (!moved.changed) {
      // a run that stopped after the commit: the move is done but its rebuilds are not (`org.remap` without `org.remap_done`)
      const open = await sql<{ remap_id: string }>`
        SELECT a.details->>'remap_id' AS remap_id FROM audit_log a
        WHERE a.action = 'org.remap' AND a.target = ${inst.id} AND a.details->>'to_org' = ${to}
          AND NOT EXISTS (SELECT 1 FROM audit_log d WHERE d.action = 'org.remap_done' AND d.details->>'remap_id' = a.details->>'remap_id')
        ORDER BY a.at DESC LIMIT 1`.execute(tx);
      moved.remap_id = open.rows[0]?.remap_id ?? null;
      return moved;
    }
    const repoExternal = repos.map((r) => r.external_id);
    // the deliveries of this installation (an event that arrived before the installation row went to the default org, T22-R9)
    const deliveries = await sql<{ delivery_id: string }>`
      SELECT delivery_id FROM webhook_deliveries
      WHERE org_id <> ${to}::uuid AND (payload->'installation'->>'id' = ${inst.external_id}
        OR payload->'repository'->>'id' = ANY(${repoExternal}::text[]))`.execute(tx);
    const delivery_ids = deliveries.rows.map((d) => d.delivery_id);

    // queued and parked jobs that name the repos, their PRs or the deliveries follow them; a duplicate already queued in
    // the target org is dropped instead (one unique index per org and dedupe key)
    await sql`
      DELETE FROM jobs j WHERE j.org_id <> ${to}::uuid AND j.status IN ('queued', 'parked') AND j.dedupe_key IS NOT NULL
        AND j.kind <> 'org_remap'
        AND (j.payload->>'repo_id' = ANY(${repo_ids}::text[])
          OR j.payload->>'pr_id' IN (SELECT id::text FROM pull_requests WHERE repo_id = ANY(${repo_ids}::uuid[]))
          OR j.payload->>'delivery_id' = ANY(${delivery_ids}::text[])
          OR (j.kind = 'comment_attribution' AND j.payload->>'comment_id' IN (SELECT github_comment_id::text FROM pr_review_comments
            WHERE pr_id IN (SELECT id FROM pull_requests WHERE repo_id = ANY(${repo_ids}::uuid[])))))
        AND EXISTS (SELECT 1 FROM jobs k WHERE k.org_id = ${to}::uuid AND k.dedupe_key = j.dedupe_key
          AND k.status IN ('queued', 'running', 'parked'))`.execute(tx);
    await sql`
      UPDATE jobs SET org_id = ${to}::uuid WHERE org_id <> ${to}::uuid AND status IN ('queued', 'parked') AND kind <> 'org_remap'
        AND (payload->>'repo_id' = ANY(${repo_ids}::text[])
          OR payload->>'pr_id' IN (SELECT id::text FROM pull_requests WHERE repo_id = ANY(${repo_ids}::uuid[]))
          OR payload->>'delivery_id' = ANY(${delivery_ids}::text[])
          OR (kind = 'comment_attribution' AND payload->>'comment_id' IN (SELECT github_comment_id::text FROM pr_review_comments
            WHERE pr_id IN (SELECT id FROM pull_requests WHERE repo_id = ANY(${repo_ids}::uuid[])))))`.execute(
      tx,
    );

    // the foreign keys name ids only and the child selects read by `repo_id`, which never changes, so the order does not matter
    await tx.updateTable("git_installations").set({ org_id: to }).where("id", "=", inst.id).execute();
    await tx.updateTable("repos").set({ org_id: to }).where("installation_id", "=", inst.id).execute();
    for (const table of BY_REPO) {
      await sql`UPDATE ${sql.table(table)} SET org_id = ${to}::uuid WHERE repo_id = ANY(${repo_ids}::uuid[]) AND org_id <> ${to}::uuid`.execute(
        tx,
      );
    }
    for (const table of BY_PR) {
      await sql`UPDATE ${sql.table(table)} SET org_id = ${to}::uuid
        WHERE pr_id IN (SELECT id FROM pull_requests WHERE repo_id = ANY(${repo_ids}::uuid[])) AND org_id <> ${to}::uuid`.execute(
        tx,
      );
    }
    await sql`UPDATE push_commits SET org_id = ${to}::uuid
      WHERE push_id IN (SELECT id FROM pushes WHERE repo_id = ANY(${repo_ids}::uuid[])) AND org_id <> ${to}::uuid`.execute(
      tx,
    );
    await sql`UPDATE deployment_statuses SET org_id = ${to}::uuid
      WHERE deployment_id IN (SELECT id FROM deployments WHERE repo_id = ANY(${repo_ids}::uuid[])) AND org_id <> ${to}::uuid`.execute(
      tx,
    );
    await sql`UPDATE webhook_deliveries SET org_id = ${to}::uuid WHERE delivery_id = ANY(${delivery_ids}::text[]) AND org_id <> ${to}::uuid`.execute(
      tx,
    );

    moved.remap_id = newId();
    await audit.record(tx, null, null, "org.remap", inst.id, {
      remap_id: moved.remap_id,
      from_org: inst.org_id,
      to_org: to,
      repos: repo_ids.length,
      deliveries: delivery_ids.length,
    });
    return moved;
  });
}

/**
 * Second transaction, after ClickHouse holds the moved rows: queues the rebuilds in the new org (facts_sync re-copies the moved
 * Postgres rows because their `updated_at` moved; attribution and PR facts come from their own jobs) and writes `org.remap_done`,
 * so a rerun after a crash queues them exactly once and a finished remap queues nothing.
 */
async function queueRebuilds(stores: Stores, moved: Moved, to: Uuid, remap_id: string): Promise<void> {
  const now = stores.clock.now();
  const { repo_ids } = moved;
  await db.withPlatform(stores, async (tx) => {
    const commits = await sql<{ repo_id: string; commit_sha: string }>`
      SELECT repo_id, commit_sha FROM repo_commits WHERE repo_id = ANY(${repo_ids}::uuid[]) AND landed`.execute(
      tx,
    );
    await enqueueMany(
      tx,
      to,
      "attribution_fact",
      commits.rows.map((c) => {
        const j = jobs.newJob.attributionFact(c.repo_id, c.commit_sha);
        return { key: j.dedupe_key ?? "", payload: JSON.stringify(j.payload) };
      }),
      now,
    );
    const prs = (
      await sql<{ id: Uuid; state: string; head_sha: string | null }>`
        SELECT id, state, head_sha FROM pull_requests WHERE repo_id = ANY(${repo_ids}::uuid[])`.execute(tx)
    ).rows;
    await enqueueMany(
      tx,
      to,
      "pr_final",
      prs
        .filter((p) => p.state !== "open")
        .map((p) => {
          const j = jobs.newJob.prFinal(p.id);
          return { key: j.dedupe_key ?? "", payload: JSON.stringify(j.payload) };
        }),
      now,
    );
    await enqueueMany(
      tx,
      to,
      "pr_snapshot",
      prs.flatMap((p) => {
        if (p.state !== "open" || p.head_sha === null) {
          return [];
        }
        const j = jobs.newJob.prSnapshot(p.id, p.head_sha);
        return [{ key: j.dedupe_key ?? "", payload: JSON.stringify(j.payload) }];
      }),
      now,
    );
    await jobs.enqueue(tx, null, jobs.newJob.factsSync(), now);
    await audit.record(tx, null, null, "org.remap_done", moved.installation.id, { remap_id, to_org: to });
  });
}

async function deleteWhere(
  stores: Stores,
  table: string,
  where: string,
  params: Record<string, unknown>,
): Promise<void> {
  await stores.ch.command({
    query: `DELETE FROM gitai.${table} WHERE ${where}`,
    query_params: params,
    clickhouse_settings: { mutations_sync: "2" },
  });
}

async function moveClickhouse(stores: Stores, moved: Moved, to: Uuid): Promise<void> {
  if (moved.repo_ids.length === 0) {
    return;
  }
  const ids = { to, ids: moved.repo_ids };
  const byId = "org_id != {to:UUID} AND repo_id IN {ids:Array(UUID)}";
  for (const table of CH_REBUILT) {
    await deleteWhere(stores, table, byId, ids);
  }
  for (const table of CH_COPIED_BY_ID) {
    await stores.ch.command({
      query: `INSERT INTO gitai.${table} SELECT * REPLACE ({to:UUID} AS org_id) FROM gitai.${table} WHERE ${byId}`,
      query_params: ids,
    });
    await deleteWhere(stores, table, byId, ids);
  }
  for (const { table, extra } of CH_COPIED_BY_URL) {
    const rs = await stores.ch.query({
      query: `SELECT DISTINCT repo_url FROM gitai.${table} WHERE org_id != {to:UUID} AND repo_url != '' ${extra}`,
      query_params: { to },
      format: "JSONEachRow",
    });
    const seen = z.array(z.object({ repo_url: z.string() })).parse(await rs.json());
    const urls = seen
      .map((r) => r.repo_url)
      .filter((u) => moved.url_keys.has(urlKey(normalizeRepoUrl(u) ?? u)));
    if (urls.length === 0) {
      continue;
    }
    const byUrl = `org_id != {to:UUID} AND repo_url IN {urls:Array(String)} ${extra}`;
    await stores.ch.command({
      query: `INSERT INTO gitai.${table} SELECT * REPLACE ({to:UUID} AS org_id) FROM gitai.${table} WHERE ${byUrl}`,
      query_params: { to, urls },
    });
    await deleteWhere(stores, table, byUrl, { to, urls });
  }
}

export const handler: JobHandler = {
  kind: "org_remap",
  async run(ctx, payload) {
    const parsed = payloadSchema.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid payload" };
    }
    const { installation_id, to_org } = parsed.data;
    const moved = await movePostgres(ctx.stores, installation_id, to_org);
    if (typeof moved === "string") {
      return { kind: "fail", reason: moved };
    }
    await moveClickhouse(ctx.stores, moved, to_org);
    if (moved.remap_id !== null) {
      await queueRebuilds(ctx.stores, moved, to_org, moved.remap_id);
    }
    ctx.log.info(
      {
        installation_id,
        to_org,
        from_org: moved.installation.from_org,
        repos: moved.repo_ids.length,
        changed: moved.changed,
      },
      "org_remap done",
    );
    return { kind: "done" };
  },
};
