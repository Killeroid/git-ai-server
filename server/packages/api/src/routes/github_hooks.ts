// Owned by T22 (09 section 4.2, 6.3). `POST /hooks/github`: verify the HMAC over the exact bytes, store the delivery
// once, enqueue the mapped job, keep `git_installations` and `repos` current, answer 202. It never calls GitHub and
// does no normalization: all work happens in jobs.
import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import { AppError, db, jobs, newId, type NewJob, type Stores, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { z } from "zod";
import { defineRoute, type RequestCtx } from "../route.js";

const { newJob } = jobs;

/** 09 section 6.3 / T22: larger bodies are 413 (the app-wide default is 1 MiB). */
const BODY_LIMIT = 25 * 1024 * 1024;
/** Landed data first (T22 step 6). */
const PUSH_PRIORITY = 5;

/**
 * HMAC-SHA256 of the raw bytes against `X-Hub-Signature-256` (`sha256=<64 hex>`), compared in constant time. Any other
 * header shape (missing, wrong prefix, wrong length, not hex) is a mismatch.
 */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  const hex = header === undefined ? undefined : /^sha256=([0-9a-fA-F]{64})$/.exec(header)?.[1];
  if (hex === undefined) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(Buffer.from(hex, "hex"), expected); // both 32 bytes
}

/** `X-GitHub-Event` to job (09 section 6.3). A Map: an event named `constructor` must not find a function. */
const JOB_FOR_EVENT = new Map<string, (delivery_id: string) => NewJob>([
  ["push", (d) => ({ ...newJob.pushRecord(d), priority: PUSH_PRIORITY })],
  ["pull_request", newJob.prUpsert],
  ["pull_request_review", newJob.reviewUpsert],
  ["pull_request_review_comment", newJob.reviewCommentUpsert],
  ["pull_request_review_thread", newJob.reviewCommentUpsert],
  ["check_suite", newJob.checkUpsert],
  ["check_run", newJob.checkUpsert],
  ["workflow_run", newJob.checkUpsert],
  ["deployment", newJob.deploymentUpsert],
  ["deployment_status", newJob.deploymentUpsert],
  ["organization", () => newJob.identitySync("all")],
  ["member", () => newJob.identitySync("all")],
  ["membership", () => newJob.identitySync("all")],
]);

// ---- payload shapes ---------------------------------------------------------------------------------------

const envelope = z.looseObject({
  action: z.string().nullish(),
  installation: z.looseObject({ id: z.number().int().positive() }).nullish(),
});

const repoRef = z.looseObject({
  id: z.number().int().positive(),
  full_name: z.string().min(1),
  private: z.boolean().optional(),
  archived: z.boolean().optional(),
  default_branch: z.string().min(1).optional(),
});
type RepoRef = z.infer<typeof repoRef>;

const installationEvent = z.looseObject({
  installation: z.looseObject({
    id: z.number().int().positive(),
    account: z.looseObject({ login: z.string().min(1) }),
  }),
  repositories: z.array(repoRef).optional(),
});
const installationReposEvent = z.looseObject({
  repositories_added: z.array(repoRef).optional(),
  repositories_removed: z.array(repoRef).optional(),
});
const repositoryEvent = z.looseObject({
  repository: repoRef.extend({ owner: z.looseObject({ login: z.string().min(1) }).optional() }),
  changes: z
    .looseObject({
      repository: z.looseObject({ name: z.looseObject({ from: z.string().min(1) }) }).optional(),
    })
    .optional(),
});

// ---- the inline plan (pure) -------------------------------------------------------------------------------

type InstallOp = { kind: "upsert"; account_login: string } | { kind: "suspend" };
type RepoOp =
  | { kind: "upsert"; repo: RepoRef; url_normalized: string; url_key: string; alias_from: string | null }
  | { kind: "deactivate"; external_id: string };

interface Plan {
  install: InstallOp | null;
  repos: RepoOp[];
}

