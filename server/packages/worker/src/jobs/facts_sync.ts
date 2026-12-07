// Job `facts_sync {}` (T30, 09 section 6.2): every 2 minutes copies Postgres GitHub activity and attribution tables into
// ClickHouse (D46). Deployment-level (org NULL): the copy reads every org under `db.withPlatform`; each row keeps its org_id.
import { jobs } from "@gitai/core";
import { syncFacts } from "../facts/index.js";
import type { JobHandler } from "./types.js";

export const handler: JobHandler = {
  kind: "facts_sync",
  // A run copies at most 50,000 rows per source, so it is bounded; far below the runtime's 35 minute stale window.
  timeout_ms: 600_000,
  async run(ctx, payload) {
    try {
      jobs.parsePayload(jobs.emptyPayload, payload);
    } catch {
      return { kind: "fail", reason: "invalid payload" };
    }
    const started = performance.now();
    const result = await syncFacts(ctx);
    ctx.log.info(
      {
        copied: result.copied,
        failed: result.failed,
        aborted: result.aborted,
        lag_ms: result.lag_ms,
        duration_ms: Math.round(performance.now() - started),
      },
      "facts_sync run",
    );
    if (result.aborted) {
      return { kind: "retry", after_ms: 60_000, reason: "aborted" };
    }
    if (result.failed.length > 0) {
      return { kind: "retry", after_ms: 60_000, reason: "source sync failed" };
    }
    return { kind: "done" };
  },
};
