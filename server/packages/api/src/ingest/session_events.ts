// Owned by T17 (09 section 10 A6): the transcript store. T16 decodes SessionEvent (e=5) events, applies the prompt
// exclusion and hands them over; this module writes `fact_session_events` (TRN-001, TRN-002, ING-011, 09 section 10 C1,
// C2). Never log `raw_json`, not even at debug level (PRV-019).
import { claudeSessionKey, type EventAttrs, type SessionEventValues } from "@gitai/compat";
import { AppError, ch, type Stores, type Uuid } from "@gitai/core";
import { z } from "zod";
import { chTime, type IngestPrincipal } from "./metrics.js";

export interface SessionEventInput {
  index: number;
  event_hash: string;
  event_ts: Date;
  attrs: EventAttrs;
  values: SessionEventValues;
  repo_url: string | null;
  person_id: Uuid | null;
  /** True when position 0 is null after exclusion (a live match, or an already filtered replayed batch). */
  excluded: boolean;
}

const str = (x: unknown): string => (typeof x === "string" ? x : "");

/**
 * The session key of an event: attribute 24, else for Claude Code the key derived from its own session id (05 section
 * 0 F2); `null` when neither is there.
 */
function sessionId(attrs: EventAttrs): string | null {
  const given = str(attrs.session_id);
  if (given !== "") {
    return given;
  }
  const external = str(attrs.external_session_id);
  return str(attrs.tool) === "claude" && external !== "" ? claudeSessionKey(external) : null;
}

const ownerRow = z.object({ session_id: z.string(), owner: z.string().nullable() });

/**
 * The owner of each session already stored in the org: the first person to have a row received (`received_at`, ties by
 * person id), never the client-controlled `event_ts`; rows without a person never make an owner. A session with no row
 * or no person is absent or null.
 */
async function storedOwners(
  stores: Stores,
  org: Uuid,
  sessions: string[],
): Promise<Map<string, string | null>> {
  const rs = await stores.ch.query({
    query: `SELECT session_id, argMinIf(person_id, tuple(received_at, person_id), person_id IS NOT NULL) AS owner
            FROM fact_session_events FINAL
            WHERE org_id = {org:UUID} AND session_id IN {ids:Array(String)}
            GROUP BY session_id`,
    query_params: { org, ids: sessions },
    format: "JSONEachRow",
  });
  return new Map(
    z
      .array(ownerRow)
      .parse(await rs.json())
      .map((r) => [r.session_id, r.owner]),
  );
}

const keyRow = z.object({ session_id: z.string(), event_key: z.string() });
const pairKey = (session_id: string, event_key: string): string => `${session_id}\u0000${event_key}`;

/** The `(session_id, event_key)` pairs among `pairs` that are already stored with no person (service-key rows). */
async function personLessKeys(
  stores: Stores,
  org: Uuid,
  pairs: { session_id: string; event_key: string }[],
): Promise<Set<string>> {
  const rs = await stores.ch.query({
    query: `SELECT session_id, event_key
            FROM fact_session_events FINAL
            WHERE org_id = {org:UUID} AND person_id IS NULL
              AND session_id IN {ids:Array(String)} AND event_key IN {keys:Array(String)}`,
    query_params: {
      org,
      ids: [...new Set(pairs.map((x) => x.session_id))],
      keys: [...new Set(pairs.map((x) => x.event_key))],
    },
    format: "JSONEachRow",
  });
  return new Set(
    z
      .array(keyRow)
      .parse(await rs.json())
      .map((r) => pairKey(r.session_id, r.event_key)),
  );
}

/**
 * Writes one `fact_session_events` row per event, in one insert. An excluded event keeps its metadata and stores
 * `raw_json = ''` with `excluded = 1` (D25); this function never reads the exclusion settings. The row key is
 * `(org_id, session_id, event_key)` with `event_key` the client's event id, else `h_` plus the event hash, so a re-sent
 * event replaces itself (TRN-002). An event with no resolvable session is skipped and only its index is logged.
 *
 * Ownership (R1): `session_id`, `event_ts` and the event id are client-controlled, so a session belongs to the first
 * person who stored a row in it, and no one else may add to it or overwrite one of its events (a re-sent event id by
 * another person would replace the row under FINAL). An event of another person, or an event with no person into a
 * session that has an owner, is skipped, and so is a person's event whose key is already stored with no person (F3: a
 * member cannot claim or overwrite a service-key row; a NEW key into a session that has only person-less rows is
 * allowed and makes that person the owner). The refused event indexes are returned (the caller reports them as
 * per-event errors) and only ids and counts are logged. Known limits (hand-off): two concurrent first writes to a new
 * session both pass this check, and a member who learns a session key can claim it before its first upload.
 */
export async function write(
  stores: Stores,
  p: IngestPrincipal,
  events: SessionEventInput[],
): Promise<number[]> {
  const org_id = p.org_id;
  if (org_id === null) {
    throw AppError.internal("session events without an organisation");
  }
  const received_at = chTime(stores.clock.now());
  const rows: Record<string, string | number | null>[] = [];
  const skipped: number[] = [];
  const refused: number[] = [];
  const keyed = events.flatMap((e) => {
    const session_id = sessionId(e.attrs);
    if (session_id === null) {
      skipped.push(e.index);
      return [];
    }
    const external_event_id = str(e.values.external_event_id);
    return [
      {
        e,
        session_id,
        external_event_id,
        event_key: external_event_id === "" ? `h_${e.event_hash}` : external_event_id,
      },
    ];
  });
  const owners =
    keyed.length === 0
      ? new Map<string, string | null>()
      : await storedOwners(stores, org_id, [...new Set(keyed.map((k) => k.session_id))]);
  const withPerson = keyed.filter((k) => k.e.person_id !== null);
  const unowned =
    withPerson.length === 0 ? new Set<string>() : await personLessKeys(stores, org_id, withPerson);
  for (const { e, session_id, external_event_id, event_key } of keyed) {
    const owner = owners.get(session_id) ?? null;
    if (
      (owner !== null && e.person_id !== owner) ||
      (e.person_id !== null && unowned.has(pairKey(session_id, event_key)))
    ) {
      refused.push(e.index);
      continue;
    }
    if (owner === null && e.person_id !== null) {
      owners.set(session_id, e.person_id); // the first person in the batch owns a session nobody owns yet
    }
    rows.push({
      org_id,
      event_ts: chTime(e.event_ts),
      received_at,
      person_id: e.person_id,
      session_id,
      external_session_id: str(e.attrs.external_session_id),
      parent_session_id: str(e.attrs.parent_session_id),
      external_parent_session_id: str(e.attrs.external_parent_session_id),
      tool: str(e.attrs.tool),
      repo_url: e.repo_url ?? "",
      event_key,
      external_event_id,
      external_parent_event_id: str(e.values.external_parent_event_id),
      external_tool_use_id: str(e.values.external_tool_use_id),
      trace_id: str(e.attrs.trace_id),
      excluded: e.excluded ? 1 : 0,
      event_hash: e.event_hash,
      raw_json: e.excluded ? "" : JSON.stringify(e.values.raw_json),
    });
  }
  if (skipped.length > 0) {
    stores.log.warn({ org_id, skipped_indexes: skipped }, "session events without a session id skipped");
  }
  if (refused.length > 0) {
    stores.log.warn(
      { org_id, principal_id: p.principal_id, refused_events: refused.length, refused_indexes: refused },
      "session events of another person refused",
    );
  }
  if (rows.length > 0) {
    await ch.insertRows(stores, "fact_session_events", rows);
  }
  return refused;
}
