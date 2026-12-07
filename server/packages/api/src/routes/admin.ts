// Owned by T40 (09 section 4.2, 10 F1, G13, G26 item 4, G34 items 9 and 10, G36 items 1, 12 and 14, G37 item 2).
// The org admin API: settings, agent identities, repo aliases, the identity queue, people search, roles and team
// managers, team parents, the prompt exclusion preview, the audit log and production-signal configuration. Every route
// declares `requireOrgAdmin`; every mutation writes exactly one `audit_log` row in its own transaction (PRV-018, RET-001).
// The settings routes also accept an org key with `admin:settings` (the audit actor is then NULL and the key id goes
// into `details.api_key_id`, because `audit_log.actor_person_id` references `people`; docs/questions/T40-q2.md).
// `validateSetting` is exported for T47's deployment values. Keep `routes` and `onStartup` exported.
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import {
  AppError,
  audit,
  db,
  exclusion,
  jobs,
  jsonText,
  newId,
  personId,
  policy,
  principalId,
  productionConfig,
  retention,
  seatCosts,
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
import { defineRoute, org, requireOrgAdmin, type RequestCtx } from "../route.js";

const EMPTY = Buffer.alloc(0);
const MAX_PEOPLE = 20;
const MAX_PATTERNS = 200;
const MAX_AUDIT_PAGE = 500;
const QUEUE_LIMIT = 500;
const DEFAULT_AUDIT_PAGE = 100;

// ---- settings validation (T40 "Validation per settings key") -----------------------------------------------------------

const positiveInt = z.int().min(1);
const stringList = z.array(z.string().min(1));
const SETTING_SCHEMAS: Record<string, z.ZodType> = {
  per_person_views: z.boolean(),
  "privacy.admin_access_requires_reason": z.boolean(),
  "privacy.per_line_agent_visible": z.boolean(),
  min_team_size: positiveInt,
  untracked_grace_hours: positiveInt,
  late_note_reconcile_days: positiveInt,
  github_backfill_days: positiveInt,
  personal_key_days: positiveInt,
  "retention_days.transcripts": positiveInt.nullable(),
  "retention_days.review_bodies": positiveInt.nullable(),
  "retention_days.raw_uploads": positiveInt.nullable(),
  "retention_days.quarantine": positiveInt.nullable(),
  leaver_processing_days: z.int().min(1).max(60).nullable(),
  low_coverage_threshold: z.number().min(0).max(1),
  production_environments: stringList,
  prompt_exclusion_patterns: z.array(z.string().min(1).max(2048)).max(200),
  pending_upload_hold_days: z.int().min(0).max(60),
  pending_upload_quota_mb: z.int().min(1).max(10_000),
  join_request_retry_days: z.int().min(1).max(365),
  cost_allocation_days: z.int().min(7).max(400),
  unlanded_settle_days: z.int().min(1).max(90),
  "auth.email_code_enabled": z.boolean(),
  "github.identity_pat_enabled": z.boolean(),
};

/**
 * Rejects with `AppError.invalidRequest` when `value` is not valid for the settings `key` (09 section 10 G36 item 14).
 * Async because the validators of the production providers shell out; T47 reuses it for deployment values.
 */
export function validateSetting(key: string, value: JsonValue): Promise<void> {
  try {
    checkSetting(key, value);
    return Promise.resolve();
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : AppError.internal(e));
  }
}

