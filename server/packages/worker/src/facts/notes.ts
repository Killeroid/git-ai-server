// `notes` -> ClickHouse `note_sessions` and `note_ranges` (T30 step 8). A changed note (one watermark row per `notes` row)
// re-copies the current sessions and ranges of its commit; keys ClickHouse still holds that Postgres no longer has (a new
// version with fewer ranges) get a tombstone (`is_deleted = 1`) one version newer than the row they remove. Note text
// (`notes.content`, `note_versions`) and the prompt hash are never read.
import { db } from "@gitai/core";
import { sql } from "kysely";
import {
  chQuery,
  chTime,
  pgNowMs,
  keyset,
  tsText,
  type Cursor,
  type FactsCtx,
  type Insert,
  type Page,
  type Source,
} from "./common.js";

/** Commits handled together (T30 step 8). */
const GROUP = 500;

interface NoteKey {
  org_id: string;
  commit_sha: string;
}
interface SessionRow extends NoteKey {
  session_key: string;
  agent: string;
  model: string;
  external_session_id: string;
  human_author: string;
  ts: string;
}
interface RangeRow extends NoteKey {
  file_path: string;
  session_key: string;
  start_line: number;
  end_line: number;
  ts: string;
}
interface HeldKey extends NoteKey {
  session_key: string;
  file_path?: string;
  start_line?: number;
  u: string;
}

const sessionId = (r: { org_id: string; commit_sha: string; session_key: string }): string =>
  JSON.stringify([r.org_id, r.commit_sha, r.session_key]);
const rangeId = (r: {
  org_id: string;
  commit_sha: string;
  session_key: string;
  file_path: string;
  start_line: number;
}): string => JSON.stringify([r.org_id, r.commit_sha, r.file_path, r.session_key, r.start_line]);

async function page(ctx: FactsCtx, after: Cursor, limit: number): Promise<Page> {
  const { keys, sessions, ranges } = await db.withPlatform(ctx.stores, async (tx) => {
    const inner = sql`SELECT n.org_id, n.commit_sha, n.updated_at AS eff, n.org_id::text || '/' || n.commit_sha AS k FROM notes n`;
    const keys = (await keyset<NoteKey>(inner, after, limit).execute(tx)).rows;
    const orgs = keys.map((k) => k.org_id);
    const shas = keys.map((k) => k.commit_sha);
    const sessions = (
      await sql<SessionRow>`SELECT s.org_id, s.commit_sha, s.session_key, COALESCE(s.agent, '') AS agent,
          COALESCE(s.model, '') AS model, COALESCE(s.external_session_id, '') AS external_session_id,
          COALESCE(s.human_author, '') AS human_author, ${tsText(sql`GREATEST(s.updated_at, clock_timestamp())`)} AS ts
        FROM note_sessions s JOIN unnest(${orgs}::uuid[], ${shas}::text[]) AS g(org_id, commit_sha)
          ON g.org_id = s.org_id AND g.commit_sha = s.commit_sha`.execute(tx)
    ).rows;
    const ranges = (
      await sql<RangeRow>`SELECT r.org_id, r.commit_sha, r.file_path, r.session_key, r.start_line, r.end_line,
          ${tsText(sql`GREATEST(r.updated_at, clock_timestamp())`)} AS ts
        FROM note_ranges r JOIN unnest(${orgs}::uuid[], ${shas}::text[]) AS g(org_id, commit_sha)
          ON g.org_id = r.org_id AND g.commit_sha = r.commit_sha`.execute(tx)
    ).rows;
    return { keys, sessions, ranges };
  });
  const shas = [...new Set(keys.map((k) => k.commit_sha))];
  const wanted = new Set(keys.map((k) => `${k.org_id}/${k.commit_sha}`));
  const pgNow = shas.length > 0 ? await pgNowMs(ctx) : 0;
  const tombstoneAt = (held: HeldKey): string => new Date(Math.max(pgNow, Number(held.u) + 1)).toISOString();
  const inserts: Insert[] = [
    {
      table: "note_sessions",
      rows: sessions.map((r) => ({
        org_id: r.org_id,
        commit_sha: r.commit_sha,
        session_key: r.session_key,
        agent: r.agent,
        model: r.model,
        external_session_id: r.external_session_id,
        human_author: r.human_author,
        updated_at: chTime(r.ts),
        is_deleted: 0,
      })),
    },
    {
      table: "note_ranges",
      rows: ranges.map((r) => ({
        org_id: r.org_id,
        commit_sha: r.commit_sha,
        file_path: r.file_path,
        session_key: r.session_key,
        start_line: r.start_line,
        end_line: r.end_line,
        updated_at: chTime(r.ts),
        is_deleted: 0,
      })),
    },
  ];
  if (shas.length > 0) {
    const liveSessions = new Set(sessions.map(sessionId));
    const heldSessions = await chQuery<HeldKey>(
      ctx,
      `SELECT toString(org_id) AS org_id, commit_sha, session_key, toString(toUnixTimestamp64Milli(updated_at)) AS u
       FROM note_sessions FINAL WHERE commit_sha IN {shas:Array(String)}`,
      { shas },
    );
    const liveRanges = new Set(ranges.map(rangeId));
    const heldRanges = await chQuery<HeldKey>(
      ctx,
      `SELECT toString(org_id) AS org_id, commit_sha, session_key, file_path, start_line,
         toString(toUnixTimestamp64Milli(updated_at)) AS u
       FROM note_ranges FINAL WHERE commit_sha IN {shas:Array(String)}`,
      { shas },
    );
    const goneSessions = heldSessions.filter(
      (h) => wanted.has(`${h.org_id}/${h.commit_sha}`) && !liveSessions.has(sessionId(h)),
    );
    const goneRanges = heldRanges.filter(
      (h) =>
        wanted.has(`${h.org_id}/${h.commit_sha}`) &&
        h.file_path !== undefined &&
        h.start_line !== undefined &&
        !liveRanges.has(rangeId({ ...h, file_path: h.file_path, start_line: h.start_line })),
    );
    inserts[0]?.rows.push(
      ...goneSessions.map((h) => ({
        org_id: h.org_id,
        commit_sha: h.commit_sha,
        session_key: h.session_key,
        updated_at: tombstoneAt(h),
        is_deleted: 1,
      })),
    );
    inserts[1]?.rows.push(
      ...goneRanges.map((h) => ({
        org_id: h.org_id,
        commit_sha: h.commit_sha,
        file_path: h.file_path,
        session_key: h.session_key,
        start_line: h.start_line,
        updated_at: tombstoneAt(h),
        is_deleted: 1,
      })),
    );
  }
  return { keys, inserts, deletes: [] };
}

export const notes: Source = { name: "notes", max_page: GROUP, page };
