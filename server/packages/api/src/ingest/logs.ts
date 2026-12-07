// Owned by T16. Logs ingest (05 section 4, ING-014, CMP-014): the daemon's diagnostics go to `cli_logs`.
// Logs carry no u64 identifiers, so `JSON.parse` of the bytes is allowed here (not for metrics).
import { createHash } from "node:crypto";
import { canonicalJson } from "@gitai/compat";
import { ch, db, toJsonValue, type Stores, type Uuid } from "@gitai/core";
import { z } from "zod";
import { asIngestError, chTime, IngestError, recordClientInstall, type IngestPrincipal } from "./metrics.js";

export interface LogsOutcome {
  accepted: number;
  dropped: number;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
const MIN_YEAR = 1970;
const MAX_YEAR = 2299; // DateTime64(3) holds 1900 to 2299

const optionalString = z.string().optional().catch(undefined);
/** Identifiers and versions reach storage and the install record: over 128 characters counts as not given (R6). */
const shortString = z.string().max(128).optional().catch(undefined);
const MAX_MESSAGE = 8192;
const MAX_FIELDS = 8192;

const envelope = z.object({
  events: z.array(z.unknown()),
  git_ai_version: shortString,
  daemon_id: shortString,
  install_id: shortString,
});

const logEvent = z.object({
  kind: z.enum(["log", "heartbeat"]),
  timestamp: z.string().regex(RFC3339),
  level: z.enum(["trace", "debug", "info", "warn", "error"]),
  target: optionalString,
  message: optionalString,
  fields: z.record(z.string(), z.unknown()).optional().catch(undefined),
  repo_url: optionalString,
  git_ai_version: shortString,
});

/** The event's fields as JSON text; one over 8 KB is replaced by a marker object so the column stays valid JSON. */
function cappedFields(fields: Record<string, unknown> | undefined): string {
  const text = JSON.stringify(fields ?? {});
  return text.length > MAX_FIELDS ? '{"truncated":true}' : text;
}

export interface ParsedLogs {
  install_id: string | undefined;
  daemon_id: string;
  git_ai_version: string | undefined;
  /** Valid events: the parsed fields, the event's timestamp and its hash over the event as received. */
  events: { event: z.infer<typeof logEvent>; ts: Date; hash: string }[];
  dropped: number;
}

/** A body that is not JSON or has no `events` array is a bad request; an invalid event is dropped and counted. */
export function parseLogsBody(body: Uint8Array): ParsedLogs {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch (e) {
    throw new IngestError("bad_request", "body is not valid JSON", { cause: e });
  }
  const head = envelope.safeParse(json);
  if (!head.success) {
    throw new IngestError("bad_request", "body has no events array");
  }
  const events: ParsedLogs["events"] = [];
  let dropped = 0;
  for (const raw of head.data.events) {
    const parsed = logEvent.safeParse(raw);
    const ts = parsed.success ? new Date(parsed.data.timestamp) : null;
    if (
      !parsed.success ||
      ts === null ||
      Number.isNaN(ts.getTime()) ||
      ts.getUTCFullYear() < MIN_YEAR ||
      ts.getUTCFullYear() > MAX_YEAR
    ) {
      dropped += 1;
      continue;
    }
    const hash = createHash("sha256")
      .update(canonicalJson(toJsonValue(raw)))
      .digest("hex");
    events.push({ event: parsed.data, ts, hash });
  }
  return {
    install_id: head.data.install_id,
    daemon_id: head.data.daemon_id ?? "",
    git_ai_version: head.data.git_ai_version,
    events,
    dropped,
  };
}

/**
 * archive=true: live; the body is archived as received (`RawArchive.put`), then stored. archive=false: replay;
 * `batch_id` is the archived batch and nothing is archived.
 */
export async function ingestLogsBody(
  stores: Stores,
  p: IngestPrincipal,
  install_id: string | null,
  body: Uint8Array,
  archive: boolean,
  batch_id: Uuid | null,
): Promise<LogsOutcome> {
  try {
    const org = p.org_id;
    if (org === null) {
      throw new IngestError("bad_request", "no organisation for this upload");
    }
    if (!archive && batch_id === null) {
      throw new IngestError("bad_request", "a replay needs the id of the archived batch");
    }
    const logs = parseLogsBody(body);
    const install = logs.install_id ?? install_id ?? "";
    if (archive) {
      await db.withOrg(stores, org, (tx) => stores.raw.put(tx, org, "logs", p.principal_id, body));
    }
    const received_at = chTime(stores.clock.now());
    const rows = logs.events.map(({ event, ts, hash }) => ({
      org_id: org,
      received_at,
      event_ts: chTime(ts),
      install_id: install,
      daemon_id: logs.daemon_id,
      git_ai_version: event.git_ai_version ?? logs.git_ai_version ?? "",
      repo_url: event.repo_url ?? "",
      level: event.level,
      kind: event.kind,
      target: event.target ?? "",
      message: (event.message ?? "").slice(0, MAX_MESSAGE),
      fields: cappedFields(event.fields),
      event_hash: hash,
    }));
    if (rows.length > 0) {
      await ch.insertRows(stores, "cli_logs", rows);
    }
    await recordHeartbeat(stores, p, org, install, logs);
    stores.log.info({ org_id: org, accepted: rows.length, dropped: logs.dropped }, "logs ingest");
    return { accepted: rows.length, dropped: logs.dropped };
  } catch (e) {
    throw asIngestError(e);
  }
}

/** A heartbeat tells the install's OS and version (ING-014 AC2); a failure here never fails the upload. */
async function recordHeartbeat(
  stores: Stores,
  p: IngestPrincipal,
  org: Uuid,
  install: string,
  logs: ParsedLogs,
): Promise<void> {
  const beat = logs.events.find(
    (e) => e.event.kind === "heartbeat" && typeof e.event.fields?.os === "string",
  );
  const os = beat?.event.fields?.os;
  if (beat === undefined || typeof os !== "string" || install === "") {
    return;
  }
  try {
    await recordClientInstall(stores, org, {
      install_id: install,
      person_id: p.person_id,
      git_ai_version: beat.event.git_ai_version ?? logs.git_ai_version ?? null,
      os,
      metrics: false,
    });
  } catch (e) {
    stores.log.warn({ org_id: org, err: e }, "client install update failed");
  }
}
