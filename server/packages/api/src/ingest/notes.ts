// Owned by T14. The notes upload pipeline (SPECS NOT-001 to NOT-015, REC-010, REC-011): archive the batch as received,
// validate it, then apply every entry in its own transaction: keep every version, apply D9 precedence, parse the
// current note into sessions and ranges, and enqueue `note_arrived`. T15's replay calls `ingestNotesBody` with
// `archive = false`.
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { CompatError, parseNote, type ParsedNote } from "@gitai/compat";
import { AppError, db, jobs, type Stores, type Tx, type Uuid } from "@gitai/core";
import type { Logger } from "pino";
import { z } from "zod";

const gunzipAsync = promisify(gunzip);

/** A note body is at most 64 MiB (NOT-007); the same bound applies after decompression. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** Rows per INSERT: well under the 65,535 parameter limit of one statement (6 columns per range). */
const INSERT_CHUNK = 5000;
const SHA = /^[0-9a-fA-F]{4,64}$/;
/** SHAs applied side by side within one upload (a few connections of the pool of 20). */
const CONCURRENCY = 4;
/** Entries per upload; the CLI sends 50 (review R9). */
const MAX_ENTRIES = 1000;

export interface UploadOutcome {
  success_count: number;
  failure_count: number;
  /** SHAs whose current version changed in this upload. */
  changed_shas: string[];
}

/** Who uploaded. `reconcile` (service key with `notes:reconcile`) and `migrate` (service key with `notes:migrate`) decide the version source (NOT-010). */
export interface PrincipalRef {
  principal_id: Uuid;
  principal_type: "user" | "service";
  reconcile: boolean;
  migrate?: boolean;
}

/** Failures of the pipeline as values of this package's own error class (09 section 9 item 3). */
export class NotesError extends Error {
  readonly kind: "bad_request" | "too_large" | "internal";
  readonly cause_error: AppError | undefined;

  constructor(kind: "bad_request" | "too_large" | "internal", message: string, cause_error?: AppError) {
    super(message);
    this.name = "NotesError";
    this.kind = kind;
    this.cause_error = cause_error;
  }
}

const bodySchema = z.object({ entries: z.array(z.object({ commit_sha: z.string(), content: z.string() })) });
export interface NoteEntry {
  commit_sha: string;
  content: string;
}

/** The decoded entries of an upload body (a gzip body is decompressed first); throws `NotesError`. */
export async function parseEntries(body: Uint8Array): Promise<NoteEntry[]> {
  let bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = await gunzipAsync(bytes, { maxOutputLength: MAX_BODY_BYTES });
    } catch (e) {
      const tooBig = e instanceof RangeError;
      throw new NotesError(
        tooBig ? "too_large" : "bad_request",
        tooBig ? "request body too large" : "invalid request body: bad gzip data",
      );
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new NotesError("bad_request", "invalid request body: not valid JSON");
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => i.path.map(String).join(".") || "(body)").join(", ");
    throw new NotesError("bad_request", `invalid request body: bad fields ${where}`);
  }
  if (parsed.data.entries.length > MAX_ENTRIES) {
    throw new NotesError("bad_request", "too many entries");
  }
  return parsed.data.entries;
}

const INT4_MAX = 2_147_483_647;

/** The ranges fit `note_ranges` (int4 lines, start at least 1, end not before start); a bad one must not fail the upload. */
function rangesFit(ranges: ParsedNote["ranges"]): boolean {
  return ranges.every(
    (r) =>
      Number.isInteger(r.start_line) &&
      Number.isInteger(r.end_line) &&
      r.start_line >= 1 &&
      r.end_line >= r.start_line &&
      r.end_line <= INT4_MAX,
  );
}

interface CommitInfo {
  /** Orgs whose repos hold the commit, oldest first. */
  orgs: Uuid[];
  /** Any of them created it (REC-011). */
  created_by_platform: boolean;
}

