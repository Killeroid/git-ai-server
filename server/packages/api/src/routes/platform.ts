// Owned by T47 (09 section 4.2, 10 G34 items 7 to 9 and 13, G35 item 2, G36 items 5 and 12, G37 item 6, G39 items 13 and 14, TS30
// item 7; ORG-001, ORG-009, ORG-011, ORG-012, IDN-042, ADM-009, OTL-014).
// The platform API: orgs and their Entra groups, GitHub installations (org_remap), deployment settings with locks, platform
// roles, home orgs, OIDC providers, deployment-wide agent identities, OTel source onboarding, the overview, health and the
// platform side of erasure. Every handler runs inside `db.withPlatform`, takes no org header and writes exactly one `audit_log`
// row with `org_id` NULL for each change it makes (a refused or no-op write writes nothing). Keep `routes` and `onStartup` exported.
import {
  AppError,
  audit,
  crypto,
  db,
  directory,
  emailCode,
  jobs,
  newId,
  personId,
  settings,
  sql,
  toJsonValue,
  type JsonValue,
  type Principal,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CubeError, loadWithContext, type CubeSecurityContext } from "../cube-client.js";
import { defineRoute, requirePlatform, type RequestCtx } from "../route.js";
import { validateSetting } from "./admin.js";

const setupRoles = requirePlatform(["superuser", "operator"]);
const superuserOnly = requirePlatform(["superuser"]);
const anyRole = requirePlatform(["superuser", "operator", "analyst"]);
const dataRoles = requirePlatform(["superuser", "analyst"]);

const OVERVIEW_KEY = "platform/overview.json";
/** A cached overview older than this is recomputed (the worker refreshes it hourly). */
const CACHE_MAX_AGE_MS = 2 * 3_600_000;
const WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const CUBE_TIMEOUT_MS = 60_000;

// ---- shared helpers ----------------------------------------------------------------------------------------------------

const idParams = z.object({ id: z.uuid() });
const slugText = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/, "slug: lowercase letters, digits and dashes");

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && Reflect.get(e, "code") === "23505";
}

async function conflictOnDuplicate<T>(run: () => Promise<T>, message: string): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw isUniqueViolation(e) ? AppError.conflict(message) : e;
  }
}

/** A queued, running or parked deployment-level job of `kind` whose payload field `field` is `value`; its payload, or null. */
async function activeJob(
  tx: Tx,
  kind: string,
  field: string,
  value: string,
): Promise<Record<string, unknown> | null> {
  const row = await tx
    .selectFrom("jobs")
    .select("payload")
    .where("kind", "=", kind)
    .where("org_id", "is", null)
    .where("status", "in", ["queued", "running", "parked"])
    .where(sql<boolean>`payload->>${sql.lit(field)} = ${value}`)
    .executeTakeFirst();
  const payload = row?.payload;
  return typeof payload === "object" && payload !== null && !Array.isArray(payload) ? { ...payload } : null;
}

/** The audit actor of a platform request (always a person: platform routes accept web sessions only). */
const actorOf = (p: Principal): Uuid | null => personId(p);

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** Re-runs the directory sync of one org after a mapping change. Best effort: the change is already committed and the hourly loop catches up. */
async function syncAfterMapping(ctx: RequestCtx, org_id: Uuid): Promise<void> {
  const graph = directory.GraphClient.fromConfig(ctx.state.config);
  if (graph === null) {
    return;
  }
  try {
    await directory.syncOrg(ctx.stores, graph, org_id);
  } catch (e) {
    ctx.log.warn(
      { org_id: "platform", target_org: org_id, err: e instanceof Error ? e.message : "error" },
      "directory sync after a mapping change failed",
    );
  }
}

// ---- OTel allow-list check (OTL-009, TS30 item 7, docs/questions/T40-q5.md) ---------------------------------------------

/** Names that carry a prompt, a response or a body; matched as lower-case substrings. */
const CONTENT_SUBSTRINGS = [
  "prompt",
  "response",
  "tool_input",
  "tool_output",
  "tool_content",
  "raw_body",
  "body",
] as const;
/** Opaque ids and size counters exempt from the substring rule, by exact name (TS28 item 2, TS30 item 7). */
export const CONTENT_EXEMPT: ReadonlySet<string> = new Set([
  "prompt.id",
  "request_id",
  "tool_use_id",
  "event.sequence",
  "tool_input_size_bytes",
  "tool_result_size_bytes",
]);
/** The two `gitai.*` keys the collector itself stamps; every other `gitai.` name is reserved. */
const FIXED_GITAI_KEYS: ReadonlySet<string> = new Set(["gitai.org_id", "gitai.auth.subject"]);
/** A key goes into an OTTL string in the collector snippet: this alphabet cannot break out of it. */
const KEY_ALPHABET = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

function checkKey(key: string): void {
  if (!KEY_ALPHABET.test(key)) {
    throw AppError.invalidRequest(`invalid attribute name ${JSON.stringify(key.slice(0, 40))}`);
  }
  if (key.toLowerCase().startsWith("gitai.") && !FIXED_GITAI_KEYS.has(key)) {
    throw AppError.invalidRequest(`attribute ${key} is reserved`);
  }
  const lower = key.toLowerCase();
  if (!CONTENT_EXEMPT.has(key) && CONTENT_SUBSTRINGS.some((s) => lower.includes(s))) {
    throw AppError.invalidRequest(`attribute ${key} would carry content (OTL-009)`);
  }
}

/** At most this many keys per signal (the check runs on every one; a snippet of thousands of keys is a mistake). */
const MAX_KEYS = 200;
const keyList = z.array(z.string()).max(MAX_KEYS);
const allowListSchema = z
  .object({
    resource: keyList,
    metrics: keyList,
    logs: keyList,
    traces: keyList,
    keep_log_body: z.boolean(),
  })
  .strict();
export type AllowList = z.infer<typeof allowListSchema>;

