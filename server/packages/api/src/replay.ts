// Owned by T15. Durable ingest replay (SPECS ING-012, ING-013, ADM-011): re-ingest archived `raw/` batches through the
// live pipelines with `archive = false`, so nothing is archived again and (ReplacingMergeTree on `event_hash`, T14's
// replay mode) nothing is stored twice. `run` replays a time range, `replayBatch` one batch (also used by the release
// of a held batch, routes/raw_replay.ts), `cliMain` is the `replay-raw` subcommand of the api binary.
import {
  audit,
  AppError,
  connectStores,
  db,
  effectiveScopes,
  loadConfig,
  type Config,
  type JsonValue,
  type RawKind,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { Command, CommanderError } from "commander";
import { z } from "zod";
import { ingestLogsBody } from "./ingest/logs.js";
import { ingestMetricsBody, type IngestPrincipal } from "./ingest/metrics.js";
import { ingestNotesBody, type PrincipalRef } from "./ingest/notes.js";
import { otlpProxy } from "./routes/otlp_proxy.js";

/** The kinds a time range can replay; held batches (T48) add the OTLP kinds through `replayBatch`. */
export const REPLAY_KINDS = ["metrics", "notes", "logs"] as const;
export type ReplayKind = (typeof REPLAY_KINDS)[number];

const MAX_RANGE_MS = 7 * 24 * 3600 * 1000;
const MAX_BATCHES = 20_000;

export interface ReplayRequest {
  kind: ReplayKind;
  from: Date;
  to: Date;
  /** null = every org (CLI only). */
  org: Uuid | null;
}

export interface ReplayReport {
  batches: number;
  events: number;
  failed_batches: Uuid[];
}

/** The `raw_batches` columns a replay needs. */
export interface RawBatch {
  id: Uuid;
  org_id: Uuid;
  kind: RawKind;
  blob_key: string;
  principal_id: Uuid | null;
  held_for_person_id: Uuid | null;
}

/** Who uploaded a batch, as the ingest functions want to know. */
interface Uploader {
  notes: PrincipalRef;
  /** null: the key has no org (bootstrap key), so each note entry follows its commit to its own org (T14 R8). */
  notes_org: Uuid | null;
  metrics: IngestPrincipal;
  email: string | null;
}

/** Resolved uploaders of one run, by `raw_batches.principal_id`: each distinct one is looked up once. */
type Uploaders = Map<Uuid, Uploader>;

const RAW_KINDS: readonly RawKind[] = [
  "metrics",
  "notes",
  "logs",
  "otlp_metrics",
  "otlp_logs",
  "otlp_traces",
  "cas",
  "bundle",
];

export function rawKind(kind: string): RawKind {
  const found = RAW_KINDS.find((k) => k === kind);
  if (found === undefined) {
    throw AppError.internal(`unknown raw batch kind ${kind}`);
  }
  return found;
}

// ---- who uploaded ------------------------------------------------------------------------------------------------

/** An `api_keys.id` first, then a `people.id`; neither (a deleted principal) is a service principal without a person. */
async function resolveUploader(stores: Stores, batch: RawBatch): Promise<Uploader> {
  const { org_id } = batch;
  const held = batch.held_for_person_id;
  const id = held ?? batch.principal_id;
  const key =
    held !== null || id === null
      ? undefined
      : await db.withOrg(stores, org_id, (tx) =>
          tx
            .selectFrom("api_keys")
            .select(["id", "org_id", "person_id", "principal_type", "scopes", "is_bootstrap"])
            .where("id", "=", id)
            .executeTakeFirst(),
        );
  if (key !== undefined) {
    const scopes = effectiveScopes(key);
    return {
      notes: {
        principal_id: key.id,
        principal_type: "service",
        reconcile: scopes.includes("notes:reconcile"),
        migrate: scopes.includes("notes:migrate"),
      },
      notes_org: key.org_id,
      metrics: {
        principal_id: key.id,
        person_id: key.person_id,
        is_service: key.principal_type !== "personal",
        org_id,
      },
      email: null,
    };
  }
  const person =
    id === null
      ? undefined
      : await stores.pg
          .selectFrom("people")
          .select(["id", "primary_email"])
          .where("id", "=", id)
          .executeTakeFirst();
  if (person !== undefined) {
    return {
      notes: { principal_id: person.id, principal_type: "user", reconcile: false },
      notes_org: org_id,
      metrics: { principal_id: person.id, person_id: person.id, is_service: false, org_id },
      email: person.primary_email,
    };
  }
  const principal_id = id ?? batch.id;
  return {
    notes: { principal_id, principal_type: "service", reconcile: false },
    notes_org: org_id,
    metrics: { principal_id, person_id: null, is_service: true, org_id },
    email: null,
  };
}

async function uploaderOf(stores: Stores, batch: RawBatch, known: Uploaders): Promise<Uploader> {
  const id = batch.held_for_person_id ?? batch.principal_id ?? batch.id;
  const cached = known.get(id);
  if (cached !== undefined) {
    return cached;
  }
  const found = await resolveUploader(stores, batch);
  known.set(id, found);
  return found;
}

// ---- one batch ---------------------------------------------------------------------------------------------------

const GZIP_MAGIC = [0x1f, 0x8b];
const JSON_TYPE = "application/json";
const PROTOBUF_TYPE = "application/x-protobuf";

/**
 * An OTLP batch is held with the bytes as received; the content type and encoding are not stored with it (docs/questions/T15-q1.md),
 * so they are read from the bytes: gzip by its magic bytes, JSON by its first character, otherwise protobuf.
 */
function otlpHeaders(bytes: Uint8Array): { content_type: string; content_encoding: string | null } {
  if (bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1]) {
    return { content_type: "application/x-protobuf", content_encoding: "gzip" };
  }
  return {
    content_type: bytes[0] === 0x7b ? "application/json" : "application/x-protobuf",
    content_encoding: null,
  };
}

