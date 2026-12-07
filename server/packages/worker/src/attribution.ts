// Owned by T24 (09 section 5.6). Shared attribution functions: commit classes (07 section 1.1, 09 section 10 D1, D2),
// agent identities (D43), line origins from a commit's current note (D37) and the person behind a commit email (GH-032,
// GH-033). Used by `landed_scan`, `attribution_fact` and `sweep`, and by T28 and T34 through `classifyLinesViaBlame`.
// Notes are read only through `@gitai/core` `notes` (across orgs via `note_for_commit`, 09 section 10 G36 item 9);
// ignore patterns come from `@gitai/compat` (D7).
import { defaultIgnorePatterns } from "@gitai/compat";
import { db, newId, notes, type Stores, type Tx, type Uuid } from "@gitai/core";
import type { CommitInfo, FileLines, Mirror } from "@gitai/gitops";
import { sql } from "kysely";

export type LineOrigin =
  | { kind: "ai"; session_key: string; agent: string; model: string }
  | { kind: "human" }
  | { kind: "untracked" };

export interface ClassifiedLine {
  path: string;
  line: number;
  origin: LineOrigin;
}

export type Tracking = "tracked" | "merge" | "automation" | "bot" | "pending" | "untracked";

export interface ClassResult {
  tracking: Tracking;
  tracking_source: "client" | "server" | null;
  bot_identity: string | null;
  combined_diff_lines: number | null;
}

export type IdentityMatch = { kind: "automation" } | { kind: "bot"; agent: string };

// ---- agent identities (D43, 09 section 10 D1, D2) ---------------------------------------------------------------

type MatchKind = "author_email" | "committer_email" | "login" | "trailer";

/** Upstream `src/authorship/agent_detection.rs` at the pinned commit, plus the GitHub and automation rows. */
const SEED: readonly {
  match_kind: MatchKind;
  pattern: string;
  agent: string;
  source: "upstream" | "github";
}[] = [
  {
    match_kind: "author_email",
    pattern: "cursoragent@cursor.com",
    agent: "cursor-agent",
    source: "upstream",
  },
  {
    match_kind: "author_email",
    pattern: "+copilot@users.noreply.github.com",
    agent: "github-copilot-agent",
    source: "upstream",
  },
  {
    match_kind: "author_email",
    pattern: "+devin-ai-integration[bot]@users.noreply.github.com",
    agent: "devin",
    source: "upstream",
  },
  { match_kind: "author_email", pattern: "noreply@anthropic.com", agent: "claude-web", source: "upstream" },
  { match_kind: "author_email", pattern: "noreply@openai.com", agent: "codex-cloud", source: "upstream" },
  { match_kind: "author_email", pattern: "roomote@roocode.com", agent: "roo-background", source: "upstream" },
  {
    match_kind: "login",
    pattern: "copilot-swe-agent[bot]",
    agent: "github-copilot-agent",
    source: "upstream",
  },
  { match_kind: "login", pattern: "devin-ai-integration[bot]", agent: "devin", source: "upstream" },
  { match_kind: "login", pattern: "cursor[bot]", agent: "cursor-agent", source: "upstream" },
  { match_kind: "login", pattern: "claude[bot]", agent: "claude-code-action", source: "github" },
  {
    match_kind: "trailer",
    pattern: "+copilot-swe-agent[bot]@users.noreply.github.com",
    agent: "github-copilot-agent",
    source: "github",
  },
  {
    match_kind: "trailer",
    pattern: "+claude[bot]@users.noreply.github.com",
    agent: "claude-code-action",
    source: "github",
  },
  {
    match_kind: "trailer",
    pattern: "+copilot@users.noreply.github.com",
    agent: "github-copilot-agent",
    source: "github",
  },
  { match_kind: "login", pattern: "dependabot[bot]", agent: "automation", source: "github" },
  { match_kind: "login", pattern: "renovate[bot]", agent: "automation", source: "github" },
  { match_kind: "login", pattern: "github-actions[bot]", agent: "automation", source: "github" },
  { match_kind: "author_email", pattern: "bot@renovateapp.com", agent: "automation", source: "github" },
];

