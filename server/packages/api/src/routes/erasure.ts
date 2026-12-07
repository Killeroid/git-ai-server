// Owned by T41 (09 section 4.2, 10 F1, G31 item 4, G37 item 6, G39 item 9; RET-005, RET-006, RET-012, PRV-018).
//   POST /v1/admin/erasure {person_id, mode, scope}   queue a `person_erasure` (scope org) or store it for platform approval (scope all)
//   GET  /v1/admin/erasure                            the org's requests, newest first
//   GET  /v1/admin/erasure/pending                    deactivated people waiting for automatic leaver processing
//   GET  /v1/admin/erasure/:id                        one request with its report
// Only an admin of the person's home org may ask (the home org of a deactivated person is the org of their home membership,
// else the org of the `person.deactivated` audit row the directory sync wrote: it deletes the Entra memberships). Keep `routes`
// and `onStartup` exported; `createOrgLeaver` is T48's entry for membership removal.
import { audit, AppError, db, email, jobs, newId, settings, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, requireOrgAdmin } from "../route.js";

const body = z.object({
  person_id: z.uuid(),
  mode: z.enum(["leaver", "erasure"]),
  scope: z.enum(["org", "all"]).default("org"),
});
const idParams = z.object({ id: z.string().min(1).max(64) });

interface RequestRow {
  id: string;
  person_id: string;
  mode: string;
  status: string;
  trigger: string;
  created_at: Date;
  completed_at: Date | null;
  report: unknown;
}

function present(r: RequestRow): {
  id: string;
  person_id: string;
  mode: string;
  status: string;
  created_at: string;
  completed_at: string | null;
  report: unknown;
} {
  return {
    id: r.id,
    person_id: r.person_id,
    mode: r.mode,
    status: r.status,
    created_at: r.created_at.toISOString(),
    completed_at: r.completed_at === null ? null : r.completed_at.toISOString(),
    report: r.report,
  };
}

const COLUMNS = [
  "id",
  "person_id",
  "mode",
  "status",
  "trigger",
  "created_at",
  "completed_at",
  "report",
] as const;

/**
 * The org that counts as the person's home org (see the file header); null when none can be told. A home membership wins
 * (so a stale `person.deactivated` row of a re-enabled person is ignored); else the newest audit row that names an org:
 * `person.deactivated` (the sync deleted the memberships) or `erasure.org_done` (the job removed them).
 */
async function homeOrg(tx: Tx, person_id: Uuid): Promise<Uuid | null> {
  const m = await tx
    .selectFrom("org_memberships")
    .select("org_id")
    .where("person_id", "=", person_id)
    .where("is_home", "=", true)
    .executeTakeFirst();
  if (m !== undefined) {
    return m.org_id;
  }
  const a = await tx
    .selectFrom("audit_log")
    .select("org_id")
    .where("action", "in", ["person.deactivated", "erasure.org_done"])
    .where("target", "=", person_id)
    .orderBy("at", "desc")
    .limit(1)
    .executeTakeFirst();
  return a?.org_id ?? null;
}

/**
 * Inserts an org-scoped `leaver` request (trigger `admin`) and queues `person_erasure`; T48's membership removal calls it
 * inside `db.withOrg(org)`. `now` is the caller's clock (09 section 10 A2: `jobs.enqueue` takes the time explicitly).
 */
