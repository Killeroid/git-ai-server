// Owned by T50 (09 section 6.2, 10 G40 items 1 to 3). `cost_allocation {}` (per org, every 3600 s): builds
// `fact_session_cost` (API-equivalent cost per git-ai session and model, SPECS MET-047) and splits each session's cost
// and tokens over the commits whose current note lists it, by the session's AI lines per commit, into `fact_commit_cost`
// (M34, M35). Claude Code cost comes from `fact_cc_cost` (joined to the git-ai session by OTL-017's key), the other
// agents' from `fact_token_usage`; never both for one agent (OTL-015). Idempotent: only rows that differ from what is
// stored are written, and rows that no longer apply are deleted.
import { claudeSessionKey } from "@gitai/compat";
import { ch, db, settings, type Stores, type Tx, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

const DAY_MS = 24 * 3600 * 1000;
const CHUNK = 1_000;
/** Claude Code's cost is read from OTel only (SPECS OTL-015), so its git-ai token usage is never priced as well. */
const OTEL_COST_TOOLS = ["claude", "claude_code", "claude-code"];
const CLAUDE_TOOL = "claude";

const payload = z.object({}).strict();

/** `YYYY-MM-DD HH:MM:SS.mmm` in UTC, the form ClickHouse reads for a `DateTime64(3, 'UTC')`. */
export const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

const num = z.coerce.number();

const ccRow = z.object({
  session_id: z.string(),
  model: z.string(),
  who: z.string(),
  cost_usd: num,
  input_tokens: num,
  output_tokens: num,
  cache_read_tokens: num,
  cache_creation_tokens: num,
  first_ts: z.string(),
  last_ts: z.string(),
});

const tokenRow = z.object({
  session_id: z.string(),
  ext_id: z.string(),
  model: z.string(),
  agent: z.string(),
  person: z.string().nullable(),
  cost_micro_usd: num,
  input_tokens: num,
  output_tokens: num,
  cache_read_tokens: num,
  cache_creation_tokens: num,
  first_ts: z.string(),
  last_ts: z.string(),
});

/** One row of `fact_session_cost` without `org_id` and `computed_at`. */
export interface SessionCost {
  session_key: string;
  external_session_id: string;
  person_id: string | null;
  tool: string;
  model: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  first_ts: string;
  last_ts: string;
}

/** One row of `fact_commit_cost` without `org_id` and `computed_at`. */
export interface CommitCost {
  repo_id: string;
  commit_sha: string;
  pr_id: string | null;
  session_key: string;
  model: string;
  share: number;
  cost_usd: number;
  tokens: number;
  landed: 0 | 1;
}

const chunks = <T>(xs: readonly T[], size = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) {
    out.push(xs.slice(i, i + size));
  }
  return out;
};

/** `total` split into integers in proportion to `weights` (largest remainder, ties to the lower index), summing exactly. */
export function splitInteger(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    return weights.map(() => 0);
  }
  const exact = weights.map((w) => (total * w) / sum);
  const out = exact.map((x) => Math.floor(x));
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) {
      break;
    }
    out[i] = (out[i] ?? 0) + 1;
    left -= 1;
  }
  return out;
}

/** AI lines of one session in one commit's current note. */
export interface SessionCommitLines {
  session_key: string;
  commit_sha: string;
  lines: number;
}

/** A commit the sessions' notes touch: its repo (when known), whether it landed and the PR it belongs to. */
export interface CommitInfo {
  repo_id: string | null;
  landed: boolean;
  pr_id: string | null;
  /** PRs whose `pr_landed_commits` list this commit (a merge commit PR's originals, a squash or rebase PR's new commits). */
  landed_prs: string[];
  /** Merged PRs that have this commit among their own commits (`pr_commits`): the originals of a squash or rebase. */
  merged_prs: string[];
}

/**
 * G40 item 2 (pure; see T50-q2 for the squash and rebase refinement): each (session, model) cost row is split over the session's commits in proportion to its AI lines;
 * tokens are split the same way with whole numbers. A commit whose repo is not known yet (`repo_id` null) keeps its share
 * out of the output, so cost is never given to a commit that cannot be placed. A session with no lines has no rows.
 */
