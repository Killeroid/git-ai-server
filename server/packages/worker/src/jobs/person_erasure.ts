// Owned by T41 (09 section 6.2, 10 G31, G36 item 8, G37 item 6, G39 item 9; RET-005 to RET-010, PRV-018). `person_erasure {erasure_request_id}`
// removes or pseudonymises one person's data across Postgres, ClickHouse and Blob and writes `erasure_requests.report`.
//
// - `leaver`: credentials only (scope `org` first removes the person's membership, team and team-manager rows of that org and revokes
//   credentials when no membership is left; scope `all` and an automatic request revoke them straight away). Nothing else changes.
// - `erasure`: the full procedure (scope `org`: that org only; scope `all`: every org and the deployment-level rows).
// Notes and their ClickHouse copies (`note_sessions`, `note_ranges`, Postgres `notes*`) are never modified (RET-008, D60).
//
// Order: Postgres first (so `facts_sync` copies converge on the pseudonym), then ClickHouse, then Blob. The rows that identify the
// person (`person_emails`, the `people` row) are rewritten last, after ClickHouse, so a retry after a ClickHouse failure still knows
// every email to look for. Everything is idempotent: a re-run changes nothing and reports zero counts. The report holds ids and
// counts only, never names, emails or transcript text.
import { createHash } from "node:crypto";
import { audit, db, jobs, type JsonValue, type Stores, type Tx, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobHandler, JobOutcome } from "./types.js";

/** The fixed namespace of the pseudonym (the same in every deployment). */
const PSEUDO_NAMESPACE = "6f1c2a5e-7d3b-4f0a-9c8e-2b1d4a6e8f10";
const RETRY_MS = 60_000;
const RAW_BATCH = 1000;
const MAX_PASSES = 5;
const BUNDLE_SCAN_MAX = 50_000;
const BUNDLE_CONCURRENCY = 20;
const NOTE_COPIES = ["note_sessions", "note_ranges"];
const EMAIL_COLUMNS = ["email", "author_email", "committer_email", "author"];
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** RFC 4122 version 5 UUID of `name` in `namespace` (the `uuid` package is core's dependency, not the worker's). */
export function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const h = createHash("sha1").update(ns).update(name, "utf8").digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x50;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const x = b.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** The deterministic pseudonym of a person (D42): `pseudo_id` and the pseudonymous email `erased-<8 hex>@invalid`. */
export function pseudonym(person_id: Uuid, hex = 8): { pseudo_id: string; email: string } {
  const pseudo_id = uuidV5(`erased:${person_id}`, PSEUDO_NAMESPACE);
  return { pseudo_id, email: `erased-${pseudo_id.replaceAll("-", "").slice(0, hex)}@invalid` };
}

/**
 * The pseudonymous email: the 8-hex form of the task, or a longer one when another person already holds it
 * (`people_email` is unique). Deterministic: a re-run finds the person's own row and keeps the same value.
 */
async function pseudonymEmail(
  stores: Stores,
  person_id: Uuid,
): Promise<{ pseudo_id: string; email: string }> {
  for (const hex of [8, 12, 16, 20, 32]) {
    const candidate = pseudonym(person_id, hex);
    const taken = await db.withPlatform(stores, (tx) =>
      tx
        .selectFrom("people")
        .select("id")
        .where(sql<string>`lower(primary_email)`, "=", candidate.email)
        .where("id", "<>", person_id)
        .executeTakeFirst(),
    );
    if (taken === undefined) {
      return candidate;
    }
  }
  throw new StepError("postgres", "no free pseudonymous email");
}

type Postgres = Record<string, number | string>;
interface Report {
  mode: string;
  scope: string;
  variant?: string;
  pseudo_id: string;
  postgres: Postgres;
  clickhouse: {
    fact_session_events_deleted: number;
    otel_raw_rows_deleted: number;
    quarantine_rows_deleted: number;
    emails_pseudonymised: Record<string, number>;
  };
  blob: {
    raw_uploads: string;
    raw_batches_deleted: number;
    cas_objects_deleted: number;
    bundles_deleted: number;
    bundle_scan_truncated?: boolean;
  };
  notes_untouched: { note_sessions_referencing_person: number };
  error: { step: string; message: string } | null;
  started_at: string;
  completed_at: string | null;
}

const POSTGRES_ZERO: Postgres = {
  web_sessions_revoked: 0,
  oauth_tokens_revoked: 0,
  api_keys_revoked: 0,
  device_codes_deleted: 0,
  install_nonces_deleted: 0,
  link_states_deleted: 0,
  person_emails_deleted: 0,
  github_accounts_unlinked: 0,
  client_installs_unlinked: 0,
  repo_commits_emails_pseudonymised: 0,
  seat_assignments_deleted: 0,
  team_members_deleted: 0,
  team_managers_deleted: 0,
  org_memberships_deleted: 0,
  org_join_requests_deleted: 0,
  platform_role_grants_deleted: 0,
  person_identities_deleted: 0,
  email_login_codes_deleted: 0,
  people_row: "unchanged",
};