/**
 * Runs one archived batch through its live pipeline (`archive = false`: nothing is archived or filtered again, C1) and
 * returns the events it held. Throws `AppError`, `NotesError` or `IngestError` when the batch cannot be replayed.
 * `org` is the org the batch is replayed into (its own `org_id`; for a held batch the request's org). `uploaders`
 * lets a range replay resolve each uploader once. `stores` stands in for the task text's `tx`: the ingest functions
 * open their own transactions (docs/questions/T15-q2.md).
 */
export async function replayBatch(
  stores: Stores,
  batch: RawBatch,
  org: Uuid,
  uploaders: Uploaders = new Map(),
): Promise<number> {
  const bytes = await stores.raw.get(batch.blob_key);
  stores.log.info({ org_id: org, batch_id: batch.id, kind: batch.kind, bytes: bytes.length }, "replay batch");
  const who = await uploaderOf(stores, { ...batch, org_id: org }, uploaders);
  switch (batch.kind) {
    case "notes": {
      const out = await ingestNotesBody(stores, who.notes_org, who.notes, bytes, false);
      return out.success_count + out.failure_count;
    }
    case "metrics": {
      const out = await ingestMetricsBody(stores, who.metrics, null, bytes, false, batch.id, true);
      return out.stored;
    }
    case "logs": {
      const out = await ingestLogsBody(stores, who.metrics, null, bytes, false, batch.id);
      return out.accepted;
    }
    case "otlp_metrics":
    case "otlp_logs":
    case "otlp_traces": {
      const { content_type, content_encoding } = otlpHeaders(bytes);
      const { kind } = batch; // narrowed here, which a closure over `batch` would lose
      const send = (type: string): ReturnType<typeof otlpProxy.forward> =>
        otlpProxy.forward(stores, who.email, org, kind, bytes, type, content_encoding);
      let sent = await send(content_type);
      if (sent.status >= 400 && sent.status < 500) {
        // the type was a guess (docs/questions/T15-q1.md): try the other one once
        sent = await send(content_type === JSON_TYPE ? PROTOBUF_TYPE : JSON_TYPE);
      }
      if (sent.status >= 300) {
        throw AppError.coded(502, "internal", "the collector did not accept the batch");
      }
      return 0; // an OTLP payload is not decoded here
    }
    case "cas":
    case "bundle":
      throw AppError.invalidRequest(`a ${batch.kind} batch cannot be replayed`);
  }
}

// ---- a time range ------------------------------------------------------------------------------------------------

function errorCode(e: unknown): string {
  if (e instanceof AppError) {
    return e.code;
  }
  return e instanceof Error ? e.name : "unknown";
}

function checkRequest(req: ReplayRequest): void {
  if (!(req.from.getTime() < req.to.getTime())) {
    throw AppError.invalidRequest("from must be before to");
  }
  if (req.to.getTime() - req.from.getTime() > MAX_RANGE_MS) {
    throw AppError.invalidRequest("Replay at most 7 days per call");
  }
}

/** The non-held batches of a range; the org filter is explicit, so it does not depend on the scope `tx` was opened in. */
export async function selectBatches(tx: Tx, req: ReplayRequest): Promise<RawBatch[]> {
  let q = tx
    .selectFrom("raw_batches")
    .select(["id", "org_id", "kind", "blob_key", "principal_id", "held_for_person_id"])
    .where("kind", "=", req.kind)
    .where("held_for_person_id", "is", null)
    .where("received_at", ">=", req.from)
    .where("received_at", "<", req.to);
  if (req.org !== null) {
    q = q.where("org_id", "=", req.org);
  }
  const rows = await q
    .orderBy("received_at")
    .orderBy("id")
    .limit(MAX_BATCHES + 1)
    .execute();
  if (rows.length > MAX_BATCHES) {
    throw AppError.invalidRequest("Narrow the range");
  }
  return rows.map((r) => ({ ...r, kind: rawKind(r.kind) }));
}

