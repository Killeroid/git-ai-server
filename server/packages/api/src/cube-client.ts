// Owned by T35. The api's side of Cube (09 section 10 G30, G34 item 10, G40): the security context the api signs into a
// JWT for every Cube request, the blocking `load` that waits out Cube's "Continue wait" answers, and the metadata call.
// Cube enforces the per-person policy, the org filter and the minimum team size itself (deploy/cube/cube.js); this file
// only tells it who is asking. T36 calls `load` for /v1/me.
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AppError,
  db,
  personId,
  policy,
  principalTypeStr,
  settings,
  type Clock,
  type Config,
  type JsonValue,
  type Principal,
  type Stores,
  type Uuid,
} from "@gitai/core";
import { SignJWT } from "jose";
import { z } from "zod";

/** The timeout both load handlers pass (NFR-006): the CLI never polls, so the api blocks until Cube answers. */
export const CUBE_LOAD_TIMEOUT_MS = 120_000;
/** Cube answers `Continue wait` while a query runs; the same request is repeated after this pause. */
const CONTINUE_WAIT_PAUSE_MS = 500;
const JWT_TTL_SECONDS = 300;
/** `per_person_views`, `min_team_size` and `unlanded_settle_days` are cached this long per org (the clock is the injected one). */
const SETTINGS_TTL_MS = 30_000;

export interface CubeCaller {
  principal: Principal;
  org: Uuid;
}

export type CubeErrorKind = "per_person_disabled" | "timeout" | "cube" | "http";

/** This package's own error class for a failed Cube call; the route handlers turn it into an `AppError`. */
export class CubeError extends Error {
  readonly kind: CubeErrorKind;

  constructor(kind: CubeErrorKind, message: string) {
    super(message);
    this.name = "CubeError";
    this.kind = kind;
  }
}

/** The JWT payload Cube's `queryRewrite` reads (task T35 step 2). */
export interface CubeSecurityContext {
  org_ids: Uuid[];
  principal: "user" | "personal" | "service";
  person_id: Uuid | null;
  role: "member" | "manager" | "admin" | null;
  platform_role: "superuser" | "analyst" | "operator" | null;
  viewable_person_ids: Uuid[] | null;
  can_read_transcripts: boolean;
  per_person_views: boolean;
  min_team_size: number;
  /** The org's `unlanded_settle_days` (09 section 10 G40): the age after which a session counts in M38 (SessionCost cube). */
  unlanded_settle_days: number;
  /** The smallest team a team filter may name: 1 for a caller who sees everyone, else `min_team_size`. */
  scope_min_team_size: number;
  scopes: string[];
  [key: string]: JsonValue;
}

type CubeConfig = Pick<Config, "cube_url" | "cube_api_secret">;

/** What signing and posting need: `Stores` has it, a unit test supplies it without any store. */
export interface CubeStores {
  config: CubeConfig;
  clock: Clock;
}

interface CachedSettings {
  per_person_views: boolean;
  min_team_size: number;
  unlanded_settle_days: number;
}

const settingsCache = new Map<Uuid, CachedSettings & { at: number }>();

async function orgSettings(stores: Stores, org: Uuid): Promise<CachedSettings> {
  const now = stores.clock.now().getTime();
  const hit = settingsCache.get(org);
  if (hit !== undefined && now - hit.at < SETTINGS_TTL_MS && now >= hit.at) {
    return hit;
  }
  const fresh = await db.withOrg(stores, org, async (tx) => ({
    per_person_views: await settings.value(tx, org, "per_person_views", z.boolean()),
    min_team_size: await settings.value(tx, org, "min_team_size", z.number().int().min(1)),
    unlanded_settle_days: await settings.value(
      tx,
      org,
      "unlanded_settle_days",
      z.number().int().min(1).max(90),
    ),
  }));
  settingsCache.set(org, { at: now, ...fresh });
  return fresh;
}

/** Forget the cached settings (a test that changes a setting; the 30 s expiry covers production). */
export function clearCubeSettingsCache(): void {
  settingsCache.clear();
}

const roleSchema = z.enum(["member", "manager", "admin"]);

const PLATFORM_PRIORITY = ["superuser", "analyst", "operator"] as const;

