// Owned by T25 (09 section 6.2). `pull_request_review_comment` and `pull_request_review_thread` events (GH-020, GH-021,
// GH-031, 09 section 10 D4 and G15). Comment `created` and `edited` queue `comment_attribution` with the GitHub id.
import { db, jobs } from "@gitai/core";
import { z } from "zod";
import {
  deleteReviewComment,
  ensureRepo,
  field,
  findPr,
  hookShape,
  int4,
  locateRepo,
  parseWith,
  timestamp,
  upsertPullRequest,
  upsertReviewComment,
  upsertReviewThread,
  withDelivery,
} from "../github/normalize.js";
import type { JobHandler } from "./types.js";

const { newJob } = jobs;

const reviewCommentHook = hookShape.extend({
  action: z.string(),
  pull_request: z.looseObject({ number: int4, updated_at: timestamp }),
});

export const handler: JobHandler = {
  kind: "review_comment_upsert",
  run: (ctx, payload) =>
    withDelivery(ctx, payload, ["pull_request_review_comment", "pull_request_review_thread"], async (d) => {
      const h = parseWith(reviewCommentHook, d.payload, `${d.event} event`);
      const org = await locateRepo(ctx.stores, d.org, field(d.payload, "repository"));
      const now = ctx.stores.clock.now();
      await db.withOrg(ctx.stores, org, async (tx) => {
        const repo_id = await ensureRepo(
          tx,
          org,
          h.installation?.id ?? null,
          field(d.payload, "repository"),
          now,
        );
        const pr_id =
          (await findPr(tx, org, repo_id, h.pull_request.number)) ??
          (await upsertPullRequest(tx, org, repo_id, field(d.payload, "pull_request")));
        if (d.event === "pull_request_review_thread") {
          const resolved = h.action === "resolved";
          await upsertReviewThread(tx, org, pr_id, field(d.payload, "thread"), {
            resolved,
            resolved_by_github_user_id: h.sender?.id ?? null,
            resolved_at: resolved ? h.pull_request.updated_at : null,
            event_at: h.pull_request.updated_at,
          });
          return;
        }
        const comment = field(d.payload, "comment");
        if (h.action === "deleted") {
          const { id } = parseWith(z.looseObject({ id: z.number().int() }), comment, "review comment");
          await deleteReviewComment(tx, pr_id, id, now);
          return;
        }
        const comment_id = await upsertReviewComment(tx, org, pr_id, comment);
        if (h.action === "created" || h.action === "edited") {
          await jobs.enqueue(tx, org, newJob.commentAttribution(comment_id), now);
        }
      });
      return { kind: "done" };
    }),
};