/** A failure that remembers which step it happened in (the report names it). */
class StepError extends Error {
  constructor(
    readonly step: string,
    message: string,
  ) {
    super(message);
  }
}

async function inStep<T>(step: string, emails: readonly string[], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    let message = e instanceof Error ? e.message : "unknown error";
    for (const email of emails) {
      message = message.replaceAll(new RegExp(escapeRe(email), "gi"), "[email]");
    }
    throw new StepError(step, message.slice(0, 300));
  }
}

const n = (r: { numDeletedRows?: bigint; numUpdatedRows?: bigint; numAffectedRows?: bigint }): number =>
  Number(r.numDeletedRows ?? r.numUpdatedRows ?? r.numAffectedRows ?? 0n);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

/** Matches one of `emails` as a whole token (not inside a longer address), case-insensitively (RE2 syntax). */
const SEP = "[^a-z0-9._%+-]";
function emailPattern(emails: readonly string[]): string {
  return `(?i)(?:^|${SEP})(?:${emails.map(escapeRe).join("|")})(?:$|${SEP})`;
}
function emailCapturePattern(emails: readonly string[]): string {
  return `(?i)(^|${SEP})(?:${emails.map(escapeRe).join("|")})($|${SEP})`;
}

interface Req {
  id: Uuid;
  org_id: Uuid;
  person_id: Uuid;
  mode: "leaver" | "erasure";
  scope: "org" | "all";
  status: string;
  trigger: "admin" | "auto";
  /** `membership_removal` for a request made by `createOrgLeaver` (T48); null for every other request. */
  variant: string | null;
}

const reqSchema = z.object({
  id: z.string(),
  org_id: z.string(),
  person_id: z.string(),
  mode: z.enum(["leaver", "erasure"]),
  scope: z.enum(["org", "all"]),
  status: z.string(),
  trigger: z.enum(["admin", "auto"]),
  report: z.unknown(),
});
const variantOf = (report: unknown): string | null => {
  const parsed = z.object({ variant: z.string() }).safeParse(report);
  return parsed.success ? parsed.data.variant : null;
};

// ---- Postgres ---------------------------------------------------------------------------------------

/** Revokes the person's credentials (only rows not yet revoked) and deletes their one-time artefacts. */
async function revokeCredentials(
  tx: Tx,
  person: Uuid,
  now: Date,
  pg: Postgres,
  withLinkStates: boolean,
): Promise<void> {
  const add = (k: string, v: number): void => {
    pg[k] = Number(pg[k] ?? 0) + v;
  };
  add(
    "web_sessions_revoked",
    n(
      await tx
        .updateTable("web_sessions")
        .set({ revoked_at: now })
        .where("person_id", "=", person)
        .where("revoked_at", "is", null)
        .executeTakeFirst(),
    ),
  );
  add(
    "oauth_tokens_revoked",
    n(
      await tx
        .updateTable("oauth_tokens")
        .set({ revoked_at: now })
        .where("person_id", "=", person)
        .where("revoked_at", "is", null)
        .executeTakeFirst(),
    ),
  );
  add(
    "api_keys_revoked",
    n(
      await tx
        .updateTable("api_keys")
        .set({ revoked_at: now })
        .where("person_id", "=", person)
        .where("principal_type", "=", "personal")
        .where("revoked_at", "is", null)
        .executeTakeFirst(),
    ),
  );
  add(
    "device_codes_deleted",
    n(await tx.deleteFrom("oauth_device_codes").where("person_id", "=", person).executeTakeFirst()),
  );
  add(
    "install_nonces_deleted",
    n(await tx.deleteFrom("install_nonces").where("person_id", "=", person).executeTakeFirst()),
  );
  if (withLinkStates) {
    add(
      "link_states_deleted",
      n(await tx.deleteFrom("oauth_link_states").where("person_id", "=", person).executeTakeFirst()),
    );
  }
}

