// Job `otel_source_discovery {}` (T18, 09 section 6.2, OTL-013, OTL-015): seeds the onboarded `claude-code` source and adds a
// `pending` row for every `service.name` found in quarantine that has none. Deployment-level: Postgres work runs in `db.withPlatform`.
// Idempotent by construction: every insert is ON CONFLICT DO NOTHING, except that the built-in claude-code row's allow_list is
// refreshed to the current allowlist.json when it differs (OTEL2: the OTL-014 replay must not use a stale list); nothing else changes.
import { db } from "@gitai/core";
import { sql } from "kysely";
import { claudeCodeAllowList } from "../otel-allowlist.js";
import type { JobHandler, JobOutcome } from "./types.js";

const QUARANTINE_TABLES = [
  ["otel_metrics_sum", "TimeUnix"],
  ["otel_metrics_gauge", "TimeUnix"],
  ["otel_metrics_histogram", "TimeUnix"],
  ["otel_metrics_exponential_histogram", "TimeUnix"],
  ["otel_metrics_summary", "TimeUnix"],
  ["otel_logs", "Timestamp"],
  ["otel_traces", "Timestamp"],
] as const;

/**
 * One page of service names seen in quarantine, after `{after}` in name order, with the first time each was seen (epoch seconds).
 * Keyset paging (T18-V4): already-registered names cannot hide newer ones. Fixed table list; no input is formatted into it.
 */
export const DISCOVERY_SQL =
  "SELECT ServiceName AS service_name, toUnixTimestamp(min(t)) AS first_seen FROM (" +
  QUARANTINE_TABLES.map(
    ([table, col]) => `SELECT ServiceName, toDateTime(${col}) AS t FROM otel_quarantine.${table}`,
  ).join(" UNION ALL ") +
  ") WHERE ServiceName > {after:String} GROUP BY ServiceName ORDER BY ServiceName LIMIT {page:UInt32}";

export const PAGE_SIZE = 1000;

/** A flood of made-up service names cannot create unlimited `pending` rows: at most this many per run (the rest wait for the next). */
export const MAX_NEW_PER_RUN = 100;

/** A usable service name: 1 to 128 characters, no whitespace or control characters (T18-V3). */
export function isPlausibleServiceName(name: string): boolean {
  return name.length >= 1 && name.length <= 128 && !/[\s\p{C}]/u.test(name);
}

export const handler: JobHandler = {
  kind: "otel_source_discovery",
  async run(ctx): Promise<JobOutcome> {
    const { stores, log, signal } = ctx;
    const now = stores.clock.now();
    const allow_list = await claudeCodeAllowList(stores.config.otel_allowlist_path);
    const { created, skipped, capped } = await db.withPlatform(stores, async (tx) => {
      await tx
        .insertInto("otel_sources")
        .values({
          service_name: "claude-code",
          status: "onboarded",
          allow_list: JSON.stringify(allow_list),
          person_attribute: "user.email",
          cost_source: "otel",
          first_seen_at: now,
          onboarded_at: now,
        })
        .onConflict((oc) =>
          oc
            .column("service_name")
            .doUpdateSet({ allow_list: JSON.stringify(allow_list) })
            .where(
              sql<boolean>`otel_sources.allow_list is distinct from ${JSON.stringify(allow_list)}::jsonb`,
            ),
        )
        .execute();
      let made = 0;
      let skip = 0;
      let after = "";
      for (;;) {
        const result = await stores.ch.query({
          query: DISCOVERY_SQL,
          query_params: { after, page: PAGE_SIZE },
          format: "JSONEachRow",
          abort_signal: signal,
        });
        const page = await result.json<{ service_name: string; first_seen: number | string }>();
        const names = page.map((s) => s.service_name).filter(isPlausibleServiceName);
        const known = new Set(
          names.length === 0
            ? []
            : (
                await tx
                  .selectFrom("otel_sources")
                  .select("service_name")
                  .where("service_name", "in", names)
                  .execute()
              ).map((r) => r.service_name),
        );
        for (const s of page) {
          if (known.has(s.service_name)) {
            continue;
          }
          if (!isPlausibleServiceName(s.service_name)) {
            skip += 1;
            continue;
          }
          if (made >= MAX_NEW_PER_RUN) {
            return { created: made, skipped: skip, capped: true };
          }
          const r = await tx
            .insertInto("otel_sources")
            .values({
              service_name: s.service_name,
              status: "pending",
              first_seen_at: new Date(Number(s.first_seen) * 1000),
            })
            .onConflict((oc) => oc.column("service_name").doNothing())
            .executeTakeFirst();
          made += Number(r.numInsertedOrUpdatedRows ?? 0n);
        }
        const last = page.at(-1);
        if (last === undefined || page.length < PAGE_SIZE) {
          return { created: made, skipped: skip, capped: false };
        }
        after = last.service_name;
      }
    });
    // counts only: service names are client-chosen and are never logged
    log.info({ created, skipped_implausible: skipped, capped }, "otel source discovery");
    return { kind: "done" };
  },
};
