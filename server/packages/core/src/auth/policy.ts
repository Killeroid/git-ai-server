// Owned by T12. The per-person policy (09 section 5.2; section 10 G34 item 10 replaces G30 item 1; D14, D22, D41, D63):
// one rule for every task. Every function takes the transaction from `withOrg` (G34 item 11). The caller audit-logs
// a read of another person's data (PRV-005): these functions only decide.
//
// The rule: a person always sees their own data. Another person's data is seen by an org admin and by a platform
// superuser or analyst whose platform context covers the org (`resolveWeb` builds that context only while
// `PLATFORM_DATA_ACCESS=full`, ORG-010), in both flag states; by a manager only while `per_person_views` is on and
// only for people in the teams they manage and those teams' sub-teams; by nobody else.
import { sql } from "kysely";
import { z } from "zod";
import type { Tx } from "../db/index.js";
import { AppError } from "../error.js";
import type { Uuid } from "../ids.js";
import * as settings from "../settings.js";
import { isOrgAdmin, personId, type OrgCtx, type Principal } from "./principal.js";

export type Viewable = { kind: "all" } | { kind: "only"; person_ids: Uuid[] };

export function perPersonEnabled(tx: Tx, org: Uuid): Promise<boolean> {
  return settings.value(tx, org, "per_person_views", z.boolean());
}

/** The request org context of `p`, when it is for `org` (a principal never has a context for another org). */
function contextFor(p: Principal, org: Uuid): OrgCtx | null {
  return p.kind === "user" && p.org?.org_id === org ? p.org : null;
}

/** Org admin, or platform superuser or analyst (operators have no org data), in `org`. */
function seesEveryone(p: Principal, org: Uuid): boolean {
  const ctx = contextFor(p, org);
  if (ctx === null) {
    return false;
  }
  return isOrgAdmin(p) || (ctx.via.kind === "platform" && ctx.via.role === "analyst");
}

/**
 * The audited reason step (PRV2, `privacy.admin_access_requires_reason`): true when `p` is an actor who would see
 * `subject` (null = everyone) only through an admin role, the org setting is on, and no active access window covers
 * the subject. A person's own data never needs one. An OrgCtx without `person_access` is not subject to the step.
 */
export function reasonRequired(p: Principal, org: Uuid, subject: Uuid | null): boolean {
  const access = contextFor(p, org)?.person_access;
  if (!seesEveryone(p, org) || access?.required !== true) {
    return false;
  }
  if (subject !== null && subject === personId(p)) {
    return false;
  }
  return !(access.all || (subject !== null && access.person_ids.includes(subject)));
}

/** The 403 for a person-level read by an admin actor without a window; the api renders its code. */
export function reasonRequiredError(): AppError {
  return AppError.coded(
    403,
    "person_access_reason_required",
    "state a reason for reading person-level data (POST /v1/admin/person-access)",
  );
}

/** The error for a person-level read `p` may not do: a missing window when that is the cause, else `fallback`. */
export function denial(p: Principal, org: Uuid, fallback: AppError): AppError {
  return reasonRequired(p, org, null) ? reasonRequiredError() : fallback;
}

/** Everyone in the teams `manager` manages in `org`, and in their sub-teams (one recursive query, cycle safe). */
async function managedPeople(tx: Tx, org: Uuid, manager: Uuid): Promise<Uuid[]> {
  const rows = await sql<{ person_id: Uuid }>`
    WITH RECURSIVE tree(id) AS (
      SELECT team_id FROM team_managers WHERE org_id = ${org} AND person_id = ${manager}
      UNION
      SELECT t.id FROM teams t JOIN tree ON t.parent_team_id = tree.id WHERE t.org_id = ${org}
    )
    SELECT DISTINCT m.person_id FROM team_members m
    WHERE m.org_id = ${org} AND m.team_id IN (SELECT id FROM tree)`.execute(tx);
  return rows.rows.map((r) => r.person_id);
}

/**
 * Everyone `p` may see in `org`. `all` for an org admin or a platform superuser or analyst with data access; own data
 * plus the managed teams' people for a manager with the flag on; `only([self])` for everyone else; a service key and a
 * pending person see nobody.
 */
export async function viewablePeople(tx: Tx, org: Uuid, p: Principal): Promise<Viewable> {
  const self = personId(p);
  if (p.kind === "service" || p.kind === "pending" || self === null) {
    return { kind: "only", person_ids: [] };
  }
  const ctx = contextFor(p, org);
  if (seesEveryone(p, org)) {
    const access = ctx?.person_access;
    if (access === undefined || !access.required || access.all) {
      return { kind: "all" };
    }
    return { kind: "only", person_ids: [...new Set([self, ...access.person_ids])].sort() };
  }
  if (ctx?.via.kind === "membership" && ctx.via.role === "manager" && (await perPersonEnabled(tx, org))) {
    return { kind: "only", person_ids: [...new Set([self, ...(await managedPeople(tx, org, self))])].sort() };
  }
  return { kind: "only", person_ids: [self] };
}

/**
 * May `p` see data for `subject`? `subject` is in `viewablePeople`; `all` covers the members of `org` only, so an
 * admin of org A sees nobody who is only in org B.
 */
export async function canViewPerson(tx: Tx, org: Uuid, p: Principal, subject: Uuid): Promise<boolean> {
  const v = await viewablePeople(tx, org, p);
  if (v.kind === "only") {
    return v.person_ids.includes(subject);
  }
  const row = await tx
    .selectFrom("org_memberships")
    .select("person_id")
    .where("org_id", "=", org)
    .where("person_id", "=", subject)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Transcript access (D41, G34 item 10): the owner, an org admin or a platform superuser (not an analyst, not a manager).
 * Only a signed-in person reads transcripts; a key or a pending person never does. A read by someone other than the
 * owner is audit-logged by the caller.
 */
export function canReadTranscript(p: Principal, owner: Uuid | null): boolean {
  if (p.kind !== "user") {
    return false;
  }
  if (owner !== null && p.person_id === owner) {
    return true;
  }
  // an admin also needs an access window that covers the owner (PRV2); `null` asks about every owner
  return isOrgAdmin(p) && (p.org === null || !reasonRequired(p, p.org.org_id, owner));
}

/**
 * Whether the transcript link is worth offering: the owner and every org admin, with or without an access window (an
 * admin without one gets `person_access_reason_required` from the read and the web asks for the reason, PRV2).
 */
export function canOpenTranscript(p: Principal, owner: Uuid | null): boolean {
  return p.kind === "user" && ((owner !== null && p.person_id === owner) || isOrgAdmin(p));
}

/** Why `p` may not read the transcript of `owner`: a missing access window for an org admin, else plain `forbidden`. */
export function transcriptDenial(p: Principal, org: Uuid, owner: Uuid | null): AppError {
  return isOrgAdmin(p) && reasonRequired(p, org, owner)
    ? reasonRequiredError()
    : AppError.forbidden("not allowed to read this transcript");
}