/** Deletes the person's membership, team and team-manager rows in `org` (all orgs when null), plus the extra tables of an erasure. */
async function deleteOrgRows(
  tx: Tx,
  person: Uuid,
  org: Uuid | null,
  pg: Postgres,
  extra: boolean,
): Promise<void> {
  type OrgTable =
    "team_members" | "team_managers" | "org_memberships" | "seat_assignments" | "org_join_requests";
  const tables: [string, OrgTable][] = [
    ["team_members_deleted", "team_members"],
    ["team_managers_deleted", "team_managers"],
    ["org_memberships_deleted", "org_memberships"],
    ...(extra
      ? [
          ["seat_assignments_deleted", "seat_assignments"] satisfies [string, OrgTable],
          ["org_join_requests_deleted", "org_join_requests"] satisfies [string, OrgTable],
        ]
      : []),
  ];
  for (const [key, table] of tables) {
    let q = tx.deleteFrom(table).where("person_id", "=", person);
    if (org !== null) {
      q = q.where("org_id", "=", org);
    }
    pg[key] = Number(pg[key] ?? 0) + n(await q.executeTakeFirst());
  }
  if (extra) {
    // PRV2: access windows the person opened (with their free-text reasons) go, and their id leaves other people's
    // named-people windows. Not in the report: its keys are a fixed contract.
    const own = tx.deleteFrom("person_access_windows").where("actor_person_id", "=", person);
    await (org === null ? own : own.where("org_id", "=", org)).execute();
    const scope = org === null ? sql`TRUE` : sql`org_id = ${org}`;
    await sql`UPDATE person_access_windows SET person_ids = array_remove(person_ids, ${person}::uuid)
      WHERE ${scope} AND ${person}::uuid = ANY(person_ids)`.execute(tx);
  }
}

/** Sets `repo_commits.author_email` and `committer_email` that match one of `emails` to the pseudonymous email. */
async function pseudonymiseCommits(
  tx: Tx,
  org: Uuid | null,
  emails: readonly string[],
  pseudo: string,
): Promise<number> {
  if (emails.length === 0) {
    return 0;
  }
  const scope = org === null ? sql`TRUE` : sql`org_id = ${org}`;
  const r = await sql`
    UPDATE repo_commits SET
      author_email = CASE WHEN lower(author_email) = ANY(${emails}::text[]) THEN ${pseudo} ELSE author_email END,
      committer_email = CASE WHEN lower(committer_email) = ANY(${emails}::text[]) THEN ${pseudo} ELSE committer_email END
    WHERE ${scope} AND (lower(author_email) = ANY(${emails}::text[]) OR lower(committer_email) = ANY(${emails}::text[]))`.execute(
    tx,
  );
  return n(r);
}

/** Unlinks the person's CLI installs (`client_installs.person_id`), in one org or in all. */
async function unlinkInstalls(tx: Tx, person: Uuid, org: Uuid | null): Promise<number> {
  let q = tx.updateTable("client_installs").set({ person_id: null }).where("person_id", "=", person);
  if (org !== null) {
    q = q.where("org_id", "=", org);
  }
  return n(await q.executeTakeFirst());
}

async function postgresPhase(
  stores: Stores,
  req: Req,
  emails: readonly string[],
  pseudo: string,
  now: Date,
  pg: Postgres,
): Promise<void> {
  const add = (k: string, v: number): void => {
    pg[k] = Number(pg[k] ?? 0) + v;
  };
  if (req.mode === "leaver" && req.variant === "membership_removal") {
    // membership removal (G39 item 9), marked by `report.variant` that `createOrgLeaver` writes: the org's rows go; credentials only when no membership is left anywhere
    await db.withOrg(stores, req.org_id, (tx) => deleteOrgRows(tx, req.person_id, req.org_id, pg, false));
    await db.withPlatform(stores, async (tx) => {
      const left = await tx
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", req.person_id)
        .limit(1)
        .executeTakeFirst();
      if (left === undefined) {
        await revokeCredentials(tx, req.person_id, now, pg, false);
      }
    });
    return;
  }
  if (req.mode === "leaver") {
    await db.withPlatform(stores, (tx) => revokeCredentials(tx, req.person_id, now, pg, false));
    return;
  }
  if (req.scope === "org") {
    await db.withOrg(stores, req.org_id, async (tx) => {
      await deleteOrgRows(tx, req.person_id, req.org_id, pg, true);
      add("client_installs_unlinked", await unlinkInstalls(tx, req.person_id, req.org_id));
      add("repo_commits_emails_pseudonymised", await pseudonymiseCommits(tx, req.org_id, emails, pseudo));
    });
    return;
  }
  await db.withPlatform(stores, async (tx) => {
    await revokeCredentials(tx, req.person_id, now, pg, true);
    add(
      "github_accounts_unlinked",
      n(
        await tx
          .updateTable("github_accounts")
          .set({ person_id: null, link_source: "manual", login: pseudo.replace("@invalid", "") })
          .where("person_id", "=", req.person_id)
          .executeTakeFirst(),
      ),
    );
    add("client_installs_unlinked", await unlinkInstalls(tx, req.person_id, null));
    add("repo_commits_emails_pseudonymised", await pseudonymiseCommits(tx, null, emails, pseudo));
    await deleteOrgRows(tx, req.person_id, null, pg, true);
    add(
      "platform_role_grants_deleted",
      n(
        await tx.deleteFrom("platform_role_grants").where("person_id", "=", req.person_id).executeTakeFirst(),
      ),
    );
    add(
      "person_identities_deleted",
      n(await tx.deleteFrom("person_identities").where("person_id", "=", req.person_id).executeTakeFirst()),
    );
    if (emails.length > 0) {
      add(
        "email_login_codes_deleted",
        n(await sql`DELETE FROM email_login_codes WHERE lower(email) = ANY(${emails}::text[])`.execute(tx)),
      );
    }
  });
}