export function allocate(
  sessions: readonly SessionCost[],
  lines: readonly SessionCommitLines[],
  commits: ReadonlyMap<string, CommitInfo>,
): CommitCost[] {
  const bySession = new Map<string, SessionCommitLines[]>();
  for (const l of lines) {
    if (l.lines > 0) {
      bySession.set(l.session_key, [...(bySession.get(l.session_key) ?? []), l]);
    }
  }
  const out: CommitCost[] = [];
  for (const s of sessions) {
    const all = (bySession.get(s.session_key) ?? []).sort((a, b) => (a.commit_sha < b.commit_sha ? -1 : 1));
    // PRs through which some commit of this session landed
    const landedThrough = new Set(all.flatMap((l) => commits.get(l.commit_sha)?.landed_prs ?? []));
    // a squash or rebase leaves the PR's original commits (with their notes) next to the landed ones: the same lines, so
    // they are left out when a landed commit of the PR carries the session (T50-q2 item 1)
    const mine = all.filter((l) => {
      const c = commits.get(l.commit_sha);
      return !(
        c !== undefined &&
        !c.landed &&
        c.landed_prs.length === 0 &&
        c.merged_prs.some((p) => landedThrough.has(p))
      );
    });
    const total = mine.reduce((a, l) => a + l.lines, 0);
    if (total === 0) {
      continue;
    }
    const tokens = s.input_tokens + s.output_tokens + s.cache_read_tokens + s.cache_creation_tokens;
    const parts = splitInteger(
      tokens,
      mine.map((l) => l.lines),
    );
    mine.forEach((l, i) => {
      const c = commits.get(l.commit_sha);
      if (c === undefined || c.repo_id === null) {
        return;
      }
      const share = l.lines / total;
      out.push({
        repo_id: c.repo_id,
        commit_sha: l.commit_sha,
        pr_id: c.pr_id,
        session_key: s.session_key,
        model: s.model,
        share,
        cost_usd: s.cost_usd * share,
        tokens: parts[i] ?? 0,
        landed: c.landed ? 1 : 0,
      });
    });
  }
  return out;
}

// ---- reading the sources ---------------------------------------------------------------------------------------------

interface NoteSession {
  session_key: string;
  external_session_id: string | null;
  agent: string | null;
}

/** Sessions of notes written, or of commits changed, since `since`: their cost is recomputed whatever its age. */
async function recentNoteSessions(tx: Tx, org: Uuid, since: Date): Promise<NoteSession[]> {
  const r = await sql<NoteSession>`
    SELECT DISTINCT ns.session_key, ns.external_session_id, ns.agent FROM note_sessions ns
    WHERE ns.org_id = ${org} AND ns.session_key NOT LIKE 'h\\_%' AND (ns.updated_at >= ${since}
      OR EXISTS (SELECT 1 FROM repo_commits rc WHERE rc.org_id = ns.org_id AND rc.commit_sha = ns.commit_sha
                 AND rc.updated_at >= ${since}))`.execute(tx);
  return r.rows;
}

/** The notes' session rows for Claude Code sessions (by OTel `session.id`) the cost facts name. */
async function noteSessionsByExternalId(tx: Tx, org: Uuid, ids: string[]): Promise<NoteSession[]> {
  const out: NoteSession[] = [];
  for (const part of chunks(ids)) {
    const r = await sql<NoteSession>`
      SELECT DISTINCT session_key, external_session_id, agent FROM note_sessions
      WHERE org_id = ${org} AND external_session_id = ANY(${part}::text[])`.execute(tx);
    out.push(...r.rows);
  }
  return out;
}

async function personsByEmail(tx: Tx, emails: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const part of chunks(emails)) {
    const r = await sql<{ email: string; person_id: string }>`
      SELECT email, person_id FROM person_emails WHERE person_id IS NOT NULL AND email = ANY(${part}::text[])
      UNION SELECT lower(primary_email) AS email, id AS person_id FROM people
      WHERE lower(primary_email) = ANY(${part}::text[])`.execute(tx);
    for (const row of r.rows) {
      out.set(row.email, row.person_id);
    }
  }
  return out;
}

async function query<T>(
  stores: Stores,
  text: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
): Promise<T[]> {
  const res = await stores.ch.query({ query: text, query_params: params, format: "JSONEachRow" });
  return z.array(schema).parse(await res.json());
}

