// Owned by T27 (09 section 6.2, GH-031, GH-034 to GH-039, GH-042, IDN-003). Job `identity_sync {scope}`: resolves GitHub
// accounts to people. Evidence, strongest first: an admin (`manual`), the IdP's external identities (`saml`: org SAML,
// enterprise SAML, then the enterprise OIDC provider of Enterprise Managed Users), the user's own OAuth consent
// (`user_oauth`, the api's github_link route) and commit-email correlation (`commit_email`).
//
// A link is made only on evidence and only when it is unambiguous: an email must be owned by exactly one active person
// (`people.primary_email`, or a `person_emails` row with a `person_id`, which only a trusted sign-in or an admin sets),
// and one login must not resolve to two people. Anything else stays unresolved (it shows in `v_identity_queue`).
// The job works across all orgs (identities are deployment-wide, 09 section 10 G34 item 2), so it runs in `withPlatform`.
import {
  audit,
  db,
  jobs,
  jsonText,
  settings,
  toSafeInt,
  AppError,
  type JsonValue,
  type Tx,
  type Uuid,
} from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import { GhError } from "../github/index.js";
import type { JobCtx, JobHandler, JobOutcome } from "./types.js";

export type LinkSource = "saml" | "commit_email" | "user_oauth" | "manual";
export type LinkResult = { kind: "linked" } | { kind: "unchanged" } | { kind: "conflict"; existing: Uuid };

const RANK: Record<LinkSource, number> = { commit_email: 1, user_oauth: 2, saml: 3, manual: 4 };

function rank(source: string | null): number {
  switch (source) {
    case "manual":
    case "saml":
    case "user_oauth":
    case "commit_email":
      return RANK[source];
    default:
      return 0;
  }
}

const isBot = (login: string): boolean => login.endsWith("[bot]");

/** The 09 task step 2 `rank(x)` as SQL. `column` is always one of two constant column references, never input. */
const rankSql = (column: "EXCLUDED.link_source" | "github_accounts.link_source") =>
  sql.raw(
    `CASE ${column} WHEN 'manual' THEN 4 WHEN 'saml' THEN 3 WHEN 'user_oauth' THEN 2 WHEN 'commit_email' THEN 1 ELSE 0 END`,
  );

/**
 * Appends an audit row unless an identical one exists, so a condition that repeats in every daily run is written
 * once (put a day in `details` to write it once per day). Details hold person ids, never emails.
 */
async function recordOnce(
  tx: Tx,
  org: Uuid | null,
  action: string,
  target: string,
  details: JsonValue,
): Promise<void> {
  const seen = await tx
    .selectFrom("audit_log")
    .select("id")
    .where("action", "=", action)
    .where("target", "=", target)
    .where(sql<boolean>`details = ${jsonText(details)}::jsonb`)
    .executeTakeFirst();
  if (seen === undefined) {
    await audit.record(tx, org, null, action, target, details);
  }
}

/**
 * Links `github_user_id` to `person_id` with `source` unless a stronger or equal link to someone else exists
 * (manual 4 > saml 3 > user_oauth 2 > commit_email 1). `person_id = null, source = null` registers an unresolved
 * login and never overwrites a link. Bots are never linked. `tx` is a `withPlatform` transaction (deployment-level
 * table, and the audit row has no org). T40's manual resolve and the api's OAuth link use the same statement.
 */