/** Scope `all` only, after ClickHouse: the rows that identify the person. */
async function identifierPhase(
  stores: Stores,
  req: Req,
  pseudo: string,
  now: Date,
  pg: Postgres,
): Promise<void> {
  await db.withPlatform(stores, async (tx) => {
    pg.person_emails_deleted =
      Number(pg.person_emails_deleted ?? 0) +
      n(await tx.deleteFrom("person_emails").where("person_id", "=", req.person_id).executeTakeFirst());
    const changed = await sql`
      UPDATE people SET display_name = 'Former member', primary_email = ${pseudo}, active = false,
        deactivated_at = COALESCE(deactivated_at, ${now})
      WHERE id = ${req.person_id}
        AND (display_name <> 'Former member' OR primary_email <> ${pseudo} OR active)`.execute(tx);
    pg.people_row = n(changed) > 0 ? "pseudonymised" : "unchanged";
  });
}

// ---- ClickHouse -------------------------------------------------------------------------------------

const chColumn = z.object({
  table: z.string(),
  name: z.string(),
  engine: z.string(),
  default_kind: z.string(),
  default_expression: z.string(),
  in_key: z.coerce.number(),
});
type ChColumn = z.infer<typeof chColumn>;

async function chRows<T>(
  stores: Stores,
  query: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
): Promise<T[]> {
  const rs = await stores.ch.query({ query, query_params: params, format: "JSONEachRow" });
  return z.array(schema).parse(await rs.json());
}

async function chCount(
  stores: Stores,
  from: string,
  where: string,
  params: Record<string, unknown>,
): Promise<number> {
  const [row] = await chRows(
    stores,
    `SELECT count() AS n FROM ${from} WHERE ${where}`,
    params,
    z.object({ n: z.coerce.number() }),
  );
  return row?.n ?? 0;
}

const chMutate = (stores: Stores, query: string, params: Record<string, unknown>): Promise<unknown> =>
  stores.ch.command({ query, query_params: params, clickhouse_settings: { mutations_sync: "2" } });

/** The WHERE fragment for rows whose attribute maps carry the person's email or subject (bound `emails` and `subjects`). */
const attributeMatch = (maps: readonly string[]): string =>
  maps
    .map(
      (m) =>
        `lower(\`${m}\`['user.email']) IN {emails:Array(String)} OR lower(\`${m}\`['gitai.auth.subject']) IN {subjects:Array(String)}`,
    )
    .join(" OR ");

const finalOf = (engine: string): string => (engine.startsWith("Replacing") ? " FINAL" : "");

/** True when ClickHouse refuses to UPDATE the column: it is in a key or a MATERIALIZED key column is computed from it. */
function isKeyColumn(c: ChColumn, cols: readonly ChColumn[]): boolean {
  return (
    c.in_key === 1 ||
    cols.some((o) => o.default_kind === "MATERIALIZED" && o.default_expression.includes(c.name))
  );
}

/**
 * The row-rewrite for a key column (the Claude Code fact tables key their rows on the email): copies the matching rows with
 * the pseudonym in `col` (the MATERIALIZED key is recomputed on insert), then deletes the originals. A crash in between leaves
 * both versions; the retry copies again and the engine (ReplacingMergeTree on the same key) keeps one.
 */
async function rewriteRows(
  stores: Stores,
  table: string,
  col: string,
  cols: readonly ChColumn[],
  where: string,
  params: Record<string, unknown>,
): Promise<void> {
  const insertable = cols
    .filter((c) => !["MATERIALIZED", "ALIAS", "EPHEMERAL"].includes(c.default_kind))
    .map((c) => c.name);
  if (!insertable.every((name) => IDENT.test(name))) {
    throw new StepError("clickhouse", `table ${table} has a column that cannot be rewritten`);
  }
  const list = insertable.map((name) => `\`${name}\``).join(", ");
  const select = insertable.map((name) => (name === col ? "{pseudo:String}" : `\`${name}\``)).join(", ");
  await stores.ch.command({
    query: `INSERT INTO \`${table}\` (${list}) SELECT ${select} FROM \`${table}\`${finalOf(cols[0]?.engine ?? "")} WHERE ${where}`,
    query_params: params,
  });
  await chMutate(stores, `DELETE FROM \`${table}\` WHERE ${where}`, params);
}

