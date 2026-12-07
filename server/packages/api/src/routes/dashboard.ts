// Owned by T36 (09 section 4.2, 10 G40 item 5). The non-metric JSON the dashboard needs (SPECS DSH-018, DSH-022 to
// DSH-024, DSH-029, DSH-030, FUN-012 to FUN-014, PRV-005, PRV-006, PRV-013):
//   GET /v1/repos                     the org's repos
//   GET /v1/teams                     teams with the D47 reporting rule (`min_team_size`); no member names
//   GET /v1/prs                       `PrListItem` page (cursor paging; the author only for a person the caller may see)
//   GET /v1/prs/:id                   a PR's summary, funnel, coverage and AI sessions
//   GET /v1/prs/:id/attribution       `PrAttribution` from the Blob `cache` container, or 202 while the worker renders it
//   GET /v1/me                        the caller's own 30 day summary (always allowed, PRV-006)
// No response names a person except `/v1/me.session` (the caller's own `SessionInfo`) and the `author_person_id` of a PR list
// item that the caller may see (audit-logged). The blob is rendered by the worker job `pr_attribution_render`
// (key `pr-attribution/{org_id}/{pr_id}/{head_sha}.json`, 09 section 10 E2); the cost is added here, per request.
// Keep `routes` and `onStartup` exported.
import {
  AppError,
  audit,
  db,
  directory,
  jobs,
  policy,
  personId,
  settings,
  toSafeInt,
  type JsonValue,
  type Principal,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CUBE_LOAD_TIMEOUT_MS, CubeError, cubeAppError, load } from "../cube-client.js";
import { defineRoute, org, webPrincipal, type HttpReply, type RequestCtx } from "../route.js";

const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;
const ME_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
/** `min_team_size` walks at most this many levels up (D47, 09 section 10 G39 item 11). */
const TEAM_LEVELS = 5;

const idParams = z.object({ id: z.uuid() });
const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const reposQuery = z.object({ include_archived: bool.optional() });
const prsQuery = z.object({
  repo_id: z.uuid().optional(),
  state: z.enum(["open", "closed", "merged"]).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(DEFAULT_PAGE),
});

const state = z.enum(["open", "closed", "merged"]);
const mergeMethod = z.enum(["merge", "squash", "rebase"]);
const num = z.coerce.number();

// ---- PrAttribution (09 section 4.4 with `truncated` from 10 E2 and `cost` from 10 G40 item 5) --------------------------

