// T27 tests of the `identity_sync` job and `linkAccount` against a real Postgres and an in-process fake GitHub
// (plain http on 127.0.0.1; no real GitHub is ever reached). Implements GH-031, GH-034, GH-035, GH-036, GH-038,
// GH-039 (the job; the schedule is T05's), GH-042 and IDN-003 (commit-email correlation).
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { db, newId, Secret, type JobOutcome, type Stores, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { GithubClient } from "../src/github/index.js";
import { handler, linkAccount, type LinkSource } from "../src/jobs/identity_sync.js";
import type { JobCtx } from "../src/jobs/types.js";
import { createTestEnv, type TestEnv } from "./support.js";

const NOW = new Date("2026-12-02T10:00:00Z");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const PAT = "fake-saml-pat";

interface Seen {
  method: string;
  path: string;
  authorization: string;
  body: string;
}
type Page = unknown[];
interface Providers {
  /** per org login: pages of identity nodes, null = no provider, "error" = GraphQL FORBIDDEN */
  org: Record<string, Page[] | null | "error">;
  ent: Page[] | null;
  oidc: Page[] | null;
}

const graphqlBody = z.object({
  query: z.string(),
  variables: z.looseObject({
    org: z.string().optional(),
    slug: z.string().optional(),
    cursor: z.string().nullable().optional(),
  }),
});

function provider(pages: Page[] | null, cursor: string | null | undefined): unknown {
  if (pages === null) {
    return null;
  }
  const i = cursor === null || cursor === undefined ? 0 : Number(cursor.slice(1));
  return {
    externalIdentities: {
      pageInfo: { hasNextPage: i < pages.length - 1, endCursor: `c${String(i + 1)}` },
      nodes: pages[i] ?? [],
    },
  };
}

class FakeGithub {
  seen: Seen[] = [];
  members: Record<string, unknown[] | 404> = {};
  providers: Providers = { org: {}, ent: null, oidc: null };
  /** `owner/repo#n` -> commits */
  commits: Record<string, unknown[]> = {};
  /** when set, REST calls answer 403 with a rate limit */
  rate_limited = false;
  /** when set, every GraphQL call answers this HTTP status */
  graphql_status: number | null = null;
  /** when set, every GraphQL call answers HTTP 200 with this `errors` array */
  graphql_errors: unknown[] | null = null;
  #server: Server;
  base = "";

  constructor() {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const url = new URL(req.url ?? "/", "http://x");
        const seen: Seen = {
          method: req.method ?? "",
          path: url.pathname,
          authorization: req.headers.authorization ?? "",
          body,
        };
        this.seen.push(seen);
        const send = (status: number, json: unknown, headers: Record<string, string> = {}): void => {
          res.writeHead(status, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify(json));
        };
        if (seen.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(seen.path)) {
          send(201, { token: "ghs_fake", expires_at: "2099-01-01T00:00:00Z" });
          return;
        }
        if (seen.method === "POST" && seen.path === "/graphql") {
          this.#graphql(body, send);
          return;
        }
        if (this.rate_limited) {
          send(403, { message: "rate limit" }, { "x-ratelimit-remaining": "0", "retry-after": "120" });
          return;
        }
        const members = /^\/orgs\/([^/]+)\/members$/.exec(seen.path);
        if (members?.[1] !== undefined) {
          const list = this.members[members[1]];
          if (list === undefined || list === 404) {
            send(404, { message: "Not Found" });
          } else {
            send(200, list);
          }
          return;
        }
        const commits = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/commits$/.exec(seen.path);
        if (commits?.[1] !== undefined && commits[2] !== undefined) {
          const list = this.commits[`${commits[1]}#${commits[2]}`];
          send(list === undefined ? 404 : 200, list ?? { message: "Not Found" });
          return;
        }
        send(404, { message: "Not Found" });
      });
    });
  }

  #graphql(raw: string, send: (status: number, json: unknown) => void): void {
    if (this.graphql_errors !== null) {
      send(200, { data: null, errors: this.graphql_errors });
      return;
    }
    if (this.graphql_status !== null) {
      send(this.graphql_status, { message: "denied" });
      return;
    }
    const q = graphqlBody.parse(JSON.parse(raw));
    const cursor = q.variables.cursor;
    if (q.query.includes("organization(login")) {
      const entry = this.providers.org[q.variables.org ?? ""];
      if (entry === "error") {
        send(200, {
          data: { organization: null },
          errors: [{ type: "FORBIDDEN", message: "needs read:org" }],
        });
        return;
      }
      send(200, {
        data: { organization: { samlIdentityProvider: provider(entry ?? null, cursor) } },
      });
      return;
    }
    if (q.query.includes("oidcProvider")) {
      send(200, {
        data: { enterprise: { ownerInfo: { oidcProvider: provider(this.providers.oidc, cursor) } } },
      });
      return;
    }
    send(200, {
      data: { enterprise: { ownerInfo: { samlIdentityProvider: provider(this.providers.ent, cursor) } } },
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, "127.0.0.1", resolve);
    });
    const addr = this.#server.address();
    this.base = addr !== null && typeof addr === "object" ? `http://127.0.0.1:${String(addr.port)}` : "";
  }
  stop(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }
  reset(): void {
    this.seen = [];
    this.members = {};
    this.providers = { org: {}, ent: null, oidc: null };
    this.commits = {};
    this.rate_limited = false;
    this.graphql_status = null;
    this.graphql_errors = null;
  }
  graphqlCalls(): Seen[] {
    return this.seen.filter((s) => s.path === "/graphql");
  }
}