const INSTALL_UPSERT = new Set(["created", "new_permissions_accepted", "unsuspend"]);
const INSTALL_SUSPEND = new Set(["deleted", "suspend"]);
const REPOSITORY_UPSERT = new Set([
  "created",
  "renamed",
  "transferred",
  "archived",
  "unarchived",
  "privatized",
  "publicized",
  "edited",
]);

function upsertOp(repo: RepoRef, log: Logger, alias_from: string | null = null): RepoOp | null {
  const url_normalized = normalizeRepoUrl(`https://github.com/${repo.full_name}`);
  if (url_normalized === null) {
    log.warn({ github_repo_id: repo.id }, "github webhook: repo has no valid URL, skipped");
    return null;
  }
  return { kind: "upsert", repo, url_normalized, url_key: urlKey(url_normalized), alias_from };
}

/** What a delivery changes inline (09 section 6.3: installation, installation_repositories, repository). */
function planInline(event: string, action: string | null, payload: unknown, log: Logger): Plan {
  const none: Plan = { install: null, repos: [] };
  const ops = (repos: RepoRef[]): RepoOp[] => repos.flatMap((r) => upsertOp(r, log) ?? []);
  const unexpected = (): Plan => {
    log.warn({ event, action }, "github webhook: unexpected payload shape, nothing applied inline");
    return none;
  };
  if (event === "installation") {
    const p = installationEvent.safeParse(payload);
    if (!p.success) {
      return unexpected();
    }
    if (action !== null && INSTALL_UPSERT.has(action)) {
      return {
        install: { kind: "upsert", account_login: p.data.installation.account.login },
        repos: ops(p.data.repositories ?? []),
      };
    }
    return action !== null && INSTALL_SUSPEND.has(action)
      ? { install: { kind: "suspend" }, repos: [] }
      : none;
  }
  if (event === "installation_repositories") {
    const p = installationReposEvent.safeParse(payload);
    if (!p.success) {
      return unexpected();
    }
    const removed = (p.data.repositories_removed ?? []).map((r): RepoOp => ({
      kind: "deactivate",
      external_id: String(r.id),
    }));
    return { install: null, repos: [...ops(p.data.repositories_added ?? []), ...removed] };
  }
  if (event === "repository") {
    const p = repositoryEvent.safeParse(payload);
    if (!p.success) {
      return unexpected();
    }
    if (action === "deleted") {
      return { install: null, repos: [{ kind: "deactivate", external_id: String(p.data.repository.id) }] };
    }
    if (action === null || !REPOSITORY_UPSERT.has(action)) {
      return none;
    }
    const from = p.data.changes?.repository?.name.from;
    const owner = p.data.repository.owner?.login;
    const alias_from =
      action === "renamed" && from !== undefined && owner !== undefined ? `${owner}/${from}` : null;
    const op = upsertOp(p.data.repository, log, alias_from);
    return { install: null, repos: op === null ? [] : [op] };
  }
  return none;
}

// ---- where the delivery goes -------------------------------------------------------------------------------

interface Target {
  org_id: Uuid;
  /** The installation's `git_installations` row when it is known. */
  installation_row: Uuid | null;
  /** Existing repos by GitHub id, with their own org (row-level security hides other orgs' rows from `withOrg`). */
  existing: Map<string, { id: Uuid; org_id: Uuid }>;
  /** Other repos (a deleted repo whose name was reused, or a stale name) that hold a URL key this delivery needs. */
  holders: KeyHolder[];
}

interface KeyHolder {
  id: Uuid;
  org_id: Uuid;
  external_id: string;
  url_key: string;
  url_normalized: string;
}

/**
 * Platform-scope lookups before the org transaction (09 section 10 G36 item 11, G39 item 5): the installation's org
 * (else the default org: ping, and an installation that is new to us), and the org of every repo the delivery names.
 */
