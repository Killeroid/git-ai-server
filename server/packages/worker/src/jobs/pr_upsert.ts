// Owned by T25 (09 section 6.2). `pull_request` events (GH-017, GH-018, FUN-001, REC-001): upsert the PR, append the
// event, refresh the PR's commits, and enqueue the follow-up job of the action.
import { db, jobs, type Tx, type Uuid } from "@gitai/core";
import { z } from "zod";
import {
  ensureRepo,
  field,
  hookShape,
  int4,
  isMerged,
  locateRepo,
  markReadyForReview,
  parseWith,
  recordPrEvent,
  timestamp,
  upsertPrCommits,
  upsertPullRequest,
  withDelivery,
} from "../github/normalize.js";
import type { JobHandler } from "./types.js";

const { newJob } = jobs;

/** The commits endpoint returns at most 250 commits. */
const COMMITS_LIMIT = 250;
/** Actions after which the PR's commit list changes or is worth refreshing. */
const REFRESH_COMMITS = new Set(["opened", "reopened", "synchronize", "closed"]);

const pullRequestHook = hookShape.extend({
  action: z.string(),
  before: z.string().nullish(),
  after: z.string().nullish(),
  pull_request: z.looseObject({
    number: int4,
    updated_at: timestamp,
    draft: z.boolean().nullish(),
    created_at: timestamp,
    merged: z.boolean().nullish(),
    merged_at: timestamp.nullish(),
    head: z.looseObject({ sha: z.string() }),
  }),
});

export const handler: JobHandler = {
  kind: "pr_upsert",
  run: (ctx, payload) =>
    withDelivery(ctx, payload, ["pull_request"], async (d) => {
      const h = parseWith(pullRequestHook, d.payload, "pull_request event");
      const { action } = h;
      const pr = h.pull_request;
      const org = await locateRepo(ctx.stores, d.org, field(d.payload, "repository"));
      const now = ctx.stores.clock.now();
      const merged = isMerged(pr);
      const followUps = async (tx: Tx, pr_id: Uuid): Promise<void> => {
        switch (action) {
          case "opened":
          case "ready_for_review":
            await jobs.enqueue(tx, org, newJob.prSnapshot(pr_id, pr.head.sha), now);
            break;
          case "reopened":
            await jobs.enqueue(tx, org, newJob.prSnapshot(pr_id, pr.head.sha), now);
            await jobs.enqueue(tx, org, newJob.prFinal(pr_id), now);
            break;
          case "synchronize":
            if (typeof h.before === "string" && typeof h.after === "string") {
              await jobs.enqueue(tx, org, newJob.reconcileSync(pr_id, h.before, h.after), now);
            } else {
              ctx.log.warn({ pr_id }, "synchronize event without before and after; no reconcile_sync");
            }
            break;
          case "closed":
            await jobs.enqueue(tx, org, merged ? newJob.reconcileMerge(pr_id) : newJob.prFinal(pr_id), now);
            break;
          default:
            break;
        }
      };

      const { repo_id, pr_id } = await db.withOrg(ctx.stores, org, async (tx) => {
        const repo_id = await ensureRepo(
          tx,
          org,
          h.installation?.id ?? null,
          field(d.payload, "repository"),
          now,
        );
        const pr_id = await upsertPullRequest(tx, org, repo_id, field(d.payload, "pull_request"));
        await recordPrEvent(tx, org, pr_id, action, h.sender?.id ?? null, d.payload, pr.updated_at);
        if (action === "ready_for_review") {
          await markReadyForReview(tx, pr_id, pr.updated_at, "ready");
        } else if (action === "opened" && pr.draft !== true) {
          await markReadyForReview(tx, pr_id, pr.created_at, "opened");
        }
        if (!REFRESH_COMMITS.has(action)) {
          await followUps(tx, pr_id);
        }
        return { repo_id, pr_id };
      });
      if (!REFRESH_COMMITS.has(action)) {
        return { kind: "done" };
      }

      if (h.installation === undefined || h.installation === null) {
        return { kind: "fail", reason: "pull_request event without an installation" };
      }
      // GitHub is called outside any transaction
      const commits = await ctx.github.paginate(
        h.installation.id,
        `/repos/${h.repository.full_name}/pulls/${String(pr.number)}/commits`,
      );
      if (commits.length >= COMMITS_LIMIT) {
        ctx.log.warn({ pr_id, repo_id, commits: commits.length }, "pull request hit the 250 commit limit");
      }
      await db.withOrg(ctx.stores, org, async (tx) => {
        await upsertPrCommits(tx, org, pr_id, commits, now);
        await followUps(tx, pr_id);
      });
      return { kind: "done" };
    }),
};