/** Inserts the seed rows as deployment-wide identities (`org_id` NULL, 09 section 10 G36 item 12); never changes one. */
export async function ensureAgentIdentitiesSeeded(stores: Pick<Stores, "pg">): Promise<void> {
  await db.withPlatform(stores, async (tx) => {
    await tx
      .insertInto("agent_identities")
      .values(SEED.map((s) => ({ id: newId(), org_id: null, enabled: true, ...s })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  });
}

interface IdentityRow {
  match_kind: string;
  pattern: string;
  agent: string;
}

const IDENTITY_CACHE_MS = 60_000;
const identityCache = new Map<Uuid, { loaded_at: number; rows: IdentityRow[] }>();

/** Enabled identities of `org`: its own rows, then deployment-wide rows it has not disabled (09 section 10 G34 item 9). */
async function identitiesOf(stores: Pick<Stores, "pg">, org: Uuid): Promise<IdentityRow[]> {
  return db.withOrg(stores, org, async (tx) =>
    tx
      .selectFrom("agent_identities as ai")
      .select(["ai.match_kind", "ai.pattern", "ai.agent"])
      .where("ai.enabled", "=", true)
      .where((eb) =>
        eb.or([
          eb("ai.org_id", "=", org),
          eb.and([
            eb("ai.org_id", "is", null),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("org_disabled_agent_identities as d")
                  .select("d.agent_identity_id")
                  .where("d.org_id", "=", org)
                  .whereRef("d.agent_identity_id", "=", "ai.id"),
              ),
            ),
          ]),
        ]),
      )
      .orderBy(sql`ai.org_id IS NULL`)
      .orderBy("ai.match_kind")
      .orderBy("ai.pattern")
      .execute(),
  );
}

/** `+suffix` patterns match case-insensitively at the end, others by case-insensitive equality. */
function patternMatches(pattern: string, email: string): boolean {
  const p = pattern.toLowerCase();
  return p.startsWith("+") ? email.endsWith(p) : email === p;
}

const NOREPLY = "@users.noreply.github.com";

/** Only GitHub bot accounts count in `Co-authored-by` trailers (09 section 10 D2). */
function botTrailerEmails(trailers: [string, string][]): string[] {
  const out: string[] = [];
  for (const [key, value] of trailers) {
    if (key.toLowerCase() !== "co-authored-by") {
      continue;
    }
    const email = /<([^<>]*)>\s*$/.exec(value)?.[1]?.trim().toLowerCase();
    if (email !== undefined && (email.endsWith(`[bot]${NOREPLY}`) || email.endsWith(`+copilot${NOREPLY}`))) {
      out.push(email);
    }
  }
  return out;
}

/**
 * The identity a commit matches: automation rows first (author or committer), then the other rows in the order
 * author_email, login, trailer (T24 task file, "Matching rules"). Identities are cached per org for 60 s on the
 * injected clock; `bypass_cache` reloads them (and refreshes the cache).
 */
export async function matchAgentIdentity(
  stores: Pick<Stores, "pg"> & { clock?: Stores["clock"] },
  org: Uuid,
  author_email: string,
  committer_email: string,
  trailers: [string, string][],
  opts: { bypass_cache?: boolean } = {},
): Promise<IdentityMatch | null> {
  const now = stores.clock?.now().getTime() ?? null;
  const cached = identityCache.get(org);
  let rows: IdentityRow[];
  if (
    opts.bypass_cache !== true &&
    cached !== undefined &&
    now !== null &&
    now >= cached.loaded_at && // a test clock set back in time reloads
    now - cached.loaded_at < IDENTITY_CACHE_MS
  ) {
    rows = cached.rows;
  } else {
    rows = await identitiesOf(stores, org);
    if (now !== null) {
      identityCache.set(org, { loaded_at: now, rows });
    }
  }
  const author = author_email.toLowerCase();
  const committer = committer_email.toLowerCase();
  const people = [author, committer];
  const byPerson = (r: IdentityRow): boolean => {
    switch (r.match_kind) {
      case "author_email":
        return people.some((e) => patternMatches(r.pattern, e));
      case "committer_email":
        return patternMatches(r.pattern, committer);
      case "login":
        return people.some((e) => e.endsWith(`+${r.pattern.toLowerCase()}${NOREPLY}`));
      default:
        return false;
    }
  };
  if (rows.some((r) => r.agent === "automation" && byPerson(r))) {
    return { kind: "automation" };
  }
  const bots = rows.filter((r) => r.agent !== "automation");
  const trailerEmails = botTrailerEmails(trailers);
  for (const kind of ["author_email", "committer_email", "login", "trailer"]) {
    const hit = bots.find(
      (r) =>
        r.match_kind === kind &&
        (kind === "trailer" ? trailerEmails.some((e) => patternMatches(r.pattern, e)) : byPerson(r)),
    );
    if (hit !== undefined) {
      return { kind: "bot", agent: hit.agent };
    }
  }
  return null;
}