const attributionLine = z.object({
  line: z.number(),
  kind: z.enum(["ai", "human", "untracked"]),
  session_key: z.string().nullable(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
});
const renderedAttribution = z.object({
  pr_id: z.string(),
  repo_id: z.string(),
  number: z.number(),
  title: z.string(),
  merge_method: mergeMethod.nullable(),
  state,
  ai_share_landed: z.number().nullable(),
  truncated: z.boolean().optional(),
  fingerprint: z.string(),
  files: z.array(z.object({ path: z.string(), lines: z.array(attributionLine) })),
});

type RenderedAttribution = z.infer<typeof renderedAttribution>;
type AttributionResponse = Omit<RenderedAttribution, "fingerprint"> & { cost: PrCost | null };

interface PrCost {
  cost_usd: number;
  tokens: number;
  sessions: { session_key: string; agent: string; model: string; tokens: number; cost_usd: number }[];
}

/** Where the worker writes the render of one PR at one head (09 section 10 E2). */
const blobKey = (org_id: Uuid, pr_id: Uuid, head_sha: string): string =>
  `pr-attribution/${org_id}/${pr_id}/${head_sha}.json`;

// ---- reading the PR --------------------------------------------------------------------------------------------------

async function loadPr(tx: Tx, org_id: Uuid, pr_id: Uuid) {
  const row = await tx
    .selectFrom("pull_requests as p")
    .innerJoin("repos as r", (j) => j.onRef("r.id", "=", "p.repo_id").onRef("r.org_id", "=", "p.org_id"))
    .select([
      "p.id",
      "p.repo_id",
      "r.full_name as repo_full_name",
      "p.number",
      "p.title",
      "p.state",
      "p.merge_method",
      "p.draft",
      "p.opened_at",
      "p.merged_at",
      "p.closed_at",
      "p.additions",
      "p.deletions",
      "p.head_sha",
      "p.merge_commit_sha",
      "p.ai_share_landed",
    ])
    .where("p.org_id", "=", org_id)
    .where("p.id", "=", pr_id)
    .executeTakeFirst();
  if (row === undefined) {
    throw AppError.notFound("pull request not found");
  }
  return row;
}

interface SessionRow {
  session_key: string;
  agent: string | null;
  model: string | null;
  human_author: string | null;
}

/** The distinct AI sessions in the note sessions of the PR's commits (its own commits and the commits it landed). */
async function prSessions(tx: Tx, org_id: Uuid, pr_id: Uuid): Promise<SessionRow[]> {
  const commits = tx
    .selectFrom("pr_commits")
    .select("commit_sha")
    .where("org_id", "=", org_id)
    .where("pr_id", "=", pr_id)
    .union(
      tx
        .selectFrom("pr_landed_commits")
        .select("commit_sha")
        .where("org_id", "=", org_id)
        .where("pr_id", "=", pr_id),
    );
  return tx
    .selectFrom("note_sessions as ns")
    .select(["ns.session_key", "ns.agent", "ns.model", "ns.human_author"])
    .distinctOn("ns.session_key")
    .where("ns.org_id", "=", org_id)
    .where("ns.commit_sha", "in", commits)
    .orderBy("ns.session_key")
    .orderBy("ns.created_at")
    .orderBy("ns.commit_sha")
    .execute();
}

const ownerRow = z.object({ session_id: z.string(), owner: z.string().nullable() });

/** The email of a note's `human_author` (`Name <email>` or a bare email), as `person_emails` stores it. */
const authorEmail = (author: string): string =>
  (/<([^<>]*)>/.exec(author)?.[1] ?? author).trim().toLowerCase();

/**
 * The people of many emails through `person_emails` (TRN-006), in one query. `person_emails` is deployment-level (no org_id,
 * no row-level security, 09 section 10 G34 item 2): the owner counts only when the person belongs to the request org, so
 * a note's author text cannot name an outsider.
 */
async function ownersFromEmails(tx: Tx, org_id: Uuid, emails: readonly string[]): Promise<Map<string, Uuid>> {
  const out = new Map<string, Uuid>();
  if (emails.length === 0) {
    return out;
  }
  const found = await tx
    .selectFrom("person_emails as e")
    .innerJoin("org_memberships as m", "m.person_id", "e.person_id")
    .select(["e.email", "e.person_id"])
    .where("e.email", "in", [...emails])
    .where("m.org_id", "=", org_id)
    .execute();
  for (const r of found) {
    if (r.person_id !== null) {
      out.set(r.email, r.person_id);
    }
  }
  return out;
}

/**
 * Who owns each session, as the transcript route decides it (T17): the first person whose events were received, else the
 * notes' human author. Used only to compute `can_open_transcript`; the owner is never returned.
 */
async function sessionOwners(
  stores: Stores,
  tx: Tx,
  org_id: Uuid,
  sessions: readonly SessionRow[],
): Promise<Map<string, Uuid | null>> {
  const owners = new Map<string, Uuid | null>();
  if (sessions.length === 0) {
    return owners;
  }
  const res = await stores.ch.query({
    query: `SELECT session_id, argMinIf(person_id, tuple(received_at, person_id), person_id IS NOT NULL) AS owner
            FROM fact_session_events FINAL
            WHERE org_id = {org:UUID} AND session_id IN {keys:Array(String)}
            GROUP BY session_id`,
    query_params: { org: org_id, keys: sessions.map((s) => s.session_key) },
    format: "JSONEachRow",
  });
  for (const r of z.array(ownerRow).parse(await res.json())) {
    owners.set(r.session_id, r.owner);
  }
  const unresolved = sessions.filter((s) => owners.get(s.session_key) == null && s.human_author !== null);
  const byEmail = await ownersFromEmails(tx, org_id, [
    ...new Set(unresolved.map((s) => authorEmail(s.human_author ?? ""))),
  ]);
  for (const s of sessions) {
    if (owners.get(s.session_key) == null) {
      owners.set(
        s.session_key,
        s.human_author === null ? null : (byEmail.get(authorEmail(s.human_author)) ?? null),
      );
    }
  }
  return owners;
}

/** The time of an aggregate that is null when there were no rows (the query types do not say so). */
const millis = (d: Date | null): number => (d === null ? 0 : d.getTime());

/** The note and tracking state of the PR's commits; the same string as the worker job's `noteFingerprint`. */
async function noteFingerprint(tx: Tx, org_id: Uuid, pr_id: Uuid): Promise<string> {
  const commits = tx
    .selectFrom("pr_commits")
    .select("commit_sha")
    .where("org_id", "=", org_id)
    .where("pr_id", "=", pr_id)
    .union(
      tx
        .selectFrom("pr_landed_commits")
        .select("commit_sha")
        .where("org_id", "=", org_id)
        .where("pr_id", "=", pr_id),
    );
  const notes = await tx
    .selectFrom("notes")
    .select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.max("updated_at").as("t")])
    .where("org_id", "=", org_id)
    .where("commit_sha", "in", commits)
    .executeTakeFirstOrThrow();
  const tracking = await tx
    .selectFrom("repo_commits")
    .select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.max("updated_at").as("t")])
    .where("org_id", "=", org_id)
    .where("commit_sha", "in", commits)
    .executeTakeFirstOrThrow();
  return [notes.n, millis(notes.t), tracking.n, millis(tracking.t)].join(":");
}

