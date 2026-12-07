// Owned by T25 (09 section 6.2). `push` events (GH-015, GH-016, ATT-024, PRD-006): store the push, then either queue
// the landed scan (default branch), record the commits as not landed (other branches), and always call the production
// hook (09 section 10 D6 and G9) once the push is committed.
import { db, jobs } from "@gitai/core";
import { z } from "zod";
import {
  ensureRepo,
  field,
  hookShape,
  locateRepo,
  parseWith,
  recordBranchCommits,
  recordPush,
  withDelivery,
} from "../github/normalize.js";
import { onPush } from "../production.js";
import type { JobHandler } from "./types.js";

const { newJob } = jobs;

/** Landed data first (T22 step 6; T22 sets the same priority on the `push_record` job). */
const LANDED_SCAN_PRIORITY = 5;

const pushHook = hookShape.extend({
  ref: z.string(),
  before: z.string(),
  after: z.string(),
  deleted: z.boolean().nullish(),
});

export const handler: JobHandler = {
  kind: "push_record",
  run: (ctx, payload) =>
    withDelivery(ctx, payload, ["push"], async (d) => {
      const h = parseWith(pushHook, d.payload, "push event");
      const org = await locateRepo(ctx.stores, d.org, field(d.payload, "repository"));
      const now = ctx.stores.clock.now();
      const deleted = h.deleted === true;
      const { repo_id, push_id } = await db.withOrg(ctx.stores, org, async (tx) => {
        const repo_id = await ensureRepo(
          tx,
          org,
          h.installation?.id ?? null,
          field(d.payload, "repository"),
          now,
        );
        const push_id = await recordPush(tx, org, repo_id, d.delivery_id, d.payload, d.received_at);
        const repo = await tx
          .selectFrom("repos")
          .select("default_branch")
          .where("id", "=", repo_id)
          .executeTakeFirstOrThrow();
        if (deleted) {
          // a deleted branch or tag: recorded, nothing more
        } else if (h.ref === `refs/heads/${h.repository.default_branch ?? repo.default_branch}`) {
          await jobs.enqueue(
            tx,
            org,
            { ...newJob.landedScan(repo_id, h.before, h.after, push_id), priority: LANDED_SCAN_PRIORITY },
            now,
          );
        } else if (h.ref.startsWith("refs/heads/")) {
          await recordBranchCommits(tx, org, repo_id, d.payload, d.received_at, now);
        }
        return { repo_id, push_id };
      });
      try {
        await onPush(ctx.stores, org, repo_id, push_id);
      } catch (e) {
        // the push is stored; the retry repeats only this call
        const reason = e instanceof Error ? e.message : "production hook failed";
        ctx.log.warn({ push_id, repo_id, err: reason }, "production hook failed");
        return {
          kind: "retry",
          after_ms: jobs.defaultBackoffMs(ctx.attempt),
          reason: `production hook: ${reason}`,
        };
      }
      return { kind: "done" };
    }),
};
