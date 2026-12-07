// The worked route of 09 section 5.9 (a T14-style CLI route) must type-check against `defineRoute` unchanged; the
// type check is `tsc` (task lint). No stores needed: the handler is never called.
import { db, principalId, requireScope } from "@gitai/core";
import Fastify, { type FastifyInstance } from "fastify";
import { expect, it } from "vitest";
import { allowPending, cliPrincipal, defineRoute, org } from "./route.js";

function routes(app: FastifyInstance): void {
  for (const url of ["/worker/notes/upload", "/worker/notes/upload/"]) {
    defineRoute(app, {
      method: "POST",
      url,
      errorShape: "cli",
      rawBody: true,
      handler: async (ctx, { body }) => {
        const p = await allowPending(cliPrincipal)(ctx);
        const o = await org(ctx);
        requireScope(p, "notes:write");
        const now = ctx.stores.clock.now();
        return db.withOrg(ctx.stores, o.org_id, async (tx) => {
          const id = await ctx.stores.raw.put(tx, o.org_id, "notes", principalId(p), body);
          ctx.log.info(
            { org_id: o.org_id, raw_batch: id, bytes: body.length, at: now.toISOString() },
            "notes upload",
          );
          return { success_count: 0, failure_count: 0 };
        });
      },
    });
  }
}

it("09_5_9_example_registers", async () => {
  const app = Fastify();
  routes(app);
  await app.ready();
  expect(app.hasRoute({ method: "POST", url: "/worker/notes/upload/" })).toBe(true);
  await app.close();
});
