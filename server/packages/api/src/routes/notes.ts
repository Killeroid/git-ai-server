// Owned by T14 (09 section 4.2): `POST /worker/notes/upload` and `GET /worker/notes/`, exactly as the stock CLI expects
// them (05 section 5.1, notes-backend-spec). Keep `routes` and `onStartup` exported.
import {
  AppError,
  db,
  hasScope,
  notes,
  pending,
  personId,
  principalId,
  requireScope,
  type Principal,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { NotesError, ingestNotesBody, parseEntries, type PrincipalRef } from "../ingest/notes.js";
import { allowPending, cliPrincipal, defineRoute, type RequestCtx } from "../route.js";

/** 64 MiB (NOT-007, 09 section 10 G26 item 2). */
const UPLOAD_LIMIT = 64 * 1024 * 1024;
const MAX_READ_SHAS = 1000;
const SHA = /^[0-9a-fA-F]{4,64}$/;
const GIT_AI_AGENT = /^git-ai\/([0-9][0-9A-Za-z.+_-]{0,63})(?:\s|$)/;
const INSTALL_ID = /^[\x21-\x7e]{1,128}$/;

type Caller = Exclude<Principal, { kind: "pending" }>;

function toAppError(e: NotesError): AppError {
  switch (e.kind) {
    case "bad_request":
      return AppError.invalidRequest(e.message);
    case "too_large":
      return AppError.coded(413, "invalid_request", "request body too large");
    case "internal":
      return AppError.internal(e.cause_error ?? e);
  }
}

/** The uploader's home org, or the key's: where the note is stored (D8, ORG-005); null only for the bootstrap key. */
function uploaderOrg(p: Caller): Uuid | null {
  if (p.kind === "user") {
    if (p.org === null) {
      throw AppError.coded(403, "no_org", "no organisation for this person");
    }
    return p.org.org_id;
  }
  return p.org_id;
}

function principalRef(p: Caller): PrincipalRef {
  const service = p.kind === "service";
  return {
    principal_id: principalId(p),
    principal_type: service ? "service" : "user",
    reconcile: service && hasScope(p, "notes:reconcile"),
    migrate: service && hasScope(p, "notes:migrate"),
  };
}

function header(ctx: RequestCtx, name: string): string | null {
  const v = ctx.req.headers[name];
  return typeof v === "string" ? v : null;
}

/** SPECS ING-015: the install seen on this upload. Errors are logged and never fail the upload. */
async function recordInstall(ctx: RequestCtx, org: Uuid, p: Caller): Promise<void> {
  const raw = header(ctx, "x-distinct-id");
  const install_id = raw !== null && INSTALL_ID.test(raw) ? raw : null;
  if (install_id === null) {
    return;
  }
  const version = GIT_AI_AGENT.exec(header(ctx, "user-agent") ?? "")?.[1] ?? null;
  const now = ctx.stores.clock.now();
  try {
    await db.withOrg(ctx.stores, org, async (tx) => {
      await tx
        .insertInto("client_installs")
        .values({
          org_id: org,
          install_id,
          person_id: personId(p),
          git_ai_version: version,
          last_notes_at: now,
          last_seen_at: now,
        })
        .onConflict((oc) =>
          oc.columns(["org_id", "install_id"]).doUpdateSet((eb) => ({
            person_id: eb.fn.coalesce(eb.ref("excluded.person_id"), eb.ref("client_installs.person_id")),
            git_ai_version: eb.fn.coalesce(
              eb.ref("excluded.git_ai_version"),
              eb.ref("client_installs.git_ai_version"),
            ),
            last_notes_at: now,
            last_seen_at: now,
          })),
        )
        .execute();
    });
  } catch (e) {
    ctx.log.warn(
      { org_id: org, err: e instanceof Error ? e.name : "unknown" },
      "client install not recorded",
    );
  }
}

/** The orgs whose notes this caller may read (ORG-005): every membership of the person, the key's org, or all orgs for the bootstrap key. */
async function callerOrgs(tx: Tx, p: Caller): Promise<Uuid[]> {
  if (p.kind === "service") {
    if (p.org_id !== null) {
      return [p.org_id];
    }
    return (await tx.selectFrom("orgs").select("id").orderBy("id").execute()).map((o) => o.id);
  }
  const home = p.kind === "user" ? (p.org?.org_id ?? null) : p.org_id;
  const members = await tx
    .selectFrom("org_memberships")
    .select(["org_id", "is_home"])
    .where("person_id", "=", p.person_id)
    .orderBy("is_home", "desc")
    .orderBy("org_id")
    .execute();
  return [...new Set([...(home === null ? [] : [home]), ...members.map((m) => m.org_id)])];
}

const readQuery = z.object({ commits: z.union([z.string(), z.array(z.string())]).optional() });

export function routes(app: FastifyInstance): void {
  for (const url of ["/worker/notes/upload", "/worker/notes/upload/"]) {
    defineRoute(app, {
      method: "POST",
      url,
      errorShape: "cli",
      rawBody: true,
      bodyLimit: UPLOAD_LIMIT,
      handler: async (ctx, { body }) => {
        const p = await allowPending(cliPrincipal)(ctx);
        requireScope(p, "notes:write");
        try {
          if (p.kind === "pending") {
            // held, never ingested (09 section 10 G35 item 8, ORG-021): answer as for a normal upload
            const entries = await parseEntries(body);
            const to = p.org_id;
            await db.withOrg(ctx.stores, to, (tx) =>
              pending.hold(tx, p.person_id, to, "notes", body, "application/json", null),
            );
            ctx.log.info({ org_id: to, entries: entries.length, bytes: body.length }, "notes upload held");
            return { success_count: entries.length, failure_count: 0 };
          }
          const org = uploaderOrg(p);
          const outcome = await ingestNotesBody(ctx.stores, org, principalRef(p), body, true, ctx.log);
          ctx.log.info(
            {
              org_id: org ?? "platform",
              bytes: body.length,
              success_count: outcome.success_count,
              failure_count: outcome.failure_count,
              changed: outcome.changed_shas.length,
            },
            "notes upload",
          );
          if (org !== null) {
            await recordInstall(ctx, org, p);
          }
          return { success_count: outcome.success_count, failure_count: outcome.failure_count };
        } catch (e) {
          throw e instanceof NotesError ? toAppError(e) : e;
        }
      },
    });
  }

  for (const url of ["/worker/notes/", "/worker/notes"]) {
    defineRoute(app, {
      method: "GET",
      url,
      errorShape: "cli",
      schema: { query: readQuery },
      handler: async (ctx, { query }) => {
        const p = await allowPending(cliPrincipal)(ctx);
        requireScope(p, "notes:read");
        if (query.commits === undefined) {
          throw AppError.invalidRequest("missing commits parameter");
        }
        const items = (Array.isArray(query.commits) ? query.commits.join(",") : query.commits)
          .split(",")
          .filter((s) => s !== "");
        if (items.length > MAX_READ_SHAS) {
          throw AppError.invalidRequest(`too many commits (at most ${String(MAX_READ_SHAS)})`);
        }
        const bad = items.find((s) => !SHA.test(s));
        if (bad !== undefined) {
          throw AppError.invalidRequest(`invalid sha: ${bad.slice(0, 64)}`);
        }
        if (p.kind === "pending" || items.length === 0) {
          return { notes: {} };
        }
        const shas = [...new Set(items)];
        const found = await db.withPlatform(ctx.stores, async (tx) =>
          notes.readMany(tx, await callerOrgs(tx, p), shas),
        );
        return { notes: found };
      },
    });
  }
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
