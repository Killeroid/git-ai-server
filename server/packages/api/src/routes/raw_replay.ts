// Owned by T15 (09 section 4.2): `POST /v1/admin/raw/replay` (an org admin session or a key with `admin:replay`, 09
// section 10 B2) and `POST /internal/held-batches/:batch_id/release` (the worker's key with `ingest:replay`, in-cluster
// only, G36 item 10).
import { AppError, auditActor, db, requireScope, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  auditReplay,
  rawKind,
  REPLAY_KINDS,
  replayBatch,
  run,
  type RawBatch,
  type ReplayRequest,
} from "../replay.js";
import { cliPrincipal, defineRoute, org, requireOrgAdmin, type RequestCtx } from "../route.js";

/** A replay runs inside the request: up to 20 000 batches (09 section 5.9 `timeout_ms`). */
const REPLAY_TIMEOUT_MS = 15 * 60_000;

const replayBody = z.object({
  kind: z.enum(REPLAY_KINDS),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
});

const replayReport = z.object({
  batches: z.number(),
  events: z.number(),
  failed_batches: z.array(z.guid()),
});

/** The replay scope (the request org) and who asked: an `admin:replay` org key, else an org admin's web session. */
async function replayCaller(ctx: RequestCtx): Promise<{ org_id: Uuid; actor: Uuid | null }> {
  if (ctx.req.headers["x-api-key"] !== undefined) {
    const key = await cliPrincipal(ctx);
    requireScope(key, "admin:replay");
    if (key.kind !== "service" || key.org_id === null) {
      throw AppError.forbidden("an org key is required");
    }
    return { org_id: (await org(ctx)).org_id, actor: null };
  }
  const p = await requireOrgAdmin(ctx);
  return { org_id: (await org(ctx)).org_id, actor: auditActor(p) };
}

/** No membership and a pending join request: the person T12 resolves as `pending` (09 section 10 G35 item 7). */
async function isPending(tx: Tx, person: Uuid): Promise<boolean> {
  const member = await tx
    .selectFrom("org_memberships")
    .select("person_id")
    .where("person_id", "=", person)
    .limit(1)
    .executeTakeFirst();
  if (member !== undefined) {
    return false;
  }
  const request = await tx
    .selectFrom("org_join_requests")
    .select("id")
    .where("person_id", "=", person)
    .where("status", "=", "pending")
    .limit(1)
    .executeTakeFirst();
  return request !== undefined;
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/raw/replay",
    errorShape: "api",
    timeout_ms: REPLAY_TIMEOUT_MS,
    schema: { body: replayBody, response: replayReport },
    handler: async (ctx, { body }) => {
      const { org_id, actor } = await replayCaller(ctx);
      const req: ReplayRequest = {
        kind: body.kind,
        from: new Date(body.from),
        to: new Date(body.to),
        org: org_id,
      };
      const report = await run(ctx.stores, req);
      await auditReplay(ctx.stores, actor, req, report);
      ctx.log.info(
        { org_id, kind: req.kind, batches: report.batches, failed: report.failed_batches.length },
        "raw replay",
      );
      return report;
    },
  });

  // The worker's `pending_release` calls this once per held batch (T48). The bootstrap key has no org, so the org is
  // the batch's own. A released batch is gone: a retry of a finished release is 404.
  defineRoute(app, {
    method: "POST",
    url: "/internal/held-batches/:batch_id/release",
    errorShape: "api",
    schema: { params: z.object({ batch_id: z.guid() }) },
    handler: async (ctx, { params }) => {
      const key = await cliPrincipal(ctx);
      requireScope(key, "ingest:replay");
      const { stores } = ctx;
      // One transaction claims the row (a second release skips the locked row and finds nothing: 404), replays it and
      // deletes it. A failure or a crash rolls back, so the retry replays again (idempotent for metrics and notes;
      // an OTLP batch is delivered at least once). The blob goes last.
      const { events, batch } = await db.withPlatform(stores, async (tx) => {
        const found = await tx
          .selectFrom("raw_batches")
          .select(["id", "org_id", "kind", "blob_key", "principal_id", "held_for_person_id"])
          .where("id", "=", params.batch_id)
          .where("held_for_person_id", "is not", null)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (found === undefined) {
          throw AppError.notFound("no held batch with that id");
        }
        const claimed: RawBatch = { ...found, kind: rawKind(found.kind) };
        if (found.held_for_person_id !== null && (await isPending(tx, found.held_for_person_id))) {
          throw AppError.conflict("the person is still waiting for approval");
        }
        const n = await replayBatch(stores, claimed, claimed.org_id);
        await tx.deleteFrom("raw_batches").where("id", "=", claimed.id).execute();
        return { events: n, batch: claimed };
      });
      await stores.blobContainer("raw").delete(batch.blob_key);
      ctx.log.info(
        { org_id: batch.org_id, batch_id: batch.id, kind: batch.kind, events },
        "held batch released",
      );
      return { events };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