function platformRole(p: Principal, org: Uuid): CubeSecurityContext["platform_role"] {
  if (p.kind !== "user") {
    return null;
  }
  const covering = p.platform.filter((g) => g.org_ids === null || g.org_ids.includes(org)).map((g) => g.role);
  return PLATFORM_PRIORITY.find((r) => covering.includes(r)) ?? null;
}

/** The membership role in `org`: from the request context for a session, from `org_memberships` for a personal key. */
async function membershipRole(stores: Stores, p: Principal, org: Uuid): Promise<CubeSecurityContext["role"]> {
  if (p.kind === "user") {
    return p.org?.org_id === org && p.org.via.kind === "membership" ? p.org.via.role : null;
  }
  if (p.kind === "personal") {
    return db.withOrg(stores, org, async (tx) => {
      const row = await tx
        .selectFrom("org_memberships")
        .select("role")
        .where("org_id", "=", org)
        .where("person_id", "=", p.person_id)
        .executeTakeFirst();
      const parsed = roleSchema.safeParse(row?.role);
      return parsed.success ? parsed.data : null;
    });
  }
  return null;
}

/** Who is asking, in the shape Cube's `queryRewrite` expects. A pending person never gets here (the resolvers refuse). */
export async function securityContext(stores: Stores, caller: CubeCaller): Promise<CubeSecurityContext> {
  const { principal: p, org } = caller;
  if (p.kind === "pending") {
    throw AppError.coded(403, "pending_approval", "your access is waiting for approval");
  }
  const s = await orgSettings(stores, org);
  const viewable = await db.withOrg(stores, org, (tx) => policy.viewablePeople(tx, org, p));
  return {
    org_ids: [org],
    principal: principalTypeStr(p),
    person_id: personId(p),
    role: await membershipRole(stores, p, org),
    platform_role: platformRole(p, org),
    viewable_person_ids: viewable.kind === "all" ? null : viewable.person_ids,
    can_read_transcripts: policy.canReadTranscript(p, null),
    per_person_views: s.per_person_views,
    min_team_size: s.min_team_size,
    unlanded_settle_days: s.unlanded_settle_days,
    scope_min_team_size: viewable.kind === "all" ? 1 : s.min_team_size,
    scopes: p.kind === "user" ? ["analyze:read"] : p.scopes,
  };
}

function cubeUrl(config: CubeConfig, path: string): string {
  if (config.cube_url === null || config.cube_api_secret === null) {
    throw AppError.coded(503, "internal", "analytics service not configured");
  }
  return `${config.cube_url.replace(/\/+$/, "")}/cubejs-api/v1/${path}`;
}

/** HS256, five minutes from the injected clock (Cube checks `exp` against its own clock). */
export async function signCubeToken(stores: CubeStores, ctx: CubeSecurityContext): Promise<string> {
  const secret = stores.config.cube_api_secret;
  if (secret === null) {
    throw AppError.coded(503, "internal", "analytics service not configured");
  }
  const nowSeconds = Math.floor(stores.clock.now().getTime() / 1000);
  return new SignJWT({ ...ctx })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + JWT_TTL_SECONDS)
    .sign(new TextEncoder().encode(secret.reveal()));
}

const cubeBody = z.json();

async function readJson(res: Response): Promise<JsonValue> {
  try {
    return cubeBody.parse(await res.json());
  } catch {
    throw new CubeError("http", `Cube answered ${String(res.status)} with a body that is not JSON`);
  }
}

function errorOf(body: JsonValue): string | null {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const e = body.error;
    return typeof e === "string" ? e : null;
  }
  return null;
}

function failure(message: string): CubeError {
  return new CubeError(message.includes("per_person_disabled") ? "per_person_disabled" : "cube", message);
}

/**
 * Posts `query` with an already signed context and repeats the same request while Cube answers `Continue wait`,
 * for at most `timeout_ms` (measured with `performance.now()`: this waits on an external service, not on the clock).
 */