// ---- commit classes (07 section 1.1) ------------------------------------------------------------------------------

/**
 * The source of each sha's usable current note (D9 winner across orgs, `note_for_commit`): `server` when it came from
 * reconciliation, else `client`. A note whose parse failed counts as absent (owner decision on review note T24-R4: it
 * never makes a commit tracked, so its lines are never human, D10). One query for many shas.
 */
export async function usableNoteSources(
  tx: Tx,
  org: Uuid,
  shas: string[],
): Promise<Map<string, "client" | "server">> {
  const out = new Map<string, "client" | "server">();
  if (shas.length === 0) {
    return out;
  }
  const r = await sql<{ sha: string; source: string | null; parse_status: string | null }>`
    SELECT s.sha, h.source, h.parse_status
    FROM unnest(${shas}::text[]) AS s(sha) CROSS JOIN LATERAL note_for_commit(${org}::uuid, s.sha) h`.execute(
    tx,
  );
  for (const row of r.rows) {
    if (row.source !== null && row.parse_status !== "failed") {
      out.set(row.sha, row.source === "server_reconcile" ? "server" : "client");
    }
  }
  return out;
}

export interface ChangedCommit {
  repo_id: Uuid;
  commit_sha: string;
  landed: boolean;
}

/**
 * A note wins over `pending`, `untracked`, `bot` and `merge`, never over `automation` (ATT-013, SPECS 26.7): the
 * commits of `org` in those classes that have a usable note, of any org (`note_for_commit`, 09 section 10 G36 item 9),
 * become `tracked`. The scope is some commits of one repo (landed scan) or the commits landed or recorded since a time
 * (the sweep's bounded pass). Returns the rows it changed.
 */
export async function trackCommitsWithNotes(
  tx: Tx,
  org: Uuid,
  scope: { repo_id: Uuid; shas: string[] } | { since: Date },
): Promise<ChangedCommit[]> {
  const where =
    "since" in scope
      ? sql`AND COALESCE(rc.landed_at, rc.created_at) >= ${scope.since}::timestamptz`
      : sql`AND rc.repo_id = ${scope.repo_id} AND rc.commit_sha = ANY(${scope.shas}::text[])`;
  const r = await sql<ChangedCommit>`
    WITH hits AS (
      SELECT rc.repo_id, rc.commit_sha, h.source
      FROM repo_commits rc CROSS JOIN LATERAL note_for_commit(rc.org_id, rc.commit_sha) h
      WHERE rc.org_id = ${org} AND rc.tracking IN ('pending', 'untracked', 'bot', 'merge') ${where}
        AND h.source IS NOT NULL AND h.parse_status <> 'failed')
    UPDATE repo_commits rc SET tracking = 'tracked', pending_since = NULL, bot_identity = NULL,
        tracking_source = CASE WHEN hits.source = 'server_reconcile' THEN 'server' ELSE 'client' END
    FROM hits
    WHERE rc.org_id = ${org} AND rc.repo_id = hits.repo_id AND rc.commit_sha = hits.commit_sha
    RETURNING rc.repo_id, rc.commit_sha, rc.landed`.execute(tx);
  return r.rows;
}

const countLines = (files: FileLines[]): number => files.reduce((n, f) => n + f.lines.length, 0);

/**
 * Rules 1 to 5 of the T24 task file in order. A usable note makes the commit `tracked`, except for an automation
 * identity (SPECS ATT-004: a note never turns an automation commit into `tracked`, owner decision SPECS 26.7). Merge
 * commits (2+ parents) always get `combined_diff_lines`; a content-free merge without a note is `merge`. `source` is the
 * commit's usable note source when the caller looked it up in a batch (`usableNoteSources`); omitted, it is looked up.
 */
export async function classifyCommit(
  stores: Stores,
  org: Uuid,
  mirror: Mirror,
  info: CommitInfo,
  source?: "client" | "server" | null,
): Promise<ClassResult> {
  const note =
    source !== undefined
      ? source
      : ((await db.withOrg(stores, org, (tx) => usableNoteSources(tx, org, [info.sha]))).get(info.sha) ??
        null);
  const combined_diff_lines =
    info.parents.length >= 2
      ? countLines(await mirror.combinedAddedLines(info.sha, defaultIgnorePatterns()))
      : null;
  const identity = await matchAgentIdentity(
    stores,
    org,
    info.author_email,
    info.committer_email,
    info.trailers,
  );
  const result = (tracking: Tracking, extra: Partial<ClassResult> = {}): ClassResult => ({
    tracking,
    tracking_source: null,
    bot_identity: null,
    combined_diff_lines,
    ...extra,
  });
  if (note !== null) {
    return identity?.kind === "automation"
      ? result("automation")
      : result("tracked", { tracking_source: note });
  }
  if (combined_diff_lines === 0) {
    return result("merge");
  }
  if (identity?.kind === "automation") {
    return result("automation");
  }
  if (identity?.kind === "bot") {
    return result("bot", { bot_identity: identity.agent });
  }
  return result("pending");
}