export async function linkAccount(
  tx: Tx,
  github_user_id: number,
  login: string,
  person_id: Uuid | null,
  source: LinkSource | null,
  now: Date,
): Promise<LinkResult> {
  if ((person_id === null) !== (source === null)) {
    throw AppError.internal("linkAccount needs a person and a source together, or neither");
  }
  const person = isBot(login) ? null : person_id;
  const link_source = person === null ? null : source;
  const existing = await tx
    .selectFrom("github_accounts")
    .select(["person_id", "link_source"])
    .where("github_user_id", "=", String(github_user_id))
    .forUpdate()
    .executeTakeFirst();
  const held = existing?.person_id ?? null;
  const stronger = held === null || rank(link_source) > rank(existing?.link_source ?? null);
  if (person !== null && held !== null && held !== person && !stronger) {
    await recordOnce(tx, null, "identity_conflict", String(github_user_id), {
      existing: held,
      proposed: person,
      source: link_source,
    });
    return { kind: "conflict", existing: held };
  }
  const wins = sql`(EXCLUDED.person_id IS NOT NULL AND (github_accounts.person_id IS NULL OR ${rankSql("EXCLUDED.link_source")} > ${rankSql("github_accounts.link_source")}))`;
  await sql`
    INSERT INTO github_accounts (github_user_id, login, person_id, link_source, linked_at)
    VALUES (${github_user_id}::bigint, ${login}, ${person}::uuid, ${link_source}::text,
            CASE WHEN ${person}::uuid IS NULL THEN NULL ELSE ${now}::timestamptz END)
    ON CONFLICT (github_user_id) DO UPDATE SET
      login = EXCLUDED.login,
      person_id = CASE WHEN ${wins} THEN EXCLUDED.person_id ELSE github_accounts.person_id END,
      link_source = CASE WHEN ${wins} THEN EXCLUDED.link_source ELSE github_accounts.link_source END,
      linked_at = CASE WHEN ${wins} THEN EXCLUDED.linked_at ELSE github_accounts.linked_at END
    WHERE github_accounts.login IS DISTINCT FROM EXCLUDED.login OR ${wins}`.execute(tx);
  if (person === null || !stronger) {
    return { kind: "unchanged" };
  }
  if (held !== null && held !== person) {
    await recordOnce(tx, null, "identity_relink", String(github_user_id), {
      from: held,
      to: person,
      source: link_source,
    });
  }
  return { kind: "linked" };
}

// ---- who owns an email -----------------------------------------------------------------------------------

/** GitHub's private addresses and the placeholder of an unverified sign-in never identify a person. */
function usableEmail(e: string): boolean {
  return e.includes("@") && !e.endsWith("@users.noreply.github.com") && !e.endsWith("@unverified.invalid");
}

/**
 * Printable ASCII only, checked before lowercasing: JavaScript folds some other characters into ASCII letters (the
 * Kelvin sign U+212A becomes `k`), which would let one address pose as another. Anything else identifies nobody.
 */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

const normalised = (values: (string | null | undefined)[]): string[] => [
  ...new Set(
    values
      .flatMap((v) => (v === null || v === undefined ? [] : [v.trim()]))
      .filter((v) => PRINTABLE_ASCII.test(v))
      .map((v) => v.toLowerCase())
      .filter(usableEmail),
  ),
];

type Owner = { kind: "person"; person_id: Uuid } | { kind: "none" } | { kind: "ambiguous"; persons: Uuid[] };

/**
 * The one active person who owns any of `emails` (09 task step 3, deployment-wide). Ownership is `people.primary_email`
 * or a `person_emails` row whose `person_id` is set (only a trusted sign-in, T10, or an admin sets it); a row with no
 * person, or a deactivated person, owns nothing. Two people, for one email or across the emails, is ambiguous.
 */
async function ownerOf(tx: Tx, emails: string[]): Promise<Owner> {
  if (emails.length === 0) {
    return { kind: "none" };
  }
  const primary = await tx
    .selectFrom("people")
    .select("id")
    .where(sql<boolean>`lower(primary_email) = ANY(${emails}::text[])`)
    .where("active", "=", true)
    .execute();
  const owned = await tx
    .selectFrom("person_emails as e")
    .innerJoin("people as p", "p.id", "e.person_id")
    .select("p.id")
    .where("e.email", "=", sql<string>`ANY(${emails}::text[])`)
    .where("p.active", "=", true)
    .execute();
  const persons = [...new Set([...primary, ...owned].map((r) => r.id))].sort();
  const [first, ...rest] = persons;
  if (first === undefined) {
    return { kind: "none" };
  }
  return rest.length === 0 ? { kind: "person", person_id: first } : { kind: "ambiguous", persons };
}

// ---- IdP external identities (GraphQL) -------------------------------------------------------------------

const emailList = z
  .array(z.object({ value: z.string() }))
  .nullable()
  .optional();
