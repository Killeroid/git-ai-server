// Owned by T25 (09 section 6.2). `pull_request_review` events (GH-019, GH-031): upsert the review and move the PR's
// first review and approval times. The PR is created from the payload when the review arrives before it.
import { db } from "@gitai/core";
import { z } from "zod";
import {
  ensureRepo,
  field,
  findPr,
  hookShape,
  int4,
  locateRepo,
  parseWith,
  timestamp,
  updateReviewTimestamps,
  upsertPullRequest,
  upsertReview,
  withDelivery,
} from "../github/normalize.js";
import type { JobHandler } from "./types.js";

const reviewHook = hookShape.extend({
  action: z.string(),
  pull_request: z.looseObject({ number: int4, updated_at: timestamp }),
});

export const handler: JobHandler = {
  kind: "review_upsert",
  run: (ctx, payload) =>
    withDelivery(ctx, payload, ["pull_request_review"], async (d) => {
      const h = parseWith(reviewHook, d.payload, "pull_request_review event");
      const org = await locateRepo(ctx.stores, d.org, field(d.payload, "repository"));
      const now = ctx.stores.clock.now();
      const review = field(d.payload, "review");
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
        await upsertReview(
          tx,
          org,
          pr_id,
          review,
          h.action === "dismissed" ? h.pull_request.updated_at : null,
        );
        await updateReviewTimestamps(tx, pr_id, review);
      });
      return { kind: "done" };
    }),
};
