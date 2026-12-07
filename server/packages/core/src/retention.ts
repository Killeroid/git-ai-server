// Owned by ADM1. The transcript purge's selection, shared by the retention job (which deletes) and the admin dry run
// (which only counts), so the count an admin confirms is the count the next run deletes.
import { z } from "zod";
import type { Uuid } from "./ids.js";
import type { Stores } from "./stores.js";

const DAY_MS = 86_400_000;

/** A `DateTime64(3, 'UTC')` query-parameter literal: `YYYY-MM-DD HH:MM:SS.mmm`. */
export const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

/** The instant before which a transcript event is purged when the org keeps `days` days. */
export const cutoffFor = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS);

export const TRANSCRIPT_WHERE = "org_id = {org:UUID} AND event_ts < {cutoff:DateTime64(3)}";

/** Transcript events (`fact_session_events`) of the org older than `cutoff`. */
export async function countTranscriptsOlderThan(stores: Stores, org: Uuid, cutoff: Date): Promise<number> {
  const rs = await stores.ch.query({
    query: `SELECT count() AS n FROM fact_session_events FINAL WHERE ${TRANSCRIPT_WHERE}`,
    query_params: { org, cutoff: chTime(cutoff) },
    format: "JSONEachRow",
  });
  const [row] = z.array(z.object({ n: z.coerce.number() })).parse(await rs.json());
  return row?.n ?? 0;
}