/** Claude Code cost per OTel session and model: sessions active since `since`, plus `extra` (their whole history is summed). */
function readClaudeCost(
  stores: Stores,
  org: Uuid,
  since: Date,
  extra: string[],
): Promise<z.infer<typeof ccRow>[]> {
  return query(
    stores,
    `SELECT session_id, model, anyIf(email, email != '') AS who, sum(cost_usd) AS cost_usd,
            sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
            sum(cache_read_tokens) AS cache_read_tokens, sum(cache_creation_tokens) AS cache_creation_tokens,
            toString(min(ts)) AS first_ts, toString(max(ts)) AS last_ts
     FROM fact_cc_cost FINAL
     WHERE org_id = {org:UUID} AND session_id != ''
       AND (session_id IN (SELECT session_id FROM fact_cc_cost FINAL
                           WHERE org_id = {org:UUID} AND session_id != '' AND ts >= toDateTime64({since:String}, 3, 'UTC'))
            OR session_id IN {extra:Array(String)})
     GROUP BY session_id, model`,
    { org, since: chTime(since), extra },
    ccRow,
  );
}

/** Other agents' priced token usage per git-ai session and model. */
function readTokenCost(
  stores: Stores,
  org: Uuid,
  since: Date,
  extra: string[],
): Promise<z.infer<typeof tokenRow>[]> {
  return query(
    stores,
    `SELECT session_id, any(external_session_id) AS ext_id, model, any(tool) AS agent,
            toString(anyIf(person_id, isNotNull(person_id))) AS person,
            sum(est_cost_micro_usd) AS cost_micro_usd, sum(input_tokens) AS input_tokens,
            sum(output_tokens) AS output_tokens, sum(cache_read_tokens) AS cache_read_tokens,
            sum(cache_write_tokens) AS cache_creation_tokens,
            toString(min(bucket_ts)) AS first_ts, toString(max(bucket_ts)) AS last_ts
     FROM fact_token_usage FINAL
     WHERE org_id = {org:UUID} AND session_id != '' AND lower(tool) NOT IN {otel:Array(String)}
       AND (session_id IN (SELECT session_id FROM fact_token_usage FINAL
                           WHERE org_id = {org:UUID} AND bucket_ts >= toDateTime64({since:String}, 3, 'UTC'))
            OR session_id IN {extra:Array(String)})
     GROUP BY session_id, model`,
    { org, since: chTime(since), extra, otel: OTEL_COST_TOOLS },
    tokenRow,
  );
}

interface Built {
  rows: SessionCost[];
  /** OTel `session.id` to the session key the rows of this run carry (Claude Code only). */
  cc_keys: Map<string, string>;
  /** Cost of Claude Code sessions whose key the notes know, and of all of them (VQ1). */
  cc_joined_usd: number;
  cc_total_usd: number;
}

/** Joins the cost facts to git-ai sessions: Claude Code by OTel `session.id` (the notes' external id, else the derived key). */
async function buildSessions(stores: Stores, org: Uuid, since: Date): Promise<Built> {
  const recent = await db.withOrg(stores, org, (tx) => recentNoteSessions(tx, org, since));
  const externals = recent.flatMap((n) => (n.external_session_id === null ? [] : [n.external_session_id]));
  const keys = recent.map((n) => n.session_key);
  const [cc, tokens] = await Promise.all([
    readClaudeCost(stores, org, since, externals),
    readTokenCost(stores, org, since, keys),
  ]);
  const ccIds = [...new Set(cc.map((r) => r.session_id))];
  const known = await db.withOrg(stores, org, async (tx) => ({
    notes: await noteSessionsByExternalId(tx, org, ccIds),
    people: await personsByEmail(tx, [...new Set(cc.map((r) => r.who).filter((e) => e !== ""))]),
  }));
  const keyOf = new Map<string, NoteSession>();
  for (const n of known.notes) {
    if (n.external_session_id !== null) {
      keyOf.set(n.external_session_id, n);
    }
  }
  const rows: SessionCost[] = [];
  let joined = 0;
  let total = 0;
  for (const r of cc) {
    const note = keyOf.get(r.session_id);
    total += r.cost_usd;
    joined += note === undefined ? 0 : r.cost_usd;
    rows.push({
      session_key: note?.session_key ?? claudeSessionKey(r.session_id),
      external_session_id: r.session_id,
      person_id: known.people.get(r.who.toLowerCase()) ?? null,
      tool: note?.agent ?? CLAUDE_TOOL,
      model: r.model,
      cost_usd: r.cost_usd,
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      cache_read_tokens: r.cache_read_tokens,
      cache_creation_tokens: r.cache_creation_tokens,
      first_ts: r.first_ts,
      last_ts: r.last_ts,
    });
  }
  for (const r of tokens) {
    rows.push({
      session_key: r.session_id,
      external_session_id: r.ext_id,
      person_id: r.person,
      tool: r.agent,
      model: r.model,
      cost_usd: r.cost_micro_usd / 1_000_000,
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      cache_read_tokens: r.cache_read_tokens,
      cache_creation_tokens: r.cache_creation_tokens,
      first_ts: r.first_ts,
      last_ts: r.last_ts,
    });
  }
  return {
    rows,
    cc_keys: new Map(
      rows
        .filter((r) => ccIds.includes(r.external_session_id))
        .map((r) => [r.external_session_id, r.session_key]),
    ),
    cc_joined_usd: joined,
    cc_total_usd: total,
  };
}