const finalRow = z.object({ n: num, peak: num, landed: num, rejected: num });

/** `fact_pr_final` summed over the sessions; null while the PR is open or has no rows (FUN-004). */
async function readFunnel(stores: Stores, org_id: Uuid, pr_id: Uuid) {
  const res = await stores.ch.query({
    query: `SELECT count() AS n, sum(peak_ai_lines) AS peak, sum(landed_ai_lines) AS landed, sum(rejected_ai_lines) AS rejected
            FROM fact_pr_final FINAL WHERE org_id = {org:UUID} AND pr_id = {pr:UUID}`,
    query_params: { org: org_id, pr: pr_id },
    format: "JSONEachRow",
  });
  const [r] = z.array(finalRow).parse(await res.json());
  return r === undefined || r.n === 0
    ? null
    : { peak_ai_lines: r.peak, landed_ai_lines: r.landed, rejected_ai_lines: r.rejected };
}

/** Landed commits that are tracked or bot over those that are tracked, bot or untracked (07 M03); null when none. */
async function readCoverage(tx: Tx, org_id: Uuid, repo_id: Uuid, pr_id: Uuid): Promise<number | null> {
  const rows = await tx
    .selectFrom("pr_landed_commits as p")
    .innerJoin("repo_commits as c", (j) =>
      j
        .onRef("c.org_id", "=", "p.org_id")
        .onRef("c.commit_sha", "=", "p.commit_sha")
        .on("c.repo_id", "=", repo_id),
    )
    .select(["c.tracking"])
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("p.org_id", "=", org_id)
    .where("p.pr_id", "=", pr_id)
    .groupBy("c.tracking")
    .execute();
  const count = (...kinds: string[]): number =>
    rows.filter((r) => kinds.includes(r.tracking)).reduce((a, r) => a + Number(r.n), 0);
  const denominator = count("tracked", "bot", "untracked");
  return denominator === 0 ? null : count("tracked", "bot") / denominator;
}

const costRow = z.object({ session_key: z.string(), model: z.string(), cost: num, tokens: z.string() });

