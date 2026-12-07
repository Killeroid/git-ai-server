// Owned by T25 (09 section 6.2). `check_run`, `check_suite` and `workflow_run` events (GH-022): check runs are upserted
// by GitHub id, a workflow run sets `workflow_run_id` and `run_attempt` on its suite's check runs, a check suite
// stores no rows.
import { db } from "@gitai/core";
import {
  applyWorkflowRun,
  ensureRepo,
  field,
  hookShape,
  locateRepo,
  parseWith,
  upsertCheckRun,
  withDelivery,
} from "../github/normalize.js";
import type { JobHandler } from "./types.js";

export const handler: JobHandler = {
  kind: "check_upsert",
  run: (ctx, payload) =>
    withDelivery(ctx, payload, ["check_run", "check_suite", "workflow_run"], async (d) => {
      if (d.event === "check_suite") {
        return { kind: "done" };
      }
      const h = parseWith(hookShape, d.payload, `${d.event} event`);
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
        if (d.event === "check_run") {
          await upsertCheckRun(tx, org, repo_id, field(d.payload, "check_run"));
        } else {
          await applyWorkflowRun(tx, org, repo_id, field(d.payload, "workflow_run"));
        }
      });
      return { kind: "done" };
    }),
};