async function locate(stores: Stores, installation: number | null, plan: Plan): Promise<Target> {
  return db.withPlatform(stores, async (tx) => {
    const inst =
      installation === null
        ? undefined
        : await tx
            .selectFrom("git_installations")
            .select(["id", "org_id"])
            .where("provider", "=", "github")
            .where("external_id", "=", String(installation))
            .executeTakeFirst();
    const org_id =
      inst?.org_id ??
      (await tx.selectFrom("orgs").select("id").where("is_default", "=", true).executeTakeFirst())?.id;
    if (org_id === undefined) {
      throw AppError.internal("no default org");
    }
    const ids = plan.repos.map((o) => (o.kind === "upsert" ? String(o.repo.id) : o.external_id));
    const keys = plan.repos.flatMap((o) => (o.kind === "upsert" ? [o.url_key] : []));
    const existing = new Map<string, { id: Uuid; org_id: Uuid }>();
    if (ids.length > 0) {
      const found = await tx
        .selectFrom("repos")
        .select(["id", "org_id", "external_id"])
        .where("provider", "=", "github")
        .where("external_id", "in", ids)
        .execute();
      for (const r of found) {
        existing.set(r.external_id, { id: r.id, org_id: r.org_id });
      }
    }
    const holders: KeyHolder[] = [];
    if (keys.length > 0) {
      const held = await tx
        .selectFrom("repos")
        .select(["id", "org_id", "external_id", "url_key", "url_normalized"])
        .where("url_key", "in", keys)
        .execute();
      for (const h of held) {
        if (
          plan.repos.some(
            (o) => o.kind === "upsert" && o.url_key === h.url_key && String(o.repo.id) !== h.external_id,
          )
        ) {
          holders.push(h);
        }
      }
    }
    return { org_id, installation_row: inst?.id ?? null, existing, holders };
  });
}

/**
 * GitHub names are unique, so a repo that holds the URL key of another GitHub repo is stale (deleted, or renamed
 * before we saw it). `repos.url_key` and `url_normalized` are unique deployment-wide, so the stale row gets a
 * `#replaced-<github id>` suffix, in its own org (09 section 10 G36 item 11); it keeps its id, its data and its
 * aliases, and the name now resolves to the new repo (GH-014 compares `repos.url_normalized` first). Idempotent:
 * once suffixed the row holds no key.
 */
async function freeKeys(stores: Stores, holders: KeyHolder[], log: Logger): Promise<void> {
  for (const h of holders) {
    await db.withOrg(stores, h.org_id, async (tx) => {
      await tx
        .updateTable("repos")
        .set({
          url_key: `${h.url_key}#replaced-${h.external_id}`,
          url_normalized: `${h.url_normalized}#replaced-${h.external_id}`,
        })
        .where("id", "=", h.id)
        .execute();
    });
    log.info(
      { org_id: h.org_id, github_repo_id: h.external_id },
      "github webhook: stale repo gave up its URL key",
    );
  }
}

// ---- inline writes ----------------------------------------------------------------------------------------

/**
 * Upserts or deactivates repos inside `org` (`tx` is `withOrg(org)`), and queues `repo_sync` for each upsert.
 * `installation_row` is null for a repo that belongs to another org's installation: its link is left alone.
 * Never changes `org_id` (only `org_remap` does, 09 section 10 G36 item 11).
 */