async function clickhousePhase(
  stores: Stores,
  req: Req,
  emails: readonly string[],
  sessionKeys: readonly string[],
  pseudo: string,
  report: Report,
): Promise<void> {
  const db_name = stores.config.clickhouse_db;
  const columns = await chRows(
    stores,
    `SELECT c.table AS table, c.name AS name, t.engine AS engine, c.default_kind AS default_kind,
            c.default_expression AS default_expression, toUInt8(c.is_in_sorting_key OR c.is_in_partition_key) AS in_key
     FROM system.columns AS c INNER JOIN system.tables AS t ON t.database = c.database AND t.name = c.table
     WHERE c.database = {db:String} AND t.engine NOT IN ('View', 'MaterializedView', 'Dictionary', 'Null')`,
    { db: db_name },
    chColumn,
  );
  const byTable = new Map<string, ChColumn[]>();
  for (const c of columns) {
    byTable.set(c.table, [...(byTable.get(c.table) ?? []), c]);
  }
  const has = (table: string, col: string): boolean => (byTable.get(table) ?? []).some((c) => c.name === col);
  const engineOf = (table: string): string => byTable.get(table)?.[0]?.engine ?? "";
  const orgs = req.scope === "org" ? [req.org_id] : null;
  const orgWhere = orgs === null ? "" : " AND org_id = {org:UUID}";
  const base: Record<string, unknown> = orgs === null ? {} : { org: req.org_id };

  // 1. transcripts of every session the person owns (events carrying their id, sessions of their checkpoints, sessions their notes name)
  const owned =
    `(person_id = {pid:UUID} OR session_id IN (SELECT session_id FROM fact_checkpoint WHERE person_id = {pid:UUID}${orgWhere})` +
    ` OR session_id IN {keys:Array(String)})`;
  const tp = { ...base, pid: req.person_id, keys: [...sessionKeys] };
  const where = `1 = 1${orgWhere} AND ${owned}`;
  report.clickhouse.fact_session_events_deleted = await chCount(
    stores,
    "fact_session_events FINAL",
    where,
    tp,
  );
  if (report.clickhouse.fact_session_events_deleted > 0) {
    await chMutate(stores, `DELETE FROM fact_session_events WHERE ${where}`, tp);
  }

  // 2. raw OTel rows carrying the person's email or subject (the subject is the person id or an email)
  const subjects = [...emails, req.person_id.toLowerCase()];
  const op = { ...base, emails: [...emails], subjects };
  let otel = 0;
  for (const [table, cols] of byTable) {
    if (
      !table.startsWith("otel_") ||
      !IDENT.test(table) ||
      !cols.some((c) => c.name === "ResourceAttributes")
    ) {
      continue;
    }
    const maps = cols.map((c) => c.name).filter((c) => /^(Resource|Log|Span)?Attributes$/.test(c));
    const match = attributeMatch(maps);
    const orgStamp = orgs === null ? "" : " AND ResourceAttributes['gitai.org_id'] = {org:String}";
    const w = `(${match})${orgStamp}`;
    const count = await chCount(stores, `\`${table}\`${finalOf(engineOf(table))}`, w, op);
    if (count > 0) {
      await chMutate(stores, `DELETE FROM \`${table}\` WHERE ${w}`, op);
    }
    otel += count;
  }
  report.clickhouse.otel_raw_rows_deleted = otel;

  // 2b. the same rows still waiting in quarantine (the worker reaches them through the role `gitai_quarantine_admin`, CHU1)
  const held = await chRows(
    stores,
    `SELECT table, groupArray(name) AS cols FROM system.columns
     WHERE database = 'otel_quarantine' AND table LIKE 'otel\\_%' GROUP BY table`,
    {},
    z.object({ table: z.string(), cols: z.array(z.string()) }),
  );
  let quarantined = 0;
  for (const { table, cols } of held) {
    if (!IDENT.test(table) || !cols.includes("ResourceAttributes")) {
      continue;
    }
    const maps = cols.filter((c) => /^(Resource|Log|Span)?Attributes$/.test(c));
    const orgStamp = orgs === null ? "" : " AND ResourceAttributes['gitai.org_id'] = {org:String}";
    const w = `(${attributeMatch(maps)})${orgStamp}`;
    const count = await chCount(stores, `otel_quarantine.\`${table}\``, w, op);
    if (count > 0) {
      await chMutate(stores, `DELETE FROM otel_quarantine.\`${table}\` WHERE ${w}`, op);
    }
    quarantined += count;
  }
  report.clickhouse.quarantine_rows_deleted = quarantined;

  // 3. email columns of every other table (the note-derived copies stay, RET-008)
  if (emails.length === 0) {
    return;
  }
  const pattern = emailPattern(emails);
  for (const [table, cols] of byTable) {
    if (NOTE_COPIES.includes(table) || !IDENT.test(table)) {
      continue;
    }
    for (const c of cols) {
      if (!EMAIL_COLUMNS.includes(c.name) || !IDENT.test(c.name)) {
        continue;
      }
      if (orgs !== null && !has(table, "org_id")) {
        continue;
      }
      const w = `match(\`${c.name}\`, {pattern:String})${has(table, "org_id") && orgs !== null ? " AND org_id = {org:UUID}" : ""}`;
      const p = { ...base, pattern, pseudo };
      const count = await chCount(stores, `\`${table}\`${finalOf(c.engine)}`, w, p);
      if (count > 0) {
        report.clickhouse.emails_pseudonymised[`${table}.${c.name}`] = count;
        if (isKeyColumn(c, cols)) {
          await rewriteRows(stores, table, c.name, cols, w, p);
        } else {
          await chMutate(
            stores,
            `ALTER TABLE \`${table}\` UPDATE \`${c.name}\` = {pseudo:String} WHERE ${w}`,
            p,
          );
        }
      }
    }
  }
  // the raw CLI events keep the author inside their JSON attributes
  if (has("gitai_events_raw", "attrs")) {
    const w = `match(attrs, {pattern:String})${orgs === null ? "" : " AND org_id = {org:UUID}"}`;
    const p = { ...base, pattern, pseudo, capture: emailCapturePattern(emails) };
    const count = await chCount(stores, `gitai_events_raw${finalOf(engineOf("gitai_events_raw"))}`, w, p);
    if (count > 0) {
      report.clickhouse.emails_pseudonymised["gitai_events_raw.attrs"] = count;
      // a match consumes its separators, so two addresses sharing one separator need another pass (bounded)
      for (let pass = 0; pass < MAX_PASSES; pass += 1) {
        await chMutate(
          stores,
          `ALTER TABLE gitai_events_raw UPDATE attrs = replaceRegexpAll(attrs, {capture:String}, concat('\\\\1', {pseudo:String}, '\\\\2')) WHERE ${w}`,
          p,
        );
        if ((await chCount(stores, `gitai_events_raw${finalOf(engineOf("gitai_events_raw"))}`, w, p)) === 0) {
          break;
        }
      }
    }
  }
}