const identityNode = z.object({
  samlIdentity: z
    .object({ nameId: z.string().nullable().optional(), emails: emailList })
    .nullable()
    .optional(),
  scimIdentity: z
    .object({ username: z.string().nullable().optional(), emails: emailList })
    .nullable()
    .optional(),
  user: z.object({ login: z.string(), databaseId: z.number().int() }).nullable(),
});
type IdentityNode = z.infer<typeof identityNode>;
const externalIdentities = z.object({
  externalIdentities: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(identityNode.nullable()),
  }),
});
const provider = externalIdentities.nullable();
const orgReply = z.object({ organization: z.object({ samlIdentityProvider: provider }).nullable() });
const enterpriseSamlReply = z.object({
  enterprise: z.object({ ownerInfo: z.object({ samlIdentityProvider: provider }).nullable() }).nullable(),
});
const enterpriseOidcReply = z.object({
  enterprise: z.object({ ownerInfo: z.object({ oidcProvider: provider }).nullable() }).nullable(),
});

const NODE_SAML = `samlIdentity { nameId emails { value } }
          scimIdentity { username emails { value } }
          user { login databaseId }`;
const PAGE = `pageInfo { hasNextPage endCursor }`;
const ORG_QUERY = `query($org: String!, $cursor: String) {
  organization(login: $org) {
    samlIdentityProvider {
      externalIdentities(first: 100, after: $cursor) {
        ${PAGE}
        nodes { ${NODE_SAML} }
      }
    }
  }
}`;
const ENTERPRISE_SAML_QUERY = `query($slug: String!, $cursor: String) {
  enterprise(slug: $slug) {
    ownerInfo {
      samlIdentityProvider {
        externalIdentities(first: 100, after: $cursor) {
          ${PAGE}
          nodes { ${NODE_SAML} }
        }
      }
    }
  }
}`;
// VQ8: GitHub's public schema has `EnterpriseOwnerInfo.oidcProvider` (`OIDCProvider.externalIdentities`, nodes of type
// `ExternalIdentity` with `scimIdentity` and `user`); an OIDC provider has no `samlIdentity`, so it is not selected.
const ENTERPRISE_OIDC_QUERY = `query($slug: String!, $cursor: String) {
  enterprise(slug: $slug) {
    ownerInfo {
      oidcProvider {
        externalIdentities(first: 100, after: $cursor) {
          ${PAGE}
          nodes {
            scimIdentity { username emails { value } }
            user { login databaseId }
          }
        }
      }
    }
  }
}`;
const MAX_PAGES = 1000;

type Provider = z.infer<typeof provider>;

/** `undefined` means the reply does not have the expected shape; `null` that the provider does not exist. */
const pickOrg = (d: JsonValue): Provider | undefined => {
  const r = orgReply.safeParse(d);
  return r.success ? (r.data.organization?.samlIdentityProvider ?? null) : undefined;
};
const pickEnterpriseSaml = (d: JsonValue): Provider | undefined => {
  const r = enterpriseSamlReply.safeParse(d);
  return r.success ? (r.data.enterprise?.ownerInfo?.samlIdentityProvider ?? null) : undefined;
};
const pickEnterpriseOidc = (d: JsonValue): Provider | undefined => {
  const r = enterpriseOidcReply.safeParse(d);
  return r.success ? (r.data.enterprise?.ownerInfo?.oidcProvider ?? null) : undefined;
};

/** Every node of one provider, or null when the provider does not exist. A reply of another shape is a `GhError`. */
async function identities(
  ctx: JobCtx,
  token: string,
  query: string,
  vars: Record<string, string>,
  pick: (data: JsonValue) => Provider | undefined,
): Promise<IdentityNode[] | null> {
  const nodes: IdentityNode[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const found = pick(await ctx.github.graphql(token, query, { ...vars, cursor }));
    if (found === undefined) {
      throw new GhError("other", "GitHub's GraphQL reply has an unexpected shape", { status: 200 });
    }
    if (found === null) {
      return page === 0 ? null : nodes;
    }
    const ext = found.externalIdentities;
    for (const n of ext.nodes) {
      if (n !== null) {
        nodes.push(n);
      }
    }
    if (!ext.pageInfo.hasNextPage || ext.pageInfo.endCursor === null) {
      return nodes;
    }
    cursor = ext.pageInfo.endCursor;
  }
  throw new GhError("other", "GitHub GraphQL pagination did not end", { status: 200 });
}

/** The emails a SAML or SCIM identity offers, in the order of 09 task step 6: nameId, SAML emails, SCIM username, SCIM emails. */
function identityEmails(n: IdentityNode): string[] {
  return normalised([
    n.samlIdentity?.nameId,
    ...(n.samlIdentity?.emails ?? []).map((e) => e.value),
    n.scimIdentity?.username,
    ...(n.scimIdentity?.emails ?? []).map((e) => e.value),
  ]);
}

