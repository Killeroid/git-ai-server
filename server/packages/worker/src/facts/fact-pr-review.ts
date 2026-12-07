// `pr_reviews` -> `fact_pr_review` (T30 step 5). `comment_count` is counted in Postgres, so a review is re-copied when one of
// its comments changes or when its PR is touched (a comment deleted, G15). `ai_share_at_review` is the AI share of the
// `fact_pr_snapshot` rows (T33) of the reviewed commit, read from ClickHouse at copy time: NULL while there is no snapshot.
import { db } from "@gitai/core";
import { sql } from "kysely";
import {
  chDate,
  chQueryIn,
  chTime,
  keyset,
  type Cursor,
  type FactsCtx,
  type Page,
  type Source,
} from "./common.js";

interface ReviewRow {
  org_id: string;
  repo_id: string;
  pr_id: string;
  github_review_id: string;
  reviewer_person_id: string | null;
  state: string;
  commit_id: string | null;
  submitted_at: Date | null;
  comment_count: number;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const rows = await db.withPlatform(ctx.stores, async (tx) => {
    const inner = sql`SELECT r.org_id, p.repo_id, r.pr_id, r.github_review_id, ga.person_id AS reviewer_person_id,
        r.state, r.commit_id, r.submitted_at, COALESCE(cm.n, 0) AS comment_count,
        GREATEST(r.updated_at, p.updated_at, ga.updated_at, cm.m) AS eff, r.github_review_id::text AS k
      FROM pr_reviews r
      JOIN pull_requests p ON p.id = r.pr_id
      LEFT JOIN github_accounts ga ON ga.github_user_id = r.reviewer_github_user_id
      LEFT JOIN LATERAL (SELECT count(*)::int AS n, max(c.updated_at) AS m FROM pr_review_comments c
        WHERE c.review_id = r.github_review_id) cm ON true`;
    return (await keyset<ReviewRow>(inner, after, limit).execute(tx)).rows;
  });
  const shares = new Map<string, number>();
  const prs = [...new Set(rows.filter((r) => r.commit_id !== null).map((r) => r.pr_id))];
  if (prs.length > 0) {
    const found = await chQueryIn<{ pr: string; head_sha: string; share: number | null }>(
      ctx,
      `SELECT toString(pr_id) AS pr, head_sha, sum(ai_lines) / nullIf(sum(ai_lines + human_lines), 0) AS share
       FROM fact_pr_snapshot FINAL WHERE org_id IN {orgs:Array(UUID)} AND pr_id IN {prs:Array(UUID)}
       GROUP BY pr_id, head_sha`,
      "prs",
      prs,
      { orgs: [...new Set(rows.map((r) => r.org_id))] },
    );
    for (const f of found) {
      if (f.share !== null) {
        shares.set(`${f.pr}/${f.head_sha}`, f.share);
      }
    }
  }
  const synced_at = ctx.stores.clock.now().toISOString();
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    pr_id: r.pr_id,
    review_id: r.github_review_id,
    reviewer_person_id: r.reviewer_person_id,
    state: r.state,
    submitted_at: chDate(r.submitted_at),
    comment_count: r.comment_count,
    ai_share_at_review: r.commit_id === null ? null : (shares.get(`${r.pr_id}/${r.commit_id}`) ?? null),
    updated_at: chTime(r.vts),
    synced_at,
  }));
  return { keys: rows, inserts: [{ table: "fact_pr_review", rows: out }], deletes: [] };
}

export const prReviews: Source = { name: "pr_reviews", page };