let t: TestEnv;
const fake = new FakeGithub();
const ACME = "01920000-0000-7000-8000-0000000000a1";
const GLOBEX = "01920000-0000-7000-8000-0000000000b2";

interface CtxOptions {
  token?: string | null;
  slug?: string | null;
  org_login?: string | null;
}

function ctxFor(opts: CtxOptions = {}): JobCtx {
  const stores: Stores = {
    ...t.stores,
    config: {
      ...t.stores.config,
      github_saml_token: opts.token === null ? null : new Secret(opts.token ?? PAT),
      github_enterprise_slug: opts.slug ?? null,
      github_org_login: opts.org_login ?? "acme",
      default_org_id: ACME,
    },
  };
  return {
    stores,
    job: { id: newId(), org_id: ACME, kind: "identity_sync" },
    attempt: 0,
    deadline_passed: false,
    github: new GithubClient({
      app_id: "4242",
      private_key_pem: PEM,
      api_base_url: fake.base,
      graphql_url: `${fake.base}/graphql`,
      git_url_template: "file:///remotes/{full_name}.git",
      clock: t.stores.clock,
    }),
    mirrors_root: "/tmp",
    log: t.stores.log,
    signal: new AbortController().signal,
  };
}

async function run(scope: "saml" | "commit_correlation" | "all", opts: CtxOptions = {}): Promise<JobOutcome> {
  return handler.run(ctxFor(opts), { scope });
}

async function seedOrgs(): Promise<void> {
  await t.owner
    .insertInto("orgs")
    .values([
      { id: ACME, name: "Acme", slug: "acme", is_default: true, directory_source: "manual" },
      { id: GLOBEX, name: "Globex", slug: "globex", is_default: false, directory_source: "manual" },
    ])
    .execute();
}

async function person(email: string, o: { active?: boolean } = {}): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("people")
    .values({
      id,
      display_name: email.split("@")[0] ?? email,
      primary_email: email,
      active: o.active ?? true,
    })
    .execute();
  return id;
}

async function installation(org: Uuid, external_id: number, account_login: string): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("git_installations")
    .values({ id, org_id: org, provider: "github", external_id: String(external_id), account_login })
    .execute();
  return id;
}

async function repo(org: Uuid, installation_id: Uuid, full_name: string): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("repos")
    .values({
      id,
      org_id: org,
      installation_id,
      provider: "github",
      external_id: String(Math.floor(Math.random() * 1e9)),
      full_name,
      url_normalized: `github.com/${full_name}`,
      url_key: `github.com/${full_name}`.toLowerCase(),
    })
    .execute();
  return id;
}

async function pr(org: Uuid, repo_id: Uuid, number: number, author: number): Promise<Uuid> {
  const id = newId();
  await t.owner
    .insertInto("pull_requests")
    .values({
      id,
      org_id: org,
      repo_id,
      number,
      external_id: String(7_000_000 + number),
      author_github_user_id: String(author),
      base_ref: "main",
      head_ref: `f${String(number)}`,
      state: "open",
      opened_at: new Date(NOW.getTime() - number * 1000),
    })
    .execute();
  return id;
}

async function review(org: Uuid, pr_id: Uuid, reviewer: number): Promise<void> {
  await t.owner
    .insertInto("pr_reviews")
    .values({
      org_id: org,
      github_review_id: String(Math.floor(Math.random() * 1e12)),
      pr_id,
      reviewer_github_user_id: String(reviewer),
      state: "approved",
    })
    .execute();
}

async function account(id: number) {
  return t.owner
    .selectFrom("github_accounts")
    .selectAll()
    .where("github_user_id", "=", String(id))
    .executeTakeFirst();
}

async function auditRows(action: string) {
  return t.owner.selectFrom("audit_log").selectAll().where("action", "=", action).execute();
}