/** Validates an onboarding allow-list: shape, key alphabet, reserved names, content names, `keep_log_body` always false. */
export function checkAllowList(input: unknown): AllowList {
  const parsed = allowListSchema.safeParse(input);
  if (!parsed.success) {
    throw AppError.invalidRequest(`allow_list: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const list = parsed.data;
  if (list.keep_log_body) {
    throw AppError.invalidRequest("allow_list.keep_log_body must be false");
  }
  for (const key of [...list.resource, ...list.metrics, ...list.logs, ...list.traces]) {
    checkKey(key);
  }
  return list;
}

/** `list` plus `stamp` unless it names it already: the collector adds the stamps itself, so a transform must never strip them. */
const keys = (list: readonly string[], stamp: string): string =>
  `keep_keys(attributes, ${JSON.stringify(list.includes(stamp) ? list : [...list, stamp])})`;
const ORG_STAMP = "gitai.org_id";
const SUBJECT_STAMP = "gitai.auth.subject";

/** The YAML the operator adds to `deploy/otel-collector/config.yaml`: a routing entry per signal and a transform that keeps only the allow-listed keys (T18 format). */
export function collectorSnippet(service: string, list: AllowList): string {
  const id = service.replace(/[^A-Za-z0-9]/g, "_");
  const condition = `attributes["service.name"] == ${JSON.stringify(service)}`;
  const route = (signal: string): string =>
    `  routing/${signal}:\n    table:\n      - context: resource\n        condition: ${condition}\n        pipelines: [${signal}/${id}]\n`;
  const pipeline = (signal: string): string =>
    `    ${signal}/${id}: { receivers: [routing/${signal}], processors: [transform/${id}_allowlist, batch], exporters: [clickhouse] }\n`;
  const bodyStatement = list.keep_log_body ? "" : `          - 'set(body, "")'\n`;
  return [
    `# Onboarding of service.name ${JSON.stringify(service)} (T47). Merge into deploy/otel-collector/config.yaml:`,
    `# add the routing tables to the existing connectors, the processor and the three pipelines, then deploy the collector.`,
    `# The tool also needs landing views for its signals (T18 covers Claude Code only).`,
    `processors:`,
    `  transform/${id}_allowlist:`,
    `    error_mode: ignore`,
    `    metric_statements:`,
    `      - context: resource`,
    `        statements:`,
    `          - '${keys(list.resource, ORG_STAMP)}'`,
    `      - context: datapoint`,
    `        statements:`,
    `          - '${keys(list.metrics, SUBJECT_STAMP)}'`,
    `    log_statements:`,
    `      - context: resource`,
    `        statements:`,
    `          - '${keys(list.resource, ORG_STAMP)}'`,
    `      - context: log`,
    `        statements:`,
    `          - '${keys(list.logs, SUBJECT_STAMP)}'`,
    bodyStatement.trimEnd(),
    `    trace_statements:`,
    `      - context: resource`,
    `        statements:`,
    `          - '${keys(list.resource, ORG_STAMP)}'`,
    `      - context: span`,
    `        statements:`,
    `          - '${keys(list.traces, SUBJECT_STAMP)}'`,
    `connectors:`,
    route("metrics") + route("logs") + route("traces").trimEnd(),
    `service:`,
    `  pipelines:`,
    pipeline("metrics") + pipeline("logs") + pipeline("traces").trimEnd(),
    ``,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

// ---- orgs --------------------------------------------------------------------------------------------------------------

const orgFields = {
  entra_admin_group_id: z.string().min(1).max(200).nullable(),
  entra_manager_group_id: z.string().min(1).max(200).nullable(),
  team_group_prefix: z.string().min(1).max(200).nullable(),
  directory_source: z.enum(["entra", "manual"]),
  oidc_provider_id: z.string().min(1).max(40).nullable(),
  email_code_enabled: z.boolean(),
  email_code_for_admins: z.boolean(),
};
const orgCreate = z
  .object({ name: z.string().trim().min(1).max(100), slug: slugText.optional() })
  .extend(orgFields)
  .partial({
    entra_admin_group_id: true,
    entra_manager_group_id: true,
    team_group_prefix: true,
    directory_source: true,
    oidc_provider_id: true,
    email_code_enabled: true,
    email_code_for_admins: true,
  });
const orgPatch = z
  .object({ name: z.string().trim().min(1).max(100), slug: slugText })
  .extend(orgFields)
  .partial();
const groupBody = z.object({ priority: z.int().min(0).max(10_000) });
const groupParams = z.object({ id: z.uuid(), group_id: z.string().min(1).max(200) });

interface OrgRow {
  id: Uuid;
  name: string;
  slug: string;
  is_default: boolean;
  entra_admin_group_id: string | null;
  entra_manager_group_id: string | null;
  team_group_prefix: string | null;
  directory_source: string;
  oidc_provider_id: string | null;
  email_code_enabled: boolean;
  email_code_for_admins: boolean;
}
const ORG_COLUMNS = [
  "id",
  "name",
  "slug",
  "is_default",
  "entra_admin_group_id",
  "entra_manager_group_id",
  "team_group_prefix",
  "directory_source",
  "oidc_provider_id",
  "email_code_enabled",
  "email_code_for_admins",
] as const;

async function presentOrgs(tx: Tx, rows: OrgRow[]) {
  const groups = await tx
    .selectFrom("org_entra_groups")
    .select(["org_id", "group_id", "priority"])
    .orderBy("priority")
    .orderBy("group_id")
    .execute();
  const installs = await tx
    .selectFrom("git_installations")
    .select(["id", "org_id", "provider", "account_login", "suspended_at"])
    .orderBy("account_login")
    .execute();
  // ADM1: `email_code_enabled` is reported from the org setting `auth.email_code_enabled` (default on); the input field is
  // accepted for compatibility and ignored, and the `orgs` column no longer gates anything
  const off = await emailCode.orgsWithCodesOff(tx);
  return rows.map((o) => ({
    ...o,
    email_code_enabled: !off.has(o.id),
    entra_groups: groups
      .filter((g) => g.org_id === o.id)
      .map((g) => ({ group_id: g.group_id, priority: g.priority })),
    installations: installs
      .filter((i) => i.org_id === o.id)
      .map((i) => ({
        id: i.id,
        provider: i.provider,
        account_login: i.account_login,
        suspended_at: iso(i.suspended_at),
      })),
  }));
}

async function requireOrg(tx: Tx, id: Uuid): Promise<OrgRow> {
  const o = await tx.selectFrom("orgs").select(ORG_COLUMNS).where("id", "=", id).executeTakeFirst();
  if (o === undefined) {
    throw AppError.notFound("org not found");
  }
  return o;
}

async function checkProvider(tx: Tx, id: string | null | undefined): Promise<void> {
  if (id === null || id === undefined) {
    return;
  }
  const p = await tx.selectFrom("oidc_providers").select("id").where("id", "=", id).executeTakeFirst();
  if (p === undefined) {
    throw AppError.invalidRequest(`unknown OIDC provider ${id}`);
  }
}

function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}

// ---- roles, providers, erasure shapes ----------------------------------------------------------------------------------

const roleBody = z
  .object({
    person_id: z.uuid().optional(),
    email: z.string().trim().min(3).max(320).optional(),
    role: z.enum(["superuser", "operator", "analyst"]),
    org_ids: z.array(z.uuid()).min(1).max(200).nullable().optional(),
  })
  .refine((b) => (b.person_id === undefined) !== (b.email === undefined), "give person_id or email");

const providerId = z.string().regex(/^[a-z0-9-]{3,40}$/, "id: 3 to 40 lowercase letters, digits and dashes");
const providerFields = {
  name: z.string().trim().min(1).max(100),
  issuer_url: z.url().max(500),
  client_id: z.string().trim().min(1).max(300),
  scopes: z.string().trim().min(1).max(300),
  email_claim: z.string().trim().min(1).max(100),
  trust_email: z.boolean(),
};
const providerCreate = z
  .object({ id: providerId, client_secret: z.string().min(1).max(2000).optional() })
  .extend(providerFields)
  .partial({ scopes: true, email_claim: true, trust_email: true });
const providerPatch = z
  .object({ client_secret: z.string().min(1).max(2000).nullable() })
  .extend(providerFields)
  .partial();
const providerParams = z.object({ id: z.string().min(1).max(40) });

const agentBody = z.object({
  match_kind: z.enum(["author_email", "committer_email", "login", "trailer"]),
  pattern: z.string().trim().min(1).max(500),
  agent: z.string().trim().min(1).max(100),
});

const serviceParams = z.object({
  service_name: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "service_name: letters, digits, dot, dash, underscore"),
});
const onboardBody = z.object({
  allow_list: z.unknown(),
  person_attribute: z.string(),
  cost_source: z.enum(["otel", "gitai_token_usage"]),
});

const eraseParams = z.object({ id: z.uuid() });
const rejectBody = z.object({ reason: z.string().trim().min(1).max(500).optional() }).default({});
const eraseQuery = z.object({
  status: z.enum(["queued", "awaiting_platform", "running", "done", "failed"]).optional(),
});
const eraseStart = z.object({ person_id: z.uuid(), mode: z.enum(["leaver", "erasure"]) });

function presentProvider(p: {
  id: string;
  name: string;
  issuer_url: string;
  client_id: string;
  scopes: string;
  email_claim: string;
  trust_email: boolean;
  client_secret_enc: Buffer | null;
}) {
  return {
    id: p.id,
    name: p.name,
    issuer_url: p.issuer_url,
    client_id: p.client_id,
    scopes: p.scopes,
    email_claim: p.email_claim,
    trust_email: p.trust_email,
    has_secret: p.client_secret_enc !== null,
  };
}

const PROVIDER_COLUMNS = [
  "id",
  "name",
  "issuer_url",
  "client_id",
  "scopes",
  "email_claim",
  "trust_email",
  "client_secret_enc",
] as const;

function checkIssuer(ctx: RequestCtx, url: string | undefined): void {
  if (url !== undefined && !url.startsWith("https://") && ctx.state.config.app_env === "prod") {
    throw AppError.invalidRequest("issuer_url must be https");
  }
}

// ---- overview ----------------------------------------------------------------------------------------------------------

interface OverviewEntry {
  org_id: Uuid;
  slug: string;
  name: string;
  m01_pct_ai: number | null;
  m03_coverage: number | null;
  m31_seat_cost_usd: number | null;
  members: number;
  repos: number;
  last_ingest_at: string | null;
}
type Metrics = Pick<OverviewEntry, "m01_pct_ai" | "m03_coverage" | "m31_seat_cost_usd">;

const cachedOverview = z.object({
  computed_at: z.iso.datetime(),
  orgs: z.array(
    z.object({
      org_id: z.uuid(),
      slug: z.string(),
      name: z.string(),
      m01_pct_ai: z.number().nullable(),
      m03_coverage: z.number().nullable(),
      m31_seat_cost_usd: z.number().nullable(),
      members: z.number(),
      repos: z.number(),
      last_ingest_at: z.string().nullable(),
    }),
  ),
});
const overviewQuery = z.object({
  from: z.string().min(1).max(40).optional(),
  to: z.string().min(1).max(40).optional(),
});
const cubeRows = z.object({ data: z.array(z.record(z.string(), z.unknown())) });

/** The orgs whose data the caller may see: `all`, or a list (analysts may be limited to orgs); data access `none` removes it from every role (G34 item 7). */
function dataScope(ctx: RequestCtx, p: Principal): "all" | Uuid[] {
  if (ctx.state.config.platform_data_access === "none") {
    throw AppError.forbidden("platform data access is switched off");
  }
  const grants =
    p.kind === "user" ? p.platform.filter((g) => g.role === "superuser" || g.role === "analyst") : [];
  if (grants.length === 0) {
    throw AppError.forbidden("platform role required");
  }
  if (grants.some((g) => g.org_ids === null)) {
    return "all";
  }
  return [...new Set(grants.flatMap((g) => g.org_ids ?? []))];
}

/** The orgs a caller sees on the health page: every org unless all of its grants are limited to orgs (then the union of those). */
function healthScope(p: Principal): "all" | Uuid[] {
  const grants = p.kind === "user" ? p.platform : [];
  return grants.some((g) => g.org_ids === null)
    ? "all"
    : [...new Set(grants.flatMap((g) => g.org_ids ?? []))];
}

function measure(row: Record<string, unknown> | undefined, name: string): number | null {
  const v = row?.[name];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return v === null || v === undefined || !Number.isFinite(n) ? null : n;
}

/** The security context of a platform caller reading one org's totals (deploy/cube/cube.js `queryRewrite`). */
function platformContext(org: Uuid): CubeSecurityContext {
  return {
    org_ids: [org],
    principal: "user",
    person_id: null,
    role: null,
    platform_role: "superuser",
    viewable_person_ids: null,
    can_read_transcripts: false,
    per_person_views: false,
    min_team_size: 1,
    scope_min_team_size: 1,
    // the overview reads no SessionCost measure; this is the G40 default so the context stays complete
    unlanded_settle_days: 14,
    scopes: ["analyze:read"],
  };
}

async function cubeOne(
  ctx: RequestCtx,
  org: Uuid,
  query: JsonValue,
): Promise<Record<string, unknown> | undefined> {
  try {
    const body = await loadWithContext(ctx.stores, platformContext(org), query, CUBE_TIMEOUT_MS);
    return cubeRows.parse(body).data[0];
  } catch (e) {
    if (e instanceof CubeError || e instanceof AppError || e instanceof z.ZodError) {
      ctx.log.warn({ org_id: "platform", target_org: org }, "platform overview: Cube could not answer");
      return undefined;
    }
    throw e;
  }
}

const cubeDate = (d: Date): string => d.toISOString().slice(0, 23);

async function liveMetrics(ctx: RequestCtx, org: Uuid, from: Date, to: Date): Promise<Metrics> {
  const dateRange = [cubeDate(from), cubeDate(to)];
  const [commits, seats] = await Promise.all([
    cubeOne(ctx, org, {
      measures: ["Commits.ai_share_landed", "Commits.coverage_commits"],
      timeDimensions: [{ dimension: "Commits.landed_week", dateRange }],
    }),
    cubeOne(ctx, org, {
      measures: ["SeatCost.cost"],
      timeDimensions: [{ dimension: "SeatCost.month", dateRange }],
    }),
  ]);
  return {
    m01_pct_ai: measure(commits, "Commits.ai_share_landed"),
    m03_coverage: measure(commits, "Commits.coverage_commits"),
    m31_seat_cost_usd: measure(seats, "SeatCost.cost"),
  };
}

async function readCache(ctx: RequestCtx): Promise<Map<string, OverviewEntry> | null> {
  try {
    const bytes = await ctx.stores.blobContainer("cache").get(OVERVIEW_KEY);
    const doc = cachedOverview.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
    if (ctx.stores.clock.now().getTime() - Date.parse(doc.computed_at) > CACHE_MAX_AGE_MS) {
      return null;
    }
    return new Map(doc.orgs.map((o) => [o.org_id, o]));
  } catch {
    return null; // no cache yet, or an unreadable one: compute live
  }
}

function parseDay(label: string, v: string | undefined, fallback: Date): Date {
  if (v === undefined) {
    return fallback;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) {
    throw AppError.invalidRequest(`${label} is not a date`);
  }
  return new Date(t);
}

async function operationalCounts(tx: Tx, scope: "all" | Uuid[]) {
  const rows = await sql<{
    org_id: Uuid;
    slug: string;
    name: string;
    members: string;
    installations: string;
    repos: string;
    last_ingest_at: Date | null;
    queue_depth: string;
    failed_jobs: string;
  }>`
    SELECT o.id AS org_id, o.slug, o.name,
      (SELECT count(*) FROM org_memberships m WHERE m.org_id = o.id) AS members,
      (SELECT count(*) FROM git_installations i WHERE i.org_id = o.id) AS installations,
      (SELECT count(*) FROM repos r WHERE r.org_id = o.id AND r.active) AS repos,
      (SELECT max(b.received_at) FROM raw_batches b WHERE b.org_id = o.id AND b.held_for_person_id IS NULL) AS last_ingest_at,
      (SELECT count(*) FROM jobs j WHERE j.org_id = o.id AND j.status IN ('queued', 'running')) AS queue_depth,
      (SELECT count(*) FROM jobs j WHERE j.org_id = o.id AND j.status = 'failed') AS failed_jobs
    FROM orgs o ORDER BY o.slug`.execute(tx);
  return rows.rows
    .filter((r) => scope === "all" || scope.includes(r.org_id))
    .map((r) => ({
      org_id: r.org_id,
      slug: r.slug,
      name: r.name,
      members: Number(r.members),
      installations: Number(r.installations),
      repos: Number(r.repos),
      last_ingest_at: iso(r.last_ingest_at),
      queue_depth: Number(r.queue_depth),
      failed_jobs: Number(r.failed_jobs),
    }));
}

const FACT_TABLES = [
  "fact_pr",
  "fact_pr_review",
  "fact_pr_review_comment",
  "fact_check_run",
  "fact_push",
  "fact_deployment",
] as const;

/** Seconds since the newest `synced_at` per ClickHouse fact table (T30); null for an empty table or when ClickHouse cannot answer. */
async function factsLag(ctx: RequestCtx): Promise<Record<string, number | null>> {
  const now = ctx.stores.clock.now().getTime();
  const out: Record<string, number | null> = {};
  for (const table of FACT_TABLES) {
    try {
      const rs = await ctx.stores.ch.query({
        query: `SELECT toUnixTimestamp64Milli(max(synced_at)) AS ms, count() AS n FROM ${table}`,
        format: "JSONEachRow",
      });
      const rows = z.array(z.object({ ms: z.coerce.number(), n: z.coerce.number() })).parse(await rs.json());
      const row = rows[0];
      out[table] = row === undefined || row.n === 0 ? null : Math.max(0, Math.round((now - row.ms) / 1000));
    } catch {
      out[table] = null;
    }
  }
  return out;
}

// ---- routes ------------------------------------------------------------------------------------------------------------

export function routes(app: FastifyInstance): void {
  // ---- orgs ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/orgs",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const rows = await tx.selectFrom("orgs").select(ORG_COLUMNS).orderBy("slug").execute();
        return { items: await presentOrgs(tx, rows) };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/orgs",
    errorShape: "api",
    schema: { body: orgCreate },
    handler: async (ctx, { body }) => {
      const p = await setupRoles(ctx);
      if (ctx.state.config.otel_authenticator !== "proxy") {
        throw AppError.coded(409, "otel_proxy_required", "a second org needs OTEL_AUTHENTICATOR=proxy");
      }
      const slug = body.slug ?? slugFromName(body.name);
      if (!slugText.safeParse(slug).success) {
        throw AppError.invalidRequest("give a slug: the name makes none");
      }
      const now = ctx.stores.clock.now();
      const id = newId();
      const created = await conflictOnDuplicate(
        () =>
          db.withPlatform(ctx.stores, async (tx) => {
            await checkProvider(tx, body.oidc_provider_id);
            await tx
              .insertInto("orgs")
              .values({
                id,
                name: body.name,
                slug,
                is_default: false,
                entra_admin_group_id: body.entra_admin_group_id ?? null,
                entra_manager_group_id: body.entra_manager_group_id ?? null,
                team_group_prefix: body.team_group_prefix ?? null,
                directory_source: body.directory_source ?? "manual",
                oidc_provider_id: body.oidc_provider_id ?? null,
                email_code_for_admins: body.email_code_for_admins ?? false,
              })
              .execute();
            // the org-level schedules of the default org, one row each for the new org (09 section 10 G36 item 5, G39 item 10)
            const schedules = await tx
              .selectFrom("job_schedules")
              .select(["name", "interval_seconds"])
              .where("org_id", "=", ctx.state.config.default_org_id)
              .execute();
            if (schedules.length > 0) {
              await tx
                .insertInto("job_schedules")
                .values(
                  schedules.map((s) => ({
                    id: newId(),
                    org_id: id,
                    name: s.name,
                    interval_seconds: s.interval_seconds,
                    next_run_at: now,
                  })),
                )
                .execute();
            }
            await audit.record(tx, null, actorOf(p), "org.create", id, { slug, name: body.name });
            const row = await requireOrg(tx, id);
            return (await presentOrgs(tx, [row]))[0];
          }),
        "an org with this slug already exists",
      );
      return { status: 201, body: created };
    },
  });

  defineRoute(app, {
    method: "PATCH",
    url: "/v1/platform/orgs/:id",
    errorShape: "api",
    schema: { params: idParams, body: orgPatch },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      const result = await conflictOnDuplicate(
        () =>
          db.withPlatform(ctx.stores, async (tx) => {
            const before = await requireOrg(tx, params.id);
            await checkProvider(tx, body.oidc_provider_id);
            // only what differs is written and audited: a repeat of the same values changes nothing and starts no sync
            const set = orgPatch.parse(
              Object.fromEntries(
                Object.entries(body).filter(
                  ([k, v]) => k !== "email_code_enabled" && Reflect.get(before, k) !== v,
                ),
              ),
            );
            const changed = Object.keys(set);
            if (changed.length > 0) {
              await tx.updateTable("orgs").set(set).where("id", "=", params.id).execute();
              await audit.record(tx, null, actorOf(p), "org.update", params.id, { changed });
            }
            const row = await requireOrg(tx, params.id);
            const groupsChanged = changed.some((k) =>
              [
                "entra_admin_group_id",
                "entra_manager_group_id",
                "team_group_prefix",
                "directory_source",
              ].includes(k),
            );
            return {
              item: (await presentOrgs(tx, [row]))[0],
              sync: groupsChanged && row.directory_source === "entra",
            };
          }),
        "an org with this slug already exists",
      );
      if (result.sync) {
        await syncAfterMapping(ctx, params.id);
      }
      return result.item;
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/orgs/:id/entra-groups/:group_id",
    errorShape: "api",
    schema: { params: groupParams },
    handler: async (ctx, { params }) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const g = await tx
          .selectFrom("org_entra_groups")
          .select(["group_id", "priority"])
          .where("org_id", "=", params.id)
          .where("group_id", "=", params.group_id)
          .executeTakeFirst();
        if (g === undefined) {
          throw AppError.notFound("group mapping not found");
        }
        return g;
      });
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/platform/orgs/:id/entra-groups/:group_id",
    errorShape: "api",
    schema: { params: groupParams, body: groupBody },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      const out = await db.withPlatform(ctx.stores, async (tx) => {
        await requireOrg(tx, params.id);
        const have = await tx
          .selectFrom("org_entra_groups")
          .select("priority")
          .where("org_id", "=", params.id)
          .where("group_id", "=", params.group_id)
          .executeTakeFirst();
        if (have?.priority === body.priority) {
          return { group_id: params.group_id, priority: body.priority, changed: false };
        }
        await tx
          .insertInto("org_entra_groups")
          .values({ org_id: params.id, group_id: params.group_id, priority: body.priority })
          .onConflict((oc) => oc.columns(["org_id", "group_id"]).doUpdateSet({ priority: body.priority }))
          .execute();
        await audit.record(tx, null, actorOf(p), "org.entra_group_set", params.id, {
          group_id: params.group_id,
          priority: body.priority,
        });
        return { group_id: params.group_id, priority: body.priority, changed: true };
      });
      if (out.changed) {
        await syncAfterMapping(ctx, params.id);
      }
      return { group_id: out.group_id, priority: out.priority };
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/platform/orgs/:id/entra-groups/:group_id",
    errorShape: "api",
    schema: { params: groupParams },
    handler: async (ctx, { params }) => {
      const p = await setupRoles(ctx);
      await db.withPlatform(ctx.stores, async (tx) => {
        const gone = await tx
          .deleteFrom("org_entra_groups")
          .where("org_id", "=", params.id)
          .where("group_id", "=", params.group_id)
          .executeTakeFirst();
        if (gone.numDeletedRows === 0n) {
          throw AppError.notFound("group mapping not found");
        }
        await audit.record(tx, null, actorOf(p), "org.entra_group_remove", params.id, {
          group_id: params.group_id,
        });
      });
      await syncAfterMapping(ctx, params.id);
      return { status: 204, body: Buffer.alloc(0) };
    },
  });

  // ---- installations ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/installations",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const rows = await sql<{
          id: Uuid;
          provider: string;
          external_id: string;
          account_login: string;
          org_id: Uuid;
          org_slug: string;
          suspended_at: Date | null;
          repos: string;
        }>`
          SELECT i.id, i.provider, i.external_id, i.account_login, i.org_id, o.slug AS org_slug, i.suspended_at,
            (SELECT count(*) FROM repos r WHERE r.installation_id = i.id) AS repos
          FROM git_installations i JOIN orgs o ON o.id = i.org_id ORDER BY i.account_login, i.id`.execute(tx);
        return {
          items: rows.rows.map((r) => ({ ...r, suspended_at: iso(r.suspended_at), repos: Number(r.repos) })),
        };
      });
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/platform/installations/:id",
    errorShape: "api",
    schema: { params: idParams, body: z.object({ org_id: z.uuid() }) },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      const now = ctx.stores.clock.now();
      return db.withPlatform(ctx.stores, async (tx) => {
        const inst = await tx
          .selectFrom("git_installations")
          .select(["id", "org_id"])
          .where("id", "=", params.id)
          .executeTakeFirst();
        if (inst === undefined) {
          throw AppError.notFound("installation not found");
        }
        await requireOrg(tx, body.org_id);
        // a remap that is queued, running or parked: the same target is the same request (202, nothing new); another target
        // would be dropped by the dedupe key, so it is refused
        const active = await activeJob(tx, "org_remap", "installation_id", inst.id);
        if (active !== null) {
          if (active.to_org !== body.org_id) {
            throw AppError.conflict(
              "a move of this installation to another org is already queued or running",
            );
          }
          return {
            status: 202,
            body: { installation_id: inst.id, org_id: inst.org_id, to_org: body.org_id, status: "queued" },
          };
        }
        if (inst.org_id === body.org_id) {
          return {
            status: 200,
            body: { installation_id: inst.id, org_id: inst.org_id, to_org: inst.org_id, status: "unchanged" },
          };
        }
        await jobs.enqueue(tx, null, jobs.newJob.orgRemap(inst.id, body.org_id), now);
        await audit.record(tx, null, actorOf(p), "installation.remap", inst.id, {
          from_org: inst.org_id,
          to_org: body.org_id,
        });
        return {
          status: 202,
          body: { installation_id: inst.id, org_id: inst.org_id, to_org: body.org_id, status: "queued" },
        };
      });
    },
  });

  // ---- settings ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/settings",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const deployment = await tx
          .selectFrom("deployment_settings")
          .select(["key", "value", "locked"])
          .execute();
        const overrides = await sql<{
          key: string;
          n: string;
        }>`SELECT key, count(*) AS n FROM settings GROUP BY key`.execute(tx);
        const counts = new Map(overrides.rows.map((r) => [r.key, Number(r.n)]));
        return {
          items: settings.KNOWN_KEYS.map((key) => {
            const row = deployment.find((d) => d.key === key);
            return {
              key,
              value: row === undefined ? (settings.defaultFor(key) ?? null) : toJsonValue(row.value),
              source: row === undefined ? "builtin" : "deployment",
              locked: row?.locked ?? false,
              overridden_by_orgs: counts.get(key) ?? 0,
            };
          }),
        };
      });
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/platform/settings/:key",
    errorShape: "api",
    schema: {
      params: z.object({ key: z.string().min(1).max(100) }),
      body: z.object({ value: z.json(), locked: z.boolean() }),
    },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      const value = toJsonValue(body.value);
      await validateSetting(params.key, value);
      return db.withPlatform(ctx.stores, async (tx) => {
        const have = await tx
          .selectFrom("deployment_settings")
          .select(["value", "locked"])
          .where("key", "=", params.key)
          .executeTakeFirst();
        if (
          have?.locked === body.locked &&
          JSON.stringify(toJsonValue(have.value)) === JSON.stringify(value)
        ) {
          const same = await sql<{
            n: string;
          }>`SELECT count(*) AS n FROM settings WHERE key = ${params.key}`.execute(tx);
          return {
            key: params.key,
            value,
            source: "deployment",
            locked: body.locked,
            overridden_by_orgs: Number(same.rows[0]?.n ?? 0),
          };
        }
        await tx
          .insertInto("deployment_settings")
          .values({ key: params.key, value: sql`${JSON.stringify(value)}::jsonb`, locked: body.locked })
          .onConflict((oc) =>
            oc.column("key").doUpdateSet({ value: sql`excluded.value`, locked: body.locked }),
          )
          .execute();
        await audit.record(tx, null, actorOf(p), "settings.deployment_set", params.key, {
          value,
          locked: body.locked,
        });
        const orgs = await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM settings WHERE key = ${params.key}`.execute(tx);
        return {
          key: params.key,
          value,
          source: "deployment",
          locked: body.locked,
          overridden_by_orgs: Number(orgs.rows[0]?.n ?? 0),
        };
      });
    },
  });

  // ---- roles ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/roles",
    errorShape: "api",
    handler: async (ctx) => {
      await superuserOnly(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const rows = await tx
          .selectFrom("platform_role_grants as g")
          .innerJoin("people as p", "p.id", "g.person_id")
          .select([
            "g.id",
            "g.person_id",
            "p.primary_email as email",
            "p.display_name",
            "g.role",
            "g.org_ids",
            "g.source",
            "g.granted_by",
            "g.created_at",
          ])
          .orderBy("g.created_at")
          .orderBy("g.id")
          .execute();
        return { items: rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() })) };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/roles",
    errorShape: "api",
    schema: { body: roleBody },
    handler: async (ctx, { body }) => {
      const p = await superuserOnly(ctx);
      if (body.role === "superuser" && body.org_ids !== undefined && body.org_ids !== null) {
        throw AppError.invalidRequest("a superuser grant covers every org");
      }
      const org_ids = body.org_ids ?? null;
      return db.withPlatform(ctx.stores, async (tx) => {
        const person = await tx
          .selectFrom("people")
          .select(["id", "primary_email", "display_name"])
          .where(
            body.person_id === undefined
              ? sql<boolean>`lower(primary_email) = ${(body.email ?? "").toLowerCase()}`
              : sql<boolean>`id = ${body.person_id}`,
          )
          .executeTakeFirst();
        if (person === undefined) {
          throw AppError.notFound("person not found");
        }
        if (org_ids !== null) {
          const known = await tx.selectFrom("orgs").select("id").where("id", "in", org_ids).execute();
          if (known.length !== new Set(org_ids).size) {
            throw AppError.invalidRequest("org_ids names an unknown org");
          }
        }
        const same = await tx
          .selectFrom("platform_role_grants")
          .select("id")
          .where("person_id", "=", person.id)
          .where("role", "=", body.role)
          .where("source", "=", "manual")
          .executeTakeFirst();
        if (same !== undefined) {
          throw AppError.conflict("this person already has a manual grant of this role");
        }
        const id = newId();
        await tx
          .insertInto("platform_role_grants")
          .values({
            id,
            person_id: person.id,
            role: body.role,
            org_ids,
            source: "manual",
            granted_by: actorOf(p),
          })
          .execute();
        await audit.record(tx, null, actorOf(p), "platform_role.grant", id, {
          person_id: person.id,
          role: body.role,
          org_ids,
        });
        const row = await tx
          .selectFrom("platform_role_grants")
          .select(["created_at"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        return {
          status: 201,
          body: {
            id,
            person_id: person.id,
            email: person.primary_email,
            display_name: person.display_name,
            role: body.role,
            org_ids,
            source: "manual",
            granted_by: actorOf(p),
            created_at: row.created_at.toISOString(),
          },
        };
      });
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/platform/roles/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const p = await superuserOnly(ctx);
      await db.withPlatform(ctx.stores, async (tx) => {
        const g = await tx
          .selectFrom("platform_role_grants")
          .select(["id", "person_id", "role", "source"])
          .where("id", "=", params.id)
          .forUpdate()
          .executeTakeFirst();
        if (g === undefined) {
          throw AppError.notFound("grant not found");
        }
        if (g.source !== "manual") {
          throw AppError.conflict(
            g.source === "entra"
              ? "this grant comes from an Entra group: change the group instead"
              : "this grant comes from PLATFORM_SUPERUSER_EMAILS: change the variable instead",
          );
        }
        if (g.role === "superuser") {
          // every superuser grant is locked (in id order), so two concurrent removals of the last two cannot both pass the check
          await tx
            .selectFrom("platform_role_grants")
            .select("id")
            .where("role", "=", "superuser")
            .orderBy("id")
            .forUpdate()
            .execute();
          const others = await tx
            .selectFrom("platform_role_grants")
            .select("id")
            .where("role", "=", "superuser")
            .where("id", "<>", g.id)
            .limit(1)
            .executeTakeFirst();
          if (others === undefined) {
            throw AppError.conflict("this is the last superuser grant: a deployment always keeps one");
          }
        }
        await tx.deleteFrom("platform_role_grants").where("id", "=", g.id).execute();
        await audit.record(tx, null, actorOf(p), "platform_role.revoke", g.id, {
          person_id: g.person_id,
          role: g.role,
        });
      });
      return { status: 204, body: Buffer.alloc(0) };
    },
  });

  // ---- home org ----
  defineRoute(app, {
    method: "PUT",
    url: "/v1/platform/people/:id/home-org",
    errorShape: "api",
    schema: { params: idParams, body: z.object({ org_id: z.uuid().nullable() }) },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const person = await tx
          .selectFrom("people")
          .select("id")
          .where("id", "=", params.id)
          .executeTakeFirst();
        if (person === undefined) {
          throw AppError.notFound("person not found");
        }
        if (body.org_id === null) {
          // clearing the manual override: the next directory sync chooses the home org again
          await tx
            .updateTable("org_memberships")
            .set({ home_source: "entra" })
            .where("person_id", "=", person.id)
            .where("home_source", "=", "manual")
            .execute();
        } else {
          await requireOrg(tx, body.org_id);
          const membership = await tx
            .selectFrom("org_memberships")
            .select("org_id")
            .where("person_id", "=", person.id)
            .where("org_id", "=", body.org_id)
            .executeTakeFirst();
          if (membership === undefined) {
            throw AppError.invalidRequest("the person has no membership in that org");
          }
          // the unique partial index allows one home per person: clear the others first
          await tx
            .updateTable("org_memberships")
            .set({ is_home: false })
            .where("person_id", "=", person.id)
            .where("org_id", "<>", body.org_id)
            .where("is_home", "=", true)
            .execute();
          await tx
            .updateTable("org_memberships")
            .set({ is_home: true, home_source: "manual" })
            .where("person_id", "=", person.id)
            .where("org_id", "=", body.org_id)
            .execute();
        }
        await audit.record(tx, null, actorOf(p), "person.home_org_set", person.id, { org_id: body.org_id });
        const home = await tx
          .selectFrom("org_memberships")
          .select("org_id")
          .where("person_id", "=", person.id)
          .where("is_home", "=", true)
          .executeTakeFirst();
        return { person_id: person.id, org_id: home?.org_id ?? null };
      });
    },
  });

  // ---- overview and health ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/overview",
    errorShape: "api",
    schema: { query: overviewQuery },
    handler: async (ctx, { query }) => {
      const p = await dataRoles(ctx);
      const scope = dataScope(ctx, p);
      const now = ctx.stores.clock.now();
      const custom = query.from !== undefined || query.to !== undefined;
      const to = parseDay("to", query.to, now);
      const from = parseDay("from", query.from, new Date(to.getTime() - WINDOW_DAYS * DAY_MS));
      if (from.getTime() >= to.getTime()) {
        throw AppError.invalidRequest("from must be before to");
      }
      const counts = await db.withPlatform(ctx.stores, (tx) => operationalCounts(tx, scope));
      const cache = custom ? null : await readCache(ctx);
      const orgs = await Promise.all(
        counts.map(async (c): Promise<OverviewEntry> => {
          // the scope filter above runs before the cache is read, so a cached org outside the caller's scope never leaves here
          const cached = cache?.get(c.org_id);
          if (cached !== undefined) {
            return cached;
          }
          return {
            org_id: c.org_id,
            slug: c.slug,
            name: c.name,
            ...(await liveMetrics(ctx, c.org_id, from, to)),
            members: c.members,
            repos: c.repos,
            last_ingest_at: c.last_ingest_at,
          };
        }),
      );
      return { orgs };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/health",
    errorShape: "api",
    handler: async (ctx) => {
      const p = await anyRole(ctx);
      const orgs = await db.withPlatform(ctx.stores, (tx) => operationalCounts(tx, healthScope(p)));
      const deployment = await db.withPlatform(ctx.stores, async (tx) => {
        const r = await sql<{ queue_depth: string; failed_jobs: string }>`
          SELECT count(*) FILTER (WHERE status IN ('queued', 'running')) AS queue_depth,
                 count(*) FILTER (WHERE status = 'failed') AS failed_jobs
          FROM jobs WHERE org_id IS NULL`.execute(tx);
        return {
          queue_depth: Number(r.rows[0]?.queue_depth ?? 0),
          failed_jobs: Number(r.rows[0]?.failed_jobs ?? 0),
        };
      });
      return { orgs, deployment: { ...deployment, facts_sync_lag_seconds: await factsLag(ctx) } };
    },
  });

  // ---- OIDC providers ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/oidc-providers",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const rows = await tx.selectFrom("oidc_providers").select(PROVIDER_COLUMNS).orderBy("id").execute();
        return { items: rows.map(presentProvider) };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/oidc-providers",
    errorShape: "api",
    schema: { body: providerCreate },
    handler: async (ctx, { body }) => {
      const p = await setupRoles(ctx);
      checkIssuer(ctx, body.issuer_url);
      const { config } = ctx.stores;
      const created = await conflictOnDuplicate(
        () =>
          db.withPlatform(ctx.stores, async (tx) => {
            await tx
              .insertInto("oidc_providers")
              .values({
                id: body.id,
                name: body.name,
                issuer_url: body.issuer_url,
                client_id: body.client_id,
                client_secret_enc:
                  body.client_secret === undefined
                    ? null
                    : Buffer.from(crypto.seal(config, new TextEncoder().encode(body.client_secret))),
                ...(body.scopes === undefined ? {} : { scopes: body.scopes }),
                ...(body.email_claim === undefined ? {} : { email_claim: body.email_claim }),
                ...(body.trust_email === undefined ? {} : { trust_email: body.trust_email }),
              })
              .execute();
            await audit.record(tx, null, actorOf(p), "oidc_provider.create", body.id, {
              name: body.name,
              issuer_url: body.issuer_url,
              has_secret: body.client_secret !== undefined,
            });
            const row = await tx
              .selectFrom("oidc_providers")
              .select(PROVIDER_COLUMNS)
              .where("id", "=", body.id)
              .executeTakeFirstOrThrow();
            return presentProvider(row);
          }),
        "an OIDC provider with this id already exists",
      );
      return { status: 201, body: created };
    },
  });

  defineRoute(app, {
    method: "PATCH",
    url: "/v1/platform/oidc-providers/:id",
    errorShape: "api",
    schema: { params: providerParams, body: providerPatch },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      checkIssuer(ctx, body.issuer_url);
      const { client_secret, ...rest } = body;
      if (
        params.id === "entra-default" &&
        (client_secret !== undefined || rest.issuer_url !== undefined || rest.client_id !== undefined)
      ) {
        throw AppError.invalidRequest(
          "the issuer, client id and secret of entra-default come from the ENTRA_* variables",
        );
      }
      return db.withPlatform(ctx.stores, async (tx) => {
        const have = await tx
          .selectFrom("oidc_providers")
          .select(PROVIDER_COLUMNS)
          .where("id", "=", params.id)
          .forUpdate()
          .executeTakeFirst();
        if (have === undefined) {
          throw AppError.notFound("OIDC provider not found");
        }
        // only what differs is written and audited
        const changed = Object.entries(rest).filter(([k, v]) => Reflect.get(have, k) !== v);
        const identityChanged = changed.some(([k]) => k === "issuer_url" || k === "client_id");
        // a sealed secret belongs to one issuer and client: when either changes, the stored secret goes unless a new one comes along
        const drop = identityChanged && client_secret === undefined && have.client_secret_enc !== null;
        const set = {
          ...Object.fromEntries(changed),
          ...(client_secret === undefined
            ? drop
              ? { client_secret_enc: null }
              : {}
            : {
                client_secret_enc:
                  client_secret === null
                    ? null
                    : Buffer.from(crypto.seal(ctx.stores.config, new TextEncoder().encode(client_secret))),
              }),
        };
        if (Object.keys(set).length > 0) {
          await tx.updateTable("oidc_providers").set(set).where("id", "=", params.id).execute();
          await audit.record(tx, null, actorOf(p), "oidc_provider.update", params.id, {
            changed: changed.map(([k]) => k),
            secret_changed: client_secret !== undefined,
            secret_dropped: drop,
          });
        }
        const row = await tx
          .selectFrom("oidc_providers")
          .select(PROVIDER_COLUMNS)
          .where("id", "=", params.id)
          .executeTakeFirstOrThrow();
        return presentProvider(row);
      });
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/platform/oidc-providers/:id",
    errorShape: "api",
    schema: { params: providerParams },
    handler: async (ctx, { params }) => {
      const p = await setupRoles(ctx);
      await db.withPlatform(ctx.stores, async (tx) => {
        const have = await tx
          .selectFrom("oidc_providers")
          .select("id")
          .where("id", "=", params.id)
          .executeTakeFirst();
        if (have === undefined) {
          throw AppError.notFound("OIDC provider not found");
        }
        if (params.id === "entra-default") {
          throw AppError.conflict("entra-default is made from the ENTRA_* variables and cannot be removed");
        }
        const used = await tx
          .selectFrom("orgs")
          .select("slug")
          .where("oidc_provider_id", "=", params.id)
          .execute();
        if (used.length > 0) {
          throw AppError.conflict(`used by org ${used.map((o) => o.slug).join(", ")}`);
        }
        await tx.deleteFrom("oidc_providers").where("id", "=", params.id).execute();
        await audit.record(tx, null, actorOf(p), "oidc_provider.delete", params.id, {});
      });
      return { status: 204, body: Buffer.alloc(0) };
    },
  });

  // ---- deployment-wide agent identities ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/agent-identities",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const rows = await tx
          .selectFrom("agent_identities")
          .select(["id", "match_kind", "pattern", "agent", "source", "enabled"])
          .where("org_id", "is", null)
          .orderBy("agent")
          .orderBy("match_kind")
          .orderBy("pattern")
          .execute();
        return { items: rows.map((r) => ({ ...r, scope: "deployment" })) };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/agent-identities",
    errorShape: "api",
    schema: { body: agentBody },
    handler: async (ctx, { body }) => {
      const p = await setupRoles(ctx);
      return conflictOnDuplicate(
        () =>
          db.withPlatform(ctx.stores, async (tx) => {
            const taken = await tx
              .selectFrom("agent_identities")
              .select("id")
              .where("org_id", "is", null)
              .where("match_kind", "=", body.match_kind)
              .where(sql<boolean>`lower(pattern) = ${body.pattern.toLowerCase()}`)
              .executeTakeFirst();
            if (taken !== undefined) {
              throw AppError.conflict("this agent identity already exists");
            }
            const id = newId();
            await tx
              .insertInto("agent_identities")
              .values({ id, org_id: null, ...body, source: "manual" })
              .execute();
            await audit.record(tx, null, actorOf(p), "agent_identity.create", id, { ...body });
            return {
              status: 201,
              body: { id, ...body, source: "manual", enabled: true, scope: "deployment" },
            };
          }),
        "this agent identity already exists",
      );
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/platform/agent-identities/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const p = await setupRoles(ctx);
      await db.withPlatform(ctx.stores, async (tx) => {
        const row = await tx
          .selectFrom("agent_identities")
          .select(["id", "match_kind", "pattern", "agent"])
          .where("id", "=", params.id)
          .where("org_id", "is", null)
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("agent identity not found");
        }
        await tx
          .deleteFrom("org_disabled_agent_identities")
          .where("agent_identity_id", "=", row.id)
          .execute();
        await tx.deleteFrom("agent_identities").where("id", "=", row.id).execute();
        await audit.record(tx, null, actorOf(p), "agent_identity.delete", row.id, {
          match_kind: row.match_kind,
          pattern: row.pattern,
          agent: row.agent,
        });
      });
      return { status: 204, body: Buffer.alloc(0) };
    },
  });

  // ---- OTel sources (ADM-009, OTL-014) ----
  const SOURCE_COLUMNS = [
    "service_name",
    "status",
    "first_seen_at",
    "onboarded_at",
    "replayed_at",
    "allow_list",
    "person_attribute",
    "cost_source",
  ] as const;
  const presentSource = (r: {
    service_name: string;
    status: string;
    first_seen_at: Date;
    onboarded_at: Date | null;
    replayed_at: Date | null;
    allow_list: unknown;
    person_attribute: string | null;
    cost_source: string | null;
  }) => ({
    service_name: r.service_name,
    status: r.status,
    first_seen_at: r.first_seen_at.toISOString(),
    onboarded_at: iso(r.onboarded_at),
    replayed_at: iso(r.replayed_at),
    allow_list: r.allow_list,
    person_attribute: r.person_attribute,
    cost_source: r.cost_source,
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/otel-sources",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const rows = await tx
          .selectFrom("otel_sources")
          .select(SOURCE_COLUMNS)
          .orderBy("service_name")
          .execute();
        return { items: rows.map(presentSource) };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/otel-sources/:service_name/onboard",
    errorShape: "api",
    schema: { params: serviceParams, body: onboardBody },
    handler: async (ctx, { params, body }) => {
      const p = await setupRoles(ctx);
      const allow = checkAllowList(body.allow_list);
      checkKey(body.person_attribute);
      const now = ctx.stores.clock.now();
      return db.withPlatform(ctx.stores, async (tx) => {
        const have = await tx
          .selectFrom("otel_sources")
          .select("service_name")
          .where("service_name", "=", params.service_name)
          .executeTakeFirst();
        if (have === undefined) {
          throw AppError.notFound("no such OTel source: it appears once the collector has seen it");
        }
        // the replay job is deduplicated by service name: a second onboarding while it is queued or running would change the
        // allow-list the replay reads and queue nothing, so it is refused until the replay has finished
        if ((await activeJob(tx, "otel_quarantine_replay", "service_name", params.service_name)) !== null) {
          throw AppError.conflict(
            "the replay of this source is still queued or running: onboard again when it has finished",
          );
        }
        await tx
          .updateTable("otel_sources")
          .set({
            status: "onboarded",
            onboarded_at: now,
            allow_list: sql`${JSON.stringify(allow)}::jsonb`,
            person_attribute: body.person_attribute,
            cost_source: body.cost_source,
          })
          .where("service_name", "=", params.service_name)
          .execute();
        await jobs.enqueue(tx, null, jobs.newJob.otelQuarantineReplay(params.service_name), now);
        await audit.record(tx, null, actorOf(p), "otel_source.onboard", params.service_name, {
          person_attribute: body.person_attribute,
          cost_source: body.cost_source,
        });
        const row = await tx
          .selectFrom("otel_sources")
          .select(SOURCE_COLUMNS)
          .where("service_name", "=", params.service_name)
          .executeTakeFirstOrThrow();
        return { ...presentSource(row), collector_snippet: collectorSnippet(params.service_name, allow) };
      });
    },
  });

  // ---- erasure (G37 item 6) ----
  const ERASE_COLUMNS = [
    "id",
    "org_id",
    "person_id",
    "mode",
    "scope",
    "status",
    "trigger",
    "requested_by",
    "created_at",
    "completed_at",
    "report",
  ] as const;
  const presentErasure = (r: {
    id: Uuid;
    org_id: Uuid;
    person_id: Uuid;
    mode: string;
    scope: string;
    status: string;
    trigger: string;
    requested_by: Uuid | null;
    created_at: Date;
    completed_at: Date | null;
    report: unknown;
  }) => ({
    id: r.id,
    org_id: r.org_id,
    person_id: r.person_id,
    mode: r.mode,
    scope: r.scope,
    status: r.status,
    trigger: r.trigger,
    requested_by: r.requested_by,
    created_at: r.created_at.toISOString(),
    completed_at: iso(r.completed_at),
    report: r.report,
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/erasure-requests",
    errorShape: "api",
    schema: { query: eraseQuery },
    handler: async (ctx, { query }) => {
      await superuserOnly(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        let q = tx.selectFrom("erasure_requests").select(ERASE_COLUMNS);
        if (query.status !== undefined) {
          q = q.where("status", "=", query.status);
        }
        const rows = await q.orderBy("created_at", "desc").orderBy("id", "desc").limit(500).execute();
        return { items: rows.map(presentErasure) };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/erasure-requests/:id/approve",
    errorShape: "api",
    schema: { params: eraseParams },
    handler: async (ctx, { params }) => {
      const p = await superuserOnly(ctx);
      const now = ctx.stores.clock.now();
      return db.withPlatform(ctx.stores, async (tx) => {
        const r = await tx
          .selectFrom("erasure_requests")
          .select(["id", "org_id", "status"])
          .where("id", "=", params.id)
          .forUpdate()
          .executeTakeFirst();
        if (r === undefined) {
          throw AppError.notFound("erasure request not found");
        }
        if (r.status !== "awaiting_platform") {
          throw AppError.conflict(`the request is ${r.status}, not awaiting approval`);
        }
        await tx.updateTable("erasure_requests").set({ status: "queued" }).where("id", "=", r.id).execute();
        await jobs.enqueue(tx, r.org_id, jobs.newJob.personErasure(r.id), now);
        await audit.record(tx, null, actorOf(p), "erasure.approve", r.id, { org_id: r.org_id });
        const row = await tx
          .selectFrom("erasure_requests")
          .select(ERASE_COLUMNS)
          .where("id", "=", r.id)
          .executeTakeFirstOrThrow();
        return presentErasure(row);
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/erasure-requests/:id/reject",
    errorShape: "api",
    schema: { params: eraseParams, body: rejectBody },
    handler: async (ctx, { params, body }) => {
      const p = await superuserOnly(ctx);
      const now = ctx.stores.clock.now();
      return db.withPlatform(ctx.stores, async (tx) => {
        const r = await tx
          .selectFrom("erasure_requests")
          .select(["id", "org_id", "status"])
          .where("id", "=", params.id)
          .forUpdate()
          .executeTakeFirst();
        if (r === undefined) {
          throw AppError.notFound("erasure request not found");
        }
        if (r.status !== "awaiting_platform") {
          throw AppError.conflict(`the request is ${r.status}, not awaiting approval`);
        }
        // erasure_requests.status has no `rejected` value (docs/questions/T47-q1.md): a rejected request is `failed` with the reason in its report
        await tx
          .updateTable("erasure_requests")
          .set({
            status: "failed",
            completed_at: now,
            report: sql`${JSON.stringify({ rejected: true, reason: body.reason ?? null })}::jsonb`,
          })
          .where("id", "=", r.id)
          .execute();
        await audit.record(tx, null, actorOf(p), "erasure.reject", r.id, {
          org_id: r.org_id,
          reason: body.reason ?? null,
        });
        const row = await tx
          .selectFrom("erasure_requests")
          .select(ERASE_COLUMNS)
          .where("id", "=", r.id)
          .executeTakeFirstOrThrow();
        return presentErasure(row);
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/erasure",
    errorShape: "api",
    schema: { body: eraseStart },
    handler: async (ctx, { body }) => {
      const p = await superuserOnly(ctx);
      const now = ctx.stores.clock.now();
      return db.withPlatform(ctx.stores, async (tx) => {
        const person = await tx
          .selectFrom("people")
          .select("id")
          .where("id", "=", body.person_id)
          .executeTakeFirst();
        if (person === undefined) {
          throw AppError.notFound("person not found");
        }
        // the request row needs an org: the person's home org, else the default org (T41 runs scope `all` in `withPlatform`)
        const home = await tx
          .selectFrom("org_memberships")
          .select("org_id")
          .where("person_id", "=", person.id)
          .where("is_home", "=", true)
          .executeTakeFirst();
        const org_id = home?.org_id ?? ctx.state.config.default_org_id;
        const id = newId();
        await tx
          .insertInto("erasure_requests")
          .values({
            id,
            org_id,
            person_id: person.id,
            mode: body.mode,
            scope: "all",
            status: "queued",
            trigger: "admin",
            requested_by: actorOf(p),
          })
          .execute();
        await jobs.enqueue(tx, org_id, jobs.newJob.personErasure(id), now);
        await audit.record(tx, null, actorOf(p), "erasure.start", id, {
          person_id: person.id,
          mode: body.mode,
          org_id,
        });
        return { status: 201, body: { id, status: "queued" } };
      });
    },
  });

  // ---- email domain claims (T48, 09 section 10.8 TS31 item 1; the one exception to T47's ownership of this file) ----------

  const claimParams = z.object({ domain: z.string().trim().toLowerCase().max(253) });
  // a page is `limit` claims (default 200, at most 500) in domain order; `next` is the cursor for `after`, null at the end
  const claimQuery = z.object({
    status: z.enum(["pending", "approved"]).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    after: z.string().max(253).optional(),
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/email-domain-claims",
    errorShape: "api",
    schema: { query: claimQuery },
    handler: async (ctx, { query }) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        let q = tx
          .selectFrom("org_email_domains as d")
          .innerJoin("orgs as o", "o.id", "d.org_id")
          .select([
            "d.domain",
            "d.status",
            "d.org_id",
            "o.slug as org_slug",
            "o.name as org_name",
            "d.requested_by",
            "d.decided_by",
            "d.decided_at",
            "d.updated_at",
          ])
          .orderBy("d.domain")
          .limit(query.limit + 1);
        if (query.status !== undefined) {
          q = q.where("d.status", "=", query.status);
        }
        if (query.after !== undefined) {
          q = q.where("d.domain", ">", query.after);
        }
        const fetched = await q.execute();
        const rows = fetched.slice(0, query.limit);
        return {
          next: fetched.length > query.limit ? (rows.at(-1)?.domain ?? null) : null,
          items: rows.map((r) => ({
            domain: r.domain,
            status: r.status,
            org_id: r.org_id,
            org_slug: r.org_slug,
            org_name: r.org_name,
            requested_by: r.requested_by,
            decided_by: r.decided_by,
            decided_at: r.decided_at?.toISOString() ?? null,
            updated_at: r.updated_at.toISOString(),
          })),
        };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/email-domain-claims/:domain/approve",
    errorShape: "api",
    schema: { params: claimParams },
    handler: async (ctx, { params }) => {
      const p = await setupRoles(ctx);
      const now = ctx.stores.clock.now();
      return db.withPlatform(ctx.stores, async (tx) => {
        const row = await tx
          .selectFrom("org_email_domains")
          .select(["org_id", "status"])
          .where("domain", "=", params.domain)
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("no such claim");
        }
        if (row.status !== "approved") {
          await tx
            .updateTable("org_email_domains")
            .set({ status: "approved", decided_by: actorOf(p), decided_at: now })
            .where("domain", "=", params.domain)
            .execute();
          await audit.record(tx, null, actorOf(p), "email_domain.approve", params.domain, {
            org_id: row.org_id,
          });
        }
        return { domain: params.domain, status: "approved", org_id: row.org_id };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/platform/email-domain-claims/:domain/reject",
    errorShape: "api",
    schema: { params: claimParams },
    handler: async (ctx, { params }) => {
      const p = await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const row = await tx
          .selectFrom("org_email_domains")
          .select(["org_id", "status"])
          .where("domain", "=", params.domain)
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("no such claim");
        }
        // the row goes, so the domain is free for any org again
        await tx.deleteFrom("org_email_domains").where("domain", "=", params.domain).execute();
        await audit.record(tx, null, actorOf(p), "email_domain.reject", params.domain, {
          org_id: row.org_id,
          was: row.status,
        });
        return { domain: params.domain, status: "rejected", org_id: row.org_id };
      });
    },
  });

  // ---- email-code kill switch (ADM1) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/platform/auth/email-code",
    errorShape: "api",
    handler: async (ctx) => {
      await setupRoles(ctx);
      return db.withPlatform(ctx.stores, (tx) => emailCode.platformSwitch(ctx.stores, tx));
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/platform/auth/email-code",
    errorShape: "api",
    schema: { body: z.object({ enabled: z.boolean() }) },
    handler: async (ctx, { body }) => {
      const p = await setupRoles(ctx);
      return db.withPlatform(ctx.stores, async (tx) => {
        const before = await emailCode.platformSwitch(ctx.stores, tx);
        if (before.enabled !== body.enabled) {
          await tx
            .insertInto("deployment_settings")
            .values({
              key: emailCode.PLATFORM_KEY,
              value: sql`${JSON.stringify(body.enabled)}::jsonb`,
              locked: false,
            })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: sql`excluded.value` }))
            .execute();
          await audit.record(tx, null, actorOf(p), "auth.email_code_platform", emailCode.PLATFORM_KEY, {
            old: before.enabled,
            new: body.enabled,
          });
        }
        return emailCode.platformSwitch(ctx.stores, tx);
      });
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
