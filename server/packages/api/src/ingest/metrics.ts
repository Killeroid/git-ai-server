// Owned by T16. Metrics ingest (05 section 3): decode the received bytes, apply the prompt exclusion (D25), archive the
// post-exclusion batch (D52, 09 section 10 C1), then write the raw events and the typed facts idempotently.
// The body is never parsed as JSON in JavaScript (09 section 5.0, TS5): the decoder and the redactor work on the bytes.
import {
  canonicalJson,
  CompatError,
  decodeMetricsBatch,
  normalizeRepoUrl,
  redactSessionEvents,
  urlKey,
  type CheckpointValues,
  type CommittedValues,
  type DecodedBatch,
  type DecodedEvent,
  type JsonValue,
  type RewriteCommittedValues,
  type TokenUsageValues,
} from "@gitai/compat";
import { ch, db, exclusion, type Db, type Stores, type Uuid } from "@gitai/core";
import { write as writeSessionEvents, type SessionEventInput } from "./session_events.js";

const DAY_MS = 86_400_000;
const CACHE_MS = 60_000;
const MAX_U32 = 4_294_967_295;
/** SessionEvent and OtelTrace carry transcript text in position 0 (05 section 3.4). */
const TRANSCRIPT_EVENTS = new Set([5, 6]);
/** Events tied to a commit or checkpoint in a repo follow the repo's org (09 section 10 G39 item 7). */
const ROUTED_BY_REPO = new Set([1, 4, 7]);
const SESSION_REFUSED = "session belongs to another person";
const TOKEN_ERROR = "token usage without session_id or bucket_ts";

export interface IngestPrincipal {
  principal_id: Uuid;
  person_id: Uuid | null;
  is_service: boolean;
  /** Home org or key org; null only for the bootstrap service key. */
  org_id: Uuid | null;
}

/** `bad_request` carries a client-facing message; `internal` wraps the cause (never shown to the client). */
export class IngestError extends Error {
  constructor(
    readonly kind: "bad_request" | "internal",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "IngestError";
  }
}

export interface MetricsOutcome {
  errors: { index: number; error: string }[];
  stored: number;
  batch_id: Uuid;
  /** `git_ai_version` (attribute 0) of the first event: the install record's fallback (ING-015). */
  git_ai_version: string | null;
}

export function asIngestError(e: unknown): IngestError {
  return e instanceof IngestError ? e : new IngestError("internal", "internal error", { cause: e });
}

/** A `DateTime64(3, 'UTC')` literal, `YYYY-MM-DD HH:MM:SS.mmm`: the one formatter of every insert in this task. */
export function chTime(d: Date): string {
  return d.toISOString().replace("T", " ").replace("Z", "");
}

// ---- value helpers (the decoder already dropped wrong-typed values; absent means not set) ------------------

type Row = Record<string, string | number | null | string[]>;
type Json = JsonValue | undefined;

const str = (x: Json): string => (typeof x === "string" ? x : "");
const strOrNull = (x: Json): string | null => (typeof x === "string" ? x : null);

function u32(x: Json): number {
  return typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= MAX_U32 ? x : 0;
}

function u8(x: Json): number {
  return Math.min(255, u32(x));
}

/** A u64 stays a decimal string from the decoder to the insert (09 section 5.0). */
function u64(x: Json): string {
  return typeof x === "string" && /^\d{1,20}$/.test(x) ? x : "0";
}

/** Unix seconds (a decimal string from the decoder) as a Date, or null when absent or beyond u32. */
function secToDate(x: Json): Date | null {
  const n = typeof x === "string" ? Number(x) : typeof x === "number" ? x : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_U32 ? new Date(n * 1000) : null;
}

const timeOrNull = (x: Json): string | null => {
  const d = secToDate(x);
  return d === null ? null : chTime(d);
};

function asObject(x: JsonValue | undefined): Record<string, JsonValue> {
  return typeof x === "object" && x !== null && !Array.isArray(x) ? x : {};
}