async function applyRepoOps(
  tx: Tx,
  org: Uuid,
  ops: RepoOp[],
  installation_row: Uuid | null,
  existing: Target["existing"],
  now: Date,
): Promise<void> {
  for (const op of ops) {
    if (op.kind === "deactivate") {
      await tx
        .updateTable("repos")
        .set({ active: false })
        .where("provider", "=", "github")
        .where("external_id", "=", op.external_id)
        .execute();
      continue;
    }
    const { repo } = op;
    const row = await tx
      .insertInto("repos")
      .values({
        id: existing.get(String(repo.id))?.id ?? newId(),
        org_id: org,
        installation_id: installation_row,
        provider: "github",
        external_id: String(repo.id),
        full_name: repo.full_name,
        url_normalized: op.url_normalized,
        url_key: op.url_key,
        default_branch: repo.default_branch ?? "main", // T23's first repo_sync reads the real one
        private: repo.private ?? true,
        archived: repo.archived ?? false,
        active: true,
      })
      .onConflict((oc) =>
        oc.columns(["provider", "external_id"]).doUpdateSet({
          full_name: repo.full_name,
          url_normalized: op.url_normalized,
          url_key: op.url_key,
          active: true,
          ...(installation_row === null ? {} : { installation_id: installation_row }),
          ...(repo.default_branch === undefined ? {} : { default_branch: repo.default_branch }),
          ...(repo.private === undefined ? {} : { private: repo.private }),
          ...(repo.archived === undefined ? {} : { archived: repo.archived }),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();
    if (op.alias_from !== null) {
      const old = normalizeRepoUrl(`https://github.com/${op.alias_from}`);
      if (old !== null && urlKey(old) !== op.url_key) {
        await tx
          .insertInto("repo_aliases")
          .values({ org_id: org, url_key: urlKey(old), repo_id: row.id, source: "redirect" })
          .onConflict((oc) => oc.column("url_key").doNothing())
          .execute();
      }
    }
    await jobs.enqueue(tx, org, newJob.repoSync(row.id), now);
  }
}

/** The installation row (never moves its org) and, for suspend or delete, its repos' `active` flag. */
async function applyInstall(
  tx: Tx,
  org: Uuid,
  external_id: number,
  op: InstallOp,
  known: Uuid | null,
  now: Date,
): Promise<Uuid | null> {
  if (op.kind === "upsert") {
    const row = await tx
      .insertInto("git_installations")
      .values({
        id: known ?? newId(),
        org_id: org,
        provider: "github",
        external_id: String(external_id),
        account_login: op.account_login,
      })
      .onConflict((oc) =>
        oc
          .columns(["provider", "external_id"])
          .doUpdateSet({ account_login: op.account_login, suspended_at: null }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }
  if (known !== null) {
    await tx.updateTable("git_installations").set({ suspended_at: now }).where("id", "=", known).execute();
    await tx.updateTable("repos").set({ active: false }).where("installation_id", "=", known).execute();
  }
  return known;
}

// ---- the route --------------------------------------------------------------------------------------------

function header(ctx: RequestCtx, name: string): string | undefined {
  const v = ctx.req.headers[name];
  return typeof v === "string" && v !== "" ? v : undefined;
}

async function receive(ctx: RequestCtx, body: Buffer): Promise<{ status: number; body: { status: string } }> {
  const { stores, log } = ctx;
  const secret = stores.config.github_webhook_secret?.reveal();
  if (secret === undefined) {
    log.error({ org_id: "platform" }, "github webhook rejected: GITHUB_WEBHOOK_SECRET is not set");
    throw AppError.unauthenticated();
  }
  if (!verifySignature(secret, body, header(ctx, "x-hub-signature-256"))) {
    log.warn({ org_id: "platform", bytes: body.length }, "github webhook rejected: bad signature");
    throw AppError.unauthenticated();
  }
  const event = header(ctx, "x-github-event");
  const delivery_id = header(ctx, "x-github-delivery");
  if (event === undefined || delivery_id === undefined) {
    throw AppError.invalidRequest("X-GitHub-Event and X-GitHub-Delivery are required");
  }
  const text = body.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw AppError.invalidRequest("the body is not JSON");
  }
  const head = envelope.safeParse(parsed);
  if (!head.success) {
    throw AppError.invalidRequest("the body is not a JSON object");
  }
  const action = head.data.action ?? null;
  const installation = head.data.installation?.id ?? null;
  const now = stores.clock.now();

  const plan = planInline(event, action, parsed, log);
  const stored = storedText(text, parsed);
  try {
    const duplicate = await store(stores, log, {
      event,
      action,
      delivery_id,
      installation,
      stored,
      plan,
      now,
    });
    log.info({ delivery_id, event, action, bytes: body.length, duplicate }, "github webhook");
    return duplicate
      ? { status: 200, body: { status: "duplicate" } }
      : { status: 202, body: { status: "accepted" } };
  } catch (e) {
    throw storageFailure(e, log, delivery_id);
  }
}

/**
 * The JSON text for the `jsonb` column. Postgres rejects the escape `\u0000` in `jsonb` (22P05), so a payload that
 * has one is stored with U+FFFD in its place (strings and keys); anything else is stored byte for byte.
 */
function storedText(text: string, parsed: unknown): string {
  return text.includes("\\u0000") ? JSON.stringify(scrubNul(parsed)) : text;
}

function scrubNul(v: unknown): unknown {
  if (typeof v === "string") {
    return v.replaceAll("\u0000", "�");
  }
  if (Array.isArray(v)) {
    return v.map(scrubNul);
  }
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubNul(k), scrubNul(x)]));
  }
  return v;
}

