// Owned by T14. The notes repository (09 section 5.3): the one way other components read attribution notes.
// Every read goes through the security-definer function `note_for_commit` (migration 1401), so a note an uploader
// stored under their home org is found for the org of the repo's commit as well (09 section 10 G34 item 6, G36
// item 9, SPECS ORG-005). `tx` comes from `withOrg` or `withPlatform`.
import { sql } from "kysely";
import type { Tx } from "./db/index.js";
import type { Uuid } from "./ids.js";

export interface NoteRange {
  file_path: string;
  session_key: string;
  start_line: number;
  end_line: number;
}

export interface NoteSessionRow {
  session_key: string;
  agent: string | null;
  model: string | null;
  external_session_id: string | null;
  human_author: string | null;
}

/** The current note content for `sha` as `org` sees it (D9 precedence across orgs), or null when there is none. */
export async function currentNote(tx: Tx, org: Uuid, sha: string): Promise<string | null> {
  const r = await sql<{
    content: string | null;
  }>`SELECT h.content FROM note_for_commit(${org}::uuid, ${sha}) h`.execute(tx);
  return r.rows[0]?.content ?? null;
}

/** null = no note at all; [] = a note exists with no AI lines (a human-only commit, D38) or it failed to parse. */
export async function currentRanges(tx: Tx, org: Uuid, sha: string): Promise<NoteRange[] | null> {
  if (!(await hasNote(tx, org, sha))) {
    return null;
  }
  const r = await sql<NoteRange>`SELECT file_path, session_key, start_line, end_line
    FROM note_ranges_for_commit(${org}::uuid, ${sha})`.execute(tx);
  return r.rows;
}

export async function sessions(tx: Tx, org: Uuid, sha: string): Promise<NoteSessionRow[]> {
  const r = await sql<NoteSessionRow>`SELECT session_key, agent, model, external_session_id, human_author
    FROM note_sessions_for_commit(${org}::uuid, ${sha})`.execute(tx);
  return r.rows;
}

/** `note_for_commit(org, sha) IS NOT NULL` (09 section 10 G36 item 9). */
export async function hasNote(tx: Tx, org: Uuid, sha: string): Promise<boolean> {
  const r = await sql<{
    found: boolean;
  }>`SELECT note_for_commit(${org}::uuid, ${sha}) IS NOT NULL AS found`.execute(tx);
  return r.rows[0]?.found === true;
}

interface Hit {
  sha: string;
  content: string;
  created_at: Date;
  server_wins: boolean;
}

/**
 * The notes `caller_orgs` may read (09 section 10 G34 item 6): for each SHA `note_for_commit` of every org in
 * `caller_orgs`, the winner across orgs by D9 (a platform-created commit's `server_reconcile` version, else the newest).
 * Keys are the SHAs exactly as asked (NOT-005); unknown SHAs are absent.
 */
export async function readMany(tx: Tx, caller_orgs: Uuid[], shas: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (caller_orgs.length === 0 || shas.length === 0) {
    return out;
  }
  const r = await sql<Hit>`
    SELECT s.sha, h.content, h.created_at, (h.platform_created AND h.source = 'server_reconcile') AS server_wins
    FROM unnest(${shas}::text[]) AS s(sha)
    CROSS JOIN unnest(${caller_orgs}::uuid[]) WITH ORDINALITY AS o(org, n)
    CROSS JOIN LATERAL note_for_commit(o.org, s.sha) h
    WHERE h.org_id IS NOT NULL
    ORDER BY o.n`.execute(tx);
  const best = new Map<string, Hit>();
  for (const hit of r.rows) {
    const held = best.get(hit.sha);
    if (
      held === undefined ||
      (hit.server_wins && !held.server_wins) ||
      (hit.server_wins === held.server_wins && hit.created_at.getTime() > held.created_at.getTime())
    ) {
      best.set(hit.sha, hit);
    }
  }
  for (const [sha, hit] of best) {
    out[sha] = hit.content;
  }
  return out;
}