/** `Name <email>` (or a bare address) to a lowercase email, else null (ING-016). */
function authorEmail(author: string): string | null {
  const m = /<([^<>]*)>\s*$/.exec(author);
  const candidate = (m?.[1] ?? (/\s/.test(author) ? "" : author)).trim().toLowerCase();
  return candidate.length >= 3 && candidate.length <= 320 && candidate.includes("@") ? candidate : null;
}

// ---- repos -------------------------------------------------------------------------------------------------

interface RepoRef {
  repo_id: Uuid;
  org_id: Uuid;
  url_normalized: string;
}
const repoCache = new WeakMap<Db, Map<string, { at: number; repo: RepoRef | null }>>();

/**
 * `repos.url_key`, then `repo_aliases.url_key`, deployment-wide through `withPlatform` (ING-017, 09 section 10
 * G36 item 11). Answers are cached for 60 s in memory, unknown URLs included, keyed on the injected clock.
 */
async function resolveRepos(
  stores: Stores,
  keys: Set<string>,
  now: Date,
): Promise<Map<string, RepoRef | null>> {
  const perDb = repoCache.get(stores.pg) ?? new Map<string, { at: number; repo: RepoRef | null }>();
  repoCache.set(stores.pg, perDb);
  const found = new Map<string, RepoRef | null>();
  const missing: string[] = [];
  for (const key of keys) {
    const hit = perDb.get(key);
    if (hit !== undefined && now.getTime() >= hit.at && now.getTime() - hit.at < CACHE_MS) {
      found.set(key, hit.repo);
    } else {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    const fresh = await db.withPlatform(stores, async (tx) => {
      const out = new Map<string, RepoRef>();
      const direct = await tx
        .selectFrom("repos")
        .select(["id", "org_id", "url_normalized", "url_key"])
        .where("url_key", "in", missing)
        .execute();
      for (const r of direct) {
        out.set(r.url_key, { repo_id: r.id, org_id: r.org_id, url_normalized: r.url_normalized });
      }
      const rest = missing.filter((k) => !out.has(k));
      if (rest.length > 0) {
        const aliases = await tx
          .selectFrom("repo_aliases")
          .innerJoin("repos", "repos.id", "repo_aliases.repo_id")
          .select([
            "repo_aliases.url_key as alias_key",
            "repos.id as repo_id",
            "repos.org_id as org_id",
            "repos.url_normalized as url_normalized",
          ])
          .where("repo_aliases.url_key", "in", rest)
          .execute();
        for (const r of aliases) {
          out.set(r.alias_key, { repo_id: r.repo_id, org_id: r.org_id, url_normalized: r.url_normalized });
        }
      }
      return out;
    });
    for (const key of missing) {
      const repo = fresh.get(key) ?? null;
      perDb.set(key, { at: now.getTime(), repo });
      found.set(key, repo);
    }
  }
  return found;
}

interface UrlInfo {
  normalized: string;
  key: string;
}

/** `repo_url` (attribute 1) as the matching forms: the normalised URL and its lowercase key (05 section 0 F5). */
function urlInfoOf(events: DecodedEvent[]): Map<string, UrlInfo> {
  const info = new Map<string, UrlInfo>();
  for (const ev of events) {
    const url = str(ev.attrs.repo_url);
    if (url !== "" && !info.has(url)) {
      const normalized = normalizeRepoUrl(url) ?? url;
      info.set(url, { normalized, key: urlKey(normalized) });
    }
  }
  return info;
}

// ---- prompt exclusion ----------------------------------------------------------------------------------------

/**
 * The indices of the transcript events whose repo is excluded (ING-011, 09 section 10 G26, G37 item 7): the
 * normalised URL, or the `url_normalized` of the org repo it resolves to, against the list of that repo's org; an
 * event with no known repo uses the uploader's list; an event with no `repo_url` is never excluded.
 */
async function excludedIndices(
  stores: Stores,
  uploader_org: Uuid,
  events: DecodedEvent[],
  info: Map<string, UrlInfo>,
  repos: Map<string, RepoRef | null>,
  canRoute: (org: Uuid) => boolean,
  now: Date,
): Promise<number[]> {
  const out: number[] = [];
  for (const ev of events) {
    const target = TRANSCRIPT_EVENTS.has(ev.event_id) ? info.get(str(ev.attrs.repo_url)) : undefined;
    if (target === undefined) {
      continue;
    }
    const repo = repos.get(target.key) ?? null;
    // a repo the uploader may route to has its own org's list only; for any other the uploader's list applies
    // as well, so an outsider's transcript of a protected repo is still emptied (TS25)
    const orgs = new Set<Uuid>(repo === null ? [uploader_org] : [repo.org_id]);
    if (repo === null || !canRoute(repo.org_id)) {
      orgs.add(uploader_org);
    }
    for (const org of orgs) {
      const matcher = await exclusion.currentMatcher(stores, org, now);
      if (
        matcher.isExcluded(target.normalized) ||
        (repo !== null && matcher.isExcluded(repo.url_normalized))
      ) {
        out.push(ev.index);
        break;
      }
    }
  }
  return out;
}

/** The orgs among `orgs` where `person` has an active membership. */
async function memberOrgs(stores: Stores, person: Uuid, orgs: Uuid[]): Promise<Set<Uuid>> {
  if (orgs.length === 0) {
    return new Set();
  }
  const rows = await db.withPlatform(stores, (tx) =>
    tx
      .selectFrom("org_memberships")
      .innerJoin("people", "people.id", "org_memberships.person_id")
      .select("org_memberships.org_id")
      .where("org_memberships.person_id", "=", person)
      .where("people.active", "=", true)
      .where("org_memberships.org_id", "in", orgs)
      .execute(),
  );
  return new Set(rows.map((r) => r.org_id));
}

async function decode(body: Uint8Array): Promise<DecodedBatch> {
  try {
    return await decodeMetricsBatch(body);
  } catch (e) {
    if (e instanceof CompatError && e.code === "InvalidBatch") {
      throw new IngestError("bad_request", "invalid metrics batch", { cause: e });
    }
    throw e;
  }
}

export interface PreparedBatch {
  /** The post-exclusion bytes: what is archived (and held for a pending person). */
  body: Uint8Array;
  /** Decoded from `body`, so every `event_hash` is over the post-exclusion event. */
  batch: DecodedBatch;
  /** The per-event decode errors; indices are positions in the received body. */
  errors: { index: number; error: string }[];
  repos: Map<string, RepoRef | null>;
  info: Map<string, UrlInfo>;
  /** May the uploader's events be written into this org? (TS25: a person only routes to orgs they belong to.) */
  canRoute: (org: Uuid) => boolean;
}

/**
 * Decode the received bytes and, with `exclude`, empty position 0 of the excluded transcript events (the original
 * bytes are kept when nothing is excluded). `exclude` is false for a replayed, already filtered body (C1).
 * `person` is the uploader's person: commit-tied events route to a repo's org only when that person has an active
 * membership there. A key without a person (service key) routes to the repo's org as before (G39 item 7).
 */
export async function prepareMetricsBody(
  stores: Stores,
  uploader_org: Uuid,
  person: Uuid | null,
  body: Uint8Array,
  exclude: boolean,
): Promise<PreparedBatch> {
  const received = await decode(body);
  const now = stores.clock.now();
  const info = urlInfoOf(received.events);
  const repos = await resolveRepos(stores, new Set([...info.values()].map((i) => i.key)), now);
  let canRoute: (org: Uuid) => boolean = () => true;
  if (person !== null) {
    const repoOrgs = new Set<Uuid>();
    for (const repo of repos.values()) {
      if (repo !== null && repo.org_id !== uploader_org) {
        repoOrgs.add(repo.org_id);
      }
    }
    const member = await memberOrgs(stores, person, [...repoOrgs]);
    canRoute = (org) => org === uploader_org || member.has(org);
  }
  const indices = exclude
    ? await excludedIndices(stores, uploader_org, received.events, info, repos, canRoute, now)
    : [];
  if (indices.length === 0) {
    return { body, batch: received, errors: received.errors, repos, info, canRoute };
  }
  const redacted = await redactSessionEvents(body, indices);
  return { body: redacted, batch: await decode(redacted), errors: received.errors, repos, info, canRoute };
}

// ---- people --------------------------------------------------------------------------------------------------

/** Service uploads take the person from the event's author email (ING-016); unknown emails join the identity queue. */
async function peopleByEmail(
  stores: Stores,
  p: IngestPrincipal,
  events: DecodedEvent[],
): Promise<Map<string, Uuid | null>> {
  const people = new Map<string, Uuid | null>();
  if (p.person_id !== null || !p.is_service) {
    return people;
  }
  const emails = new Set<string>();
  for (const ev of events) {
    const email = authorEmail(str(ev.attrs.author));
    if (email !== null) {
      emails.add(email);
    }
  }
  if (emails.size === 0) {
    return people;
  }
  const known = await stores.pg
    .selectFrom("person_emails")
    .select(["email", "person_id"])
    .where("email", "in", [...emails])
    .execute();
  for (const row of known) {
    people.set(row.email, row.person_id);
  }
  const unknown = [...emails].filter((e) => !people.has(e));
  if (unknown.length > 0) {
    await stores.pg
      .insertInto("person_emails")
      .values(unknown.map((email) => ({ email, person_id: null, source: "git" as const })))
      .onConflict((oc) => oc.column("email").doNothing())
      .execute();
  }
  return people;
}

// ---- rows ------------------------------------------------------------------------------------------------------

type TableRows = Record<
  | "gitai_events_raw"
  | "fact_committed"
  | "fact_rewrite_committed"
  | "fact_checkpoint"
  | "fact_agent_usage"
  | "fact_token_usage",
  Row[]
>;

interface PairRow {
  tool: string;
  model: string;
  human_additions: number;
  git_diff_added_lines: number;
  git_diff_deleted_lines: number;
  ai_additions: number;
  ai_accepted: number;
}

/**
 * One row per entry of the parallel arrays: entry 0 is the commit aggregate (`tool = 'all'`, the line totals), the
 * others carry only the AI counts of `tool::model` (05 section 3.4). The shortest array decides the count.
 */
function pairRows(
  v: CommittedValues | RewriteCommittedValues,
  onMismatch: (lengths: number[]) => void,
): PairRow[] {
  const pairs = v.tool_model_pairs ?? [];
  const additions = v.ai_additions ?? null;
  const accepted = v.ai_accepted ?? null;
  const lengths = [
    pairs.length,
    ...(additions === null ? [] : [additions.length]),
    ...(accepted === null ? [] : [accepted.length]),
  ];
  if (new Set(lengths).size > 1) {
    onMismatch(lengths);
  }
  const rows: PairRow[] = [];
  for (let i = 0; i < Math.max(1, Math.min(...lengths)); i++) {
    const pair = pairs[i] ?? "";
    const cut = pair.indexOf("::");
    const [tool, model] =
      i === 0 ? ["all", ""] : cut < 0 ? [pair, ""] : [pair.slice(0, cut), pair.slice(cut + 2)];
    rows.push({
      tool,
      model,
      human_additions: i === 0 ? u32(v.human_additions) : 0,
      git_diff_added_lines: i === 0 ? u32(v.git_diff_added_lines) : 0,
      git_diff_deleted_lines: i === 0 ? u32(v.git_diff_deleted_lines) : 0,
      ai_additions: u32(additions?.[i]),
      ai_accepted: u32(accepted?.[i]),
    });
  }
  return rows;
}

interface TokenContext {
  org_id: Uuid;
  received_at: string;
  person_id: Uuid | null;
  repo_url: string;
  repo_id: Uuid | null;
}

function tokenRow(ev: DecodedEvent, v: TokenUsageValues, c: TokenContext): Row | null {
  const session_id = str(ev.attrs.session_id);
  const bucket = secToDate(v.bucket_ts);
  if (session_id === "" || bucket === null) {
    return null;
  }
  return {
    org_id: c.org_id,
    session_id,
    model: str(ev.attrs.model),
    speed: u8(v.speed),
    bucket_ts: chTime(bucket),
    emitted_seq: u64(v.emitted_seq),
    received_at: c.received_at,
    person_id: c.person_id,
    tool: str(ev.attrs.tool),
    external_session_id: str(ev.attrs.external_session_id),
    parent_session_id: str(ev.attrs.parent_session_id),
    repo_url: c.repo_url,
    repo_id: c.repo_id,
    pricing_catalog: str(ev.attrs.pricing_catalog),
    input_tokens: u64(v.input_tokens),
    output_tokens: u64(v.output_tokens),
    cache_read_tokens: u64(v.cache_read_tokens),
    cache_write_tokens: u64(v.cache_write_tokens),
    total_tokens: u64(v.total_tokens),
    reasoning_output_tokens: u64(v.reasoning_output_tokens),
    est_cost_micro_usd: u64(v.est_cost_micro_usd),
    message_count: u32(v.message_count),
    speed_inferred: u8(v.speed_inferred),
    cache_write_1h_tokens: u64(v.cache_write_1h_tokens),
    long_context_input_tokens: u64(v.long_context_input_tokens),
    long_context_output_tokens: u64(v.long_context_output_tokens),
    long_context_cache_read_tokens: u64(v.long_context_cache_read_tokens),
    long_context_cache_write_tokens: u64(v.long_context_cache_write_tokens),
    long_context_cache_write_1h_tokens: u64(v.long_context_cache_write_1h_tokens),
    transcript_cost_micro_usd: u64(v.transcript_cost_micro_usd),
  };
}

function checkpointRow(ev: DecodedEvent, v: CheckpointValues, common: Row): Row {
  return {
    ...common,
    checkpoint_ts: chTime(secToDate(v.checkpoint_ts) ?? ev.ts),
    author: str(ev.attrs.author),
    branch: str(ev.attrs.branch),
    base_commit_sha: str(ev.attrs.base_commit_sha),
    session_id: str(ev.attrs.session_id),
    external_session_id: str(ev.attrs.external_session_id),
    trace_id: str(ev.attrs.trace_id),
    tool: str(ev.attrs.tool),
    model: str(ev.attrs.model),
    file_path: str(v.file_path),
    kind: str(v.kind),
    lines_added: u32(v.lines_added),
    lines_deleted: u32(v.lines_deleted),
    lines_added_sloc: u32(v.lines_added_sloc),
    lines_deleted_sloc: u32(v.lines_deleted_sloc),
    external_tool_use_id: strOrNull(v.external_tool_use_id),
    edit_kind: strOrNull(v.edit_kind),
    checkpoint_type: strOrNull(v.checkpoint_type),
  };
}

interface BuildInput {
  stores: Stores;
  batch: DecodedBatch;
  p: IngestPrincipal;
  uploader_org: Uuid;
  batch_id: Uuid;
  install_id: string;
  repos: Map<string, RepoRef | null>;
  canRoute: (org: Uuid) => boolean;
  info: Map<string, UrlInfo>;
  people: Map<string, Uuid | null>;
  now: Date;
}

interface Built {
  rows: TableRows;
  errors: { index: number; error: string }[];
  sessions: SessionEventInput[];
  counts: Record<string, number>;
}

function build(input: BuildInput): Built {
  const { stores, p, uploader_org, batch_id, install_id, repos, canRoute, info, people, now } = input;
  const received_at = chTime(now);
  const rows: TableRows = {
    gitai_events_raw: [],
    fact_committed: [],
    fact_rewrite_committed: [],
    fact_checkpoint: [],
    fact_agent_usage: [],
    fact_token_usage: [],
  };
  const errors: { index: number; error: string }[] = [];
  const sessions: SessionEventInput[] = [];
  const counts: Record<string, number> = {};
  let future = 0;
  let mismatched = 0;
  for (const ev of input.batch.events) {
    counts[String(ev.event_id)] = (counts[String(ev.event_id)] ?? 0) + 1;
    if (ev.ts.getTime() > now.getTime() + DAY_MS) {
      future += 1;
    }
    const repo_url = str(ev.attrs.repo_url);
    const repo = repos.get(info.get(repo_url)?.key ?? "") ?? null;
    const org_id =
      ROUTED_BY_REPO.has(ev.event_id) && repo !== null && canRoute(repo.org_id) ? repo.org_id : uploader_org;
    const person_id = p.person_id ?? people.get(authorEmail(str(ev.attrs.author)) ?? "") ?? null;
    // a repo of another org is never named in this org's rows
    const repo_id = repo !== null && repo.org_id === org_id ? repo.repo_id : null;
    const git_ai_version = str(ev.attrs.git_ai_version);
    const event_ts = chTime(ev.ts);
    // the columns every fact table has; `repo_id` only the tables that have it (committed, rewrite, token usage)
    const common: Row = {
      org_id,
      event_ts,
      received_at,
      event_hash: ev.event_hash,
      person_id,
      repo_url,
      git_ai_version,
    };
    const raw = asObject(ev.raw);
    const values = TRANSCRIPT_EVENTS.has(ev.event_id) ? { ...asObject(raw.v), "0": null } : asObject(raw.v);
    rows.gitai_events_raw.push({
      org_id,
      received_at,
      event_ts,
      event_id: ev.event_id,
      event_hash: ev.event_hash,
      batch_id,
      event_index: ev.index,
      install_id,
      person_id,
      repo_url,
      attrs: canonicalJson(asObject(raw.a)),
      values: canonicalJson(values),
    });
    const v = ev.values;
    switch (v.kind) {
      case "committed":
      case "rewrite_committed": {
        const commit_sha = str(ev.attrs.commit_sha);
        if (commit_sha === "") {
          break; // nothing keys the row; the raw event is kept
        }
        const table = v.kind === "committed" ? "fact_committed" : "fact_rewrite_committed";
        for (const pair of pairRows(v.values, () => (mismatched += 1))) {
          const shared: Row = {
            ...common,
            ...pair,
            repo_id,
            commit_sha,
            base_commit_sha: str(ev.attrs.base_commit_sha),
            branch: str(ev.attrs.branch),
          };
          if (v.kind === "committed") {
            rows[table].push({
              ...shared,
              author: str(ev.attrs.author),
              first_checkpoint_ts: timeOrNull(v.values.first_checkpoint_ts),
              commit_subject: strOrNull(v.values.commit_subject),
              author_ts: timeOrNull(v.values.author_ts),
              commit_ts: timeOrNull(v.values.commit_ts),
              patch_id: strOrNull(v.values.patch_id),
              commit_source: strOrNull(v.values.commit_source),
            });
          } else {
            const { original_commit_shas } = v.values;
            rows[table].push({
              ...shared,
              operation_kind: str(v.values.operation_kind),
              original_commit_shas: Array.isArray(original_commit_shas) ? original_commit_shas.map(str) : [],
            });
          }
        }
        break;
      }
      case "checkpoint":
        rows.fact_checkpoint.push(checkpointRow(ev, v.values, common));
        break;
      case "agent_usage":
        rows.fact_agent_usage.push({
          ...common,
          session_id: str(ev.attrs.session_id),
          external_session_id: str(ev.attrs.external_session_id),
          tool: str(ev.attrs.tool),
          model: str(ev.attrs.model),
          branch: str(ev.attrs.branch),
        });
        break;
      case "token_usage": {
        const row = tokenRow(ev, v.values, { org_id, received_at, person_id, repo_url, repo_id });
        if (row === null) {
          errors.push({ index: ev.index, error: TOKEN_ERROR });
        } else {
          rows.fact_token_usage.push(row);
        }
        break;
      }
      case "session_event":
        sessions.push({
          index: ev.index,
          event_hash: ev.event_hash,
          event_ts: ev.ts,
          attrs: ev.attrs,
          values: v.values,
          repo_url: repo_url === "" ? null : repo_url,
          person_id,
          excluded: v.values.raw_json === null,
        });
        break;
      default:
        break; // e=3, 6, 8 and unknown ids: the raw row only
    }
  }
  if (future > 0 || mismatched > 0) {
    stores.log.warn(
      { org_id: uploader_org, batch_id, future_events: future, mismatched_arrays: mismatched },
      "metrics ingest",
    );
  }
  return { rows, errors, sessions, counts };
}

// ---- the entry point ---------------------------------------------------------------------------------------------

/**
 * archive=true: a live upload; the body is filtered, archived with `RawArchive.put`, then stored. archive=false: a
 * replay (T15); `batch_id` is the replayed `raw_batches.id`, the body is already filtered (09 section 10 C1), so
 * nothing is filtered again or archived. `body` is always the bytes as received or as archived.
 */
export async function ingestMetricsBody(
  stores: Stores,
  p: IngestPrincipal,
  install_id: string | null,
  body: Uint8Array,
  archive: boolean,
  batch_id: Uuid | null,
  /** Apply the current prompt-exclusion list; defaults to `archive`. T15's replay passes true with `archive = false`. */
  exclude: boolean = archive,
): Promise<MetricsOutcome> {
  try {
    const uploader_org = p.org_id;
    if (uploader_org === null) {
      throw new IngestError("bad_request", "no organisation for this upload");
    }
    if (!archive && batch_id === null) {
      throw new IngestError("bad_request", "a replay needs the id of the archived batch");
    }
    const prepared = await prepareMetricsBody(stores, uploader_org, p.person_id, body, exclude);
    const id =
      batch_id ??
      (await db.withOrg(stores, uploader_org, (tx) =>
        stores.raw.put(tx, uploader_org, "metrics", p.principal_id, prepared.body),
      ));
    const events = prepared.batch.events;
    const built = build({
      stores,
      batch: prepared.batch,
      p,
      uploader_org,
      batch_id: id,
      install_id: install_id ?? "",
      repos: prepared.repos,
      canRoute: prepared.canRoute,
      info: prepared.info,
      people: await peopleByEmail(stores, p, events),
      now: stores.clock.now(),
    });
    const errors = [...prepared.errors, ...built.errors].sort((a, b) => a.index - b.index);
    const total = events.length + prepared.errors.length;
    if (errors.some((e) => e.index >= total)) {
      throw new IngestError("internal", "an error index is beyond the batch");
    }
    await Promise.all(
      Object.entries(built.rows)
        .filter(([, rows]) => rows.length > 0)
        .map(([table, rows]) => ch.insertRows(stores, table, rows)),
    );
    if (built.sessions.length > 0) {
      // T17 (F2): events of a session that belongs to someone else are dropped and reported, never acknowledged as stored
      for (const index of await writeSessionEvents(stores, p, built.sessions)) {
        if (index < total) {
          errors.push({ index, error: SESSION_REFUSED }); // never out of bounds: that would retry the whole batch
        }
      }
      errors.sort((a, b) => a.index - b.index);
    }
    stores.log.info(
      { org_id: uploader_org, batch_id: id, counts: built.counts, errors: errors.length },
      "metrics ingest",
    );
    return {
      errors,
      stored: events.length,
      batch_id: id,
      git_ai_version: str(events[0]?.attrs.git_ai_version) || null,
    };
  } catch (e) {
    throw asIngestError(e);
  }
}

// ---- client installs (ING-015) -----------------------------------------------------------------------------------

export interface InstallRecord {
  install_id: string;
  person_id: Uuid | null;
  git_ai_version: string | null;
  os?: string | null;
  metrics: boolean;
}

/** Upserts `client_installs(org, install_id)`; a value that is not known never overwrites one that is. */
export async function recordClientInstall(stores: Stores, org: Uuid, r: InstallRecord): Promise<void> {
  const at = stores.clock.now();
  await db.withOrg(stores, org, (tx) =>
    tx
      .insertInto("client_installs")
      .values({
        org_id: org,
        install_id: r.install_id,
        person_id: r.person_id,
        git_ai_version: r.git_ai_version,
        os: r.os ?? null,
        last_seen_at: at,
        last_metrics_at: r.metrics ? at : null,
      })
      .onConflict((oc) =>
        oc.columns(["org_id", "install_id"]).doUpdateSet((eb) => ({
          person_id: eb.fn.coalesce(eb.ref("excluded.person_id"), eb.ref("client_installs.person_id")),
          git_ai_version: eb.fn.coalesce(
            eb.ref("excluded.git_ai_version"),
            eb.ref("client_installs.git_ai_version"),
          ),
          os: eb.fn.coalesce(eb.ref("excluded.os"), eb.ref("client_installs.os")),
          last_seen_at: eb.ref("excluded.last_seen_at"),
          last_metrics_at: eb.fn.coalesce(
            eb.ref("excluded.last_metrics_at"),
            eb.ref("client_installs.last_metrics_at"),
          ),
        })),
      )
      .execute(),
  );
}
