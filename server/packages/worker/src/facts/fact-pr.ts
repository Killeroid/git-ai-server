// `pull_requests` -> `fact_pr` (T30 step 4, 07 M22). One row per PR. The row is re-copied when the PR, one of its events,
// reviews or check runs, or the GitHub account link of its author changes (`eff`), and it carries the review and CI counts.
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
import { draftSeconds, type DraftEvent } from "./draft-seconds.js";
import { staleCommentDeletes } from "./fact-pr-review-comment.js";

interface PrRow {
  id: string;
  org_id: string;
  repo_id: string;
  number: number;
  author_person_id: string | null;
  state: string;
  merge_method: string;
  draft: boolean;
  opened_at: Date;
  first_commit_at: Date | null;
  ready_for_review_at: Date | null;
  first_review_at: Date | null;
  approved_at: Date | null;
  merged_at: Date | null;
  closed_at: Date | null;
  additions: number;
  deletions: number;
  ai_share_landed: number | null;
  ai_share_peak: number | null;
  landed_lines: number | null;
  landed_ai_lines: number | null;
  review_rounds: number;
  ci_failures: number;
  ci_reruns: number;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const { rows, events } = await db.withPlatform(ctx.stores, async (tx) => {
    // ai_share_* and landed_* come from T34's migration; they are copied as soon as the columns exist (09 section 10 E3).
    const cols = await columnsOf(tx, "pull_requests");
    const inner = sql`SELECT p.id, p.org_id, p.repo_id, p.number, COALESCE(ga.person_id, p.author_person_id) AS author_person_id,
        p.state, COALESCE(p.merge_method, '') AS merge_method, p.draft, p.opened_at, p.first_commit_at,
        p.ready_for_review_at, p.first_review_at, p.approved_at, p.merged_at, p.closed_at,
        COALESCE(p.additions, 0) AS additions, COALESCE(p.deletions, 0) AS deletions,
        ${optionalColumn(cols, "p", "ai_share_landed", "float8")} AS ai_share_landed,
        ${optionalColumn(cols, "p", "ai_share_peak", "float8")} AS ai_share_peak,
        ${optionalColumn(cols, "p", "landed_lines", "int")} AS landed_lines,
        ${optionalColumn(cols, "p", "landed_ai_lines", "int")} AS landed_ai_lines,
        (SELECT count(*)::int FROM pr_reviews r WHERE r.pr_id = p.id AND r.state = 'changes_requested') + 1 AS review_rounds,
        COALESCE(ck.failures, 0) AS ci_failures, COALESCE(ck.reruns, 0) AS ci_reruns,
        GREATEST(p.updated_at, ga.updated_at, ev.m, rv.m, ck.m, pcm.m) AS eff, p.id::text AS k
      FROM pull_requests p
      LEFT JOIN github_accounts ga ON ga.github_user_id = p.author_github_user_id
      LEFT JOIN LATERAL (SELECT max(e.updated_at) AS m FROM pr_events e WHERE e.pr_id = p.id) ev ON true
      LEFT JOIN LATERAL (SELECT max(r.updated_at) AS m FROM pr_reviews r WHERE r.pr_id = p.id) rv ON true
      LEFT JOIN LATERAL (SELECT max(pc.updated_at) AS m FROM pr_commits pc WHERE pc.pr_id = p.id) pcm ON true
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE c.conclusion = 'failure')::int AS failures,
               count(*) FILTER (WHERE c.run_attempt > 1)::int AS reruns, max(c.updated_at) AS m
        FROM check_runs c
        WHERE c.repo_id = p.repo_id AND c.head_sha IN (SELECT pc.commit_sha FROM pr_commits pc WHERE pc.pr_id = p.id)) ck ON true`;
    const rows = (await keyset<PrRow>(inner, after, limit).execute(tx)).rows;
    const ids = rows.map((r) => r.id);
    const events = (
      await sql<DraftEvent & { pr_id: string }>`SELECT pr_id, action, occurred_at FROM pr_events
        WHERE pr_id = ANY(${ids}::uuid[]) AND action IN ('opened', 'ready_for_review', 'converted_to_draft', 'closed')
        ORDER BY pr_id, occurred_at`.execute(tx)
    ).rows;
    return { rows, events };
  });
  const byPr = new Map<string, DraftEvent[]>();
  for (const e of events) {
    const list = byPr.get(e.pr_id) ?? [];
    list.push(e);
    byPr.set(e.pr_id, list);
  }
  const now = ctx.stores.clock.now();
  const synced_at = now.toISOString();
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    pr_id: r.id,
    number: r.number,
    author_person_id: r.author_person_id,
    state: r.state,
    merge_method: r.merge_method,
    draft_seconds: draftSeconds(byPr.get(r.id) ?? [], r, now),
    opened_at: chDate(r.opened_at),
    first_commit_at: chDate(r.first_commit_at),
    ready_for_review_at: chDate(r.ready_for_review_at),
    first_review_at: chDate(r.first_review_at),
    approved_at: chDate(r.approved_at),
    merged_at: chDate(r.merged_at),
    closed_at: chDate(r.closed_at),
    additions: r.additions,
    deletions: r.deletions,
    ai_share_landed: r.ai_share_landed,
    ai_share_peak: r.ai_share_peak,
    landed_lines: r.landed_lines,
    landed_ai_lines: r.landed_ai_lines,
    review_rounds: r.review_rounds,
    ci_failures: r.ci_failures,
    ci_reruns: r.ci_reruns,
    updated_at: chTime(r.vts),
    synced_at,
  }));
  return {
    keys: rows,
    inserts: [{ table: "fact_pr", rows: out }],
    deletes: await staleCommentDeletes(ctx, rows),
  };
}

export const pullRequests: Source = { name: "pull_requests", page };
