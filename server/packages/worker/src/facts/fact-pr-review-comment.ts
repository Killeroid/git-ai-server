// `pr_review_comments` -> `fact_pr_review_comment` (T30 step 6). `agent` and `model` come from the note session the comment
// targets, matched on commit and session key without an org condition: the note may sit under its uploader's org (G36 item 9).
// A comment deleted in Postgres is removed from ClickHouse when its PR is re-copied (T25 touches the PR, 09 section 10 G15).
import { db } from "@gitai/core";
import { sql } from "kysely";
import {
  chDate,
  chQueryIn,
  chTime,
  keyset,
  slices,
  type Cursor,
  type Deletion,
  type FactsCtx,
  type Page,
  type Source,
} from "./common.js";

interface CommentRow {
  org_id: string;
  repo_id: string;
  pr_id: string;
  github_comment_id: string;
  author_person_id: string | null;
  github_created_at: Date;
  target_kind: string;
  target_session_key: string;
  agent: string;
  model: string;
  is_reply: boolean;
  thread_resolved: boolean;
}

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const rows = await db.withPlatform(ctx.stores, async (tx) => {
    const inner = sql`SELECT c.org_id, p.repo_id, c.pr_id, c.github_comment_id, ga.person_id AS author_person_id,
        c.github_created_at, COALESCE(c.target_kind, '') AS target_kind, COALESCE(c.target_session_key, '') AS target_session_key,
        COALESCE(ns.agent, '') AS agent, COALESCE(ns.model, '') AS model, (c.in_reply_to IS NOT NULL) AS is_reply,
        COALESCE(t.resolved, false) AS thread_resolved,
        GREATEST(c.updated_at, ga.updated_at, t.updated_at, ns.updated_at) AS eff, c.github_comment_id::text AS k
      FROM pr_review_comments c
      JOIN pull_requests p ON p.id = c.pr_id
      LEFT JOIN github_accounts ga ON ga.github_user_id = c.author_github_user_id
      LEFT JOIN pr_review_threads t ON t.github_thread_id = c.thread_id
      LEFT JOIN LATERAL (
        SELECT s.agent, s.model, s.updated_at FROM note_sessions s
        WHERE s.commit_sha = c.target_origin_commit AND s.session_key = c.target_session_key
        ORDER BY (s.org_id = c.org_id) DESC, s.updated_at DESC LIMIT 1) ns ON true`;
    return (await keyset<CommentRow>(inner, after, limit).execute(tx)).rows;
  });
  const synced_at = ctx.stores.clock.now().toISOString();
  const out = rows.map((r) => ({
    org_id: r.org_id,
    repo_id: r.repo_id,
    pr_id: r.pr_id,
    comment_id: r.github_comment_id,
    author_person_id: r.author_person_id,
    created_at: chDate(r.github_created_at),
    target_kind: r.target_kind,
    target_session_key: r.target_session_key,
    agent: r.agent,
    model: r.model,
    is_reply: r.is_reply ? 1 : 0,
    thread_resolved: r.thread_resolved ? 1 : 0,
    updated_at: chTime(r.vts),
    synced_at,
  }));
  return { keys: rows, inserts: [{ table: "fact_pr_review_comment", rows: out }], deletes: [] };
}

export const prReviewComments: Source = { name: "pr_review_comments", page };

/**
 * For PRs being re-copied: the comments ClickHouse still holds that Postgres no longer has, as lightweight deletes
 * (the engine has no `is_deleted`). Reads ClickHouse only to find what to remove, never to decide what to copy.
 */
export async function staleCommentDeletes(
  ctx: FactsCtx,
  prs: readonly { id: string; org_id: string }[],
): Promise<Deletion[]> {
  if (prs.length === 0) {
    return [];
  }
  const ids = prs.map((p) => p.id);
  const held = await chQueryIn<{ org: string; cid: string }>(
    ctx,
    "SELECT toString(org_id) AS org, toString(comment_id) AS cid FROM fact_pr_review_comment FINAL WHERE org_id IN {orgs:Array(UUID)} AND pr_id IN {ids:Array(UUID)}",
    "ids",
    ids,
    { orgs: [...new Set(prs.map((p) => p.org_id))] },
  );
  if (held.length === 0) {
    return [];
  }
  const { rows } = await db.withPlatform(ctx.stores, (tx) =>
    sql<{ comment_id: string }>`SELECT github_comment_id::text AS comment_id FROM pr_review_comments
      WHERE pr_id = ANY(${ids}::uuid[])`.execute(tx),
  );
  const present = new Set(rows.map((r) => r.comment_id));
  const gone = new Map<string, string[]>();
  for (const h of held) {
    if (!present.has(h.cid)) {
      gone.set(h.org, [...(gone.get(h.org) ?? []), h.cid]);
    }
  }
  return [...gone].flatMap(([org, comments]) =>
    slices(comments).map((ids) => ({
      sql: "DELETE FROM fact_pr_review_comment WHERE org_id = {org:UUID} AND toString(comment_id) IN {ids:Array(String)}",
      params: { org, ids },
    })),
  );
}