/**
 * Replays every batch of `req.kind` received in the range, one after the other (held batches are skipped). A batch
 * that cannot be replayed is listed in `failed_batches` and does not stop the others. Throws `AppError` for a bad range.
 */
export async function run(stores: Stores, req: ReplayRequest): Promise<ReplayReport> {
  checkRequest(req);
  const report: ReplayReport = { batches: 0, events: 0, failed_batches: [] };
  const uploaders: Uploaders = new Map();
  const batches = await (req.org === null
    ? db.withPlatform(stores, (tx) => selectBatches(tx, req))
    : db.withOrg(stores, req.org, (tx) => selectBatches(tx, req)));
  for (const batch of batches) {
    try {
      report.events += await replayBatch(stores, batch, batch.org_id, uploaders);
      const now = stores.clock.now();
      await db.withOrg(stores, batch.org_id, (tx) =>
        tx.updateTable("raw_batches").set({ replayed_at: now }).where("id", "=", batch.id).execute(),
      );
      report.batches += 1;
    } catch (e) {
      stores.log.warn(
        { org_id: batch.org_id, batch_id: batch.id, kind: batch.kind, code: errorCode(e) },
        "replay batch failed",
      );
      report.failed_batches.push(batch.id);
    }
  }
  return report;
}

/** Records `raw.replay` with the request and the report, never a body (step 5). */
export async function auditReplay(
  stores: Stores,
  actor: Uuid | null,
  req: ReplayRequest,
  report: ReplayReport,
): Promise<void> {
  const details: JsonValue = {
    kind: req.kind,
    from: req.from.toISOString(),
    to: req.to.toISOString(),
    batches: report.batches,
    events: report.events,
    failed_batches: report.failed_batches,
  };
  const write = (tx: Tx): Promise<void> =>
    audit.record(tx, req.org, actor, "raw.replay", req.org ?? "all", details);
  await (req.org === null ? db.withPlatform(stores, write) : db.withOrg(stores, req.org, write));
}

// ---- the command-line subcommand ---------------------------------------------------------------------------------

const cliOptions = z.object({
  kind: z.enum(REPLAY_KINDS),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  org: z.string().min(1).optional(),
});

/** `--org` is an org slug or id. */
async function orgByName(stores: Stores, name: string): Promise<Uuid> {
  const row = await stores.pg
    .selectFrom("orgs")
    .select("id")
    .where((eb) => (z.guid().safeParse(name).success ? eb("id", "=", name) : eb("slug", "=", name)))
    .executeTakeFirst();
  if (row === undefined) {
    throw AppError.notFound(`no organisation ${name}`);
  }
  return row.id;
}

function stdout(text: string): void {
  process.stdout.write(`${text}\n`);
}

function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

/**
 * `replay-raw --kind <kind> --from <rfc3339> --to <rfc3339> [--org <slug or id>]`: builds the stores from the
 * environment, prints the report as JSON, and resolves to the exit code (0; 1 when a batch failed or the request is
 * bad).
 */
export async function cliMain(args: string[], config?: Config): Promise<number> {
  const command = new Command("replay-raw")
    .exitOverride()
    .configureOutput({ writeOut: stdout, writeErr: stderr })
    .requiredOption("--kind <kind>", `one of ${REPLAY_KINDS.join(", ")}`)
    .requiredOption("--from <time>", "start of the range, RFC 3339 (inclusive)")
    .requiredOption("--to <time>", "end of the range, RFC 3339 (exclusive)")
    .option("--org <org>", "org slug or id (default: every org)");
  try {
    command.parse(args, { from: "user" });
  } catch (e) {
    return e instanceof CommanderError && e.exitCode === 0 ? 0 : 1;
  }
  const parsed = cliOptions.safeParse(command.opts());
  if (!parsed.success) {
    stderr(`replay-raw: ${parsed.error.issues.map((i) => `--${i.path.join(".")}: ${i.message}`).join("; ")}`);
    return 1;
  }
  const stores = await connectStores(config ?? loadConfig());
  try {
    const { kind, from, to, org } = parsed.data;
    const req: ReplayRequest = {
      kind,
      from: new Date(from),
      to: new Date(to),
      org: org === undefined ? null : await orgByName(stores, org),
    };
    const report = await run(stores, req);
    await auditReplay(stores, null, req, report);
    stdout(JSON.stringify(report));
    return report.failed_batches.length === 0 ? 0 : 1;
  } catch (e) {
    stderr(`replay-raw: ${e instanceof AppError ? e.publicMessage() : "failed"}`);
    return 1;
  } finally {
    await stores.close();
  }
}