// ---- Blob -------------------------------------------------------------------------------------------

/**
 * `cas_objects` the person uploaded (`uploaded_by` is the person id, or the key id of a key without a person), with their blobs
 * (the `cas` container, key from the row), and the bundle blobs they created (`bundles/{org}/{id}` carry `created_by`; no table,
 * so the prefix is listed, at most BUNDLE_SCAN_MAX objects per org and run, 20 reads at a time).
 * T21 stores one `uploaded_by` per hash: an object another person uploaded too (their upload was a no-op) goes with its first uploader.
 */
async function casPhase(stores: Stores, req: Req, uploaders: readonly Uuid[], report: Report): Promise<void> {
  let cas = 0;
  for (;;) {
    const batch = await db.withPlatform(stores, (tx) => {
      let q = tx
        .selectFrom("cas_objects")
        .select(["org_id", "hash", "blob_key"])
        .where("uploaded_by", "in", uploaders);
      if (req.scope === "org") {
        q = q.where("org_id", "=", req.org_id);
      }
      return q.orderBy("created_at").limit(RAW_BATCH).execute();
    });
    for (const o of batch) {
      await stores.blob.delete(o.blob_key);
      await db.withPlatform(stores, (tx) =>
        tx.deleteFrom("cas_objects").where("org_id", "=", o.org_id).where("hash", "=", o.hash).execute(),
      );
    }
    cas += batch.length;
    if (batch.length < RAW_BATCH) {
      break;
    }
  }
  const orgIds =
    req.scope === "org"
      ? [req.org_id]
      : (await db.withPlatform(stores, (tx) => tx.selectFrom("orgs").select("id").execute())).map(
          (o) => o.id,
        );
  let bundles = 0;
  for (const org of orgIds) {
    let scanned = 0;
    let keys: string[] = [];
    const flush = async (): Promise<void> => {
      const mine = await Promise.all(
        keys.map(async (key) => {
          const parsed = bundleOwner.safeParse(await readJson(stores, key));
          return parsed.success && uploaders.includes(parsed.data.created_by) ? key : null;
        }),
      );
      for (const key of mine) {
        if (key !== null) {
          await stores.blob.delete(key);
          bundles += 1;
        }
      }
      keys = [];
    };
    for await (const o of stores.blob.list(`bundles/${org}/`)) {
      scanned += 1;
      keys.push(o.key);
      if (keys.length >= BUNDLE_CONCURRENCY) {
        await flush();
      }
      if (scanned >= BUNDLE_SCAN_MAX) {
        report.blob.bundle_scan_truncated = true;
        break;
      }
    }
    await flush();
  }
  report.blob.cas_objects_deleted = cas;
  report.blob.bundles_deleted = bundles;
}

const bundleOwner = z.object({ created_by: z.string() });

async function readJson(stores: Stores, key: string): Promise<unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(await stores.blob.get(key)).toString("utf8"));
    return parsed;
  } catch {
    return null;
  }
}

