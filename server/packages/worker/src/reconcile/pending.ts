// Owned by T33. The gate on source notes before the CLI runs (03 section 3.4, REC-003 to REC-006).
import { AppError, db, notes, type Uuid } from "@gitai/core";
import type { JobCtx } from "../jobs/types.js";

export type SourceStatus =
  { kind: "all_untracked" } | { kind: "any_pending"; first_pending_sha: string } | { kind: "ready" };

export interface SourceRow {
  commit_sha: string;
  has_note: boolean;
  /** `repo_commits.tracking` of the commit, or null when there is no row. */
  tracking: string | null;
}

/**
 * A commit with a note is tracked; without one, `bot` counts as tracked and `untracked` as untracked; anything else
 * (or no row) is pending, and untracked once the park deadline passed (REC-005). Any pending commit wins; then all
 * untracked; otherwise (tracked, bot and untracked mixed, or no commits at all, where the CLI decides) it is ready.
 */
export function classifySources(rows: SourceRow[], deadline_passed: boolean): SourceStatus {
  const untracked = (r: SourceRow): boolean => !r.has_note && r.tracking !== "bot";
  const pending = rows.find((r) => untracked(r) && r.tracking !== "untracked");
  if (pending !== undefined && !deadline_passed) {
    return { kind: "any_pending", first_pending_sha: pending.commit_sha };
  }
  if (rows.length > 0 && rows.every(untracked)) {
    return { kind: "all_untracked" };
  }
  return { kind: "ready" };
}

/** The note and tracking state of `shas` (oldest first) of `repo_id`, read in the job's org (09 section 10 G36 item 9). */
export async function sourceRows(
  ctx: JobCtx,
  org: Uuid,
  repo_id: Uuid,
  shas: string[],
): Promise<SourceRow[]> {
  return db.withOrg(ctx.stores, org, async (tx) => {
    const tracking = new Map(
      (
        await tx
          .selectFrom("repo_commits")
          .select(["commit_sha", "tracking"])
          .where("org_id", "=", org)
          .where("repo_id", "=", repo_id)
          .where("commit_sha", "in", shas.length > 0 ? shas : [""])
          .execute()
      ).map((r) => [r.commit_sha, r.tracking]),
    );
    const out: SourceRow[] = [];
    for (const sha of shas) {
      out.push({
        commit_sha: sha,
        has_note: await notes.hasNote(tx, org, sha),
        tracking: tracking.get(sha) ?? null,
      });
    }
    return out;
  });
}

/** The rows of the PR's own commits (`pr_commits`, in PR order). */
export async function prSourceRows(ctx: JobCtx, pr_id: Uuid): Promise<SourceRow[]> {
  const org = ctx.job.org_id;
  if (org === null) {
    throw AppError.internal("prSourceRows needs an org job");
  }
  const pr = await db.withOrg(ctx.stores, org, async (tx) => ({
    repo_id: (
      await tx.selectFrom("pull_requests").select("repo_id").where("id", "=", pr_id).executeTakeFirstOrThrow()
    ).repo_id,
    shas: (
      await tx
        .selectFrom("pr_commits")
        .select("commit_sha")
        .where("org_id", "=", org)
        .where("pr_id", "=", pr_id)
        .orderBy("position")
        .execute()
    ).map((r) => r.commit_sha),
  }));
  return sourceRows(ctx, org, pr.repo_id, pr.shas);
}

/** The gate for the PR's own commits. */
export async function sourceStatus(ctx: JobCtx, pr_id: Uuid): Promise<SourceStatus> {
  return classifySources(await prSourceRows(ctx, pr_id), ctx.deadline_passed);
}
