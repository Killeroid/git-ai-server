// `repo_commits` -> ClickHouse `repo_commits` (T30 step 8): a copy for Cube joins, carrying `landed_at`, `tracking` and
// `in_production_at` (PRD-012). Only the columns of T04's ClickHouse table are copied: no subject, trailers or committer email.
import { db } from "@gitai/core";
import { sql } from "kysely";
import { chDate, chTime, keyset, type Cursor, type FactsCtx, type Page, type Source } from "./common.js";

interface CommitRow {
  org_id: string;
  repo_id: string;
  commit_sha: string;
  author_email: string;
  author_person_id: string | null;
  authored_at: Date | null;
  committed_at: Date | null;
  parent_count: number;
  landed: boolean;
  landed_at: Date | null;
  created_by_platform: boolean;
  tracking: string;
  tracking_source: string;
  bot_identity: string;
  in_production_at: Date | null;
  first_pushed_at: Date | null;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const rows = await db.withPlatform(ctx.stores, async (tx) => {
    const inner = sql`SELECT rc.org_id, rc.repo_id, rc.commit_sha, COALESCE(rc.author_email, '') AS author_email,
        rc.author_person_id, rc.authored_at, rc.committed_at, COALESCE(rc.parent_count, 0) AS parent_count, rc.landed,
        rc.landed_at, rc.created_by_platform, rc.tracking, COALESCE(rc.tracking_source, '') AS tracking_source,
        COALESCE(rc.bot_identity, '') AS bot_identity, rc.in_production_at, rc.first_pushed_at,
        rc.updated_at AS eff, rc.org_id::text || '/' || rc.repo_id::text || '/' || rc.commit_sha AS k
      FROM repo_commits rc`;
    return (await keyset<CommitRow>(inner, after, limit).execute(tx)).rows;
  });
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    commit_sha: r.commit_sha,
    author_email: r.author_email,
    author_person_id: r.author_person_id,
    authored_at: chDate(r.authored_at),
    committed_at: chDate(r.committed_at),
    parent_count: r.parent_count,
    landed: r.landed ? 1 : 0,
    landed_at: chDate(r.landed_at),
    created_by_platform: r.created_by_platform ? 1 : 0,
    tracking: r.tracking,
    tracking_source: r.tracking_source,
    bot_identity: r.bot_identity,
    in_production_at: chDate(r.in_production_at),
    first_pushed_at: chDate(r.first_pushed_at),
    updated_at: chTime(r.vts),
    is_deleted: 0,
  }));
  return { keys: rows, inserts: [{ table: "repo_commits", rows: out }], deletes: [] };
}

export const repoCommits: Source = { name: "repo_commits", page };
