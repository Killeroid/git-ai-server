// `facts_sync` (T30): copies the Postgres GitHub activity and git attribution tables into ClickHouse, one source after the
// other in a fixed order. A source that fails keeps its watermark and does not stop the others.
import { AppError } from "@gitai/core";
import { DEFAULT_LIMITS, syncSource, type FactsCtx, type Limits, type Source } from "./common.js";
import { checkRuns } from "./fact-check-run.js";
import { deployments } from "./fact-deployment.js";
import { pullRequests } from "./fact-pr.js";
import { prReviewComments } from "./fact-pr-review-comment.js";
import { prReviews } from "./fact-pr-review.js";
import { pushes } from "./fact-push.js";
import { orgMemberships, teamManagers } from "./memberships.js";
import { notes } from "./notes.js";
import { repoCommits } from "./repo-commits.js";

export { DEFAULT_LIMITS, type FactsCtx, type Limits } from "./common.js";

/** The fixed order of a run (T30 step 3). A person link change is seen through `github_accounts.updated_at` in every source's change time. */
export const SOURCES: readonly Source[] = [
  pullRequests,
  prReviews,
  prReviewComments,
  checkRuns,
  pushes,
  deployments,
  repoCommits,
  notes,
  orgMemberships,
  teamManagers,
];

export interface SyncResult {
  /** Rows inserted per ClickHouse table (tombstones included). */
  copied: Record<string, number>;
  /** Source tables whose copy failed; their watermark did not move. */
  failed: string[];
  aborted: boolean;
  lag_ms: number;
}

export async function syncFacts(ctx: FactsCtx, limits: Limits = DEFAULT_LIMITS): Promise<SyncResult> {
  const result: SyncResult = { copied: {}, failed: [], aborted: false, lag_ms: 0 };
  for (const source of SOURCES) {
    if (ctx.signal.aborted) {
      result.aborted = true;
      break;
    }
    try {
      const run = await syncSource(ctx, source, limits);
      for (const [table, n] of Object.entries(run.copied)) {
        result.copied[table] = (result.copied[table] ?? 0) + n;
      }
      result.lag_ms = Math.max(result.lag_ms, run.lag_ms);
      if (run.aborted) {
        result.aborted = true;
        break;
      }
    } catch (e) {
      result.failed.push(source.name);
      // The kind only: a ClickHouse or Postgres message can quote row content.
      ctx.log.error(
        { table: source.name, err_kind: e instanceof AppError ? e.kind : "error" },
        "facts_sync source failed",
      );
    }
  }
  return result;
}
