// Owned by T12. The principal types and helpers of 09 section 5.2 (as amended by section 10 G36 item 1 and G39
// items 1 and 2): there is no global role, `pending` is a principal of its own, and every function is a plain function
// over the discriminated union (09 section 5.0).
import { AppError } from "../error.js";
import type { Uuid } from "../ids.js";

export type Role = "member" | "manager" | "admin";
export type PlatformRole = "superuser" | "operator" | "analyst";
export type Via = { kind: "membership"; role: Role } | { kind: "platform"; role: PlatformRole };
/**
 * The audited reason step (PRV2, `privacy.admin_access_requires_reason`): set by the resolver for an org admin or a
 * platform superuser or analyst. `required` is the org setting; `all` and `person_ids` are the union of the actor's
 * active access windows. An OrgCtx without it (built outside the resolver) is not subject to the step.
 */
export interface PersonAccess {
  required: boolean;
  all: boolean;
  person_ids: Uuid[];
}
export interface OrgCtx {
  org_id: Uuid;
  via: Via;
  person_access?: PersonAccess;
}
export interface PlatformGrant {
  role: PlatformRole;
  org_ids: Uuid[] | null;
}
export type Principal =
  | { kind: "user"; person_id: Uuid; org: OrgCtx | null; platform: PlatformGrant[] }
  | { kind: "pending"; person_id: Uuid; org_id: Uuid }
  | { kind: "personal"; key_id: Uuid; person_id: Uuid; org_id: Uuid; scopes: string[] }
  | { kind: "service"; key_id: Uuid; org_id: Uuid | null; scopes: string[] };

/** The closed set of API key scopes: thirteen (09 section 10 B2, G26, G37, G39 item 2, G40). */
export const API_KEY_SCOPES = [
  "notes:read",
  "notes:write",
  "notes:reconcile",
  "notes:migrate",
  "metrics:write",
  "logs:write",
  "cas:write",
  "analyze:read",
  "deployments:write",
  "admin:replay",
  "ingest:replay",
  "admin:settings",
  "bi:read",
] as const;

/** The five scopes of a signed-in CLI user and of a pending person (09 section 10 G39 item 1). */
export const CLI_SCOPES: readonly string[] = [
  "notes:read",
  "notes:write",
  "metrics:write",
  "logs:write",
  "cas:write",
];

/** The person behind a principal: `user`, `pending` and `personal` have one, a service key has none. */
export function personId(p: Principal): Uuid | null {
  return p.kind === "service" ? null : p.person_id;
}

/**
 * A user who is an admin of the request org: the membership role is `admin`, or the org context came from a platform
 * superuser grant. `resolveWeb` only builds a `platform` context while `PLATFORM_DATA_ACCESS=full` and the grant covers
 * the org (09 section 10 G34 item 7, ORG-010), so a superuser without data access is not an admin here.
 */
export function isOrgAdmin(p: Principal): boolean {
  if (p.kind !== "user" || p.org === null) {
    return false;
  }
  return p.org.via.kind === "membership" ? p.org.via.role === "admin" : p.org.via.role === "superuser";
}

/** `isOrgAdmin` for a given org: the principal's org context must be that org. */
export function isAdminOf(p: Principal, org: Uuid): boolean {
  return isOrgAdmin(p) && p.kind === "user" && p.org?.org_id === org;
}

/** A person whose only org link is a pending join request (09 section 10 G35 item 7). */
export function isPending(p: Principal): boolean {
  return p.kind === "pending";
}

/** The scopes a principal holds: `user` and `pending` the five CLI scopes, keys their own list (G39 items 1 and 2). */
export function hasScope(p: Principal, scope: string): boolean {
  const held = p.kind === "user" || p.kind === "pending" ? CLI_SCOPES : p.scopes;
  return held.includes(scope);
}

/** The person to record as the actor of an audit row; keys have none. */
export function auditActor(p: Principal): Uuid | null {
  return p.kind === "user" || p.kind === "pending" ? p.person_id : null;
}

/** The person for `user` and `pending`, the key id for `personal` and `service` (`raw_batches.principal_id`). */
export function principalId(p: Principal): Uuid {
  return p.kind === "user" || p.kind === "pending" ? p.person_id : p.key_id;
}

export function principalTypeStr(p: Principal): "user" | "personal" | "service" {
  return p.kind === "personal" || p.kind === "service" ? p.kind : "user";
}

/** Throws 403 `forbidden` when `p` lacks `scope`; the api renders it in the route's error shape. */
export function requireScope(p: Principal, scope: string): void {
  if (!hasScope(p, scope)) {
    throw AppError.forbidden(`missing scope ${scope}`);
  }
}

const HEX = /^[0-9A-Fa-f]{2}$/;

/**
 * Percent-decodes `X-Author-Identity` (05 section 1.2, ING-018): each `%XX` becomes the byte, an invalid sequence is
 * kept as written, and the bytes are read as UTF-8 with replacement characters for invalid sequences. Not
 * `decodeURIComponent`, which throws on invalid input.
 */
export function decodeAuthorIdentity(header: string): string {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  let i = 0;
  while (i < header.length) {
    if (header[i] === "%" && HEX.test(header.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(header.slice(i + 1, i + 3), 16));
      i += 3;
      continue;
    }
    const cp = header.codePointAt(i) ?? 0;
    const unit = String.fromCodePoint(cp);
    bytes.push(...encoder.encode(unit));
    i += unit.length;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
}