/** Commits looked up per `note_for_commit` call (one round trip each: the lookup is a lateral join over `unnest`). */
const NOTE_LOOKUP_CHUNK = 500;

/**
 * The commits whose current note may list one of the sessions: commits of this org whose own notes name a session
 * (any age), and commits of this org recorded or changed since `since`. The second group is what finds a note stored
 * under another org (ORG-005): this org's tables hold no trace of it, so the commits of the window are asked.
 */
async function candidateShas(tx: Tx, org: Uuid, sessionKeys: string[], since: Date): Promise<string[]> {
  const found = new Set<string>();
  for (const part of chunks(sessionKeys)) {
    const own = await sql<{ commit_sha: string }>`
      SELECT DISTINCT commit_sha FROM note_ranges
      WHERE org_id = ${org} AND session_key = ANY(${part}::text[])`.execute(tx);
    for (const row of own.rows) {
      found.add(row.commit_sha);
    }
  }
  const recent = await sql<{ commit_sha: string }>`
    SELECT DISTINCT commit_sha FROM repo_commits WHERE org_id = ${org} AND updated_at >= ${since}`.execute(
    tx,
  );
  for (const row of recent.rows) {
    found.add(row.commit_sha);
  }
  return [...found];
}

/**
 * AI lines per (session, commit) over the current notes, and the repo, landed flag and PR of every commit found. The
 * current note of a commit is the one `note_for_commit` picks for this org across orgs (D9, ORG-005): it may sit under
 * the uploader's home org. Only its AI line ranges of the sessions named here are read; rows are written to this org by
 * the caller, never to the note's org, and nothing else of the other org's data is read.
 */
