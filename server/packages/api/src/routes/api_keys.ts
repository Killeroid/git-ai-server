// Owned by T12 (09 section 4.2): the API key routes. Session only (the `webPrincipal` resolver); org keys are for admins
// of the request org, personal keys for any signed-in person. Keep `routes` and `onStartup` exported.
import { createKey, createKeyBody, ensureBootstrapServiceKey, listKeys, revokeKey } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, webPrincipal } from "../route.js";
import type { AppState } from "../state.js";

const EMPTY = Buffer.alloc(0);

export function routes(app: FastifyInstance): void {
  // IDN-024, IDN-025: own personal keys, or with all=true every key of the request org (admins only)
  defineRoute(app, {
    method: "GET",
    url: "/v1/api-keys",
    errorShape: "api",
    schema: { query: z.object({ all: z.enum(["true", "false"]).optional() }) },
    handler: async (ctx, { query }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      return listKeys(ctx.stores, o.org_id, p, query.all === "true");
    },
  });

  // IDN-023, IDN-024, IDN-025: the full key is in this response and nowhere else
  defineRoute(app, {
    method: "POST",
    url: "/v1/api-keys",
    errorShape: "api",
    schema: { body: createKeyBody },
    handler: async (ctx, { body }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const created = await createKey(ctx.stores, o.org_id, body, p, ctx.stores.clock.now());
      return { status: 201, body: created };
    },
  });

  // IDN-026: idempotent
  defineRoute(app, {
    method: "DELETE",
    url: "/v1/api-keys/:id",
    errorShape: "api",
    schema: { params: z.object({ id: z.uuid() }) },
    handler: async (ctx, { params }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      await revokeKey(ctx.stores, o.org_id, p, params.id, ctx.stores.clock.now());
      return { status: 204, body: EMPTY };
    },
  });
}

/** IDN-030: the worker's bootstrap key, when `GITAI_SERVICE_API_KEY` is set. */
export async function onStartup(state: AppState): Promise<void> {
  const key = state.config.gitai_service_api_key;
  if (key !== null) {
    await ensureBootstrapServiceKey(state.stores, key.reveal());
  }
}