function checkSetting(key: string, value: JsonValue): void {
  if (key === "seat_costs") {
    seatCosts.validate(value);
    return;
  }
  const schema = Object.hasOwn(SETTING_SCHEMAS, key) ? SETTING_SCHEMAS[key] : undefined;
  if (schema === undefined) {
    throw AppError.notFound(`unknown setting ${key}`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw AppError.invalidRequest(`${key}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  if (key === "prompt_exclusion_patterns") {
    // every pattern must compile with the ingest matcher (09 section 10 G5)
    new exclusion.ExclusionMatcher(stringList.parse(value));
  }
}

// ---- helpers -----------------------------------------------------------------------------------------------------------

const idParams = z.object({ id: z.uuid() });
const keyParams = z.object({ key: z.string().min(1).max(100) });

/** The audit actor of a principal: a person, or NULL for an org key (its id goes into the details). */
function actorOf(p: Principal): { actor: Uuid | null; via: Record<string, JsonValue> } {
  return p.kind === "service"
    ? { actor: null, via: { api_key_id: principalId(p) } }
    : { actor: personId(p), via: {} };
}

/**
 * A platform superuser of `org_id`: the same rule as `requireOrgAdmin` in `route.ts` (an org context via the platform, or
 * a superuser grant covering the org while `PLATFORM_DATA_ACCESS` is `full`).
 */
function isSuperuserOf(ctx: RequestCtx, p: Principal, org_id: Uuid): boolean {
  return (
    p.kind === "user" &&
    ((p.org?.via.kind === "platform" && p.org.via.role === "superuser") ||
      (ctx.state.config.platform_data_access === "full" &&
        p.platform.some((g) => g.role === "superuser" && (g.org_ids === null || g.org_ids.includes(org_id)))))
  );
}

/**
 * PRV2: the actor the reason step constrains must not be able to switch it off for free. Changing or resetting
 * `privacy.admin_access_requires_reason` needs an all-people access window (so the change is tied to a stated reason)
 * and a signed-in person, not an org key.
 */
function guardReasonSetting(p: Principal, org_id: Uuid, key: string): void {
  if (key !== "privacy.admin_access_requires_reason") {
    return;
  }
  if (p.kind !== "user") {
    throw AppError.forbidden("this setting is changed by a signed-in org admin");
  }
  if (policy.reasonRequired(p, org_id, null)) {
    throw policy.reasonRequiredError();
  }
}

function sameJson(a: JsonValue, b: JsonValue): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(v: JsonValue): JsonValue {
  if (Array.isArray(v)) {
    return v.map(canonical);
  }
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k): [string, JsonValue] => [k, canonical(v[k] ?? null)]),
    );
  }
  return v;
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && Reflect.get(e, "code") === "23505";
}

async function conflictOnDuplicate<T>(run: () => Promise<T>, message: string): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw AppError.conflict(message);
    }
    throw e;
  }
}

/** A member of the request org (any role). */
async function isMember(tx: Tx, org_id: Uuid, person: Uuid): Promise<boolean> {
  const row = await tx
    .selectFrom("org_memberships")
    .select("person_id")
    .where("org_id", "=", org_id)
    .where("person_id", "=", person)
    .executeTakeFirst();
  return row !== undefined;
}

async function requireTeam(tx: Tx, org_id: Uuid, id: Uuid): Promise<void> {
  const t = await tx
    .selectFrom("teams")
    .select("id")
    .where("org_id", "=", org_id)
    .where("id", "=", id)
    .executeTakeFirst();
  if (t === undefined) {
    throw AppError.notFound("team not found");
  }
}

function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const TS_US = sql<string>`to_char(a.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// ---- settings storage --------------------------------------------------------------------------------------------------

/** What the org row stores for `key`: list settings keep `{add, remove}` against the deployment list (G34 item 9). */
async function storedValue(tx: Tx, key: string, value: JsonValue): Promise<JsonValue> {
  if (key !== "prompt_exclusion_patterns") {
    return value;
  }
  const deployment = await tx
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  const base = stringList.parse(deployment === undefined ? [] : toJsonValue(deployment.value));
  const wanted = stringList.parse(value);
  return {
    add: wanted.filter((p) => !base.includes(p)),
    remove: base.filter((p) => !wanted.includes(p)),
  };
}

function knownKey(key: string): void {
  if (!settings.KNOWN_KEYS.includes(key)) {
    throw AppError.notFound(`unknown setting ${key}`);
  }
}

function defaultOf(key: string): JsonValue {
  const d = settings.defaultFor(key);
  if (d === undefined) {
    throw AppError.notFound(`unknown setting ${key}`);
  }
  return d;
}

// ---- bodies ------------------------------------------------------------------------------------------------------------

const settingBody = z.object({ value: z.json() });
const agentBody = z.object({
  match_kind: z.enum(["author_email", "committer_email", "login", "trailer"]),
  pattern: z.string().trim().min(1).max(500),
  agent: z.string().trim().min(1).max(100),
});
const aliasBody = z.object({ url: z.string().trim().min(1).max(2048), repo_id: z.uuid() });
const aliasParams = z.object({ url_key: z.string().min(1).max(2048) });
const resolveBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email"), email: z.string().min(3).max(320), person_id: z.uuid() }),
  z.object({
    kind: z.literal("github"),
    github_user_id: z.string().regex(/^\d{1,18}$/),
    person_id: z.uuid(),
  }),
]);
const peopleQuery = z.object({ q: z.string().max(200).default("") });
const previewBody = z.object({ patterns: z.array(z.string().min(1).max(2048)).max(MAX_PATTERNS) });
const parentBody = z.object({ parent_team_id: z.uuid().nullable() });
const roleBody = z.object({ role: z.enum(["member", "manager", "admin"]).nullable() });
const managerBody = z.object({ person_id: z.uuid() });
const managerParams = z.object({ id: z.uuid(), person_id: z.uuid() });
const auditQuery = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  action: z.string().min(1).max(200).optional(),
  actor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_AUDIT_PAGE).default(DEFAULT_AUDIT_PAGE),
  cursor: z.string().max(500).optional(),
});
const cursorSchema = z.object({ at: z.iso.datetime({ offset: true }), id: z.uuid() });
const productionBody = z.object({
  repo_id: z.uuid().nullable(),
  provider: z.string().min(1).max(50),
  params: z.record(z.string(), z.unknown()).default({}),
});

// ---- routes ------------------------------------------------------------------------------------------------------------