async function queue(org: Uuid, kind = "github_login"): Promise<string[]> {
  const rows = await db.withOrg(t.stores, org, (tx) =>
    tx.selectFrom("v_identity_queue").select("label").where("kind", "=", kind).execute(),
  );
  return rows.map((r) => r.label ?? "").sort();
}

function link(id: number, login: string, who: Uuid | null, source: LinkSource | null) {
  return db.withPlatform(t.stores, (tx) => linkAccount(tx, id, login, who, source, NOW));
}

const samlNode = (
  databaseId: number,
  login: string,
  o: { nameId?: string; emails?: string[]; scim?: string; scimEmails?: string[] },
) => ({
  samlIdentity: { nameId: o.nameId ?? null, emails: (o.emails ?? []).map((value) => ({ value })) },
  scimIdentity:
    o.scim === undefined && o.scimEmails === undefined
      ? null
      : { username: o.scim ?? null, emails: (o.scimEmails ?? []).map((value) => ({ value })) },
  user: { login, databaseId },
});
const oidcNode = (databaseId: number, login: string, scim: string) => ({
  scimIdentity: { username: scim, emails: [] },
  user: { login, databaseId },
});
const commitOf = (author_id: number | null, login: string, email: string) => ({
  sha: "a".repeat(40),
  author: author_id === null ? null : { id: author_id, login },
  commit: { author: { name: "x", email }, committer: { name: "x", email } },
});

beforeAll(async () => {
  t = await createTestEnv();
  await fake.start();
});
afterAll(async () => {
  await fake.stop();
  await t.drop();
});
beforeEach(async () => {
  fake.reset();
  t.stores.test_clock?.set(NOW);
  await sql`TRUNCATE github_accounts, person_emails, people, audit_log, pr_reviews, pull_requests, repo_commits, repos, git_installations, orgs CASCADE`.execute(
    t.owner,
  );
  await seedOrgs();
});