/** `repo_commits` rows for `shas` in every org (09 section 10 G36 item 9: found with `withPlatform`). */
async function commitInfo(stores: Stores, shas: string[]): Promise<Map<string, CommitInfo>> {
  const found = new Map<string, CommitInfo>();
  if (shas.length === 0) {
    return found;
  }
  const rows = await db.withPlatform(stores, (tx) =>
    tx
      .selectFrom("repo_commits")
      .select(["commit_sha", "org_id", "created_by_platform", "created_at"])
      .where("commit_sha", "in", shas)
      .orderBy("created_at")
      .orderBy("org_id")
      .execute(),
  );
  for (const r of rows) {
    const info = found.get(r.commit_sha) ?? { orgs: [], created_by_platform: false };
    if (!info.orgs.includes(r.org_id)) {
      info.orgs.push(r.org_id);
    }
    info.created_by_platform = info.created_by_platform || r.created_by_platform;
    found.set(r.commit_sha, info);
  }
  return found;
}

function sourceOf(p: PrincipalRef): "client" | "server_reconcile" | "migration" {
  if (p.principal_type === "service" && p.reconcile) {
    return "server_reconcile";
  }
  if (p.principal_type === "service" && p.migrate === true) {
    return "migration";
  }
  return "client";
}

/** The `code` of a database or Node error; never its message or detail, which can hold the row (the note). */
function errorCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : undefined;
}

interface Apply {
  org: Uuid;
  sha: string;
  content: string;
  p: PrincipalRef;
  source: "client" | "server_reconcile" | "migration";
  now: Date;
  archive: boolean;
  created_by_platform: boolean;
  /** Orgs that get `note_arrived` and the wake-ups: `org` plus every other org holding the commit (ORG-005). */
  job_orgs: Uuid[];
  log: Logger;
}

async function insertChunks<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await insert(rows.slice(i, i + INSERT_CHUNK));
  }
}

/** Replaces the SHA's sessions and ranges with the parsed note (NOT-012); `replace` is false for a SHA with no note yet. */
async function storeParsed(
  tx: Tx,
  org: Uuid,
  sha: string,
  noted: { sessions: ParsedNote["sessions"]; ranges: ParsedNote["ranges"] },
  replace: boolean,
): Promise<void> {
  if (replace) {
    await tx.deleteFrom("note_ranges").where("org_id", "=", org).where("commit_sha", "=", sha).execute();
    await tx.deleteFrom("note_sessions").where("org_id", "=", org).where("commit_sha", "=", sha).execute();
  }
  await insertChunks(noted.sessions, (chunk) =>
    tx
      .insertInto("note_sessions")
      .values(chunk.map((s) => ({ org_id: org, commit_sha: sha, ...s })))
      .execute(),
  );
  await insertChunks(noted.ranges, (chunk) =>
    tx
      .insertInto("note_ranges")
      .values(chunk.map((r) => ({ org_id: org, commit_sha: sha, ...r })))
      .onConflict((oc) => oc.doNothing())
      .execute(),
  );
}