async function blobPhase(stores: Stores, req: Req, report: Report): Promise<void> {
  const blobs = stores.blobContainer("raw");
  const principals = await db.withPlatform(stores, async (tx) => {
    const keys = await tx
      .selectFrom("api_keys")
      .select(["id", "principal_type"])
      .where("person_id", "=", req.person_id)
      .execute();
    const tokens = await tx
      .selectFrom("oauth_tokens")
      .select("id")
      .where("person_id", "=", req.person_id)
      .execute();
    return [req.person_id, ...keys.map((k) => k.id), ...tokens.map((t) => t.id)];
  });
  await casPhase(stores, req, principals, report);
  let total = 0;
  for (;;) {
    const batch = await db.withPlatform(stores, (tx) => {
      let q = tx
        .selectFrom("raw_batches")
        .select(["id", "blob_key"])
        .where((eb) =>
          eb.or([eb("principal_id", "in", principals), eb("held_for_person_id", "=", req.person_id)]),
        );
      if (req.scope === "org") {
        q = q.where("org_id", "=", req.org_id);
      }
      return q.orderBy("received_at").limit(RAW_BATCH).execute();
    });
    for (const b of batch) {
      await blobs.delete(b.blob_key);
    }
    if (batch.length > 0) {
      await db.withPlatform(stores, (tx) =>
        tx
          .deleteFrom("raw_batches")
          .where(
            "id",
            "in",
            batch.map((b) => b.id),
          )
          .execute(),
      );
    }
    total += batch.length;
    if (batch.length < RAW_BATCH) {
      break;
    }
  }
  if (req.scope === "all") {
    // held uploads whose row is already gone (G35 item 8)
    for await (const o of blobs.list(`raw/pending/${req.person_id}/`)) {
      await blobs.delete(o.key);
    }
  }
  report.blob.raw_batches_deleted = total;
  report.blob.raw_uploads = "deleted";
}

// ---- the job ----------------------------------------------------------------------------------------

async function loadRequest(stores: Stores, id: Uuid): Promise<Req | null> {
  const row = await db.withPlatform(stores, (tx) =>
    tx
      .selectFrom("erasure_requests")
      .select(["id", "org_id", "person_id", "mode", "scope", "status", "trigger", "report"])
      .where("id", "=", id)
      .executeTakeFirst(),
  );
  if (row === undefined) {
    return null;
  }
  const { report, ...rest } = reqSchema.parse(row);
  return { ...rest, variant: variantOf(report) };
}

function emptyReport(req: Req, pseudo_id: string, started_at: string): Report {
  return {
    mode: req.mode,
    scope: req.scope,
    ...(req.variant === null ? {} : { variant: req.variant }),
    pseudo_id,
    postgres: { ...POSTGRES_ZERO },
    clickhouse: {
      fact_session_events_deleted: 0,
      otel_raw_rows_deleted: 0,
      quarantine_rows_deleted: 0,
      emails_pseudonymised: {},
    },
    blob: {
      raw_uploads: req.mode === "erasure" ? "deleted" : "not_touched",
      raw_batches_deleted: 0,
      cas_objects_deleted: 0,
      bundles_deleted: 0,
    },
    notes_untouched: { note_sessions_referencing_person: 0 },
    error: null,
    started_at,
    completed_at: null,
  };
}

/** True when `text` holds one of `emails` as a whole token (the JavaScript twin of `emailPattern`). */
function holdsEmail(text: string, emails: readonly string[]): boolean {
  const alternatives = emails.map(escapeRe).join("|");
  return new RegExp(`(?:^|${SEP})(?:${alternatives})(?:$|${SEP})`, "i").test(text);
}

/** `note_sessions` rows (the notes themselves are never changed) that name one of the person's emails, and the session keys they carry. */
async function noteSessions(
  stores: Stores,
  req: Req,
  emails: readonly string[],
): Promise<{ count: number; keys: string[] }> {
  if (emails.length === 0) {
    return { count: 0, keys: [] };
  }
  const query = (tx: Tx) => {
    const scope = req.scope === "org" ? sql`org_id = ${req.org_id}` : sql`TRUE`;
    // the substring match only narrows the candidates; the token rule decides (a person `bo@x.com` is not `rebo@x.com`)
    return sql<{ session_key: string; human_author: string }>`
      SELECT session_key, human_author FROM note_sessions
      WHERE ${scope} AND human_author IS NOT NULL
        AND EXISTS (SELECT 1 FROM unnest(${emails}::text[]) e WHERE position(e in lower(human_author)) > 0)`.execute(
      tx,
    );
  };
  const r = await (req.scope === "org"
    ? db.withOrg(stores, req.org_id, query)
    : db.withPlatform(stores, query));
  const rows = r.rows.filter((x) => holdsEmail(x.human_author, emails));
  return { count: rows.length, keys: [...new Set(rows.map((x) => x.session_key))] };
}

async function markRunning(stores: Stores, req: Req, report: Report): Promise<void> {
  await db.withOrg(stores, req.org_id, (tx) =>
    tx
      .updateTable("erasure_requests")
      .set({ status: "running", report: JSON.stringify(report) })
      .where("id", "=", req.id)
      .execute(),
  );
}