export async function loadWithContext(
  stores: CubeStores,
  ctx: CubeSecurityContext,
  query: JsonValue,
  timeout_ms: number,
): Promise<JsonValue> {
  const url = cubeUrl(stores.config, "load");
  const token = await signCubeToken(stores, ctx);
  const started = performance.now();
  const timedOut = (): CubeError =>
    new CubeError("timeout", `Query timed out after ${String(Math.round(timeout_ms / 1000))} s`);
  for (;;) {
    const remaining = timeout_ms - (performance.now() - started);
    if (remaining <= 0) {
      throw timedOut();
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { authorization: token, "content-type": "application/json" },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(Math.ceil(remaining)),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
        throw timedOut();
      }
      throw new CubeError("http", "Cube is not reachable");
    }
    const body = await readJson(res);
    const error = errorOf(body);
    if (error === "Continue wait") {
      await sleep(Math.min(CONTINUE_WAIT_PAUSE_MS, Math.max(0, timeout_ms - (performance.now() - started))));
      continue;
    }
    if (error !== null) {
      throw failure(error);
    }
    if (!res.ok) {
      throw new CubeError("http", `Cube answered ${String(res.status)}`);
    }
    return body;
  }
}

/** Signs the JWT, posts the query, loops on "Continue wait" up to `timeout_ms`, returns Cube's JSON body. */
export async function load(
  stores: Stores,
  caller: CubeCaller,
  query: JsonValue,
  timeout_ms: number,
): Promise<JsonValue> {
  return loadWithContext(stores, await securityContext(stores, caller), query, timeout_ms);
}

/** Cube's metadata for the caller (`GET /cubejs-api/v1/meta`). */
export async function meta(stores: Stores, caller: CubeCaller): Promise<JsonValue> {
  const url = cubeUrl(stores.config, "meta");
  const token = await signCubeToken(stores, await securityContext(stores, caller));
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: token }, signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new CubeError("http", "Cube is not reachable");
  }
  const body = await readJson(res);
  const error = errorOf(body);
  if (error !== null) {
    throw failure(error);
  }
  if (!res.ok) {
    throw new CubeError("http", `Cube answered ${String(res.status)}`);
  }
  return body;
}

/** The `AppError` a handler throws for a failed Cube call; both error shapes render it (09 section 4.1, 05). */
export function cubeAppError(e: CubeError): AppError {
  switch (e.kind) {
    case "per_person_disabled":
      return AppError.coded(403, "per_person_disabled", "Per-person data is disabled for this organisation");
    case "timeout":
      return AppError.coded(504, "internal", e.message);
    case "cube":
      // Cube's own text can name tables and members: the log has it (runLoad), the client gets a fixed message
      return AppError.invalidRequest("the analytics query was rejected");
    case "http":
      return AppError.coded(503, "internal", "analytics service unavailable");
  }
}

// ---- who read whose data (PRV-005: the caller audit-logs it) --------------------------------------------------

const TRANSCRIPT_CUBE = "public_v1_normalized_events";

// Equal to PERSON_LEVEL_NAMES of deploy/cube/cube.js (deploy/cube/test/check_metric_ids.py fails when they differ).
const PERSON_LEVEL_NAMES = new Set([
  "user_id",
  "author_email",
  "person_id",
  "author_person_id",
  "owner_person_id",
  "reviewer_person_id",
  "pusher_person_id",
]);

interface QueryFilter {
  member?: unknown;
  operator?: unknown;
  values?: unknown;
  and?: unknown;
  or?: unknown;
  dimension?: unknown;
}

const objectSchema = z.record(z.string(), z.unknown());

function asObject(v: unknown): Record<string, unknown> | null {
  const r = objectSchema.safeParse(v);
  return r.success ? r.data : null;
}

function filterMembers(filters: unknown, out: Set<string>): void {
  for (const f of Array.isArray(filters) ? filters : []) {
    const item: QueryFilter = asObject(f) ?? {};
    for (const key of [item.member, item.dimension]) {
      if (typeof key === "string") {
        out.add(key);
      }
    }
    filterMembers(item.and, out);
    filterMembers(item.or, out);
  }
}

const pairSchema = z.array(z.unknown());

function orderKey(o: unknown): unknown {
  const pair = pairSchema.safeParse(o);
  return pair.success ? pair.data[0] : asObject(o)?.id;
}

/** Every member the query names (dimensions, measures, filters, time dimensions, order keys, segments). */
export function queryMembers(query: JsonValue): string[] {
  const q = asObject(query) ?? {};
  const out = new Set<string>();
  for (const key of ["dimensions", "measures", "segments"]) {
    for (const m of Array.isArray(q[key]) ? q[key] : []) {
      if (typeof m === "string") {
        out.add(m);
      }
    }
  }
  for (const t of Array.isArray(q.timeDimensions) ? q.timeDimensions : []) {
    const d = asObject(t)?.dimension;
    if (typeof d === "string") {
      out.add(d);
    }
  }
  filterMembers(q.filters, out);
  const order = q.order;
  if (Array.isArray(order)) {
    for (const o of order) {
      const key = orderKey(o);
      if (typeof key === "string") {
        out.add(key);
      }
    }
  } else if (asObject(order) !== null) {
    for (const k of Object.keys(asObject(order) ?? {})) {
      out.add(k);
    }
  }
  return [...out].filter((m) => m.includes("."));
}