/** One entry in one transaction (NOT-008, NOT-009, REC-011, NOT-013). True when the current version changed. */
async function applyEntry(tx: Tx, a: Apply): Promise<boolean> {
  const { org, sha, now } = a;
  // Postgres text cannot hold NUL: the note is stored with U+FFFD in its place and counts as unparsable, never as a
  // failed entry (the client would re-send the whole batch); the raw archive keeps the bytes as received (D52).
  const has_nul = a.content.includes("\u0000");
  const content = has_nul ? a.content.replaceAll("\u0000", "�") : a.content;
  const hash = createHash("sha256").update(content, "utf8").digest("hex");
  const row = await tx
    .selectFrom("notes")
    .select(["current_version", "content_sha256"])
    .where("org_id", "=", org)
    .where("commit_sha", "=", sha)
    .forUpdate()
    .executeTakeFirst();
  if (row?.content_sha256 === hash) {
    return false; // the same bytes as the current version: nothing to do
  }
  if (!a.archive) {
    // replay: content that any version already holds must not become current again
    const seen = await tx
      .selectFrom("note_versions")
      .select("version")
      .where("org_id", "=", org)
      .where("commit_sha", "=", sha)
      .where("content_sha256", "=", hash)
      .limit(1)
      .executeTakeFirst();
    if (seen !== undefined) {
      return false;
    }
  }
  const newest =
    row === undefined
      ? undefined
      : await tx
          .selectFrom("note_versions")
          .select((eb) => eb.fn.max("version").as("v"))
          .where("org_id", "=", org)
          .where("commit_sha", "=", sha)
          .executeTakeFirst();
  const version = (newest?.v ?? 0) + 1;
  const version_row = {
    org_id: org,
    commit_sha: sha,
    version,
    content,
    content_sha256: hash,
    uploaded_by_principal: a.p.principal_id,
    principal_type: a.p.principal_type,
    source: a.source,
    created_at: now,
  };

  if (row !== undefined && a.created_by_platform && a.source !== "server_reconcile") {
    const held = await tx
      .selectFrom("note_versions")
      .select("source")
      .where("org_id", "=", org)
      .where("commit_sha", "=", sha)
      .where("version", "=", row.current_version)
      .executeTakeFirst();
    if (held?.source === "server_reconcile") {
      // D9, REC-011: the platform's note stays current; the client's version is kept as history, once per retry
      const last = await tx
        .selectFrom("note_versions")
        .select("content_sha256")
        .where("org_id", "=", org)
        .where("commit_sha", "=", sha)
        .where("version", "=", version - 1)
        .executeTakeFirst();
      if (last?.content_sha256 !== hash) {
        await tx.insertInto("note_versions").values(version_row).execute();
      }
      return false;
    }
  }

  let parsed: ParsedNote | null = null;
  try {
    parsed = has_nul ? null : parseNote(content);
  } catch (e) {
    if (!(e instanceof CompatError)) {
      throw e;
    }
    a.log.warn({ commit_sha: sha, code: e.code }, "note did not parse");
  }
  if (parsed !== null && !rangesFit(parsed.ranges)) {
    a.log.warn({ commit_sha: sha }, "note has line ranges the table cannot hold; stored as unparsable");
    parsed = null;
  }
  const parse_status =
    parsed === null ? "failed" : parsed.schema_version.startsWith("authorship/3.") ? "ok" : "legacy";
  const fields = {
    current_version: version,
    content,
    content_sha256: hash,
    parse_status,
    schema_version: parsed?.schema_version ?? null,
  };
  await tx
    .insertInto("notes")
    .values({ org_id: org, commit_sha: sha, ...fields })
    .onConflict((oc) => oc.columns(["org_id", "commit_sha"]).doUpdateSet(fields))
    .execute();
  await tx.insertInto("note_versions").values(version_row).execute();
  await storeParsed(
    tx,
    org,
    sha,
    { sessions: parsed?.sessions ?? [], ranges: parsed?.ranges ?? [] },
    row !== undefined,
  );
  for (const o of a.job_orgs) {
    await jobs.enqueue(tx, o, jobs.newJob.noteArrived(sha), now);
    await jobs.wake(tx, o, `note:${sha}`, now);
  }
  return true;
}

/** Runs `applyEntry`; a concurrent first upload of the same SHA (unique violation, serialization failure) is retried once. */
async function applyWithRetry(stores: Stores, a: Apply): Promise<boolean> {
  const run = (): Promise<boolean> =>
    // other orgs' jobs are enqueued in the same transaction, so it runs with platform scope when there are any
    a.job_orgs.length > 1
      ? db.withPlatform(stores, (tx) => applyEntry(tx, a))
      : db.withOrg(stores, a.org, (tx) => applyEntry(tx, a));
  try {
    return await run();
  } catch (e) {
    const code = errorCode(e);
    if (code === "23505" || code === "40001") {
      return run();
    }
    throw e;
  }
}