/** GitHub reports a GraphQL rate limit as an `errors` entry (type RATE_LIMITED), which the client maps to `other`. */
function isGraphqlRateLimit(e: unknown): e is GhError {
  return (
    e instanceof GhError &&
    e.kind === "other" &&
    e.status === 200 &&
    /RATE_LIMITED|rate limit/i.test(e.message)
  );
}

/** How long a GraphQL rate limit waits when GitHub's error says nothing about the reset (as the client's default). */
const GRAPHQL_RATE_LIMIT_WAIT_MS = 60_000;

/** A GraphQL failure that means "this lookup is not possible with this token", not "try again later". */
function skipsSaml(e: unknown): e is GhError {
  return (
    e instanceof GhError &&
    (e.kind === "forbidden" || e.kind === "unauthorized" || (e.kind === "other" && e.status === 200))
  );
}

// ---- the job -----------------------------------------------------------------------------------------------

interface Installation {
  id: Uuid;
  org_id: Uuid;
  external_id: number;
  login: string | null;
}

/** Active GitHub installations of every org; user accounts show up as a 404 on the members call and are skipped. */
async function installations(ctx: JobCtx): Promise<Installation[]> {
  const rows = await db.withPlatform(ctx.stores, (tx) =>
    tx
      .selectFrom("git_installations")
      .select(["id", "org_id", "external_id", "account_login"])
      .where("provider", "=", "github")
      .where("suspended_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );
  const config = ctx.stores.config;
  const first_of_default = rows.find((r) => r.org_id === config.default_org_id)?.id;
  return rows.map((r) => ({
    id: r.id,
    org_id: r.org_id,
    external_id: toSafeInt(r.external_id),
    // GITHUB_ORG_LOGIN only stands in for the default org's first installation (09 section 10 G34 item 15)
    login:
      r.account_login !== "" ? r.account_login : r.id === first_of_default ? config.github_org_login : null,
  }));
}

const member = z.looseObject({ id: z.number().int(), login: z.string() });

/** Step 5: every member of every organisation, registered as an unresolved login (links are never touched). */
async function registerMembers(ctx: JobCtx, installs: Installation[], now: Date): Promise<number> {
  let registered = 0;
  for (const inst of installs) {
    if (inst.login === null) {
      continue;
    }
    let items: JsonValue[];
    try {
      items = await ctx.github.paginate(inst.external_id, `/orgs/${encodeURIComponent(inst.login)}/members`);
    } catch (e) {
      if (e instanceof GhError && (e.kind === "not_found" || e.kind === "forbidden")) {
        ctx.log.info(
          { installation: inst.external_id, reason: e.kind },
          "no organisation members for installation",
        );
        continue;
      }
      throw e;
    }
    const people = items.flatMap((i) => {
      const m = member.safeParse(i);
      return m.success ? [m.data] : [];
    });
    await db.withPlatform(ctx.stores, async (tx) => {
      for (const m of people) {
        await linkAccount(tx, m.id, m.login, null, null, now);
      }
    });
    registered += people.length;
  }
  return registered;
}

/** Links one identity node, or leaves its account unresolved and says why. Returns true when a link was written. */
async function applyIdentity(tx: Tx, n: IdentityNode, now: Date): Promise<boolean> {
  if (n.user === null) {
    return false;
  }
  const emails = identityEmails(n);
  const owner = await ownerOf(tx, emails);
  if (owner.kind === "person") {
    return (
      (await linkAccount(tx, n.user.databaseId, n.user.login, owner.person_id, "saml", now)).kind === "linked"
    );
  }
  await linkAccount(tx, n.user.databaseId, n.user.login, null, null, now);
  if (owner.kind === "ambiguous") {
    await recordOnce(tx, null, "identity_ambiguous", String(n.user.databaseId), {
      persons: owner.persons,
      source: "saml",
    });
  } else if (emails[0] !== undefined) {
    // an admin can resolve it from the queue (GH-038); a later sign-in with this address claims the row (T10)
    await tx
      .insertInto("person_emails")
      .values({ email: emails[0], person_id: null, source: "idp" })
      .onConflict((oc) => oc.column("email").doNothing())
      .execute();
  }
  return false;
}

/** Step 6: org SAML, else enterprise SAML, else the enterprise OIDC provider (EMU). */
async function syncSaml(ctx: JobCtx, installs: Installation[], now: Date): Promise<number> {
  const config = ctx.stores.config;
  const token = config.github_saml_token?.reveal();
  if (token === undefined) {
    ctx.log.info("GITHUB_SAML_TOKEN is not set: SAML lookups skipped");
    return 0;
  }
  // ADM1: an org may run without the machine token: its SAML lookups are skipped, every other evidence still works
  const off = await db.withPlatform(ctx.stores, (tx) =>
    settings.orgsWhere(tx, "github.identity_pat_enabled", false),
  );
  const slug = config.github_enterprise_slug;
  // the enterprise is the same for every installation: ask once per run
  const enterprise: { saml?: IdentityNode[] | null; oidc?: IdentityNode[] | null } = {};
  let linked = 0;
  const optedOut = new Set<Uuid>();
  for (const inst of installs) {
    const org = inst.login;
    if (org === null) {
      continue;
    }
    if (off.has(inst.org_id)) {
      optedOut.add(inst.org_id);
      continue;
    }
    try {
      let nodes = await identities(ctx, token, ORG_QUERY, { org }, pickOrg);
      if (nodes === null && slug !== null) {
        // `undefined` = not asked yet; a null answer (no such provider) is remembered too
        if (enterprise.saml === undefined) {
          enterprise.saml = await identities(ctx, token, ENTERPRISE_SAML_QUERY, { slug }, pickEnterpriseSaml);
        }
        nodes = enterprise.saml;
        if (nodes === null) {
          if (enterprise.oidc === undefined) {
            enterprise.oidc = await identities(
              ctx,
              token,
              ENTERPRISE_OIDC_QUERY,
              { slug },
              pickEnterpriseOidc,
            );
          }
          nodes = enterprise.oidc;
        }
      }
      if (nodes === null) {
        await db.withPlatform(ctx.stores, (tx) =>
          // the day comes from the injected clock, so the row repeats once per day, not on every run
          recordOnce(tx, inst.org_id, "saml_unavailable", org, {
            installation: inst.external_id,
            day: now.toISOString().slice(0, 10),
          }),
        );
        continue;
      }
      const found = nodes;
      linked += await db.withPlatform(ctx.stores, async (tx) => {
        let n = 0;
        for (const node of found) {
          n += (await applyIdentity(tx, node, now)) ? 1 : 0;
        }
        return n;
      });
    } catch (e) {
      if (isGraphqlRateLimit(e)) {
        throw new GhError("rate_limited", e.message, {
          status: 200,
          retry_at: new Date(now.getTime() + GRAPHQL_RATE_LIMIT_WAIT_MS),
        });
      }
      if (!skipsSaml(e)) {
        throw e;
      }
      ctx.log.warn({ installation: inst.external_id, reason: e.message }, "SAML lookup skipped");
    }
  }
  if (optedOut.size > 0) {
    // once per run, ids only
    ctx.log.info(
      { org_ids: [...optedOut] },
      "github.identity_pat_enabled is off for these orgs: their SAML lookups were skipped",
    );
  }
  return linked;
}

const commitItem = z.looseObject({
  author: z.looseObject({ id: z.number().int().optional() }).nullable().optional(),
  commit: z
    .looseObject({ author: z.looseObject({ email: z.string().nullable().optional() }).nullable().optional() })
    .optional(),
});
const CORRELATION_ACCOUNTS = 200;
const CORRELATION_PRS = 3;

/**
 * Step 7: for an unresolved human login, the commits GitHub itself attributes to it (`author.id`, which GitHub sets
 * only for an email verified on that account) in up to 3 of its latest PRs. One person owning those emails links it.
 */
async function correlateCommits(ctx: JobCtx, now: Date): Promise<number> {
  const accounts = await db.withPlatform(ctx.stores, (tx) =>
    tx
      .selectFrom("github_accounts")
      .select(["github_user_id", "login"])
      .where("person_id", "is", null)
      .where("login", "not like", "%[bot]")
      // a rotation by the injected clock's day: accounts beyond the cap are reached on other days
      .orderBy(sql`md5(github_user_id::text || ${now.toISOString().slice(0, 10)})`)
      .limit(CORRELATION_ACCOUNTS)
      .execute(),
  );
  let linked = 0;
  for (const acct of accounts) {
    const id = toSafeInt(acct.github_user_id);
    const prs = await db.withPlatform(ctx.stores, (tx) =>
      tx
        .selectFrom("pull_requests as pr")
        .innerJoin("repos as r", "r.id", "pr.repo_id")
        .innerJoin("git_installations as gi", "gi.id", "r.installation_id")
        .select(["pr.number", "r.full_name", "gi.external_id"])
        .where("pr.author_github_user_id", "=", acct.github_user_id)
        .where("gi.suspended_at", "is", null)
        .orderBy("pr.opened_at", "desc")
        .limit(CORRELATION_PRS)
        .execute(),
    );
    for (const pr of prs) {
      let items: JsonValue[];
      try {
        items = await ctx.github.paginate(
          toSafeInt(pr.external_id),
          `/repos/${pr.full_name}/pulls/${String(pr.number)}/commits`,
        );
      } catch (e) {
        if (e instanceof GhError && (e.kind === "not_found" || e.kind === "forbidden")) {
          continue;
        }
        throw e;
      }
      const emails = normalised(
        items.flatMap((i) => {
          const c = commitItem.safeParse(i);
          return c.success && c.data.author?.id === id ? [c.data.commit?.author?.email] : [];
        }),
      );
      if (emails.length === 0) {
        continue;
      }
      const outcome = await db.withPlatform(ctx.stores, async (tx) => {
        const owner = await ownerOf(tx, emails);
        if (owner.kind === "none") {
          return "none";
        }
        if (owner.kind === "ambiguous") {
          await recordOnce(tx, null, "identity_ambiguous", acct.github_user_id, {
            persons: owner.persons,
            source: "commit_email",
          });
          return "decided";
        }
        const r = await linkAccount(tx, id, acct.login, owner.person_id, "commit_email", now);
        return r.kind === "linked" ? "linked" : "decided";
      });
      if (outcome === "linked") {
        linked += 1;
      }
      if (outcome !== "none") {
        break;
      }
    }
  }
  return linked;
}

/** Step 8: person ids on activity rows follow `github_accounts`, in both directions (GH-031). */
function refreshActivity(ctx: JobCtx): Promise<number> {
  return db.withPlatform(ctx.stores, async (tx) => {
    const set = await sql`
      UPDATE pull_requests pr SET author_person_id = ga.person_id
        FROM github_accounts ga
       WHERE pr.author_github_user_id = ga.github_user_id
         AND ga.person_id IS NOT NULL AND pr.author_person_id IS DISTINCT FROM ga.person_id`.execute(tx);
    // a link that was removed no longer attributes the PR to anyone
    const cleared = await sql`
      UPDATE pull_requests pr SET author_person_id = NULL
        FROM github_accounts ga
       WHERE pr.author_github_user_id = ga.github_user_id
         AND ga.person_id IS NULL AND pr.author_person_id IS NOT NULL`.execute(tx);
    return Number(set.numAffectedRows ?? 0n) + Number(cleared.numAffectedRows ?? 0n);
  });
}

export const handler: JobHandler = {
  kind: "identity_sync",
  async run(ctx, payload): Promise<JobOutcome> {
    let scope: "saml" | "commit_correlation" | "all";
    try {
      scope = jobs.parsePayload(jobs.identitySyncPayload, payload).scope;
    } catch (e) {
      if (e instanceof AppError) {
        return { kind: "fail", reason: e.message };
      }
      throw e;
    }
    const now = ctx.stores.clock.now();
    try {
      const installs = await installations(ctx);
      const members = await registerMembers(ctx, installs, now);
      const saml = scope === "commit_correlation" ? 0 : await syncSaml(ctx, installs, now);
      const commits = scope === "saml" ? 0 : await correlateCommits(ctx, now);
      const refreshed = await refreshActivity(ctx);
      ctx.log.info(
        { scope, installations: installs.length, members, saml, commits, refreshed },
        "identity sync finished",
      );
      return { kind: "done" };
    } catch (e) {
      if (e instanceof GhError) {
        return e.intoOutcome(now, ctx.attempt);
      }
      throw e;
    }
  },
};