export async function createOrgLeaver(
  tx: Tx,
  org_id: Uuid,
  person_id: Uuid,
  actor: Uuid | null,
  now: Date,
): Promise<Uuid> {
  const id = newId();
  await tx
    .insertInto("erasure_requests")
    .values({
      id,
      org_id,
      person_id,
      mode: "leaver",
      scope: "org",
      status: "queued",
      trigger: "admin",
      requested_by: actor,
      // the job tells this request from the credentials-only leaver by the marker (no schema change, T41 hand-off)
      report: JSON.stringify({ variant: "membership_removal" }),
    })
    .execute();
  await jobs.enqueue(tx, org_id, jobs.newJob.personErasure(id), now);
  await audit.record(tx, org_id, actor, "erasure.request", id, { person_id, mode: "leaver", scope: "org" });
  return id;
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/erasure",
    errorShape: "api",
    schema: { body },
    handler: async (ctx, { body: b }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const { stores } = ctx;
      const now = stores.clock.now();
      const actor = p.kind === "user" ? p.person_id : null;
      const known = await db.withPlatform(stores, async (tx) => {
        const person = await tx
          .selectFrom("people")
          .select("id")
          .where("id", "=", b.person_id)
          .executeTakeFirst();
        return person === undefined ? null : { home: await homeOrg(tx, b.person_id) };
      });
      if (known === null) {
        throw AppError.notFound("person not found");
      }
      if (known.home !== o.org_id) {
        throw AppError.forbidden("only an admin of the person's home org may ask for this");
      }
      if (actor !== null && actor === b.person_id) {
        // an admin must not lock the org out of its own administration
        const others = await db.withOrg(stores, o.org_id, (tx) =>
          tx
            .selectFrom("org_memberships")
            .select("person_id")
            .where("org_id", "=", o.org_id)
            .where("role", "=", "admin")
            .where("person_id", "<>", actor)
            .limit(1)
            .executeTakeFirst(),
        );
        if (others === undefined) {
          throw AppError.forbidden("you are the last administrator of this org");
        }
      }
      const id = newId();
      const queued = b.scope === "org";
      const superusers = queued
        ? []
        : await db.withPlatform(stores, async (tx) => {
            const r = await tx
              .selectFrom("people as p")
              .innerJoin("platform_role_grants as g", "g.person_id", "p.id")
              .select("p.primary_email")
              .where("g.role", "=", "superuser")
              .where("p.active", "=", true)
              .execute();
            return [...new Set(r.map((x) => x.primary_email))];
          });
      await db.withOrg(stores, o.org_id, async (tx) => {
        await tx
          .insertInto("erasure_requests")
          .values({
            id,
            org_id: o.org_id,
            person_id: b.person_id,
            mode: b.mode,
            scope: b.scope,
            status: queued ? "queued" : "awaiting_platform",
            trigger: "admin",
            requested_by: actor,
          })
          .execute();
        if (queued) {
          await jobs.enqueue(tx, o.org_id, jobs.newJob.personErasure(id), now);
        }
        await audit.record(tx, o.org_id, actor, queued ? "erasure.request" : "erasure.request_all", id, {
          person_id: b.person_id,
          mode: b.mode,
          scope: b.scope,
        });
      });
      for (const to of superusers) {
        try {
          await email.send(
            to,
            "Deployment-wide erasure waiting for approval",
            `An org admin asked for a deployment-wide erasure. Review request ${id} at ${ctx.state.config.public_base_url}/platform/erasure.`,
          );
        } catch {
          ctx.log.warn({ org_id: o.org_id, erasure_request_id: id }, "erasure approval email not sent");
        }
      }
      ctx.log.info(
        { org_id: o.org_id, erasure_request_id: id, mode: b.mode, scope: b.scope },
        "erasure requested",
      );
      return { status: 201, body: { id, status: queued ? "queued" : "awaiting_platform" } };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/erasure",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const rows = await db.withOrg(ctx.stores, o.org_id, (tx) =>
        tx
          .selectFrom("erasure_requests")
          .select(COLUMNS)
          .where("org_id", "=", o.org_id)
          .orderBy("created_at", "desc")
          .orderBy("id", "desc")
          .execute(),
      );
      return { items: rows.map((r) => ({ ...present(r), trigger: r.trigger })) };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/erasure/pending",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const { stores } = ctx;
      const days = await db.withOrg(stores, o.org_id, (tx) =>
        settings.value(tx, o.org_id, "leaver_processing_days", z.number().int().min(1).max(60).nullable()),
      );
      const rows = await db.withPlatform(stores, async (tx) => {
        const candidates = await tx
          .selectFrom("people as p")
          .select(["p.id as person_id", "p.display_name", "p.deactivated_at"])
          .where("p.active", "=", false)
          .where("p.deactivated_at", "is not", null)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb.selectFrom("erasure_requests as e").select("e.id").whereRef("e.person_id", "=", "p.id"),
              ),
            ),
          )
          .orderBy("p.deactivated_at")
          .orderBy("p.id")
          .execute();
        const ids = candidates.map((c) => c.person_id);
        if (ids.length === 0) {
          return [];
        }
        const homes = await tx
          .selectFrom("org_memberships")
          .select(["person_id", "org_id"])
          .where("person_id", "in", ids)
          .where("is_home", "=", true)
          .execute();
        const audits = await tx
          .selectFrom("audit_log")
          .select(["target", "org_id"])
          .where("action", "=", "person.deactivated")
          .where("target", "in", ids)
          .orderBy("at", "desc")
          .execute();
        const home = new Map<string, string | null>();
        for (const a of audits.reverse()) {
          home.set(a.target, a.org_id);
        }
        for (const h of homes) {
          home.set(h.person_id, h.org_id);
        }
        return candidates.flatMap((c) =>
          home.get(c.person_id) === o.org_id && c.deactivated_at !== null
            ? [{ person_id: c.person_id, display_name: c.display_name, deactivated_at: c.deactivated_at }]
            : [],
        );
      });
      return {
        items: rows.map((r) => ({
          person_id: r.person_id,
          display_name: r.display_name,
          deactivated_at: r.deactivated_at.toISOString(),
          due_at:
            days === null ? null : new Date(r.deactivated_at.getTime() + days * 86_400_000).toISOString(),
        })),
      };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/erasure/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      if (!z.uuid().safeParse(params.id).success) {
        throw AppError.notFound("erasure request not found");
      }
      const row = await db.withOrg(ctx.stores, o.org_id, (tx) =>
        tx
          .selectFrom("erasure_requests")
          .select(COLUMNS)
          .where("org_id", "=", o.org_id)
          .where("id", "=", params.id)
          .executeTakeFirst(),
      );
      if (row === undefined) {
        throw AppError.notFound("erasure request not found");
      }
      return present(row);
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