/**
 * Parses and applies one upload body (SPECS NOT-001 to NOT-015). `archive = false` is T15's replay. `org` is the
 * uploader's home org (a user) or the key's org; for the bootstrap service key (`org` null) each entry goes to the org
 * of its commit's `repo_commits` row, and the batch is archived under the org of its first known commit (09 section 10
 * G36 item 7). Failures are thrown as `NotesError`; entries that cannot be stored count in `failure_count`.
 */
export async function ingestNotesBody(
  stores: Stores,
  org: Uuid | null,
  p: PrincipalRef,
  body: Uint8Array,
  archive: boolean,
  log: Logger = stores.log,
): Promise<UploadOutcome> {
  let entries: NoteEntry[] | null = null;
  let info = new Map<string, CommitInfo>();
  let archive_org = org;
  if (org === null) {
    entries = await parseEntries(body);
    info = await commitInfo(stores, [
      ...new Set(entries.map((e) => e.commit_sha).filter((s) => SHA.test(s))),
    ]);
    archive_org = entries.map((e) => info.get(e.commit_sha)?.orgs[0]).find((o) => o !== undefined) ?? null;
    if (archive_org === null) {
      throw new NotesError(
        "bad_request",
        "invalid request: no commit of this upload is in a known repository",
      );
    }
  }
  if (archive && archive_org !== null) {
    const to = archive_org;
    try {
      await db.withOrg(stores, to, (tx) => stores.raw.put(tx, to, "notes", p.principal_id, body));
    } catch (e) {
      throw new NotesError(
        "internal",
        "could not archive the upload",
        e instanceof AppError ? e : AppError.internal(e),
      );
    }
  }
  if (entries === null) {
    entries = await parseEntries(body);
    info = await commitInfo(stores, [
      ...new Set(entries.map((e) => e.commit_sha).filter((s) => SHA.test(s))),
    ]);
  }

  const log_org = archive_org ?? "platform";
  const source = sourceOf(p);
  // Entries of one SHA apply in order (the second identical one is a no-op); different SHAs run side by side.
  const results: ("failed" | "unchanged" | "changed")[] = entries.map(() => "failed");
  const groups = new Map<string, Apply[]>();
  const order = new Map<Apply, number>();
  for (const [index, entry] of entries.entries()) {
    if (!SHA.test(entry.commit_sha)) {
      log.warn({ org_id: log_org, entry_index: index }, "note entry has an invalid commit sha");
      continue;
    }
    const known = info.get(entry.commit_sha);
    const entry_org = org ?? known?.orgs[0] ?? null;
    if (entry_org === null) {
      log.warn({ org_id: log_org, entry_index: index }, "note entry is for a commit in no known repository");
      continue;
    }
    const apply: Apply = {
      org: entry_org,
      sha: entry.commit_sha,
      content: entry.content,
      p,
      source,
      now: stores.clock.now(),
      archive,
      created_by_platform: known?.created_by_platform ?? false,
      job_orgs: [...new Set([entry_org, ...(known?.orgs ?? [])])],
      log: log.child({ org_id: entry_org }),
    };
    order.set(apply, index);
    groups.set(entry.commit_sha, [...(groups.get(entry.commit_sha) ?? []), apply]);
  }
  const queue = [...groups.values()];
  const worker = async (): Promise<void> => {
    for (let group = queue.shift(); group !== undefined; group = queue.shift()) {
      for (const apply of group) {
        const index = order.get(apply) ?? -1;
        try {
          results[index] = (await applyWithRetry(stores, apply)) ? "changed" : "unchanged";
        } catch (e) {
          log.error({ org_id: apply.org, commit_sha: apply.sha, code: errorCode(e) }, "note entry failed");
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));

  const outcome: UploadOutcome = { success_count: 0, failure_count: 0, changed_shas: [] };
  for (const [index, result] of results.entries()) {
    if (result === "failed") {
      outcome.failure_count += 1;
      continue;
    }
    outcome.success_count += 1;
    const sha = entries[index]?.commit_sha;
    if (result === "changed" && sha !== undefined) {
      outcome.changed_shas.push(sha);
    }
  }
  return outcome;
}