/**
 * A database error carries fragments of the statement's data (`where`, `detail`: for a bad `jsonb` the payload
 * text), so it is never logged or kept as the cause: only its SQLSTATE and the delivery id are.
 */
export function storageFailure(e: unknown, log: Logger, delivery_id: string): AppError {
  if (e instanceof AppError) {
    return e;
  }
  const code =
    typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : null;
  log.error({ org_id: "platform", delivery_id, sqlstate: code }, "github webhook could not be stored");
  return AppError.internal("github webhook could not be stored");
}

interface Delivery {
  event: string;
  action: string | null;
  delivery_id: string;
  installation: number | null;
  stored: string;
  plan: Plan;
  now: Date;
}

/** Stores the delivery, enqueues its job and applies the inline plan; true when the delivery id was already stored. */
async function store(stores: Stores, log: Logger, d: Delivery): Promise<boolean> {
  const { plan, now, delivery_id } = d;
  const target = await locate(stores, d.installation, plan);
  const org = target.org_id;
  const own: RepoOp[] = [];
  const foreign = new Map<Uuid, RepoOp[]>();
  for (const op of plan.repos) {
    const id = op.kind === "upsert" ? String(op.repo.id) : op.external_id;
    const owner = target.existing.get(id)?.org_id ?? org;
    if (owner === org) {
      own.push(op);
    } else {
      foreign.set(owner, [...(foreign.get(owner) ?? []), op]);
    }
  }

  // Stale repos give up their URL keys, and repos of another org's installation are updated in their own org
  // (their link to an installation is left alone), first. The writes are idempotent, so a failure below, and
  // GitHub's redelivery, lose nothing.
  await freeKeys(stores, target.holders, log);
  for (const [owner, ops] of foreign) {
    await db.withOrg(stores, owner, (tx) => applyRepoOps(tx, owner, ops, null, target.existing, now));
  }
  return db.withOrg(stores, org, async (tx) => {
    const inserted = await tx
      .insertInto("webhook_deliveries")
      .values({
        id: newId(),
        org_id: org,
        provider: "github",
        delivery_id,
        event: d.event,
        action: d.action,
        payload: d.stored,
        received_at: now,
      })
      .onConflict((oc) => oc.column("delivery_id").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (inserted === undefined) {
      return true;
    }
    const job = JOB_FOR_EVENT.get(d.event)?.(delivery_id);
    if (job !== undefined) {
      await jobs.enqueue(tx, org, job, now);
    }
    let installation_row = target.installation_row;
    if (plan.install !== null && d.installation !== null) {
      installation_row = await applyInstall(tx, org, d.installation, plan.install, installation_row, now);
    }
    await applyRepoOps(tx, org, own, installation_row, target.existing, now);
    return false;
  });
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/hooks/github",
    errorShape: "api",
    rawBody: true,
    bodyLimit: BODY_LIMIT,
    handler: (ctx, { body }) => receive(ctx, body),
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