async function readNotes(
  tx: Tx,
  org: Uuid,
  sessionKeys: string[],
  since: Date,
): Promise<{ lines: SessionCommitLines[]; commits: Map<string, CommitInfo> }> {
  const lines: SessionCommitLines[] = [];
  if (sessionKeys.length > 0) {
    for (const part of chunks(await candidateShas(tx, org, sessionKeys, since), NOTE_LOOKUP_CHUNK)) {
      const r = await sql<SessionCommitLines>`
        SELECT s.sha AS commit_sha, r.session_key, SUM(r.end_line - r.start_line + 1)::int AS lines
        FROM unnest(${part}::text[]) AS s(sha)
        CROSS JOIN LATERAL note_for_commit(${org}::uuid, s.sha) h
        CROSS JOIN LATERAL note_ranges_for_commit(${org}::uuid, s.sha) r
        WHERE h.parse_status <> 'failed' AND r.session_key = ANY(${sessionKeys}::text[])
        GROUP BY s.sha, r.session_key`.execute(tx);
      lines.push(...r.rows);
    }
  }
  const shas = [...new Set(lines.map((l) => l.commit_sha))];
  const commits = new Map<string, CommitInfo>();
  for (const part of chunks(shas)) {
    // a commit in several repos of the org is allocated once: the repo where it landed, else the lowest repo id
    const r = await sql<{ commit_sha: string; repo_id: string; landed: boolean }>`
      SELECT DISTINCT ON (commit_sha) commit_sha, repo_id, landed FROM repo_commits
      WHERE org_id = ${org} AND commit_sha = ANY(${part}::text[])
      ORDER BY commit_sha, landed DESC, repo_id`.execute(tx);
    // the PR it landed through, else an open PR that has it on its head (G40 item 2); the newest PR wins
    const prs = await sql<{ commit_sha: string; pr_id: string }>`
      SELECT DISTINCT ON (c.commit_sha) c.commit_sha, c.pr_id FROM (
        SELECT commit_sha, pr_id, 0 AS kind FROM pr_landed_commits
        WHERE org_id = ${org} AND commit_sha = ANY(${part}::text[])
        UNION ALL SELECT pc.commit_sha, pc.pr_id, 1 AS kind FROM pr_commits pc
        JOIN pull_requests p ON p.id = pc.pr_id AND p.org_id = pc.org_id AND p.state = 'open'
        WHERE pc.org_id = ${org} AND pc.commit_sha = ANY(${part}::text[])) c
      JOIN pull_requests p ON p.id = c.pr_id
      ORDER BY c.commit_sha, c.kind, p.opened_at DESC, c.pr_id`.execute(tx);
    const prOf = new Map(prs.rows.map((p) => [p.commit_sha, p.pr_id]));
    const landedPrs = await sql<{ commit_sha: string; pr_id: string }>`
      SELECT commit_sha, pr_id FROM pr_landed_commits
      WHERE org_id = ${org} AND commit_sha = ANY(${part}::text[])`.execute(tx);
    const mergedPrs = await sql<{ commit_sha: string; pr_id: string }>`
      SELECT pc.commit_sha, pc.pr_id FROM pr_commits pc
      JOIN pull_requests p ON p.id = pc.pr_id AND p.org_id = pc.org_id AND p.state = 'merged'
      WHERE pc.org_id = ${org} AND pc.commit_sha = ANY(${part}::text[])`.execute(tx);
    const group = (rows: { commit_sha: string; pr_id: string }[]): Map<string, string[]> => {
      const m = new Map<string, string[]>();
      for (const x of rows) {
        m.set(x.commit_sha, [...(m.get(x.commit_sha) ?? []), x.pr_id]);
      }
      return m;
    };
    const landedOf = group(landedPrs.rows);
    const mergedOf = group(mergedPrs.rows);
    for (const c of r.rows) {
      commits.set(c.commit_sha, {
        repo_id: c.repo_id,
        landed: c.landed,
        pr_id: prOf.get(c.commit_sha) ?? null,
        landed_prs: landedOf.get(c.commit_sha) ?? [],
        merged_prs: mergedOf.get(c.commit_sha) ?? [],
      });
    }
  }
  for (const sha of shas) {
    if (!commits.has(sha)) {
      commits.set(sha, { repo_id: null, landed: false, pr_id: null, landed_prs: [], merged_prs: [] });
    }
  }
  return { lines, commits };
}

/**
 * A Claude Code session first keyed by the derived key and later by a note's own `session_key` would stay in both keys
 * (the sort key holds the session key), counting its cost twice. Deletes the rows of every superseded key, with their
 * commit rows; returns how many keys went.
 */
async function dropSupersededKeys(
  stores: Stores,
  org: Uuid,
  cc_keys: ReadonlyMap<string, string>,
): Promise<number> {
  const old = new Set<string>();
  for (const part of chunks([...cc_keys.keys()])) {
    const found = await query(
      stores,
      `SELECT DISTINCT session_key, external_session_id AS ext FROM fact_session_cost FINAL
       WHERE org_id = {org:UUID} AND external_session_id IN {ids:Array(String)}`,
      { org, ids: part },
      z.object({ session_key: z.string(), ext: z.string() }),
    );
    for (const f of found) {
      if (cc_keys.get(f.ext) !== f.session_key) {
        old.add(f.session_key);
      }
    }
  }
  for (const key of old) {
    await ch.exec(
      stores,
      "DELETE FROM fact_session_cost WHERE org_id = {org:UUID} AND session_key = {key:String}",
      {
        org,
        key,
      },
    );
    await ch.exec(
      stores,
      "DELETE FROM fact_commit_cost WHERE org_id = {org:UUID} AND session_key = {key:String}",
      {
        org,
        key,
      },
    );
  }
  return old.size;
}