function conjunctiveFilters(filters: unknown, out: QueryFilter[]): QueryFilter[] {
  for (const f of Array.isArray(filters) ? filters : []) {
    const item: QueryFilter = asObject(f) ?? {};
    if (item.and !== undefined) {
      conjunctiveFilters(item.and, out);
    } else if (typeof item.member === "string" && item.or === undefined) {
      out.push(item);
    }
  }
  return out;
}

/**
 * True when `p` is reading person-level members of people other than itself: a manager, org admin or platform
 * superuser or analyst whose query is not own-scoped (`equals [<own person id>]` on every person-level member).
 * That is what `cube.person_query` audits (PRV-005, D63).
 */
export function readsOthers(query: JsonValue, p: Principal): boolean {
  if (p.kind !== "user") {
    return false;
  }
  const members = queryMembers(query).filter((m) => PERSON_LEVEL_NAMES.has(m.slice(m.indexOf(".") + 1)));
  if (members.length === 0) {
    return false;
  }
  const filters = conjunctiveFilters(asObject(query)?.filters, []);
  return !members.every((m) =>
    filters.some(
      (f) =>
        f.member === m &&
        f.operator === "equals" &&
        Array.isArray(f.values) &&
        f.values.length === 1 &&
        f.values[0] === p.person_id,
    ),
  );
}

/** The distinct cube names a query touches, in order, for the audit target and the request log. */
export function queryCubes(query: JsonValue): string[] {
  return [...new Set(queryMembers(query).map((m) => m.slice(0, m.indexOf("."))))];
}

/** Number of rows in a Cube `load` body (never the rows themselves, which may hold person data). */
export function rowCount(body: JsonValue): number {
  const data = asObject(body)?.data;
  return Array.isArray(data) ? data.length : 0;
}

/**
 * True when `p` may read transcripts of other people (org admin or platform superuser) and the query names the
 * transcript cube without being scoped to its own sessions: that read is audited as `transcript.read` (D41, TRN-013).
 */
export function readsTranscripts(query: JsonValue, p: Principal): boolean {
  if (p.kind !== "user" || !policy.canReadTranscript(p, null)) {
    return false;
  }
  const members = queryMembers(query);
  if (!members.some((m) => m.startsWith(`${TRANSCRIPT_CUBE}.`))) {
    return false;
  }
  const own = conjunctiveFilters(asObject(query)?.filters, []).some(
    (f) =>
      f.member === `${TRANSCRIPT_CUBE}.owner_person_id` &&
      f.operator === "equals" &&
      Array.isArray(f.values) &&
      f.values.length === 1 &&
      f.values[0] === p.person_id,
  );
  return !own;
}

/**
 * The session ids a query filters the transcript cube on (ids only, never any text), from and and or branches and any
 * operator. `complete` is false when the filters do not name the sessions read as a plain list (no filter, a
 * non-equals operator, or an or branch that also holds another member): the caller then records the whole query.
 */
export function transcriptSessionIds(query: JsonValue): { session_ids: string[]; complete: boolean } {
  const ids: string[] = [];
  const state = { complete: true, found: false };
  const walk = (filters: unknown, inOr: boolean): void => {
    for (const f of Array.isArray(filters) ? filters : []) {
      const item: QueryFilter = asObject(f) ?? {};
      if (item.and !== undefined) {
        walk(item.and, inOr);
      } else if (item.or !== undefined) {
        walk(item.or, true);
      } else if (item.member === `${TRANSCRIPT_CUBE}.session_id`) {
        state.found = true;
        if (item.operator !== "equals") {
          state.complete = false;
        }
        for (const v of Array.isArray(item.values) ? item.values : []) {
          if (typeof v === "string") {
            ids.push(v);
          }
        }
      } else if (inOr) {
        state.complete = false;
      }
    }
  };
  walk(asObject(query)?.filters, false);
  return { session_ids: ids, complete: state.complete && state.found };
}