describe("SAML and EMU lookups", () => {
  it("saml_org_level_links (GH-034): two pages, links by nameId, with the PAT and not the installation token", async () => {
    const alice = await person("alice@acme.example");
    const bob = await person("bob@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [
      [samlNode(501, "alice-gh", { nameId: "alice@acme.example" })],
      [samlNode(502, "bob-gh", { nameId: "BOB@acme.example" })],
    ];
    expect(await run("saml")).toEqual({ kind: "done" });
    const a = await account(501);
    expect(a?.person_id).toBe(alice);
    expect(a?.link_source).toBe("saml");
    expect(a?.login).toBe("alice-gh");
    expect((await account(502))?.person_id).toBe(bob);
    const calls = fake.graphqlCalls();
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.authorization === `bearer ${PAT}`)).toBe(true);
  });

  it("saml_enterprise_fallback (GH-035): org provider null, enterprise provider links alice", async () => {
    const alice = await person("alice@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = null;
    fake.providers.ent = [[samlNode(501, "alice-gh", { nameId: "alice@acme.example" })]];
    expect(await run("saml", { slug: "acme-ent" })).toEqual({ kind: "done" });
    expect((await account(501))?.person_id).toBe(alice);
    expect((await account(501))?.link_source).toBe("saml");
  });

  it("saml_no_enterprise_slug (GH-035): org null and no slug -> done, nothing linked, no enterprise query", async () => {
    await person("alice@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = null;
    fake.providers.ent = [[samlNode(501, "alice-gh", { nameId: "alice@acme.example" })]];
    expect(await run("saml")).toEqual({ kind: "done" });
    expect(await account(501)).toBeUndefined();
    expect(fake.graphqlCalls()).toHaveLength(1);
  });

  it("emu_oidc_fallback (GH-042): org and enterprise SAML null, OIDC scim username links alice_acme", async () => {
    const alice = await person("alice@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = null;
    fake.providers.ent = null;
    fake.providers.oidc = [[oidcNode(501, "alice_acme", "alice@acme.example")]];
    expect(await run("saml", { slug: "acme-ent" })).toEqual({ kind: "done" });
    const a = await account(501);
    expect(a?.person_id).toBe(alice);
    expect(a?.link_source).toBe("saml");
    expect(a?.login).toBe("alice_acme");
  });

  it("emu_saml_scim_emails (GH-042): the SAML emails do not match, the SCIM email does", async () => {
    const alice = await person("alice@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = null;
    fake.providers.ent = [
      [
        samlNode(501, "alice_acme", {
          nameId: "opaque-id",
          emails: ["x@other.example"],
          scimEmails: ["alice@acme.example"],
        }),
      ],
    ];
    await run("saml", { slug: "acme-ent" });
    expect((await account(501))?.person_id).toBe(alice);
  });

  it("saml_unavailable_audited (GH-042): all three null -> one audit row per day, commit correlation still runs", async () => {
    const bob = await person("bob@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await pr(ACME, r, 7, 502);
    fake.members.acme = [{ id: 502, login: "bob-gh", type: "User" }];
    fake.commits["acme/alpha#7"] = [commitOf(502, "bob-gh", "bob@acme.example")];
    fake.providers.org.acme = null;
    expect(await run("all", { slug: "acme-ent" })).toEqual({ kind: "done" });
    expect(await auditRows("saml_unavailable")).toHaveLength(1);
    expect((await account(502))?.person_id).toBe(bob);
    expect((await account(502))?.link_source).toBe("commit_email");
    await run("all", { slug: "acme-ent" });
    expect(await auditRows("saml_unavailable")).toHaveLength(1);
  });

  it("an unmatched SAML identity is registered unresolved and its email enters the queue (GH-034, GH-038)", async () => {
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [[samlNode(503, "carol-gh", { nameId: "carol@acme.example" })]];
    await run("saml");
    const c = await account(503);
    expect(c?.person_id).toBeNull();
    expect(c?.link_source).toBeNull();
    const row = await t.owner
      .selectFrom("person_emails")
      .selectAll()
      .where("email", "=", "carol@acme.example")
      .executeTakeFirst();
    expect(row?.person_id).toBeNull();
    expect(row?.source).toBe("idp");
  });

  it("GraphQL errors (FORBIDDEN) skip SAML and the job still completes", async () => {
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = "error";
    expect(await run("saml")).toEqual({ kind: "done" });
  });

  it("no GITHUB_SAML_TOKEN skips SAML without any GraphQL call", async () => {
    await person("alice@acme.example");
    await installation(ACME, 7001, "acme");
    expect(await run("saml", { token: null })).toEqual({ kind: "done" });
    expect(fake.graphqlCalls()).toHaveLength(0);
  });

  // ADM1 item 3: no machine token at all: the job completes in one run, registers members and still links by commit email
  it("no_pat_commit_email_still_links (ADM1, GH-036): scope all without GITHUB_SAML_TOKEN, no GraphQL call, done", async () => {
    const bob = await person("bob@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await pr(ACME, r, 7, 502);
    fake.members.acme = [{ id: 502, login: "bob-gh", type: "User" }];
    fake.commits["acme/alpha#7"] = [commitOf(502, "bob-gh", "bob@acme.example")];
    expect(await run("all", { token: null })).toEqual({ kind: "done" });
    expect(fake.graphqlCalls()).toHaveLength(0);
    expect((await account(502))?.person_id).toBe(bob);
    expect((await account(502))?.link_source).toBe("commit_email");
    // the second run changes nothing and still completes
    expect(await run("all", { token: null })).toEqual({ kind: "done" });
  });

  // ADM1 item 3: github.identity_pat_enabled = false for one org only
  it("pat_switch_off_skips_only_that_org (ADM1): globex is not queried with the token, acme still is", async () => {
    const alice = await person("alice@acme.example");
    await person("gina@globex.example");
    await installation(ACME, 7001, "acme");
    await installation(GLOBEX, 7002, "globex");
    fake.providers.org.acme = [[samlNode(501, "alice-gh", { nameId: "alice@acme.example" })]];
    fake.providers.org.globex = [[samlNode(601, "gina-gh", { nameId: "gina@globex.example" })]];
    await t.owner
      .insertInto("settings")
      .values({ org_id: GLOBEX, key: "github.identity_pat_enabled", value: sql`'false'::jsonb` })
      .execute();
    expect(await run("saml")).toEqual({ kind: "done" });
    expect((await account(501))?.person_id).toBe(alice);
    expect((await account(601))?.person_id ?? null).toBeNull();
    const logins = fake
      .graphqlCalls()
      .map(
        (c) =>
          z.looseObject({ variables: z.looseObject({ org: z.string() }) }).parse(JSON.parse(c.body)).variables
            .org,
      );
    expect(logins).toEqual(["acme"]);
    // idempotent
    expect(await run("saml")).toEqual({ kind: "done" });
  });

  it("saml_per_installation (GH-034, G34 item 15): each installation is queried with its own login", async () => {
    const alice = await person("alice@acme.example");
    const gina = await person("gina@globex.example");
    await installation(ACME, 7001, "acme");
    await installation(GLOBEX, 7002, "globex");
    fake.providers.org.acme = [[samlNode(501, "alice-gh", { nameId: "alice@acme.example" })]];
    fake.providers.org.globex = [[samlNode(601, "gina-gh", { nameId: "gina@globex.example" })]];
    await run("saml", { org_login: "not-used" });
    expect((await account(501))?.person_id).toBe(alice);
    expect((await account(601))?.person_id).toBe(gina);
    const logins = fake
      .graphqlCalls()
      .map(
        (c) =>
          z.looseObject({ variables: z.looseObject({ org: z.string() }) }).parse(JSON.parse(c.body)).variables
            .org,
      );
    expect(logins.sort()).toEqual(["acme", "globex"]);
  });

  it("a suspended installation is skipped", async () => {
    await installation(ACME, 7001, "acme");
    await t.owner.updateTable("git_installations").set({ suspended_at: NOW }).execute();
    fake.providers.org.acme = [[]];
    await run("saml");
    expect(fake.graphqlCalls()).toHaveLength(0);
  });
});

describe("conservative link rules", () => {
  it("one login whose emails resolve to two persons is never linked (GH-034)", async () => {
    await person("alice@acme.example");
    await person("alice.work@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [
      [samlNode(501, "alice-gh", { nameId: "alice@acme.example", emails: ["alice.work@acme.example"] })],
    ];
    await run("saml");
    const a = await account(501);
    expect(a?.person_id).toBeNull();
    expect(a?.link_source).toBeNull();
    expect(await auditRows("identity_ambiguous")).toHaveLength(1);
  });

  it("one email owned by two persons never links (people.primary_email of A, person_emails of B)", async () => {
    await person("shared@acme.example");
    const b = await person("b@acme.example");
    await t.owner
      .insertInto("person_emails")
      .values({ email: "shared@acme.example", person_id: b, source: "idp" })
      .execute();
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [[samlNode(501, "x-gh", { nameId: "shared@acme.example" })]];
    await run("saml");
    expect((await account(501))?.person_id).toBeNull();
    expect(await auditRows("identity_ambiguous")).toHaveLength(1);
  });

  it("an unowned person_emails row, an inactive person and a noreply email never link", async () => {
    await person("gone@acme.example", { active: false });
    await t.owner
      .insertInto("person_emails")
      .values({ email: "free@acme.example", person_id: null, source: "git" })
      .execute();
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [
      [
        samlNode(501, "a-gh", { nameId: "gone@acme.example" }),
        samlNode(502, "b-gh", { nameId: "free@acme.example" }),
      ],
    ];
    await run("saml");
    expect((await account(501))?.person_id).toBeNull();
    expect((await account(502))?.person_id).toBeNull();
  });

  it("a person_emails row owned through a trusted sign-in resolves (IDN-003)", async () => {
    const alice = await person("alice@acme.example");
    await t.owner
      .insertInto("person_emails")
      .values({ email: "alice.alias@acme.example", person_id: alice, source: "idp" })
      .execute();
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [[samlNode(501, "alice-gh", { nameId: "alice.alias@acme.example" })]];
    await run("saml");
    expect((await account(501))?.person_id).toBe(alice);
  });

  it("commit correlation: noreply emails are skipped and two persons for one login never link (GH-036)", async () => {
    await person("p1@acme.example");
    await person("p2@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await pr(ACME, r, 7, 502);
    await pr(ACME, r, 8, 503);
    fake.members.acme = [
      { id: 502, login: "x-gh", type: "User" },
      { id: 503, login: "y-gh", type: "User" },
    ];
    fake.commits["acme/alpha#7"] = [
      commitOf(502, "x-gh", "p1@acme.example"),
      commitOf(502, "x-gh", "p2@acme.example"),
    ];
    fake.commits["acme/alpha#8"] = [commitOf(503, "y-gh", "503+y-gh@users.noreply.github.com")];
    await run("commit_correlation");
    expect((await account(502))?.person_id).toBeNull();
    expect((await account(503))?.person_id).toBeNull();
    expect(await auditRows("identity_ambiguous")).toHaveLength(1);
  });

  it("commit correlation ignores commits that GitHub attributes to another account", async () => {
    await person("bob@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await pr(ACME, r, 7, 502);
    fake.members.acme = [{ id: 502, login: "bob-gh", type: "User" }];
    fake.commits["acme/alpha#7"] = [
      commitOf(999, "other", "bob@acme.example"),
      commitOf(null, "", "bob@acme.example"),
    ];
    await run("commit_correlation");
    expect((await account(502))?.person_id).toBeNull();
  });
});

describe("linkAccount ranking", () => {
  it("weaker_source_does_not_overwrite (GH-036 AC2): saml stays, an identity_conflict row is written", async () => {
    const alice = await person("alice@acme.example");
    const other = await person("other@acme.example");
    expect(await link(501, "alice-gh", alice, "saml")).toEqual({ kind: "linked" });
    expect(await link(501, "alice-gh", other, "commit_email")).toEqual({ kind: "conflict", existing: alice });
    expect(await link(501, "alice-gh", other, "user_oauth")).toEqual({ kind: "conflict", existing: alice });
    expect(await link(501, "alice-gh", other, "saml")).toEqual({ kind: "conflict", existing: alice });
    const a = await account(501);
    expect(a?.person_id).toBe(alice);
    expect(a?.link_source).toBe("saml");
    expect(await auditRows("identity_conflict")).toHaveLength(3);
  });

  it("manual_wins: a manual link replaces saml and is never replaced by a weaker source", async () => {
    const alice = await person("alice@acme.example");
    const carol = await person("carol@acme.example");
    await link(501, "alice-gh", alice, "saml");
    expect(await link(501, "alice-gh", carol, "manual")).toEqual({ kind: "linked" });
    expect((await account(501))?.person_id).toBe(carol);
    expect(await link(501, "alice-gh", alice, "saml")).toEqual({ kind: "conflict", existing: carol });
    expect(await link(501, "alice-gh", alice, "user_oauth")).toEqual({ kind: "conflict", existing: carol });
    const a = await account(501);
    expect(a?.person_id).toBe(carol);
    expect(a?.link_source).toBe("manual");
  });

  it("the same person with a stronger source upgrades the source; a weaker one changes nothing", async () => {
    const alice = await person("alice@acme.example");
    await link(501, "alice-gh", alice, "commit_email");
    expect(await link(501, "alice-gh", alice, "saml")).toEqual({ kind: "linked" });
    expect((await account(501))?.link_source).toBe("saml");
    expect(await link(501, "alice-gh", alice, "commit_email")).toEqual({ kind: "unchanged" });
    expect((await account(501))?.link_source).toBe("saml");
  });

  it("registering an unresolved login never overwrites a link, but follows a rename", async () => {
    const alice = await person("alice@acme.example");
    await link(501, "alice-gh", alice, "saml");
    expect(await link(501, "alice-renamed", null, null)).toEqual({ kind: "unchanged" });
    const a = await account(501);
    expect(a?.person_id).toBe(alice);
    expect(a?.link_source).toBe("saml");
    expect(a?.login).toBe("alice-renamed");
  });

  it("bots are registered but never linked to a person (GH-038)", async () => {
    const alice = await person("alice@acme.example");
    await link(900, "copilot-swe-agent[bot]", alice, "manual");
    const b = await account(900);
    expect(b?.person_id).toBeNull();
    expect(b?.link_source).toBeNull();
  });

  it("a person without a source is refused", async () => {
    const alice = await person("alice@acme.example");
    await expect(link(501, "alice-gh", alice, null)).rejects.toThrow();
  });
});

describe("members, activity and the queue", () => {
  it("members_registered_unresolved: carol has no evidence and stays unresolved with a NULL source", async () => {
    await installation(ACME, 7001, "acme");
    fake.members.acme = [{ id: 503, login: "carol", type: "User" }];
    await run("commit_correlation");
    const c = await account(503);
    expect(c?.person_id).toBeNull();
    expect(c?.link_source).toBeNull();
  });

  it("a user-account installation (members 404) is skipped", async () => {
    await installation(ACME, 7001, "some-user");
    fake.members["some-user"] = 404;
    expect(await run("all")).toEqual({ kind: "done" });
  });

  it("pr_author_person_refreshed (GH-031): linking updates earlier PRs; unlinking clears them", async () => {
    const alice = await person("alice@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    const p = await pr(ACME, r, 7, 501);
    fake.members.acme = [{ id: 501, login: "alice-gh", type: "User" }];
    fake.providers.org.acme = [[samlNode(501, "alice-gh", { nameId: "alice@acme.example" })]];
    await run("saml");
    const row = () =>
      t.owner
        .selectFrom("pull_requests")
        .select("author_person_id")
        .where("id", "=", p)
        .executeTakeFirstOrThrow();
    expect((await row()).author_person_id).toBe(alice);
    await t.owner.updateTable("github_accounts").set({ person_id: null, link_source: null }).execute();
    await run("commit_correlation");
    expect((await row()).author_person_id).toBeNull();
  });

  it("bots_not_in_queue (GH-038) and the queue holds only carol after the fixtures (DoD)", async () => {
    const alice = await person("alice@acme.example");
    await person("bob@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    const p1 = await pr(ACME, r, 1, 501);
    await pr(ACME, r, 2, 502);
    await review(ACME, p1, 503);
    await review(ACME, p1, 900);
    await pr(ACME, r, 3, 900);
    fake.members.acme = [
      { id: 501, login: "alice", type: "User" },
      { id: 502, login: "bob", type: "User" },
      { id: 503, login: "carol", type: "User" },
      { id: 900, login: "copilot-swe-agent[bot]", type: "Bot" },
    ];
    fake.providers.org.acme = [[samlNode(501, "alice", { nameId: "alice@acme.example" })]];
    fake.commits["acme/alpha#2"] = [commitOf(502, "bob", "bob@acme.example")];
    await run("all");
    expect((await account(501))?.person_id).toBe(alice);
    expect((await account(502))?.link_source).toBe("commit_email");
    expect(await account(900)).toBeDefined();
    expect(await queue(ACME)).toEqual(["carol"]);
  });

  it("identity_queue_scoped_to_org (G36 item 12): a login seen only in globex is listed only there", async () => {
    const ia = await installation(ACME, 7001, "acme");
    const ig = await installation(GLOBEX, 7002, "globex");
    const ra = await repo(ACME, ia, "acme/alpha");
    const rg = await repo(GLOBEX, ig, "globex/web");
    const pg = await pr(GLOBEX, rg, 1, 700);
    await review(GLOBEX, pg, 701);
    await pr(ACME, ra, 1, 800);
    await link(700, "only-globex", null, null);
    await link(701, "reviewer-globex", null, null);
    await link(800, "only-acme", null, null);
    await link(999, "no-activity", null, null);
    expect(await queue(GLOBEX)).toEqual(["only-globex", "reviewer-globex"]);
    expect(await queue(ACME)).toEqual(["only-acme"]);
  });

  it("the queue lists unowned emails that appear in an org's commits", async () => {
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await t.owner
      .insertInto("repo_commits")
      .values({ org_id: ACME, repo_id: r, commit_sha: "c".repeat(40), author_email: "dave@example.com" })
      .execute();
    await t.owner
      .insertInto("person_emails")
      .values({ email: "dave@example.com", person_id: null, source: "git" })
      .execute();
    await t.owner
      .insertInto("person_emails")
      .values({ email: "unseen@example.com", person_id: null, source: "git" })
      .execute();
    expect(await queue(ACME, "email")).toEqual(["dave@example.com"]);
    expect(await queue(GLOBEX, "email")).toEqual([]);
  });
});

describe("idempotency and errors", () => {
  it("second_run_changes_nothing: no github_accounts row and no PR row changes on the second run", async () => {
    await person("alice@acme.example");
    await person("bob@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await pr(ACME, r, 1, 501);
    await pr(ACME, r, 2, 502);
    fake.members.acme = [
      { id: 501, login: "alice", type: "User" },
      { id: 502, login: "bob", type: "User" },
      { id: 503, login: "carol", type: "User" },
    ];
    fake.providers.org.acme = [[samlNode(501, "alice", { nameId: "alice@acme.example" })]];
    fake.commits["acme/alpha#2"] = [commitOf(502, "bob", "bob@acme.example")];
    await run("all");
    const snapshot = async () => ({
      accounts: await t.owner.selectFrom("github_accounts").selectAll().orderBy("github_user_id").execute(),
      prs: await t.owner
        .selectFrom("pull_requests")
        .select(["id", "author_person_id", "updated_at"])
        .orderBy("id")
        .execute(),
      emails: await t.owner.selectFrom("person_emails").selectAll().orderBy("email").execute(),
      audit: await t.owner.selectFrom("audit_log").select(["action", "target"]).orderBy("id").execute(),
    });
    const first = await snapshot();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(await run("all")).toEqual({ kind: "done" });
    expect(await snapshot()).toEqual(first);
  });

  it("a rate limit becomes a retry at the reset time (intoOutcome)", async () => {
    await installation(ACME, 7001, "acme");
    fake.rate_limited = true;
    const out = await run("all");
    expect(out.kind).toBe("retry");
    if (out.kind === "retry") {
      expect(out.after_ms).toBeGreaterThanOrEqual(5000);
    }
  });

  it("a stack without a GitHub App fails the job (not_configured)", async () => {
    await installation(ACME, 7001, "acme");
    const ctx = ctxFor();
    const bare: JobCtx = {
      ...ctx,
      github: new GithubClient({
        app_id: "",
        private_key_pem: "",
        api_base_url: fake.base,
        graphql_url: `${fake.base}/graphql`,
        git_url_template: "",
      }),
    };
    expect((await handler.run(bare, { scope: "all" })).kind).toBe("fail");
  });

  it("a bad payload fails the job", async () => {
    expect((await handler.run(ctxFor(), { scope: "nope" })).kind).toBe("fail");
  });

  it("a manual decision is not undone by SAML, and the repeated conflict is audited once (job level)", async () => {
    const alice = await person("alice@acme.example");
    const carol = await person("carol@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    await pr(ACME, r, 7, 501);
    await link(501, "alice-gh", carol, "manual");
    fake.providers.org.acme = [[samlNode(501, "alice-gh", { nameId: "alice@acme.example" })]];
    fake.members.acme = [{ id: 501, login: "alice-gh", type: "User" }];
    await run("all");
    await run("all");
    const a = await account(501);
    expect(a?.person_id).toBe(carol);
    expect(a?.link_source).toBe("manual");
    expect(a?.person_id).not.toBe(alice);
    expect(await auditRows("identity_conflict")).toHaveLength(1);
    // a linked account is never looked at by commit correlation
    expect(fake.seen.filter((s) => s.path.endsWith("/commits"))).toHaveLength(0);
    const row = await t.owner
      .selectFrom("pull_requests")
      .select("author_person_id")
      .executeTakeFirstOrThrow();
    expect(row.author_person_id).toBe(carol);
  });

  it("GITHUB_ORG_LOGIN stands in only for the default org's first installation without a login", async () => {
    await installation(ACME, 7001, "");
    await installation(GLOBEX, 7002, "");
    fake.providers.org.acme = [[]];
    await run("saml", { org_login: "acme" });
    const orgs = fake.graphqlCalls().map((c) => graphqlBody.parse(JSON.parse(c.body)).variables.org);
    expect(orgs).toEqual(["acme"]);
  });

  it("R1: a GraphQL RATE_LIMITED error is a retry at the reset time, not a skipped SAML lookup", async () => {
    await installation(ACME, 7001, "acme");
    fake.graphql_errors = [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user" }];
    const out = await run("saml");
    expect(out.kind).toBe("retry");
    if (out.kind === "retry") {
      expect(out.after_ms).toBeGreaterThanOrEqual(5000);
      expect(out.reason).toBe("github rate limit");
    }
    // another GraphQL error is still skipped
    fake.graphql_errors = [{ type: "FORBIDDEN", message: "needs read:org" }];
    expect(await run("saml")).toEqual({ kind: "done" });
  });

  it("R5: the enterprise providers are asked once per run, also when they answer null", async () => {
    await installation(ACME, 7001, "acme");
    await installation(GLOBEX, 7002, "globex");
    await run("saml", { slug: "acme-ent" });
    // two org queries, one enterprise SAML query, one enterprise OIDC query
    expect(fake.graphqlCalls()).toHaveLength(4);
  });

  it("R3: an address with a non-ASCII look-alike character never matches (Kelvin sign)", async () => {
    await person("kelvin@acme.example");
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = [[samlNode(501, "k-gh", { nameId: "Kelvin@acme.example" })]];
    await run("saml");
    expect((await account(501))?.person_id).toBeNull();
    expect("Kelvin@acme.example".toLowerCase()).toBe("kelvin@acme.example");
  });

  it("R2: an account beyond the first 200 is examined on some day (rotation by the injected clock)", async () => {
    await person("target@acme.example");
    const inst = await installation(ACME, 7001, "acme");
    const r = await repo(ACME, inst, "acme/alpha");
    const rows = Array.from({ length: 250 }, (_, i) => ({
      github_user_id: String(10_000 + i),
      login: `filler-${String(i)}`,
    }));
    await t.owner.insertInto("github_accounts").values(rows).execute();
    await pr(ACME, r, 9, 10_249);
    fake.commits["acme/alpha#9"] = [commitOf(10_249, "filler-249", "target@acme.example")];
    let day = 0;
    for (; day < 30; day++) {
      t.stores.test_clock?.set(new Date(NOW.getTime() + day * 24 * 3600 * 1000));
      await run("commit_correlation");
      if ((await account(10_249))?.person_id !== null) {
        break;
      }
    }
    expect(day).toBeLessThan(30);
    expect((await account(10_249))?.link_source).toBe("commit_email");
  });

  it("R7: saml_unavailable is written once per injected-clock day", async () => {
    await installation(ACME, 7001, "acme");
    fake.providers.org.acme = null;
    await run("saml");
    await run("saml");
    expect(await auditRows("saml_unavailable")).toHaveLength(1);
    t.stores.test_clock?.set(new Date(NOW.getTime() + 25 * 3600 * 1000));
    await run("saml");
    await run("saml");
    expect(await auditRows("saml_unavailable")).toHaveLength(2);
  });

  it("with no installations the job completes and writes nothing", async () => {
    expect(await run("all")).toEqual({ kind: "done" });
    expect(await t.owner.selectFrom("github_accounts").selectAll().execute()).toHaveLength(0);
  });

  it("audit rows of a conflict are readable by the platform scope", async () => {
    const alice = await person("alice@acme.example");
    const other = await person("other@acme.example");
    await link(501, "a", alice, "saml");
    await link(501, "a", other, "user_oauth");
    const rows = await db.withPlatform(t.stores, (tx) =>
      tx.selectFrom("audit_log").select("details").where("action", "=", "identity_conflict").execute(),
    );
    expect(rows).toHaveLength(1);
  });
});
