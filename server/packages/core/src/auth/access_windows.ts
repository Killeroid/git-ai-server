// The audited reason step for admin access to person-level data (PRV2, setting
// `privacy.admin_access_requires_reason`). A window is a row the actor created for themselves with a stated reason;
// it is active from `starts_at` until `ends_at` unless `ended_at` is set. Time comes from the caller (the injected clock).
import { z } from "zod";
import type { Tx } from "../db/index.js";
import type { Uuid } from "../ids.js";
import * as settings from "../settings.js";
import type { PersonAccess } from "./principal.js";

export const REQUIRES_REASON_KEY = "privacy.admin_access_requires_reason";

export interface AccessWindow {
  id: Uuid;
  reason: string;
  person_ids: Uuid[] | null;
  starts_at: string;
  ends_at: string;
}

/** The windows of `actor` in the tx's org that are active at `now`, newest first. */
export async function activeWindows(tx: Tx, org: Uuid, actor: Uuid, now: Date): Promise<AccessWindow[]> {
  const rows = await tx
    .selectFrom("person_access_windows")
    .select(["id", "reason", "person_ids", "starts_at", "ends_at"])
    .where("org_id", "=", org)
    .where("actor_person_id", "=", actor)
    .where("ended_at", "is", null)
    .where("starts_at", "<=", now)
    .where("ends_at", ">", now)
    .orderBy("starts_at", "desc")
    .orderBy("id", "desc")
    .execute();
  return rows.map((r) => ({
    id: r.id,
    reason: r.reason,
    person_ids: r.person_ids,
    starts_at: new Date(r.starts_at).toISOString(),
    ends_at: new Date(r.ends_at).toISOString(),
  }));
}

/** The org setting plus the union of the actor's active windows, as the resolver puts it on the org context. */
export async function forActor(tx: Tx, org: Uuid, actor: Uuid, now: Date): Promise<PersonAccess> {
  const required = await settings.value(tx, org, REQUIRES_REASON_KEY, z.boolean());
  if (!required) {
    return { required, all: false, person_ids: [] };
  }
  const windows = await activeWindows(tx, org, actor, now);
  return {
    required,
    all: windows.some((w) => w.person_ids === null),
    person_ids: [...new Set(windows.flatMap((w) => w.person_ids ?? []))].sort(),
  };
}