// ---- writing ---------------------------------------------------------------------------------------------------------

const sameNumber = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

const storedSession = z.object({
  session_key: z.string(),
  model: z.string(),
  external_session_id: z.string(),
  person_id: z.string().nullable(),
  tool: z.string(),
  cost_usd: num,
  input_tokens: num,
  output_tokens: num,
  cache_read_tokens: num,
  cache_creation_tokens: num,
  first_ts: z.string(),
  last_ts: z.string(),
});

/** Writes the session rows that are new or differ from the stored ones; returns how many. */
async function writeSessions(stores: Stores, org: Uuid, rows: SessionCost[], now: Date): Promise<number> {
  const stored = new Map<string, z.infer<typeof storedSession>>();
  for (const part of chunks([...new Set(rows.map((r) => r.session_key))])) {
    const found = await query(
      stores,
      `SELECT session_key, model, external_session_id, toString(person_id) AS person_id, tool, cost_usd, input_tokens,
              output_tokens, cache_read_tokens, cache_creation_tokens, toString(first_ts) AS first_ts,
              toString(last_ts) AS last_ts
       FROM fact_session_cost FINAL WHERE org_id = {org:UUID} AND session_key IN {keys:Array(String)}`,
      { org, keys: part },
      storedSession,
    );
    for (const s of found) {
      stored.set(`${s.session_key}|${s.model}`, s);
    }
  }
  const changed = rows.filter((r) => {
    const s = stored.get(`${r.session_key}|${r.model}`);
    return (
      s === undefined ||
      !sameNumber(s.cost_usd, r.cost_usd) ||
      s.input_tokens !== r.input_tokens ||
      s.output_tokens !== r.output_tokens ||
      s.cache_read_tokens !== r.cache_read_tokens ||
      s.cache_creation_tokens !== r.cache_creation_tokens ||
      s.person_id !== r.person_id ||
      s.tool !== r.tool ||
      s.external_session_id !== r.external_session_id ||
      s.first_ts !== r.first_ts ||
      s.last_ts !== r.last_ts
    );
  });
  await ch.insertRows(
    stores,
    "fact_session_cost",
    changed.map((r) => ({ org_id: org, ...r, computed_at: chTime(now) })),
  );
  return changed.length;
}

const storedCommit = z.object({
  repo_id: z.string(),
  commit_sha: z.string(),
  session_key: z.string(),
  model: z.string(),
  pr_id: z.string(),
  share: num,
  cost_usd: num,
  tokens: num,
  landed: num,
});

const commitKey = (r: { repo_id: string; commit_sha: string; session_key: string; model: string }): string =>
  `${r.repo_id}|${r.commit_sha}|${r.session_key}|${r.model}`;

/** Writes new and changed commit rows, deletes rows that no longer apply; returns `[written, deleted]`. */
async function writeCommits(
  stores: Stores,
  org: Uuid,
  sessionKeys: string[],
  rows: CommitCost[],
  now: Date,
): Promise<[number, number]> {
  const stored = new Map<string, z.infer<typeof storedCommit>>();
  for (const part of chunks(sessionKeys)) {
    const found = await query(
      stores,
      `SELECT repo_id, commit_sha, session_key, model, ifNull(toString(pr_id), '') AS pr_id, share, cost_usd, tokens, landed
       FROM fact_commit_cost FINAL WHERE org_id = {org:UUID} AND session_key IN {keys:Array(String)}`,
      { org, keys: part },
      storedCommit,
    );
    for (const s of found) {
      stored.set(commitKey(s), s);
    }
  }
  const wanted = new Set(rows.map(commitKey));
  const stale = [...stored.values()].filter((s) => !wanted.has(commitKey(s)));
  for (const s of stale) {
    await ch.exec(
      stores,
      `DELETE FROM fact_commit_cost WHERE org_id = {org:UUID} AND repo_id = {repo:UUID} AND commit_sha = {sha:String}
       AND session_key = {key:String} AND model = {model:String}`,
      { org, repo: s.repo_id, sha: s.commit_sha, key: s.session_key, model: s.model },
    );
  }
  const changed = rows.filter((r) => {
    const s = stored.get(commitKey(r));
    if (s === undefined) {
      return true;
    }
    return (
      s.pr_id !== (r.pr_id ?? "") ||
      !sameNumber(s.share, r.share) ||
      !sameNumber(s.cost_usd, r.cost_usd) ||
      s.tokens !== r.tokens ||
      s.landed !== r.landed
    );
  });
  await ch.insertRows(
    stores,
    "fact_commit_cost",
    changed.map((r) => ({ org_id: org, ...r, computed_at: chTime(now) })),
  );
  return [changed.length, stale.length];
}

