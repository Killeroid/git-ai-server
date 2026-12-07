import { sql } from "kysely";
import { z, type ZodType } from "zod";
import * as audit from "./audit.js";
import type { Tx } from "./db/index.js";
import { AppError } from "./error.js";
import type { Uuid } from "./ids.js";
import { jsonText, toJsonValue, type JsonValue } from "./json.js";
import { getLogger } from "./telemetry.js";

export type Source = "org" | "deployment" | "builtin";
export interface Resolved {
  value: JsonValue;
  source: Source;
  locked: boolean;
}

/** The built-in defaults (09 section 5.1, SPECS 24.3). `test.clock_now` is deliberately not here (G36 item 4). */
const DEFAULTS: Record<string, JsonValue> = {
  per_person_views: false,
  "privacy.admin_access_requires_reason": true,
  "privacy.per_line_agent_visible": false,
  min_team_size: 5,
  production_environments: ["production", "prod"],
  github_backfill_days: 540,
  prompt_exclusion_patterns: [],
  untracked_grace_hours: 24,
  late_note_reconcile_days: 30,
  seat_costs: [],
  low_coverage_threshold: 0.8,
  "retention_days.transcripts": null,
  "retention_days.review_bodies": null,
  "retention_days.raw_uploads": 35,
  "retention_days.quarantine": 90,
  personal_key_days: 90,
  leaver_processing_days: 30,
  pending_upload_hold_days: 7,
  pending_upload_quota_mb: 500,
  join_request_retry_days: 30,
  cost_allocation_days: 35,
  unlanded_settle_days: 14,
  // ADM1: an org admin may turn email-code sign-in off for the org (default on)
  "auth.email_code_enabled": true,
  // ADM1: an org may stop the deployment's machine GitHub token (GITHUB_SAML_TOKEN) from being used for its SAML lookups
  "github.identity_pat_enabled": true,
};

export const KNOWN_KEYS: readonly string[] = Object.keys(DEFAULTS);

/** List settings resolve as deployment list + org `add` - org `remove` (09 section 10 G34 item 9, G36 item 14). */
const LIST_KEYS: readonly string[] = ["prompt_exclusion_patterns"];

const listOverride = z.object({
  add: z.array(z.string()).default([]),
  remove: z.array(z.string()).default([]),
});

export function defaultFor(key: string): JsonValue | undefined {
  return Object.hasOwn(DEFAULTS, key) ? DEFAULTS[key] : undefined;
}

function mergeList(base: JsonValue | undefined, override: JsonValue): JsonValue {
  const parsed = listOverride.safeParse(override);
  if (!parsed.success || !Array.isArray(base)) {
    throw AppError.internal("list setting is malformed");
  }
  const { add, remove } = parsed.data;
  const merged = [...base, ...add].filter((v) => typeof v !== "string" || !remove.includes(v));
  return [...new Set(merged)];
}

/**
 * The org row unless the key is locked in `deployment_settings`, then the deployment row, then the built-in
 * default (09 section 10 G34 item 9). `tx` comes from `withOrg`.
 */
export async function get(tx: Tx, org: Uuid, key: string): Promise<Resolved> {
  if (!KNOWN_KEYS.includes(key)) {
    throw AppError.invalidRequest(`unknown setting ${key}`);
  }
  const deployment = await tx
    .selectFrom("deployment_settings")
    .select(["value", "locked"])
    .where("key", "=", key)
    .executeTakeFirst();
  if (deployment?.locked === true) {
    return { value: toJsonValue(deployment.value), source: "deployment", locked: true };
  }
  const own = await tx
    .selectFrom("settings")
    .select("value")
    .where("org_id", "=", org)
    .where("key", "=", key)
    .executeTakeFirst();
  const inherited = deployment === undefined ? undefined : toJsonValue(deployment.value);
  if (own !== undefined) {
    const value = toJsonValue(own.value);
    if (LIST_KEYS.includes(key)) {
      return { value: mergeList(inherited ?? defaultFor(key), value), source: "org", locked: false };
    }
    return { value, source: "org", locked: false };
  }
  if (inherited !== undefined) {
    return { value: inherited, source: "deployment", locked: false };
  }
  const builtin = defaultFor(key);
  if (builtin === undefined) {
    throw AppError.invalidRequest(`unknown setting ${key}`);
  }
  return { value: builtin, source: "builtin", locked: false };
}

/** The typed read most callers use. A stored value that does not parse is an internal error; the key goes to the log only. */
export async function value<T>(tx: Tx, org: Uuid, key: string, schema: ZodType<T>): Promise<T> {
  const resolved = await get(tx, org, key);
  const parsed = schema.safeParse(resolved.value);
  if (!parsed.success) {
    getLogger().error({ org_id: org, key }, "setting does not match its schema");
    throw AppError.internal(parsed.error);
  }
  return parsed.data;
}

/** Upserts the org's row and audit-logs it in the caller's transaction; it does not commit (the caller's `withOrg` does). */
export async function set(
  tx: Tx,
  org: Uuid,
  key: string,
  value: JsonValue,
  actor: Uuid | null,
): Promise<void> {
  if (!KNOWN_KEYS.includes(key)) {
    throw AppError.invalidRequest(`unknown setting ${key}`);
  }
  await tx
    .insertInto("settings")
    .values({ org_id: org, key, value: sql`${jsonText(value)}::jsonb`, updated_by: actor })
    .onConflict((oc) =>
      oc
        .columns(["org_id", "key"])
        .doUpdateSet({ value: sql`excluded.value`, updated_by: sql`excluded.updated_by` }),
    )
    .execute();
  await audit.record(tx, org, actor, "settings.update", key, { value });
}

/**
 * The orgs whose resolved boolean value of `key` equals `expected` (deployment lock, then the org row, then the deployment
 * row, then the built-in default: the same layering as `get`). `tx` comes from `withPlatform`. ADM1: sign-in and the
 * identity job ask for every org at once.
 */
export async function orgsWhere(tx: Tx, key: string, expected: boolean): Promise<Set<Uuid>> {
  if (!KNOWN_KEYS.includes(key)) {
    throw AppError.invalidRequest(`unknown setting ${key}`);
  }
  const deployment = await tx
    .selectFrom("deployment_settings")
    .select(["value", "locked"])
    .where("key", "=", key)
    .executeTakeFirst();
  const own = await tx.selectFrom("settings").select(["org_id", "value"]).where("key", "=", key).execute();
  const orgs = await tx.selectFrom("orgs").select("id").execute();
  const inherited = deployment === undefined ? defaultFor(key) : toJsonValue(deployment.value);
  const mine = new Map(own.map((r) => [r.org_id, toJsonValue(r.value)]));
  return new Set(
    orgs
      .filter((o) => {
        const v = deployment?.locked === true ? inherited : (mine.get(o.id) ?? inherited);
        return v === expected;
      })
      .map((o) => o.id),
  );
}
