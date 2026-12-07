// Owned by T08 (09 section 4.2, 10 F1, G2, G36 item 4; PLT-010).
// The shared test clock. Registered only while APP_ENV=test (`stores.test_clock !== null`): in every other
// environment both routes answer 404.
import { AppError, jsonText } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute } from "../route.js";
import type { AppState } from "../state.js";

const CLOCK_KEY = "test.clock_now";

const setClock = z.object({ now: z.iso.datetime({ offset: true }).nullable() });

export function routes(app: FastifyInstance, state: AppState): void {
  if (state.stores.test_clock === null) {
    return;
  }
  defineRoute(app, {
    method: "GET",
    url: "/v1/test/clock",
    errorShape: "api",
    handler: (ctx) => Promise.resolve({ now: ctx.stores.clock.now().toISOString() }),
  });
  defineRoute(app, {
    method: "POST",
    url: "/v1/test/clock",
    errorShape: "api",
    schema: { body: setClock },
    handler: async (ctx, { body }) => {
      const clock = ctx.stores.test_clock;
      if (clock === null) {
        throw AppError.internal("the test clock is not enabled");
      }
      // the worker (a separate process) reads this row before its next claim (T05)
      await ctx.stores.pg
        .insertInto("deployment_settings")
        .values({ key: CLOCK_KEY, value: jsonText(body.now) })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: jsonText(body.now) }))
        .execute();
      clock.set(body.now === null ? null : new Date(body.now));
      return { now: ctx.stores.clock.now().toISOString() };
    },
  });
}

/** An api restart keeps the fake time the worker follows: copy the stored row into the test clock. */
export async function onStartup(state: AppState): Promise<void> {
  const clock = state.stores.test_clock;
  if (clock === null) {
    return;
  }
  const row = await state.stores.pg
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", CLOCK_KEY)
    .executeTakeFirst();
  const stored = z.iso.datetime({ offset: true }).safeParse(row?.value);
  if (stored.success) {
    clock.set(new Date(stored.data));
  }
}