async function finish(
  stores: Stores,
  req: Req,
  status: "done" | "failed",
  report: Report,
  action: string,
  now: Date,
): Promise<void> {
  await db.withOrg(stores, req.org_id, async (tx) => {
    await tx
      .updateTable("erasure_requests")
      .set({
        status,
        report: JSON.stringify(report),
        completed_at: status === "done" ? now : null,
      })
      .where("id", "=", req.id)
      .execute();
    const details: JsonValue = {
      person_id: req.person_id,
      mode: req.mode,
      scope: req.scope,
      postgres: report.postgres,
      clickhouse: report.clickhouse,
      blob: report.blob,
      error: report.error === null ? null : { step: report.error.step },
    };
    await audit.record(tx, req.org_id, null, action, req.id, details);
    if (
      status === "done" &&
      req.scope === "org" &&
      (req.mode === "erasure" || req.variant === "membership_removal")
    ) {
      // the home membership is gone: this row keeps the person's home org known for later requests (the API reads it)
      await audit.record(tx, req.org_id, null, "erasure.org_done", req.person_id, {
        erasure_request_id: req.id,
      });
    }
  });
}

export const handler: JobHandler = {
  kind: "person_erasure",
  timeout_ms: 30 * 60_000 - 1,
  async run(ctx, payload): Promise<JobOutcome> {
    const parsed = jobs.personErasurePayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid person_erasure payload" };
    }
    const { stores } = ctx;
    const req = await loadRequest(stores, parsed.data.erasure_request_id);
    if (req === null) {
      return { kind: "fail", reason: "erasure request not found" };
    }
    if (req.status === "awaiting_platform") {
      return { kind: "fail", reason: "erasure request awaits platform approval" };
    }
    const now = stores.clock.now();
    const { pseudo_id, email: pseudo } = await pseudonymEmail(stores, req.person_id);
    const report = emptyReport(req, pseudo_id, now.toISOString());
    const log = ctx.log.child({
      erasure_request_id: req.id,
      person_id: req.person_id,
      mode: req.mode,
      scope: req.scope,
    });

    const person = await db.withPlatform(stores, async (tx) => {
      const p = await tx
        .selectFrom("people")
        .select(["active", "primary_email"])
        .where("id", "=", req.person_id)
        .executeTakeFirst();
      const extra = await tx
        .selectFrom("person_emails")
        .select("email")
        .where("person_id", "=", req.person_id)
        .execute();
      return p === undefined
        ? null
        : { active: p.active, emails: [p.primary_email, ...extra.map((e) => e.email)] };
    });
    if (person === null) {
      return { kind: "fail", reason: "person not found" };
    }
    if (req.trigger === "auto" && person.active) {
      const skipped = { ...report, skipped: "person active", completed_at: now.toISOString() };
      await db.withOrg(stores, req.org_id, async (tx) => {
        await tx
          .updateTable("erasure_requests")
          .set({ status: "done", report: JSON.stringify(skipped), completed_at: now })
          .where("id", "=", req.id)
          .execute();
        await audit.record(tx, req.org_id, null, "erasure.done", req.id, {
          person_id: req.person_id,
          skipped: "person active",
        });
      });
      log.info({ org_id: req.org_id }, "erasure skipped: person active again");
      return { kind: "done" };
    }
    const emails = [...new Set(person.emails.map((e) => e.toLowerCase()))].filter(
      (e) => e !== pseudo && e !== "",
    );

    await markRunning(stores, req, report);
    try {
      await inStep("postgres", emails, () =>
        postgresPhase(stores, req, emails, pseudo, now, report.postgres),
      );
      const notes = await inStep("notes", emails, () => noteSessions(stores, req, emails));
      report.notes_untouched.note_sessions_referencing_person = notes.count;
      if (req.mode === "erasure") {
        await inStep("clickhouse", emails, () =>
          clickhousePhase(stores, req, emails, notes.keys, pseudo, report),
        );
        await inStep("blob", emails, () => blobPhase(stores, req, report));
        if (req.scope === "all") {
          await inStep("postgres", emails, () => identifierPhase(stores, req, pseudo, now, report.postgres));
        }
      }
    } catch (e) {
      const step = e instanceof StepError ? e.step : "unknown";
      report.error = { step, message: e instanceof StepError ? e.message : "unexpected error" };
      await finish(stores, req, "failed", report, "erasure.failed", now);
      log.error({ org_id: req.org_id, step, message: report.error.message }, "erasure failed");
      return { kind: "retry", after_ms: RETRY_MS, reason: `erasure failed at ${step}` };
    }
    report.completed_at = now.toISOString();
    await finish(stores, req, "done", report, "erasure.done", now);
    log.info(
      { org_id: req.org_id, postgres: report.postgres, clickhouse: report.clickhouse, blob: report.blob },
      "erasure done",
    );
    return { kind: "done" };
  },
};