// ---- line origins (D37, 07 section 1.2) ------------------------------------------------------------------------------

interface RangeOf {
  session_key: string;
  start_line: number;
  end_line: number;
}

/** Lines classified per event-loop turn, so a huge commit never blocks the loop for long (09 section 10.8 TS8). */
const LINES_PER_TURN = 5_000;
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * Line origins from a note's AI ranges: a line inside a range is AI with that session's agent and model (the range with
 * the lowest start, then session key, when ranges overlap), every other line is human. Per file the ranges are sorted
 * once and swept with the ascending lines (O(lines + ranges log ranges)); the loop yields every 5 000 lines.
 */
export async function originsFromRanges(
  files: FileLines[],
  ranges: (RangeOf & { file_path: string })[],
  sessions: Map<string, { agent: string | null; model: string | null }>,
): Promise<ClassifiedLine[]> {
  const byFile = new Map<string, RangeOf[]>();
  for (const r of ranges) {
    const list = byFile.get(r.file_path) ?? [];
    list.push(r);
    byFile.set(r.file_path, list);
  }
  const out: ClassifiedLine[] = [];
  let budget = LINES_PER_TURN;
  for (const file of files) {
    const sorted = (byFile.get(file.path) ?? []).sort(
      (a, b) => a.start_line - b.start_line || a.session_key.localeCompare(b.session_key),
    );
    const lines = [...file.lines].sort((a, b) => a - b);
    let next = 0;
    let active: RangeOf[] = [];
    for (const line of lines) {
      for (let r = sorted[next]; r !== undefined && r.start_line <= line; r = sorted[++next]) {
        active.push(r);
      }
      if (active.some((r) => r.end_line < line)) {
        active = active.filter((r) => r.end_line >= line);
      }
      const [range] = active;
      if (range === undefined) {
        out.push({ path: file.path, line, origin: { kind: "human" } });
      } else {
        const s = sessions.get(range.session_key);
        out.push({
          path: file.path,
          line,
          origin: {
            kind: "ai",
            session_key: range.session_key,
            agent: s?.agent ?? "",
            model: s?.model ?? "",
          },
        });
      }
      budget -= 1;
      if (budget === 0) {
        budget = LINES_PER_TURN;
        await nextTurn();
      }
    }
  }
  return out;
}

/**
 * Line origins of `commit` for a known class: `tracked` uses the current note's ranges (`originsFromRanges`); a tracked
 * commit whose note is gone or failed to parse is untracked; `bot` makes every line AI for the bot identity; every other
 * class is untracked (D10: never human).
 */
export async function classifyByClass(
  tx: Tx,
  org: Uuid,
  commit: string,
  tracking: string,
  bot_identity: string | null,
  files: FileLines[],
): Promise<ClassifiedLine[]> {
  const each = (origin: LineOrigin): ClassifiedLine[] =>
    files.flatMap((f) => f.lines.map((line) => ({ path: f.path, line, origin })));
  if (tracking === "bot") {
    return each({ kind: "ai", session_key: "", agent: bot_identity ?? "", model: "" });
  }
  const usable = tracking === "tracked" && (await usableNoteSources(tx, org, [commit])).has(commit);
  const ranges = usable ? await notes.currentRanges(tx, org, commit) : null;
  if (ranges === null) {
    return each({ kind: "untracked" });
  }
  const sessions = new Map((await notes.sessions(tx, org, commit)).map((s) => [s.session_key, s]));
  return originsFromRanges(files, ranges, sessions);
}

/**
 * Classifies lines of `commit` (line numbers in that commit) with its current note, as `org` sees it (09 section 5.6;
 * `org` is required, 09 section 10.8 TS26). The class comes from the commit's `repo_commits` row in `org` (any repo);
 * without a row, a usable note means tracked and no note untracked.
 */
