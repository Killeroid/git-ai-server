// Owned by PRV2 (owner decision 2026-12-06; setting `privacy.admin_access_requires_reason`, default on).
//   POST   /v1/admin/person-access       open a short-lived access window for the caller (reason 10..500 chars, 5..480 minutes,
//                                        optional person_ids; omitted = everyone in the org); audit `person_access.granted`
//   GET    /v1/admin/person-access       the caller's own active windows and whether the org requires one
//   DELETE /v1/admin/person-access/:id   end the caller's own window early; audit `person_access.ended`
// Callers: an org admin, or a platform superuser or analyst acting inside the org (the people `policy.viewablePeople`
// treats as seeing everyone). Windows are read by the principal resolver (`personAccess.forActor`), so a granted
// window applies from the next request. Time is `stores.clock`. Keep `routes` and `onStartup` exported.
import { AppError, audit, db, newId, personAccess, type Principal, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, webPrincipal } from "../route.js";

const EMPTY = Buffer.alloc(0);
const MS_PER_MINUTE = 60_000;

const grantBody = z.object({
  reason: z.string().trim().min(10).max(500),
  duration_minutes: z.int().min(5).max(480).default(60),
  person_ids: z.array(z.uuid()).min(1).max(1000).optional(),
});
const idParams = z.object({ id: z.uuid() });

interface WindowBody {
  id: Uuid;
  reason: string;
  person_ids: Uuid[] | null;
  starts_at: string;
  ends_at: string;
}

/** The caller as an actor who may open a window: an org admin, or a platform superuser or analyst of this org. */
function actorOf(p: Principal, org_id: Uuid): { actor: Uuid; via: string } {
  if (p.kind === "user" && p.org?.org_id === org_id) {
    if (p.org.via.kind === "platform") {
      return { actor: p.person_id, via: p.org.via.role };
    }
    if (p.org.via.role === "admin") {
      return { actor: p.person_id, via: "admin" };
    }
  }
  throw AppError.forbidden("org admins and platform superusers and analysts only");
}

const sameIds = (a: Uuid[] | null, b: Uuid[] | null): boolean =>
  a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);

async function requireMembers(tx: Tx, org_id: Uuid, ids: Uuid[]): Promise<void> {
  const found = await tx
    .selectFrom("org_memberships")
    .select("person_id")
    .where("org_id", "=", org_id)
    .where("person_id", "in", ids)
    .execute();
  if (found.length !== ids.length) {
    throw AppError.invalidRequest("person_ids must all be members of this organisation");
  }
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/person-access",
    errorShape: "api",
    schema: { body: grantBody },
    handler: async (ctx, { body }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const { actor, via } = actorOf(p, o.org_id);
      const now = ctx.stores.clock.now();
      const ends = new Date(now.getTime() + body.duration_minutes * MS_PER_MINUTE);
      const ids = body.person_ids === undefined ? null : [...new Set(body.person_ids)].sort();
      const granted = await db.withOrg(ctx.stores, o.org_id, async (tx): Promise<WindowBody> => {
        if (ids !== null) {
          await requireMembers(tx, o.org_id, ids);
        }
        // a replay of the same request (same reason and people, not shorter than the open window) returns that window
        const same = (await personAccess.activeWindows(tx, o.org_id, actor, now)).find(
          (w) =>
            w.reason === body.reason &&
            sameIds(w.person_ids, ids) &&
            new Date(w.ends_at).getTime() >= ends.getTime(),
        );
        if (same !== undefined) {
          return same;
        }
        const id = newId();
        await tx
          .insertInto("person_access_windows")
          .values({
            id,
            org_id: o.org_id,
            actor_person_id: actor,
            reason: body.reason,
            person_ids: ids,
            starts_at: now,
            ends_at: ends,
          })
          .execute();
        await audit.record(tx, o.org_id, actor, "person_access.granted", id, {
          reason: body.reason,
          person_ids: ids,
          duration_minutes: body.duration_minutes,
          starts_at: now.toISOString(),
          ends_at: ends.toISOString(),
          via,
        });
        return {
          id,
          reason: body.reason,
          person_ids: ids,
          starts_at: now.toISOString(),
          ends_at: ends.toISOString(),
        };
      });
      ctx.log.info({ org_id: o.org_id, window_id: granted.id }, "person access window granted");
      return { status: 201, body: granted };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/person-access",
    errorShape: "api",
    handler: async (ctx) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const { actor } = actorOf(p, o.org_id);
      const now = ctx.stores.clock.now();
      return db.withOrg(ctx.stores, o.org_id, async (tx) => ({
        required: (await personAccess.forActor(tx, o.org_id, actor, now)).required,
        items: await personAccess.activeWindows(tx, o.org_id, actor, now),
      }));
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/person-access/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const { actor } = actorOf(p, o.org_id);
      const now = ctx.stores.clock.now();
      await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const own = await tx
          .selectFrom("person_access_windows")
          .select(["id", "ended_at", "ends_at"])
          .where("org_id", "=", o.org_id)
          .where("id", "=", params.id)
          .where("actor_person_id", "=", actor)
          .executeTakeFirst();
        if (own === undefined) {
          throw AppError.notFound("access window not found");
        }
        // an ended or expired window is already closed: ending it again changes and audits nothing
        if (own.ended_at !== null || new Date(own.ends_at).getTime() <= now.getTime()) {
          return;
        }
        await tx
          .updateTable("person_access_windows")
          .set({ ended_at: now })
          .where("id", "=", own.id)
          .execute();
        await audit.record(tx, o.org_id, actor, "person_access.ended", own.id, {});
      });
      return { status: 204, body: EMPTY };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
