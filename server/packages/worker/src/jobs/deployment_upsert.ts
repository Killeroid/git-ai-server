// Owned by T25 (09 section 6.2). `deployment` and `deployment_status` events (GH-023, PRD-003, GH-031). A successful
// status of a production deployment queues `production_mark`; T29 decides whether the repo's provider is
// `github_deployments` (09 section 10 G16), this job never does.
import { db, jobs } from "@gitai/core";
import { z } from "zod";
import {
  ensureRepo,
  field,
  hookShape,
  locateRepo,
  parseWith,
  upsertDeployment,
  upsertDeploymentStatus,
  withDelivery,
} from "../github/normalize.js";
import type { JobHandler } from "./types.js";

const { newJob } = jobs;

const statusHook = hookShape.extend({ deployment_status: z.looseObject({ state: z.string() }) });

export const handler: JobHandler = {
  kind: "deployment_upsert",
  run: (ctx, payload) =>
    withDelivery(ctx, payload, ["deployment", "deployment_status"], async (d) => {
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
        const deployment_id = await upsertDeployment(tx, org, repo_id, field(d.payload, "deployment"));
        if (d.event === "deployment") {
          return;
        }
        await upsertDeploymentStatus(tx, org, deployment_id, field(d.payload, "deployment_status"));
        const { deployment_status } = parseWith(statusHook, d.payload, "deployment_status event");
        if (deployment_status.state === "success") {
          const row = await tx
            .selectFrom("deployments")
            .select("is_production")
            .where("id", "=", deployment_id)
            .executeTakeFirstOrThrow();
          if (row.is_production) {
            await jobs.enqueue(tx, org, newJob.productionMark(repo_id, deployment_id), now);
          }
        }
      });
      return { kind: "done" };
    }),
};
