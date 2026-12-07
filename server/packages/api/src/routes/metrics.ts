// Owned by T16 (09 section 4.2). `POST /worker/metrics/upload` and `POST /worker/logs/upload` (05 sections 3 and 4).
// Keep `routes` and `onStartup` exported.
import {
  AppError,
  db,
  pending,
  personId,
  principalId,
  requireScope,
  type Principal,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { ingestLogsBody, parseLogsBody } from "../ingest/logs.js";
import {
  asIngestError,
  ingestMetricsBody,
  prepareMetricsBody,
  recordClientInstall,
  type IngestPrincipal,
} from "../ingest/metrics.js";
import { allowPending, cliPrincipal, defineRoute, org, type RequestCtx } from "../route.js";

/** 64 MB (ING-019, 09 section 10 G26 item 2); a request above it is 413 in the CLI error shape. */
const BODY_LIMIT = 64 * 1024 * 1024;

type Uploader = Exclude<Principal, { kind: "pending" }>;

/** Client-supplied header strings reach storage, so one longer than 128 characters is dropped (review note R6). */
const MAX_HEADER = 128;

function headerOf(ctx: RequestCtx, name: string): string | null {
  const v = ctx.req.headers[name];
  return typeof v === "string" && v !== "" && v.length <= MAX_HEADER ? v : null;
}

/** `User-Agent: git-ai/<version>` (05 section 1.2); anything else is no version. */
function versionOf(ctx: RequestCtx): string | null {
  return /^git-ai\/(\S+)/.exec(headerOf(ctx, "user-agent") ?? "")?.[1] ?? null;
}

function ingestPrincipal(p: Uploader, org_id: Uuid): IngestPrincipal {
  return { principal_id: principalId(p), person_id: personId(p), is_service: p.kind !== "user", org_id };
}

/** A bad body is a 400 with its message; anything else is a 500 with no detail (the cause goes to the log). */
function toAppError(e: unknown): AppError {
  if (e instanceof AppError) {
    return e; // for example the 403 of a held upload
  }
  const ingest = asIngestError(e);
  return ingest.kind === "bad_request"
    ? AppError.invalidRequest(ingest.message)
    : AppError.internal(ingest.cause ?? ingest);
}

/** ING-015: an install record that cannot be written is logged and never fails the upload. */
async function touchInstall(
  ctx: RequestCtx,
  p: Uploader,
  org_id: Uuid,
  version: string | null,
  metrics: boolean,
): Promise<void> {
  const install_id = headerOf(ctx, "x-distinct-id");
  if (install_id === null) {
    return;
  }
  try {
    await recordClientInstall(ctx.stores, org_id, {
      install_id,
      person_id: personId(p),
      git_ai_version: version,
      metrics,
    });
  } catch (e) {
    ctx.log.warn({ org_id, err: e }, "client install update failed");
  }
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/worker/metrics/upload",
    errorShape: "cli",
    rawBody: true,
    bodyLimit: BODY_LIMIT,
    handler: async (ctx, { body }) => {
      const p = await allowPending(cliPrincipal)(ctx);
      requireScope(p, "metrics:write");
      const o = await org(ctx);
      try {
        if (p.kind === "pending") {
          // held after prompt exclusion, never ingested (ORG-021, 09 section 10 G35 item 8)
          const held = await prepareMetricsBody(ctx.stores, o.org_id, p.person_id, body, true);
          await db.withOrg(ctx.stores, o.org_id, (tx) =>
            pending.hold(tx, p.person_id, p.org_id, "metrics", held.body, "application/json", null),
          );
          return { errors: held.errors };
        }
        const outcome = await ingestMetricsBody(
          ctx.stores,
          ingestPrincipal(p, o.org_id),
          headerOf(ctx, "x-distinct-id"),
          body,
          true,
          null,
        );
        await touchInstall(ctx, p, o.org_id, versionOf(ctx) ?? outcome.git_ai_version, true);
        return { errors: outcome.errors };
      } catch (e) {
        throw toAppError(e);
      }
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/worker/logs/upload",
    errorShape: "cli",
    rawBody: true,
    bodyLimit: BODY_LIMIT,
    handler: async (ctx, { body }) => {
      const p = await allowPending(cliPrincipal)(ctx);
      requireScope(p, "logs:write");
      const o = await org(ctx);
      try {
        if (p.kind === "pending") {
          const parsed = parseLogsBody(body);
          await db.withOrg(ctx.stores, o.org_id, (tx) =>
            pending.hold(tx, p.person_id, p.org_id, "logs", body, "application/json", null),
          );
          return { accepted: parsed.events.length, dropped: parsed.dropped, enqueued: true };
        }
        const outcome = await ingestLogsBody(
          ctx.stores,
          ingestPrincipal(p, o.org_id),
          headerOf(ctx, "x-distinct-id"),
          body,
          true,
          null,
        );
        await touchInstall(ctx, p, o.org_id, versionOf(ctx), false);
        return { accepted: outcome.accepted, dropped: outcome.dropped, enqueued: true };
      } catch (e) {
        throw toAppError(e);
      }
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