// ---- M38 -------------------------------------------------------------------------------------------------------------

export interface UnlandedShare {
  total_usd: number;
  unlanded_usd: number;
  /** M38; null when no session is old enough (never 0, SPECS MET-050). */
  share: number | null;
}

const unlandedRow = z.object({ total: num, unlanded: num });

/**
 * M38 (G40 item 3, SPECS MET-050): the cost of sessions whose last activity is older than `unlanded_settle_days` and that
 * have no AI lines in any landed commit, over the cost of all such sessions.
 */
export async function unlandedSpendShare(
  stores: Stores,
  org: Uuid,
  now: Date,
  settle_days: number,
): Promise<UnlandedShare> {
  const [row] = await query(
    stores,
    `SELECT sum(cost) AS total,
            sumIf(cost, session_key NOT IN (SELECT session_key FROM fact_commit_cost FINAL
                                            WHERE org_id = {org:UUID} AND landed = 1)) AS unlanded
     FROM (SELECT session_key, sum(cost_usd) AS cost FROM fact_session_cost FINAL
           WHERE org_id = {org:UUID} GROUP BY session_key
           HAVING max(last_ts) < toDateTime64({cutoff:String}, 3, 'UTC'))`,
    { org, cutoff: chTime(new Date(now.getTime() - settle_days * DAY_MS)) },
    unlandedRow,
  );
  const total_usd = row?.total ?? 0;
  const unlanded_usd = row?.unlanded ?? 0;
  return { total_usd, unlanded_usd, share: total_usd > 0 ? unlanded_usd / total_usd : null };
}

// ---- the job ---------------------------------------------------------------------------------------------------------

async function run(ctx: JobCtx, raw: unknown): Promise<JobOutcome> {
  const org = ctx.job.org_id;
  const parsed = payload.safeParse(raw);
  if (org === null || !parsed.success) {
    return { kind: "fail", reason: "cost_allocation takes an org and an empty payload" };
  }
  const { stores, log } = ctx;
  const now = stores.clock.now();
  const [days, settle] = await db.withOrg(stores, org, async (tx) => [
    await settings.value(tx, org, "cost_allocation_days", z.number().int().min(7).max(400)),
    await settings.value(tx, org, "unlanded_settle_days", z.number().int().min(1).max(90)),
  ]);
  const since = new Date(now.getTime() - days * DAY_MS);
  const built = await buildSessions(stores, org, since);
  const keys = [...new Set(built.rows.map((r) => r.session_key))];
  const notes = await db.withOrg(stores, org, (tx) => readNotes(tx, org, keys, since));
  const commit_rows = allocate(built.rows, notes.lines, notes.commits);
  const superseded = await dropSupersededKeys(stores, org, built.cc_keys);
  const sessions_written = await writeSessions(stores, org, built.rows, now);
  const [commits_written, commits_deleted] = await writeCommits(stores, org, keys, commit_rows, now);
  const m38 = await unlandedSpendShare(stores, org, now, settle);
  log.info(
    {
      sessions: keys.length,
      session_rows: built.rows.length,
      session_keys_superseded: superseded,
      session_rows_written: sessions_written,
      commit_rows: commit_rows.length,
      commit_rows_written: commits_written,
      commit_rows_deleted: commits_deleted,
      cc_cost_joined_share: built.cc_total_usd > 0 ? built.cc_joined_usd / built.cc_total_usd : null,
      unlanded_share: m38.share,
    },
    "cost_allocation run",
  );
  return { kind: "done" };
}

export const handler: JobHandler = {
  kind: "cost_allocation",
  timeout_ms: 25 * 60_000,
  run,
};