export async function classifyCommitLines(
  stores: Stores,
  commit: string,
  files: FileLines[],
  org: Uuid,
): Promise<ClassifiedLine[]> {
  return db.withOrg(stores, org, async (tx) => {
    const row = await tx
      .selectFrom("repo_commits")
      .select(["tracking", "bot_identity"])
      .where("org_id", "=", org)
      .where("commit_sha", "=", commit)
      .orderBy("landed", "desc")
      .orderBy("repo_id")
      .executeTakeFirst();
    const tracking =
      row?.tracking ?? ((await usableNoteSources(tx, org, [commit])).has(commit) ? "tracked" : "untracked");
    return classifyByClass(tx, org, commit, tracking, row?.bot_identity ?? null, files);
  });
}

/**
 * Blames each line at `rev` back to its origin commit (`-M -C`) and classifies it there, as `org` sees it (09 section
 * 5.6, 10.8 TS26; T28, T34). A line blame cannot place, or whose origin commit has no row and no note, is untracked.
 */
export async function classifyLinesViaBlame(
  stores: Stores,
  mirror: Mirror,
  rev: string,
  files: FileLines[],
  org: Uuid,
): Promise<ClassifiedLine[]> {
  const out: ClassifiedLine[] = [];
  for (const file of files) {
    const blamed = await mirror.blame(rev, file.path, file.lines);
    const byOrigin = new Map<string, Map<string, number[]>>();
    for (const b of blamed) {
      const paths = byOrigin.get(b.orig_commit) ?? new Map<string, number[]>();
      paths.set(b.orig_path, [...(paths.get(b.orig_path) ?? []), b.orig_line]);
      byOrigin.set(b.orig_commit, paths);
    }
    const origins = new Map<string, LineOrigin>();
    for (const [commit, paths] of byOrigin) {
      const at = [...paths].map(([path, lines]) => ({ path, lines: lines.sort((a, b) => a - b) }));
      for (const c of await classifyCommitLines(stores, commit, at, org)) {
        origins.set(`${commit}\0${c.path}\0${String(c.line)}`, c.origin);
      }
    }
    const byFinal = new Map(blamed.map((b) => [b.final_line, b]));
    for (const line of file.lines) {
      const b = byFinal.get(line);
      const origin =
        b === undefined ? undefined : origins.get(`${b.orig_commit}\0${b.orig_path}\0${String(b.orig_line)}`);
      out.push({ path: file.path, line, origin: origin ?? { kind: "untracked" } });
    }
  }
  return out;
}

// ---- people and SLOC -----------------------------------------------------------------------------------------------

/**
 * The person of a commit email (GH-032): `people.primary_email` (case-insensitive) or a linked `person_emails` row.
 * An unknown email gets a `person_emails` row with `person_id` NULL and source `git` for the admin queue (GH-033).
 * People and person emails are deployment-level (09 section 10 G34 item 2), so this runs with `withPlatform`. The person
 * is returned whether or not they are a member of `org` (ORG-006: external contributors).
 */
export async function resolvePersonByEmail(
  stores: Pick<Stores, "pg">,
  org: Uuid,
  email: string,
  now: Date,
): Promise<Uuid | null> {
  const lower = email.trim().toLowerCase();
  if (lower === "") {
    return null;
  }
  return db.withPlatform(stores, async (tx) => {
    const person = await tx
      .selectFrom("people")
      .select("id")
      .where(sql<string>`lower(primary_email)`, "=", lower)
      .orderBy("active", "desc")
      .orderBy("created_at")
      .executeTakeFirst();
    if (person !== undefined) {
      return person.id;
    }
    const known = await tx
      .selectFrom("person_emails")
      .select("person_id")
      .where("email", "=", lower)
      .executeTakeFirst();
    if (known !== undefined) {
      return known.person_id;
    }
    await tx
      .insertInto("person_emails")
      .values({ email: lower, person_id: null, source: "git", created_at: now })
      .onConflict((oc) => oc.column("email").doNothing())
      .execute();
    return null;
  });
}

const COMMENT_PREFIXES = ["//", "#", "--", "/*", "*", "*/", "<!--"];

/**
 * Whether a line counts as a source line (ATT-019): its trimmed text is not empty and does not start with a common
 * comment marker. An approximation that ignores the language: `#include` and Markdown headings count as comments, a
 * line inside a block comment that has no leading `*` counts as code.
 */
export function sloc(line_text: string): boolean {
  const t = line_text.trim();
  return t !== "" && !COMMENT_PREFIXES.some((p) => t.startsWith(p));
}