/** PR cost from `fact_commit_cost` (T50, 09 section 10 G40 item 2): per session and model; null when nothing was allocated. */
async function readCost(
  stores: Stores,
  org_id: Uuid,
  pr_id: Uuid,
  agents: Map<string, string>,
): Promise<PrCost | null> {
  const res = await stores.ch.query({
    query: `SELECT session_key, model, sum(cost_usd) AS cost, toString(sum(tokens)) AS tokens
            FROM fact_commit_cost FINAL WHERE org_id = {org:UUID} AND pr_id = {pr:UUID}
            GROUP BY session_key, model ORDER BY cost DESC, session_key, model`,
    query_params: { org: org_id, pr: pr_id },
    format: "JSONEachRow",
  });
  const rows = z.array(costRow).parse(await res.json());
  if (rows.length === 0) {
    return null;
  }
  const sessions = rows.map((r) => ({
    session_key: r.session_key,
    agent: agents.get(r.session_key) ?? "",
    model: r.model,
    tokens: toSafeInt(r.tokens),
    cost_usd: round(r.cost),
  }));
  return {
    cost_usd: round(sessions.reduce((a, s) => a + s.cost_usd, 0)),
    tokens: sessions.reduce((a, s) => a + s.tokens, 0),
    sessions,
  };
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;
const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

// ---- the PR list -----------------------------------------------------------------------------------------------------

const cursorBody = z.object({ t: z.number().int(), id: z.uuid() });

function encodeCursor(opened_at: Date, id: Uuid): string {
  return Buffer.from(JSON.stringify({ t: opened_at.getTime(), id })).toString("base64url");
}

function decodeCursor(text: string): z.infer<typeof cursorBody> {
  try {
    const parsed = cursorBody.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // not JSON: the same answer as a well-formed cursor of the wrong shape
  }
  throw AppError.invalidRequest("cursor is not valid");
}

type Viewable = Awaited<ReturnType<typeof policy.viewablePeople>>;

/**
 * Landed authors of each PR: the PR's own author plus the author of every landed commit (T36F1, owner decision in
 * `docs/questions/T36-q2.md`). A PR's cost counts as visible only when every one of them is visible to the caller.
 */
async function prAuthors(tx: Tx, org_id: Uuid, pr_ids: Uuid[]): Promise<Map<Uuid, Set<Uuid>>> {
  const out = new Map<Uuid, Set<Uuid>>(pr_ids.map((id) => [id, new Set<Uuid>()]));
  if (pr_ids.length === 0) {
    return out;
  }
  const own = await tx
    .selectFrom("pull_requests")
    .select(["id", "author_person_id"])
    .where("org_id", "=", org_id)
    .where("id", "in", pr_ids)
    .execute();
  const landed = await tx
    .selectFrom("pr_landed_commits as l")
    .innerJoin("pull_requests as pr", (j) =>
      j.onRef("pr.id", "=", "l.pr_id").onRef("pr.org_id", "=", "l.org_id"),
    )
    .innerJoin("repo_commits as c", (j) =>
      j
        .onRef("c.commit_sha", "=", "l.commit_sha")
        .onRef("c.org_id", "=", "l.org_id")
        .onRef("c.repo_id", "=", "pr.repo_id"),
    )
    .select(["l.pr_id", "c.author_person_id"])
    .where("l.org_id", "=", org_id)
    .where("l.pr_id", "in", pr_ids)
    .execute();
  for (const r of [...own.map((o) => ({ pr_id: o.id, author_person_id: o.author_person_id })), ...landed]) {
    if (r.author_person_id !== null) {
      out.get(r.pr_id)?.add(r.author_person_id);
    }
  }
  return out;
}

/** Who the caller may see (`policy.viewablePeople`), as predicates. */
interface See {
  self: Uuid | null;
  all: boolean;
  ok: (person: Uuid) => boolean;
}

function seeing(p: Principal, viewable: Viewable): See {
  const self = personId(p);
  const all = viewable.kind === "all";
  return {
    self,
    all,
    ok: (a) => a === self || viewable.kind === "all" || viewable.person_ids.includes(a),
  };
}

/** Every author is visible; a PR with no known author is visible only to a caller who sees everyone (fails closed). */
const authorsVisible = (see: See, authors: ReadonlySet<Uuid>): boolean =>
  authors.size === 0 ? see.all : [...authors].every(see.ok);

/** The owner of one session is visible; an unresolved owner is visible only to a caller who sees everyone. */
function ownerVisible(see: See, owners: ReadonlyMap<string, Uuid | null>, key: string): boolean {
  const owner = owners.get(key) ?? null;
  return owner === null ? see.all : see.ok(owner);
}

/**
 * PR cost is person-adjacent (T36F1, owner decision in `docs/questions/T36-q2.md`): all or nothing. It is shown only
 * when every author of the PR AND the owner of every session on it (note sessions and cost rows) are visible to the
 * caller, so a PR with a mix of visible and hidden sessions shows no partial sum (a sum minus the caller's own
 * sessions would leak the others'). Returns the people other than the caller whose data the answer carries.
 */
function costAccess(
  see: See,
  authors: ReadonlySet<Uuid>,
  keys: readonly string[],
  owners: ReadonlyMap<string, Uuid | null>,
): { visible: boolean; others: Uuid[] } {
  if (!authorsVisible(see, authors) || !keys.every((k) => ownerVisible(see, owners, k))) {
    return { visible: false, others: [] };
  }
  const people = [...authors, ...keys.flatMap((k) => owners.get(k) ?? [])];
  return { visible: true, others: [...new Set(people)].filter((a) => a !== see.self) };
}

const costByPrSession = z.object({ pr: z.string(), session_key: z.string(), cost: num, tokens: z.string() });

async function listPrs(ctx: RequestCtx, p: Principal, org_id: Uuid, q: z.infer<typeof prsQuery>) {
  const { stores } = ctx;
  const cursor = q.cursor === undefined ? null : decodeCursor(q.cursor);
  const page = await db.withOrg(stores, org_id, async (tx) => {
    let query = tx
      .selectFrom("pull_requests as p")
      .select([
        "p.id",
        "p.repo_id",
        "p.number",
        "p.title",
        "p.state",
        "p.merged_at",
        "p.opened_at",
        "p.ai_share_landed",
        "p.author_person_id",
      ])
      .where("p.org_id", "=", org_id);
    if (q.repo_id !== undefined) {
      query = query.where("p.repo_id", "=", q.repo_id);
    }
    if (q.state !== undefined) {
      query = query.where("p.state", "=", q.state);
    }
    if (q.from !== undefined) {
      query = query.where("p.opened_at", ">=", new Date(q.from));
    }
    if (q.to !== undefined) {
      query = query.where("p.opened_at", "<", new Date(q.to));
    }
    if (cursor !== null) {
      query = query.where((eb) =>
        eb(
          eb.refTuple(eb.fn("date_trunc", [eb.val("milliseconds"), eb.ref("p.opened_at")]), "p.id"),
          "<",
          eb.tuple(new Date(cursor.t), cursor.id),
        ),
      );
    }
    const found = await query
      .orderBy((eb) => eb.fn("date_trunc", [eb.val("milliseconds"), eb.ref("p.opened_at")]), "desc")
      .orderBy("p.id", "desc")
      .limit(q.limit + 1)
      .execute();
    const shown = found.slice(0, q.limit);
    const ids = shown.map((r) => r.id);
    const pairs = tx
      .selectFrom("pr_commits")
      .select(["pr_id", "commit_sha"])
      .where("org_id", "=", org_id)
      .where("pr_id", "in", ids.length === 0 ? [org_id] : ids)
      .union(
        tx
          .selectFrom("pr_landed_commits")
          .select(["pr_id", "commit_sha"])
          .where("org_id", "=", org_id)
          .where("pr_id", "in", ids.length === 0 ? [org_id] : ids),
      );
    const sessions =
      ids.length === 0
        ? []
        : await tx
            .selectFrom("note_sessions as ns")
            .innerJoin(pairs.as("x"), (j) => j.onRef("x.commit_sha", "=", "ns.commit_sha"))
            .select(["x.pr_id", "ns.session_key", "ns.agent", "ns.model", "ns.human_author"])
            .distinct()
            .where("ns.org_id", "=", org_id)
            .execute();
    // the author of a PR is a person field: only for someone the caller may see (own data always); others are audited
    const see = seeing(p, await policy.viewablePeople(tx, org_id, p));
    const seen = (a: Uuid | null): a is Uuid => a !== null && see.ok(a);
    const authorsByPr = await prAuthors(tx, org_id, ids);
    const authorOk = ids.filter((id) => authorsVisible(see, authorsByPr.get(id) ?? new Set<Uuid>()));
    // cost rows only for PRs whose authors are visible, per session so that every session's owner can be checked
    const costRows: z.infer<typeof costByPrSession>[] = [];
    if (authorOk.length > 0) {
      const res = await stores.ch.query({
        query: `SELECT toString(pr_id) AS pr, session_key, sum(cost_usd) AS cost, toString(sum(tokens)) AS tokens
                FROM fact_commit_cost FINAL
                WHERE org_id = {org:UUID} AND pr_id IN {ids:Array(UUID)} GROUP BY pr_id, session_key`,
        query_params: { org: org_id, ids: authorOk },
        format: "JSONEachRow",
      });
      costRows.push(...z.array(costByPrSession).parse(await res.json()));
    }
    const keysOf = (pr: Uuid): string[] => [
      ...new Set([
        ...sessions.filter((s) => s.pr_id === pr).map((s) => s.session_key),
        ...costRows.filter((c) => c.pr === pr).map((c) => c.session_key),
      ]),
    ];
    const owners = await sessionOwners(
      stores,
      tx,
      org_id,
      [...new Set(authorOk.flatMap(keysOf))].map((k) => ({
        session_key: k,
        agent: null,
        model: null,
        human_author:
          sessions.find((s) => s.session_key === k && s.human_author !== null)?.human_author ?? null,
      })),
    );
    const access = new Map(
      authorOk.map((id) => [id, costAccess(see, authorsByPr.get(id) ?? new Set<Uuid>(), keysOf(id), owners)]),
    );
    const costVisible = new Set(authorOk.filter((id) => access.get(id)?.visible === true));
    const costs = new Map<string, { cost_usd: number; tokens: number }>();
    for (const r of costRows) {
      if (costVisible.has(r.pr)) {
        const have = costs.get(r.pr) ?? { cost_usd: 0, tokens: 0 };
        costs.set(r.pr, { cost_usd: have.cost_usd + r.cost, tokens: have.tokens + toSafeInt(r.tokens) });
      }
    }
    const people = [
      ...shown.flatMap((r) => (seen(r.author_person_id) ? [r.author_person_id] : [])),
      ...[...costVisible].flatMap((id) => access.get(id)?.others ?? []),
    ];
    const others = [...new Set(people)].filter((a) => a !== see.self).sort();
    if (others.length > 0) {
      await audit.record(tx, org_id, see.self, "prs.authors_read", "prs", { person_ids: others });
    }
    return { shown, more: found.length > shown.length, sessions, seen, costVisible, costs };
  });
  const distinct = (
    pr: Uuid,
    pick: (s: { agent: string | null; model: string | null }) => string | null,
  ): string[] =>
    [
      ...new Set(
        page.sessions.flatMap((s) => {
          const v = s.pr_id === pr ? pick(s) : null;
          return v === null || v === "" ? [] : [v];
        }),
      ),
    ].sort();
  const last = page.shown.at(-1);
  return {
    prs: page.shown.map((r) => {
      const c = page.costs.get(r.id);
      return {
        pr_id: r.id,
        repo_id: r.repo_id,
        number: r.number,
        title: r.title,
        state: state.parse(r.state),
        merged_at: iso(r.merged_at),
        ai_share_landed: r.ai_share_landed,
        cost_usd: c === undefined ? null : round(c.cost_usd),
        tokens: c?.tokens ?? null,
        agents: page.costVisible.has(r.id) ? distinct(r.id, (s) => s.agent) : null,
        models: page.costVisible.has(r.id) ? distinct(r.id, (s) => s.model) : null,
        ...(page.seen(r.author_person_id) ? { author_person_id: r.author_person_id } : {}),
      };
    }),
    next_cursor: page.more && last !== undefined ? encodeCursor(last.opened_at, last.id) : null,
  };
}

// ---- /v1/me ----------------------------------------------------------------------------------------------------------

const cubeRows = z.object({ data: z.array(z.record(z.string(), z.unknown())) });

/** A Cube measure as a number: Cube sends numbers as strings, and null where a ratio has no data. */
function measure(rows: Record<string, unknown> | undefined, name: string): number | null {
  const v = rows?.[name];
  if (v === null || v === undefined) {
    return null;
  }
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/** Cube's date range text: UTC, no zone. */
const cubeDate = (d: Date): string => d.toISOString().slice(0, 23);

async function mySummary(ctx: RequestCtx, p: Principal, org_id: Uuid, me: Uuid) {
  const now = ctx.stores.clock.now();
  const dateRange = [cubeDate(new Date(now.getTime() - ME_WINDOW_DAYS * DAY_MS)), cubeDate(now)];
  const own = (member: string, time: string, measures: string[]): JsonValue => ({
    measures,
    filters: [{ member, operator: "equals", values: [me] }],
    timeDimensions: [{ dimension: time, dateRange }],
  });
  const ask = async (query: JsonValue): Promise<Record<string, unknown> | undefined> => {
    try {
      return cubeRows.parse(
        await load(ctx.stores, { principal: p, org: org_id }, query, CUBE_LOAD_TIMEOUT_MS),
      ).data[0];
    } catch (e) {
      if (e instanceof CubeError) {
        ctx.log.error({ org_id, kind: e.kind, detail: e.message }, "me summary: cube failed");
        throw cubeAppError(e); // a timeout is 504 `internal`, as the task asks
      }
      throw e;
    }
  };
  const [commits, sessions, cost] = await Promise.all([
    ask(
      own("Commits.author_person_id", "Commits.landed_week", [
        "Commits.landed_ai_lines",
        "Commits.ai_share_landed",
        "Commits.coverage_commits",
      ]),
    ),
    ask(own("Sessions.person_id", "Sessions.week", ["Sessions.session_count"])),
    ask(own("Cost.person_id", "Cost.day", ["Cost.api_equivalent_cost"])),
  ]);
  return {
    landed_ai_lines_30d: measure(commits, "Commits.landed_ai_lines") ?? 0,
    ai_share_landed_30d: measure(commits, "Commits.ai_share_landed"),
    coverage_30d: measure(commits, "Commits.coverage_commits"),
    sessions_30d: measure(sessions, "Sessions.session_count") ?? 0,
    api_equivalent_cost_30d: measure(cost, "Cost.api_equivalent_cost") ?? 0,
  };
}

// ---- teams -----------------------------------------------------------------------------------------------------------

/** Each team with the team it is reported under: itself with at least `min_team_size` members, else the nearest ancestor that does, up to 5 levels (D47). */
function reportedTeams(
  teams: readonly { id: Uuid; name: string; parent_team_id: Uuid | null }[],
  counts: ReadonlyMap<Uuid, number>,
  min: number,
) {
  const byId = new Map(teams.map((t) => [t.id, t]));
  return teams.flatMap((t) => {
    let at: Uuid | null = t.id;
    for (let level = 0; at !== null && level <= TEAM_LEVELS; level += 1) {
      if ((counts.get(at) ?? 0) >= min) {
        return [
          {
            id: t.id,
            name: t.name,
            parent_team_id: t.parent_team_id,
            member_count: counts.get(t.id) ?? 0,
            effective_team_id: at,
            reported_as_parent: at !== t.id,
          },
        ];
      }
      at = byId.get(at)?.parent_team_id ?? null;
    }
    // no team up the chain reaches the minimum: left out of the list (its activity still counts in org totals)
    return [];
  });
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "GET",
    url: "/v1/repos",
    errorShape: "api",
    schema: { query: reposQuery },
    handler: async (ctx, { query }) => {
      await webPrincipal(ctx);
      const o = await org(ctx);
      const rows = await db.withOrg(ctx.stores, o.org_id, (tx) => {
        const q = tx
          .selectFrom("repos")
          .select([
            "id",
            "full_name",
            "url_normalized",
            "default_branch",
            "archived",
            "private",
            "last_fetched_at",
          ])
          .where("org_id", "=", o.org_id)
          .orderBy("full_name")
          .orderBy("id");
        return query.include_archived === true ? q.execute() : q.where("archived", "=", false).execute();
      });
      return {
        repos: rows.map((r) => ({
          id: r.id,
          full_name: r.full_name,
          url: r.url_normalized,
          default_branch: r.default_branch,
          archived: r.archived,
          private: r.private,
          last_fetched_at: iso(r.last_fetched_at),
        })),
      };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/teams",
    errorShape: "api",
    handler: async (ctx) => {
      await webPrincipal(ctx);
      const o = await org(ctx);
      const teams = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const min = await settings.value(tx, o.org_id, "min_team_size", z.number().int().min(1));
        const list = await tx
          .selectFrom("teams")
          .select(["id", "name", "parent_team_id"])
          .where("org_id", "=", o.org_id)
          .execute();
        const counted = await tx
          .selectFrom("team_members")
          .select("team_id")
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .where("org_id", "=", o.org_id)
          .groupBy("team_id")
          .execute();
        return reportedTeams(list, new Map(counted.map((c) => [c.team_id, Number(c.n)])), min);
      });
      return { teams: teams.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)) };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/prs",
    errorShape: "api",
    schema: { query: prsQuery },
    handler: async (ctx, { query }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      return listPrs(ctx, p, o.org_id, query);
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/prs/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const { stores } = ctx;
      const found = await db.withOrg(stores, o.org_id, async (tx) => {
        const pr = await loadPr(tx, o.org_id, params.id);
        const sessions = await prSessions(tx, o.org_id, pr.id);
        const owners = await sessionOwners(stores, tx, o.org_id, sessions);
        // a session's key, agent and model are person-adjacent: shown only when the PR's authors and the session's owner
        // are visible to the caller (T36F1, PRV1), or to everyone when the org setting reveals them; reads of other
        // people's are audited (one row)
        const see = seeing(p, await policy.viewablePeople(tx, o.org_id, p));
        const reveal = await settings.value(tx, o.org_id, "privacy.per_line_agent_visible", z.boolean());
        const authors = (await prAuthors(tx, o.org_id, [pr.id])).get(pr.id) ?? new Set<Uuid>();
        const shown = new Set(
          sessions
            .filter(
              (s) => reveal || (authorsVisible(see, authors) && ownerVisible(see, owners, s.session_key)),
            )
            .map((s) => s.session_key),
        );
        const others = [
          ...new Set(
            reveal || shown.size === 0 ? [] : [...authors, ...[...shown].flatMap((k) => owners.get(k) ?? [])],
          ),
        ].filter((a) => a !== see.self);
        if (others.length > 0) {
          await audit.record(tx, o.org_id, see.self, "prs.authors_read", "prs", {
            person_ids: others.sort(),
          });
        }
        return {
          pr,
          sessions,
          owners,
          shown,
          coverage: await readCoverage(tx, o.org_id, pr.repo_id, pr.id),
        };
      });
      const { pr } = found;
      const prState = state.parse(pr.state);
      const method = mergeMethod.safeParse(pr.merge_method);
      return {
        id: pr.id,
        repo_id: pr.repo_id,
        repo_full_name: pr.repo_full_name,
        number: pr.number,
        title: pr.title,
        state: prState,
        merge_method: method.success ? method.data : null,
        draft: pr.draft,
        opened_at: pr.opened_at.toISOString(),
        merged_at: iso(pr.merged_at),
        closed_at: iso(pr.closed_at),
        additions: pr.additions,
        deletions: pr.deletions,
        head_sha: pr.head_sha,
        ai_share_landed: pr.ai_share_landed,
        coverage: found.coverage,
        funnel: prState === "open" ? null : await readFunnel(stores, o.org_id, pr.id),
        sessions: found.sessions.map((s) => ({
          session_key: found.shown.has(s.session_key) ? s.session_key : null,
          agent: found.shown.has(s.session_key) ? (s.agent ?? "") : null,
          model: found.shown.has(s.session_key) ? (s.model ?? "") : null,
          can_open_transcript: policy.canOpenTranscript(p, found.owners.get(s.session_key) ?? null),
        })),
      };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/prs/:id/attribution",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }): Promise<HttpReply<AttributionResponse | { status: string }>> => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const { stores } = ctx;
      const { pr, sessions, fingerprint, see, authors } = await db.withOrg(stores, o.org_id, async (tx) => {
        const row = await loadPr(tx, o.org_id, params.id);
        return {
          pr: row,
          sessions: await prSessions(tx, o.org_id, row.id),
          fingerprint: await noteFingerprint(tx, o.org_id, row.id),
          see: seeing(p, await policy.viewablePeople(tx, o.org_id, p)),
          authors: (await prAuthors(tx, o.org_id, [row.id])).get(row.id) ?? new Set<Uuid>(),
        };
      });
      // a merged PR is keyed by its merge commit, any other by its head (09 section 10 E2)
      const head = pr.state === "merged" ? (pr.merge_commit_sha ?? pr.head_sha) : pr.head_sha;
      if (head === null) {
        throw AppError.notFound("pull request has no head commit yet");
      }
      const pending = async (): Promise<HttpReply<{ status: string }>> => {
        await db.withOrg(stores, o.org_id, (tx) =>
          jobs.enqueue(tx, o.org_id, jobs.newJob.prAttributionRender(pr.id, head), stores.clock.now()),
        );
        return { status: 202, body: { status: "pending" } };
      };
      let text: string;
      try {
        text = Buffer.from(await stores.blobContainer("cache").get(blobKey(o.org_id, pr.id, head))).toString(
          "utf8",
        );
      } catch (e) {
        if (e instanceof AppError && e.kind === "not_found") {
          return pending(); // never rendered, or the blob expired
        }
        throw e;
      }
      const { fingerprint: rendered_at, ...rendered } = renderedAttribution.parse(JSON.parse(text));
      if (rendered_at !== fingerprint) {
        // a note arrived or a class changed since the render (an open PR is usually rendered before its notes): render again
        return pending();
      }
      // cost only when the authors and every session's owner are visible (all or nothing); the read is audited here,
      // when the cost is actually returned
      let cost = authorsVisible(see, authors)
        ? await readCost(
            stores,
            o.org_id,
            pr.id,
            new Map(sessions.map((s) => [s.session_key, s.agent ?? ""])),
          )
        : null;
      // One read of the owners serves the cost and the per-line values. PRV1: a line's agent, model and session key follow
      // the same all-or-nothing rule per line (authors and the line's session owner visible), unless the org setting
      // `privacy.per_line_agent_visible` reveals them. Reads of other people's data are audited once.
      const lineKeys = new Set(rendered.files.flatMap((f) => f.lines.flatMap((l) => l.session_key ?? [])));
      const priced = cost === null ? [] : cost.sessions.map((s) => s.session_key);
      const access = await db.withOrg(stores, o.org_id, async (tx) => {
        const reveal = await settings.value(tx, o.org_id, "privacy.per_line_agent_visible", z.boolean());
        const costKeys = [...new Set([...sessions.map((s) => s.session_key), ...priced])];
        const keys = [...new Set([...costKeys, ...lineKeys])];
        // the owners are needed for a cost block, or to decide a line; not when the lines are shown to this caller anyway
        // (a caller who sees everyone, or the setting reveals them) and there is no cost to check
        const needOwners = cost !== null || !(reveal || see.all);
        const owners = needOwners
          ? await sessionOwners(
              stores,
              tx,
              o.org_id,
              keys.map((k) => ({
                session_key: k,
                agent: null,
                model: null,
                human_author: sessions.find((s) => s.session_key === k)?.human_author ?? null,
              })),
            )
          : new Map<string, Uuid | null>();
        const result = costAccess(see, authors, costKeys, owners);
        const lineShown = (k: string | null): boolean =>
          reveal || (k === null ? see.all : authorsVisible(see, authors) && ownerVisible(see, owners, k));
        const shownKeys = reveal ? [] : [...lineKeys].filter((k) => lineShown(k));
        const audited = [
          ...(cost !== null && result.visible ? result.others : []),
          ...(shownKeys.length === 0 ? [] : [...authors, ...shownKeys.flatMap((k) => owners.get(k) ?? [])]),
        ].filter((a) => a !== see.self);
        if (audited.length > 0) {
          await audit.record(tx, o.org_id, see.self, "prs.authors_read", "prs", {
            person_ids: [...new Set(audited)].sort(),
          });
        }
        return { costVisible: result.visible, lineShown };
      });
      cost = access.costVisible ? cost : null;
      const files = rendered.files.map((f) => ({
        path: f.path,
        lines: f.lines.map((l) =>
          access.lineShown(l.session_key) ? l : { ...l, session_key: null, agent: null, model: null },
        ),
      }));
      // what the PR is now comes from its row; the blob holds only the lines
      const method = mergeMethod.safeParse(pr.merge_method);
      return {
        status: 200,
        body: {
          ...rendered,
          files,
          title: pr.title,
          state: state.parse(pr.state),
          merge_method: method.success ? method.data : null,
          cost,
        },
      };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/me",
    errorShape: "api",
    handler: async (ctx) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const me = personId(p);
      if (me === null) {
        throw AppError.unauthenticated();
      }
      const [session, summary, low_coverage_threshold] = await Promise.all([
        directory.sessionInfo(ctx.stores, me, o.slug),
        mySummary(ctx, p, o.org_id, me),
        db.withOrg(ctx.stores, o.org_id, (tx) =>
          settings.value(tx, o.org_id, "low_coverage_threshold", z.number().min(0).max(1)),
        ),
      ]);
      return { session, summary, display: { low_coverage_threshold } };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