export function routes(app: FastifyInstance): void {
  // ---- settings (ADM-002, PRV-002, RET-001, RET-012, PRV-018) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/settings",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const items = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const out: { key: string; value: JsonValue; source: string; locked: boolean }[] = [];
        for (const key of settings.KNOWN_KEYS) {
          const r = await settings.get(tx, o.org_id, key);
          out.push({ key, value: r.value, source: r.source, locked: r.locked });
        }
        return out;
      });
      return { items };
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/settings/:key",
    errorShape: "api",
    schema: { params: keyParams },
    handler: async (ctx, { params }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      knownKey(params.key);
      const r = await db.withOrg(ctx.stores, o.org_id, (tx) => settings.get(tx, o.org_id, params.key));
      return { key: params.key, value: r.value, default: defaultOf(params.key) };
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/settings/:key",
    errorShape: "api",
    schema: { params: keyParams, body: settingBody },
    handler: async (ctx, { params, body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      knownKey(params.key);
      const value = toJsonValue(body.value);
      await validateSetting(params.key, value);
      guardReasonSetting(p, o.org_id, params.key);
      // ADM1: a finite transcript retention is audited with the dry-run count of the moment it is saved
      const dry_run =
        params.key === "retention_days.transcripts" && typeof value === "number"
          ? {
              dry_run_events: await retention.countTranscriptsOlderThan(
                ctx.stores,
                o.org_id,
                retention.cutoffFor(ctx.stores.clock.now(), value),
              ),
            }
          : {};
      const { actor, via } = actorOf(p);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const before = await settings.get(tx, o.org_id, params.key);
        if (before.locked) {
          throw AppError.coded(409, "setting_locked", `${params.key} is set for the whole deployment`);
        }
        if (!(before.source === "org" && sameJson(before.value, value))) {
          await tx
            .insertInto("settings")
            .values({
              org_id: o.org_id,
              key: params.key,
              value: sql`${jsonText(await storedValue(tx, params.key, value))}::jsonb`,
              updated_by: actor,
            })
            .onConflict((oc) =>
              oc
                .columns(["org_id", "key"])
                .doUpdateSet({ value: sql`excluded.value`, updated_by: sql`excluded.updated_by` }),
            )
            .execute();
          await audit.record(tx, o.org_id, actor, `settings.${params.key}`, params.key, {
            old: before.value,
            new: value,
            ...dry_run,
            ...via,
          });
        }
        return { key: params.key, value, default: defaultOf(params.key) };
      });
    },
  });

  // ADM1: the dry run behind the confirmation of a finite transcript retention. It counts what the next
  // `retention_enforce` run would delete (the same selection, `retention.countTranscriptsOlderThan`) and changes nothing.
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/retention/transcripts/preview",
    errorShape: "api",
    schema: { query: z.object({ days: z.coerce.number().int().min(1).max(36_500) }) },
    handler: async (ctx, { query }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const cutoff = retention.cutoffFor(ctx.stores.clock.now(), query.days);
      const events = await retention.countTranscriptsOlderThan(ctx.stores, o.org_id, cutoff);
      return { days: query.days, cutoff: cutoff.toISOString(), events };
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/settings/:key",
    errorShape: "api",
    schema: { params: keyParams },
    handler: async (ctx, { params }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      knownKey(params.key);
      guardReasonSetting(p, o.org_id, params.key);
      const { actor, via } = actorOf(p);
      await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const before = await settings.get(tx, o.org_id, params.key);
        if (before.locked) {
          throw AppError.coded(409, "setting_locked", `${params.key} is set for the whole deployment`);
        }
        const gone = await tx
          .deleteFrom("settings")
          .where("org_id", "=", o.org_id)
          .where("key", "=", params.key)
          .executeTakeFirst();
        if (gone.numDeletedRows > 0n) {
          await audit.record(tx, o.org_id, actor, `settings.${params.key}`, params.key, {
            old: before.value,
            new: null,
            ...via,
          });
        }
      });
      return { status: 204, body: EMPTY };
    },
  });

  // ---- agent identities (ADM-003, D43) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/agent-identities",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const items = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const rows = await tx
          .selectFrom("agent_identities as a")
          .leftJoin("org_disabled_agent_identities as d", (j) =>
            j.onRef("d.agent_identity_id", "=", "a.id").on("d.org_id", "=", o.org_id),
          )
          .select(["a.id", "a.match_kind", "a.pattern", "a.agent", "a.source", "a.enabled", "a.org_id"])
          .select("d.agent_identity_id as disabled_here")
          .where((eb) => eb.or([eb("a.org_id", "is", null), eb("a.org_id", "=", o.org_id)]))
          .orderBy("a.agent")
          .orderBy("a.match_kind")
          .orderBy("a.pattern")
          .execute();
        return rows.map((r) => ({
          id: r.id,
          match_kind: r.match_kind,
          pattern: r.pattern,
          agent: r.agent,
          source: r.source,
          enabled: r.enabled && r.disabled_here === null,
          scope: r.org_id === null ? "deployment" : "org",
        }));
      });
      return { items };
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/agent-identities",
    errorShape: "api",
    schema: { body: agentBody },
    handler: async (ctx, { body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const created = await conflictOnDuplicate(
        () =>
          db.withOrg(ctx.stores, o.org_id, async (tx) => {
            const taken = await tx
              .selectFrom("agent_identities")
              .select("id")
              .where("org_id", "=", o.org_id)
              .where("match_kind", "=", body.match_kind)
              .where(sql<boolean>`lower(pattern) = ${body.pattern.toLowerCase()}`)
              .executeTakeFirst();
            if (taken !== undefined) {
              throw AppError.conflict("this agent identity already exists");
            }
            const id = newId();
            await tx
              .insertInto("agent_identities")
              .values({
                id,
                org_id: o.org_id,
                match_kind: body.match_kind,
                pattern: body.pattern,
                agent: body.agent,
                source: "manual",
              })
              .execute();
            await audit.record(tx, o.org_id, personId(p), "agent_identity.create", id, {
              match_kind: body.match_kind,
              pattern: body.pattern,
              agent: body.agent,
            });
            return { id, ...body, source: "manual", enabled: true, scope: "org" };
          }),
        "this agent identity already exists",
      );
      return { status: 201, body: created };
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/agent-identities/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const row = await tx
          .selectFrom("agent_identities")
          .select(["id", "org_id", "source", "match_kind", "pattern", "agent"])
          .where("id", "=", params.id)
          .where((eb) => eb.or([eb("org_id", "is", null), eb("org_id", "=", o.org_id)]))
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("agent identity not found");
        }
        const details = { match_kind: row.match_kind, pattern: row.pattern, agent: row.agent };
        if (row.org_id === null) {
          // a deployment-wide row is never changed or deleted: the org just stops using it
          const added = await tx
            .insertInto("org_disabled_agent_identities")
            .values({ org_id: o.org_id, agent_identity_id: row.id })
            .onConflict((oc) => oc.columns(["org_id", "agent_identity_id"]).doNothing())
            .executeTakeFirst();
          if ((added.numInsertedOrUpdatedRows ?? 0n) > 0n) {
            await audit.record(tx, o.org_id, personId(p), "agent_identity.disable", row.id, details);
          }
          return { id: row.id, result: "disabled" };
        }
        await tx
          .deleteFrom("agent_identities")
          .where("id", "=", row.id)
          .where("org_id", "=", o.org_id)
          .execute();
        await audit.record(tx, o.org_id, personId(p), "agent_identity.delete", row.id, details);
        return { id: row.id, result: "deleted" };
      });
    },
  });

  // ---- repo aliases (ADM-004, D53) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/repo-aliases",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const items = await db.withOrg(ctx.stores, o.org_id, (tx) =>
        tx
          .selectFrom("repo_aliases as a")
          .innerJoin("repos as r", "r.id", "a.repo_id")
          .select(["a.url_key", "a.repo_id", "r.full_name as repo_full_name", "a.source"])
          .where("a.org_id", "=", o.org_id)
          .orderBy("a.url_key")
          .execute(),
      );
      return { items };
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/repo-aliases",
    errorShape: "api",
    schema: { body: aliasBody },
    handler: async (ctx, { body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const normalized = normalizeRepoUrl(body.url);
      if (normalized === null) {
        throw AppError.invalidRequest("url is not a repository URL");
      }
      const key = urlKey(normalized);
      // aliases and repo keys are unique across the whole deployment (G36 item 11): look at all orgs, read only
      const taken = await db.withPlatform(ctx.stores, async (tx) => {
        const alias = await tx
          .selectFrom("repo_aliases")
          .select("url_key")
          .where("url_key", "=", key)
          .executeTakeFirst();
        const repo = await tx.selectFrom("repos").select("id").where("url_key", "=", key).executeTakeFirst();
        return alias !== undefined || repo !== undefined;
      });
      if (taken) {
        throw AppError.conflict("this URL already names a repository or an alias");
      }
      const created = await conflictOnDuplicate(
        () =>
          db.withOrg(ctx.stores, o.org_id, async (tx) => {
            const repo = await tx
              .selectFrom("repos")
              .select("full_name")
              .where("org_id", "=", o.org_id)
              .where("id", "=", body.repo_id)
              .executeTakeFirst();
            if (repo === undefined) {
              throw AppError.notFound("repo not found");
            }
            await tx
              .insertInto("repo_aliases")
              .values({ org_id: o.org_id, url_key: key, repo_id: body.repo_id, source: "manual" })
              .execute();
            await audit.record(tx, o.org_id, personId(p), "repo_alias.create", key, {
              repo_id: body.repo_id,
            });
            return { url_key: key, repo_id: body.repo_id, repo_full_name: repo.full_name, source: "manual" };
          }),
        "this URL already names a repository or an alias",
      );
      return { status: 201, body: created };
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/repo-aliases/:url_key",
    errorShape: "api",
    schema: { params: aliasParams },
    handler: async (ctx, { params }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const row = await tx
          .selectFrom("repo_aliases")
          .select(["source", "repo_id"])
          .where("org_id", "=", o.org_id)
          .where("url_key", "=", params.url_key.toLowerCase())
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("alias not found");
        }
        if (row.source !== "manual") {
          throw AppError.conflict("only manual aliases can be removed");
        }
        await tx
          .deleteFrom("repo_aliases")
          .where("org_id", "=", o.org_id)
          .where("url_key", "=", params.url_key.toLowerCase())
          .execute();
        await audit.record(tx, o.org_id, personId(p), "repo_alias.delete", params.url_key.toLowerCase(), {
          repo_id: row.repo_id,
        });
      });
      return { status: 204, body: EMPTY };
    },
  });

  // ---- identity queue (ADM-005, GH-038, IDN-040 helpers) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/identity-queue",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        // joined in SQL (no bind per email) and capped: the most frequent emails first
        const emails = await sql<{ email: string; source: string; created_at: Date; occurrences: string }>`
          SELECT pe.email, pe.source, pe.created_at,
                 (SELECT count(*) FROM repo_commits c WHERE c.org_id = ${o.org_id} AND c.author_email = pe.email) AS occurrences
          FROM person_emails pe
          WHERE pe.email IN (SELECT q.key FROM v_identity_queue q WHERE q.org_id = ${o.org_id} AND q.kind = 'email')
          ORDER BY occurrences DESC, pe.email
          LIMIT ${QUEUE_LIMIT}`.execute(tx);
        const accounts = await sql<{ github_user_id: string; login: string; created_at: Date }>`
          SELECT g.github_user_id::text AS github_user_id, g.login, g.created_at
          FROM github_accounts g
          WHERE g.github_user_id::text IN (SELECT q.key FROM v_identity_queue q WHERE q.org_id = ${o.org_id} AND q.kind = 'github_login')
          ORDER BY g.login, g.github_user_id
          LIMIT ${QUEUE_LIMIT}`.execute(tx);
        return {
          emails: emails.rows.map((e) => ({
            email: e.email,
            source: e.source,
            first_seen_at: e.created_at.toISOString(),
            occurrences: Number(e.occurrences),
          })),
          github: accounts.rows.map((g) => ({
            github_user_id: g.github_user_id,
            login: g.login,
            first_seen_at: g.created_at.toISOString(),
          })),
        };
      });
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/identity-queue/resolve",
    errorShape: "api",
    schema: { body: resolveBody },
    handler: async (ctx, { body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const now = ctx.stores.clock.now();
      const superuser = isSuperuserOf(ctx, p, o.org_id);
      if (!superuser) {
        // deployment-wide rows: another org's data holding the same unlinked identity makes this a platform decision
        const key = body.kind === "email" ? body.email.trim().toLowerCase() : body.github_user_id;
        const seenIn = await db.withPlatform(ctx.stores, (tx) =>
          tx
            .selectFrom("v_identity_queue")
            .select("org_id")
            .where("kind", "=", body.kind === "email" ? "email" : "github_login")
            .where("key", "=", key)
            .execute(),
        );
        // only an identity of this org's own queue is told about; anything else falls through to 404 below
        const elsewhere =
          seenIn.some((r) => r.org_id === o.org_id) && seenIn.some((r) => r.org_id !== o.org_id);
        if (elsewhere) {
          throw AppError.conflict(
            "this identity also appears in another organisation's data; a platform administrator must link it",
          );
        }
      }
      await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const target = await tx
          .selectFrom("people")
          .select("id")
          .where("id", "=", body.person_id)
          .executeTakeFirst();
        if (target === undefined || !(superuser || (await isMember(tx, o.org_id, body.person_id)))) {
          throw AppError.notFound("person not found in this organisation");
        }
        let changed: { relinked_from?: Uuid } | null;
        if (body.kind === "email") {
          changed = (await resolveEmail(tx, o.org_id, body.email.trim().toLowerCase(), body.person_id))
            ? {}
            : null;
        } else {
          changed = await resolveGithub(tx, o.org_id, body.github_user_id, body.person_id, now);
        }
        if (changed !== null) {
          await audit.record(tx, o.org_id, personId(p), "identity.resolve", body.person_id, {
            kind: body.kind,
            ...(body.kind === "github" ? { github_user_id: body.github_user_id } : {}),
            ...(changed.relinked_from === undefined ? {} : { relinked_from: changed.relinked_from }),
          });
          await jobs.enqueue(
            tx,
            o.org_id,
            { kind: "identity_sync", payload: { scope: "all" }, dedupe_key: "identity:all" },
            now,
          );
        }
      });
      return { status: 204, body: EMPTY };
    },
  });

  // ---- people search (ADM-006) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/people",
    errorShape: "api",
    schema: { query: peopleQuery },
    handler: async (ctx, { query }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const like = `%${escapeLike(query.q.trim())}%`;
      const items = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const rows = await tx
          .selectFrom("people as p")
          .select(["p.id", "p.display_name", "p.primary_email"])
          .where((eb) =>
            eb.or([
              eb.exists(
                eb
                  .selectFrom("org_memberships as m")
                  .select(sql.lit(1).as("one"))
                  .whereRef("m.person_id", "=", "p.id")
                  .where("m.org_id", "=", o.org_id),
              ),
              eb.exists(
                eb
                  .selectFrom("repo_commits as c")
                  .select(sql.lit(1).as("one"))
                  .whereRef("c.author_person_id", "=", "p.id")
                  .where("c.org_id", "=", o.org_id),
              ),
            ]),
          )
          .where(
            sql<boolean>`(p.display_name ILIKE ${like} ESCAPE '\\' OR p.primary_email ILIKE ${like} ESCAPE '\\')`,
          )
          .orderBy("p.display_name")
          .orderBy("p.id")
          .limit(MAX_PEOPLE)
          .execute();
        return rows.map((r) => ({ person_id: r.id, display_name: r.display_name, email: r.primary_email }));
      });
      return { items };
    },
  });

  // ---- prompt exclusion preview (ADM-010, G26 item 4) ----
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/prompt-exclusion/preview",
    errorShape: "api",
    schema: { body: previewBody },
    handler: async (ctx, { body }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const { repos, aliases } = await db.withOrg(ctx.stores, o.org_id, async (tx) => ({
        repos: await tx
          .selectFrom("repos")
          .select(["id", "full_name", "url_normalized"])
          .where("org_id", "=", o.org_id)
          .orderBy("full_name")
          .execute(),
        aliases: await tx
          .selectFrom("repo_aliases")
          .select(["repo_id", "url_key"])
          .where("org_id", "=", o.org_id)
          .execute(),
      }));
      const items = body.patterns.map((pattern) => {
        const matcher = new exclusion.ExclusionMatcher([pattern]);
        return {
          pattern,
          repos: repos.flatMap((r) => {
            if (matcher.isExcluded(r.url_normalized)) {
              return [{ repo_id: r.id, full_name: r.full_name, via_alias: false }];
            }
            const viaAlias = aliases.some((a) => a.repo_id === r.id && matcher.isExcluded(a.url_key));
            return viaAlias ? [{ repo_id: r.id, full_name: r.full_name, via_alias: true }] : [];
          }),
        };
      });
      return { items };
    },
  });

  // ---- teams: parent and managers (ADM-014, IDN-041, D47, G13) ----
  // every team of the org, without the min_team_size rule of GET /v1/teams (ADM-014; 09 amendment TS30)
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/teams",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const items = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const rows = await tx
          .selectFrom("teams as t")
          .select(["t.id", "t.name", "t.parent_team_id", "t.parent_source", "t.source"])
          .select((eb) =>
            eb
              .selectFrom("team_members as m")
              .select((e2) => e2.fn.countAll<string>().as("n"))
              .whereRef("m.team_id", "=", "t.id")
              .as("member_count"),
          )
          .where("t.org_id", "=", o.org_id)
          .orderBy("t.name")
          .orderBy("t.id")
          .execute();
        return rows.map((r) => ({
          team_id: r.id,
          name: r.name,
          parent_team_id: r.parent_team_id,
          parent_source: r.parent_source,
          source: r.source,
          member_count: Number(r.member_count ?? 0),
        }));
      });
      return { items };
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/teams/:id/parent",
    errorShape: "api",
    schema: { params: idParams, body: parentBody },
    handler: async (ctx, { params, body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        // one lock for the whole org's tree, so two admins cannot create a cycle together
        const teams = await tx
          .selectFrom("teams")
          .select(["id", "parent_team_id", "parent_source"])
          .where("org_id", "=", o.org_id)
          .forUpdate()
          .execute();
        const byId = new Map(teams.map((t) => [t.id, t]));
        const team = byId.get(params.id);
        if (team === undefined) {
          throw AppError.notFound("team not found");
        }
        const parent = body.parent_team_id;
        if (parent !== null) {
          if (!byId.has(parent)) {
            throw AppError.notFound("parent team not found");
          }
          const seen = new Set<Uuid>();
          for (
            let at: Uuid | null = parent;
            at !== null && !seen.has(at);
            at = byId.get(at)?.parent_team_id ?? null
          ) {
            if (at === params.id) {
              throw AppError.conflict("a team cannot be its own ancestor");
            }
            seen.add(at);
          }
        }
        if (team.parent_team_id !== parent || team.parent_source !== "admin") {
          await tx
            .updateTable("teams")
            .set({ parent_team_id: parent, parent_source: "admin" })
            .where("org_id", "=", o.org_id)
            .where("id", "=", params.id)
            .execute();
          await audit.record(tx, o.org_id, personId(p), "team.parent_set", params.id, {
            old: team.parent_team_id,
            new: parent,
          });
        }
        return { team_id: params.id, parent_team_id: parent, parent_source: "admin" };
      });
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/people/:id/role",
    errorShape: "api",
    schema: { params: idParams, body: roleBody },
    handler: async (ctx, { params, body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const row = await tx
          .selectFrom("org_memberships")
          .select(["role", "role_source"])
          .where("org_id", "=", o.org_id)
          .where("person_id", "=", params.id)
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("person has no membership in this organisation");
        }
        const role = body.role ?? row.role;
        const source = body.role === null ? "entra" : "manual";
        if (row.role === "admin" && role !== "admin") {
          const others = await tx
            .selectFrom("org_memberships")
            .select("person_id")
            .where("org_id", "=", o.org_id)
            .where("role", "=", "admin")
            .where("person_id", "<>", params.id)
            .forUpdate()
            .execute();
          if (others.length === 0) {
            throw AppError.conflict(
              "an organisation needs at least one admin; make someone else an admin first",
            );
          }
        }
        if (row.role !== role || row.role_source !== source) {
          await tx
            .updateTable("org_memberships")
            .set({ role, role_source: source })
            .where("org_id", "=", o.org_id)
            .where("person_id", "=", params.id)
            .execute();
          await audit.record(
            tx,
            o.org_id,
            personId(p),
            body.role === null ? "membership.role_cleared" : "membership.role_set",
            params.id,
            { old: row.role, new: role, old_source: row.role_source },
          );
        }
        return { person_id: params.id, role, role_source: source };
      });
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/teams/:id/managers",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const items = await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        await requireTeam(tx, o.org_id, params.id);
        const rows = await tx
          .selectFrom("team_managers as m")
          .innerJoin("people as p", "p.id", "m.person_id")
          .select(["m.person_id", "p.display_name", "m.source"])
          .where("m.org_id", "=", o.org_id)
          .where("m.team_id", "=", params.id)
          .orderBy("p.display_name")
          .orderBy("m.person_id")
          .execute();
        return rows;
      });
      return { items };
    },
  });

  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/teams/:id/managers",
    errorShape: "api",
    schema: { params: idParams, body: managerBody },
    handler: async (ctx, { params, body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        await requireTeam(tx, o.org_id, params.id);
        if (!(await isMember(tx, o.org_id, body.person_id))) {
          throw AppError.invalidRequest("the person is not a member of this organisation");
        }
        const added = await tx
          .insertInto("team_managers")
          .values({ org_id: o.org_id, team_id: params.id, person_id: body.person_id, source: "manual" })
          .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
          .executeTakeFirst();
        if ((added.numInsertedOrUpdatedRows ?? 0n) === 0n) {
          const existing = await tx
            .selectFrom("team_managers")
            .select("source")
            .where("team_id", "=", params.id)
            .where("person_id", "=", body.person_id)
            .executeTakeFirst();
          return {
            status: 200,
            body: { team_id: params.id, person_id: body.person_id, source: existing?.source ?? "manual" },
          };
        }
        await audit.record(tx, o.org_id, personId(p), "team.manager_add", params.id, {
          person_id: body.person_id,
        });
        return { status: 201, body: { team_id: params.id, person_id: body.person_id, source: "manual" } };
      });
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/teams/:id/managers/:person_id",
    errorShape: "api",
    schema: { params: managerParams },
    handler: async (ctx, { params }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      await db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const row = await tx
          .selectFrom("team_managers")
          .select("source")
          .where("org_id", "=", o.org_id)
          .where("team_id", "=", params.id)
          .where("person_id", "=", params.person_id)
          .executeTakeFirst();
        if (row === undefined) {
          throw AppError.notFound("manager not found");
        }
        if (row.source !== "manual") {
          throw AppError.conflict("this manager comes from Entra; change it there");
        }
        await tx
          .deleteFrom("team_managers")
          .where("org_id", "=", o.org_id)
          .where("team_id", "=", params.id)
          .where("person_id", "=", params.person_id)
          .execute();
        await audit.record(tx, o.org_id, personId(p), "team.manager_remove", params.id, {
          person_id: params.person_id,
        });
      });
      return { status: 204, body: EMPTY };
    },
  });

  // ---- audit log (ADM-012, PLT-020) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/audit-log",
    errorShape: "api",
    schema: { query: auditQuery },
    handler: async (ctx, { query }) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      let cursor: z.infer<typeof cursorSchema> | null = null;
      if (query.cursor !== undefined) {
        const parsed = cursorSchema.safeParse(
          safeJson(Buffer.from(query.cursor, "base64url").toString("utf8")),
        );
        if (!parsed.success) {
          throw AppError.invalidRequest("cursor is not valid");
        }
        cursor = parsed.data;
      }
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        let q = tx
          .selectFrom("audit_log as a")
          .leftJoin("people as p", "p.id", "a.actor_person_id")
          .select([
            "a.id",
            "a.actor_person_id",
            "p.display_name as actor_name",
            "a.action",
            "a.target",
            "a.details",
          ])
          .select(TS_US.as("at"))
          .where("a.org_id", "=", o.org_id);
        if (query.from !== undefined) {
          q = q.where("a.at", ">=", new Date(query.from));
        }
        if (query.to !== undefined) {
          q = q.where("a.at", "<", new Date(query.to));
        }
        if (query.action !== undefined) {
          q = q.where("a.action", "=", query.action);
        }
        if (query.actor !== undefined) {
          q = q.where("a.actor_person_id", "=", query.actor);
        }
        if (cursor !== null) {
          q = q.where(sql<boolean>`(a.at, a.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
        }
        const rows = await q
          .orderBy("a.at", "desc")
          .orderBy("a.id", "desc")
          .limit(query.limit + 1)
          .execute();
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return {
          items: page.map((r) => ({
            at: r.at,
            actor_person_id: r.actor_person_id,
            actor_name: r.actor_name,
            action: r.action,
            target: r.target,
            details: toJsonValue(r.details),
          })),
          next_cursor:
            rows.length > query.limit && last !== undefined
              ? Buffer.from(JSON.stringify({ at: last.at, id: last.id }), "utf8").toString("base64url")
              : null,
        };
      });
    },
  });

  // ---- production-signal configuration (ADM-007, D33) ----
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/production-config",
    errorShape: "api",
    handler: async (ctx) => {
      await requireOrgAdmin(ctx);
      const o = await org(ctx);
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const rows = await tx
          .selectFrom("repo_production_config as c")
          .leftJoin("repos as r", "r.id", "c.repo_id")
          .select(["c.repo_id", "r.full_name as repo_full_name", "c.provider", "c.params"])
          .where("c.org_id", "=", o.org_id)
          .orderBy("r.full_name")
          .execute();
        const base = rows.find((r) => r.repo_id === null);
        return {
          default: base === undefined ? null : { provider: base.provider, params: toJsonValue(base.params) },
          repos: rows.flatMap((r) =>
            r.repo_id === null
              ? []
              : [
                  {
                    repo_id: r.repo_id,
                    repo_full_name: r.repo_full_name,
                    provider: r.provider,
                    params: toJsonValue(r.params),
                  },
                ],
          ),
        };
      });
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/production-config",
    errorShape: "api",
    schema: { body: productionBody },
    handler: async (ctx, { body }) => {
      const p = await requireOrgAdmin(ctx);
      const o = await org(ctx);
      const params = toJsonValue(body.params);
      await productionConfig.validate(body.provider, params);
      return conflictOnDuplicate(
        () =>
          db.withOrg(ctx.stores, o.org_id, async (tx) => {
            let repo_full_name: string | null = null;
            if (body.repo_id !== null) {
              const repo = await tx
                .selectFrom("repos")
                .select("full_name")
                .where("org_id", "=", o.org_id)
                .where("id", "=", body.repo_id)
                .executeTakeFirst();
              if (repo === undefined) {
                throw AppError.notFound("repo not found");
              }
              repo_full_name = repo.full_name;
            }
            const repoId = body.repo_id;
            const existing = await tx
              .selectFrom("repo_production_config")
              .select(["id", "provider", "params"])
              .where("org_id", "=", o.org_id)
              .where((eb) => (repoId === null ? eb("repo_id", "is", null) : eb("repo_id", "=", repoId)))
              .forUpdate()
              .executeTakeFirst();
            const old =
              existing === undefined
                ? null
                : { provider: existing.provider, params: toJsonValue(existing.params) };
            const next = { provider: body.provider, params };
            if (old === null || !sameJson(old, next)) {
              if (existing === undefined) {
                await tx
                  .insertInto("repo_production_config")
                  .values({
                    id: newId(),
                    org_id: o.org_id,
                    repo_id: body.repo_id,
                    provider: body.provider,
                    params: sql`${jsonText(params)}::jsonb`,
                  })
                  .execute();
              } else {
                await tx
                  .updateTable("repo_production_config")
                  .set({ provider: body.provider, params: sql`${jsonText(params)}::jsonb` })
                  .where("id", "=", existing.id)
                  .execute();
              }
              await audit.record(
                tx,
                o.org_id,
                personId(p),
                "production_config.set",
                body.repo_id ?? "default",
                {
                  repo_id: body.repo_id,
                  old,
                  new: next,
                },
              );
            }
            return { repo_id: body.repo_id, repo_full_name, provider: body.provider, params };
          }),
        "the production configuration changed at the same time; try again",
      );
    },
  });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Links the email to the person; false when it is already theirs. A different owner is a 409. */
async function resolveEmail(tx: Tx, org_id: Uuid, email: string, person: Uuid): Promise<boolean> {
  const queued = await tx
    .selectFrom("v_identity_queue")
    .select("key")
    .where("org_id", "=", org_id)
    .where("kind", "=", "email")
    .where("key", "=", email)
    .executeTakeFirst();
  const row = await tx
    .selectFrom("person_emails")
    .select("person_id")
    .where("email", "=", email)
    .forUpdate()
    .executeTakeFirst();
  if (row === undefined || (queued === undefined && row.person_id === null)) {
    throw AppError.notFound("email is not in the identity queue");
  }
  if (row.person_id === person) {
    return false;
  }
  if (row.person_id !== null) {
    // only an owner that belongs to this org is told about; for anyone else the email is simply not in the queue
    if (!(await isMember(tx, org_id, row.person_id))) {
      throw AppError.notFound("email is not in the identity queue");
    }
    throw AppError.conflict("this email already belongs to someone else");
  }
  await tx.updateTable("person_emails").set({ person_id: person }).where("email", "=", email).execute();
  return true;
}

const RANK: Record<string, number> = { commit_email: 1, user_oauth: 2, saml: 3, manual: 4 };
const rank = (source: string | null): number => (source === null ? 0 : (RANK[source] ?? 0));

/**
 * The statement of `linkAccount` in the worker (`jobs/identity_sync.ts`, T27) for source `manual`, which outranks every
 * other source; the api cannot import the worker, so this is the copy the task asks for. A bot is refused. The row is read
 * `FOR UPDATE`; a link held by someone else at the same rank (another manual decision) stays and is a 409.
 */
async function resolveGithub(
  tx: Tx,
  org_id: Uuid,
  github_user_id: string,
  person: Uuid,
  now: Date,
): Promise<{ relinked_from?: Uuid } | null> {
  const account = await tx
    .selectFrom("github_accounts as g")
    .leftJoin("people as p", "p.id", "g.person_id")
    .select(["g.login", "g.person_id", "g.link_source", "p.active as holder_active"])
    .where("g.github_user_id", "=", github_user_id)
    .forUpdate("g")
    .executeTakeFirst();
  if (account === undefined) {
    throw AppError.notFound("GitHub account not found");
  }
  if (account.login.endsWith("[bot]")) {
    throw AppError.invalidRequest("a bot account cannot be linked to a person");
  }
  const held = account.person_id;
  if (held === person) {
    return null;
  }
  const queued = await tx
    .selectFrom("v_identity_queue")
    .select("key")
    .where("org_id", "=", org_id)
    .where("kind", "=", "github_login")
    .where("key", "=", github_user_id)
    .executeTakeFirst();
  // a link held by a deactivated person may be replaced here (T27 hand-off); anything else must be in the org's queue
  if (queued === undefined && account.holder_active !== false) {
    throw AppError.notFound("GitHub account is not in the identity queue");
  }
  if (held !== null && rank("manual") <= rank(account.link_source)) {
    throw AppError.conflict("this account was linked by an administrator to someone else");
  }
  await tx
    .updateTable("github_accounts")
    .set({ person_id: person, link_source: "manual", linked_at: now })
    .where("github_user_id", "=", github_user_id)
    .execute();
  return held === null ? {} : { relinked_from: held };
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
