// T48 integration tests of the email domain claims (09 section 10.8 TS31 item 1): an org claims a domain (pending), a platform
// superuser or operator approves or rejects it, and only approved domains take part in email-code sign-in and join requests.
// Implements ORG-018 (domains), IDN-045 (codes honour approved domains only), ORG-009 (platform roles), PRV-018 (audit rows).
import { directory, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { startSink, type Sink } from "./t48_smtp.js";

const CSRF = { "x-requested-with": "gitai-web" };
const T0 = new Date("2026-12-02T10:00:00.000Z");

let scratch: Scratch;
let sink: Sink;
let app: FastifyInstance;
let n = 0;

beforeAll(async () => {
  sink = await startSink();
  scratch = await createScratch({
    SMTP_URL: `smtp://127.0.0.1:${String(sink.port)}`,
    EMAIL_FROM: "gitai@example.test",
  });
  scratch.stores.test_clock?.set(T0);
  app = await buildApp(createAppState(scratch.stores));
});
afterAll(async () => {
  await app.close();
  await scratch.drop();
  await sink.close();
});

const uniq = (label: string): string => {
  n += 1;
  return `${label}${String(n)}${Math.random().toString(36).slice(2, 6)}`;
};

interface Person {
  id: Uuid;
  email: string;
  cookie: string;
}

async function org(codes = true): Promise<{ id: Uuid; slug: string }> {
  const slug = uniq("o");
  const id = await scratch.insertOrg(slug);
  if (!codes) {
    await scratch.owner.query(
      "INSERT INTO settings (org_id, key, value) VALUES ($1, 'auth.email_code_enabled', 'false'::jsonb)",
      [id],
    );
  }
  return { id, slug };
}

async function signIn(
  slug: string | null,
  role: "member" | "admin",
  platform?: "superuser" | "operator" | "analyst",
): Promise<Person> {
  const email = `${uniq(platform ?? role)}@t48.test`;
  const id = await directory.devLogin(
    scratch.stores,
    {
      email,
      orgs: slug === null ? [] : [{ slug, role }],
      ...(slug === null ? {} : { home: slug }),
      ...(platform === undefined ? {} : { platform_role: platform }),
    },
    T0,
  );
  const cookie = await directory.createSession(
    scratch.stores,
    scratch.stores.config.default_org_id,
    id,
    null,
    T0,
  );
  return { id, email, cookie };
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;
function call(
  who: Person | null,
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
  headers = CSRF,
): Promise<Res> {
  return app.inject({
    method,
    url,
    ...(who === null ? {} : { cookies: { gitai_session: who.cookie } }),
    headers,
    ...(payload === undefined ? {} : { payload }),
  });
}

async function q<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

const domainName = (): string => `${uniq("co")}.test`;

async function codeRequest(email: string): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: "/auth/email-code/request",
    headers: { ...CSRF, "x-forwarded-for": `198.51.100.${String(n % 250)}` },
    payload: { email },
  });
  expect(res.statusCode).toBe(202);
}

describe("claims", () => {
  // ORG-018
  it("a_claim_is_pending_holds_the_domain_and_is_listed_with_its_status", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(a.slug, "admin");
    const adminB = await signIn(b.slug, "admin");
    const domain = domainName();
    const made = await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    expect(made.statusCode).toBe(202);
    expect(made.json()).toMatchObject({ domain, status: "pending" });
    expect(await q("SELECT status, requested_by FROM org_email_domains WHERE domain = $1", [domain])).toEqual(
      [{ status: "pending", requested_by: adminA.id }],
    );
    // a pending claim holds the domain against another org
    expect((await call(adminB, "POST", "/v1/admin/email-domains", { domain })).statusCode).toBe(409);
    expect((await call(adminA, "GET", "/v1/admin/email-domains")).json()).toEqual({
      items: [{ domain, status: "pending" }],
    });
    // and org B cannot see it
    expect((await call(adminB, "GET", "/v1/admin/email-domains")).json()).toEqual({ items: [] });
    // asking again changes nothing and writes nothing
    const again = await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: "pending" });
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'email_domain.claim'", [a.id]),
    ).toHaveLength(1);
  });

  // ORG-018: rows that existed before the migration are approved
  it("a_row_without_a_status_is_approved", async () => {
    const a = await org();
    const domain = domainName();
    await scratch.owner.query("INSERT INTO org_email_domains (domain, org_id) VALUES ($1, $2)", [
      domain,
      a.id,
    ]);
    expect(await q("SELECT status FROM org_email_domains WHERE domain = $1", [domain])).toEqual([
      { status: "approved" },
    ]);
  });

  // IDN-045, ORG-018: a pending domain enables neither a code nor a join request
  it("a_pending_domain_does_not_enable_codes_or_join_requests", async () => {
    const a = await org();
    const adminA = await signIn(a.slug, "admin");
    const domain = domainName();
    await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    const stranger = `${uniq("new")}@${domain}`;
    await codeRequest(stranger);
    const rows = await q<{ used_at: Date | null }>("SELECT used_at FROM email_login_codes WHERE email = $1", [
      stranger,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.used_at).not.toBeNull(); // the spent decoy row: no code was issued
    expect(sink.to(stranger)).toHaveLength(0);
    const person = await directory.devLogin(
      scratch.stores,
      { email: `${uniq("p")}@${domain}`, orgs: [] },
      T0,
    );
    const address =
      (await q<{ primary_email: string }>("SELECT primary_email FROM people WHERE id = $1", [person]))[0]
        ?.primary_email ?? "";
    expect(await directory.requestJoin(scratch.stores, person, address, T0)).toBe(false);
    expect(await q("SELECT 1 FROM org_join_requests WHERE person_id = $1", [person])).toHaveLength(0);
    const found = await call(null, "POST", "/auth/discover", { email: stranger });
    expect(found.json()).toEqual({ methods: ["email_code"] });
  });

  // IDN-045, ORG-018, PRV-018: approve, then the domain works
  it("approve_then_sign_in_works", async () => {
    const a = await org();
    const adminA = await signIn(a.slug, "admin");
    const operator = await signIn(null, "member", "operator");
    const domain = domainName();
    await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    const list = await call(operator, "GET", "/v1/platform/email-domain-claims?status=pending");
    expect(list.statusCode).toBe(200);
    const mine = list
      .json<{ items: { domain: string; status: string; org_id: string; org_slug: string }[] }>()
      .items.filter((i) => i.domain === domain);
    expect(mine).toEqual([
      expect.objectContaining({ domain, status: "pending", org_id: a.id, org_slug: a.slug }),
    ]);
    const approved = await call(operator, "POST", `/v1/platform/email-domain-claims/${domain}/approve`);
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ domain, status: "approved" });
    expect(await q("SELECT status, decided_by FROM org_email_domains WHERE domain = $1", [domain])).toEqual([
      { status: "approved", decided_by: operator.id },
    ]);
    const audits = await q<{ org_id: string | null; actor_person_id: string }>(
      "SELECT org_id, actor_person_id FROM audit_log WHERE action = 'email_domain.approve' AND target = $1",
      [domain],
    );
    expect(audits).toEqual([{ org_id: null, actor_person_id: operator.id }]);
    // approving again is a no-op
    expect(
      (await call(operator, "POST", `/v1/platform/email-domain-claims/${domain}/approve`)).statusCode,
    ).toBe(200);
    expect(
      await q("SELECT 1 FROM audit_log WHERE action = 'email_domain.approve' AND target = $1", [domain]),
    ).toHaveLength(1);
    // the stranger now gets a code and a pending join request
    const stranger = `${uniq("new")}@${domain}`;
    await codeRequest(stranger);
    const code = await sink.code(stranger);
    const verified = await app.inject({
      method: "POST",
      url: "/auth/email-code/verify",
      headers: CSRF,
      payload: { email: stranger, code },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({ pending: true });
    expect(
      await q(
        "SELECT org_id, status FROM org_join_requests r JOIN people p ON p.id = r.person_id WHERE lower(p.primary_email) = $1",
        [stranger],
      ),
    ).toEqual([{ org_id: a.id, status: "pending" }]);
    expect((await call(null, "POST", "/auth/discover", { email: stranger })).json()).toMatchObject({
      methods: ["email_code"],
    });
  });

  // ORG-018, PRV-018: reject deletes the claim and frees the domain
  it("reject_frees_the_domain", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(a.slug, "admin");
    const adminB = await signIn(b.slug, "admin");
    const superuser = await signIn(null, "member", "superuser");
    const domain = domainName();
    await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    const rejected = await call(superuser, "POST", `/v1/platform/email-domain-claims/${domain}/reject`);
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toMatchObject({ domain, status: "rejected" });
    expect(await q("SELECT 1 FROM org_email_domains WHERE domain = $1", [domain])).toHaveLength(0);
    expect(
      await q<{ org_id: string | null }>(
        "SELECT org_id FROM audit_log WHERE action = 'email_domain.reject' AND target = $1",
        [domain],
      ),
    ).toEqual([{ org_id: null }]);
    // a repeat finds nothing and writes nothing
    expect(
      (await call(superuser, "POST", `/v1/platform/email-domain-claims/${domain}/reject`)).statusCode,
    ).toBe(404);
    expect(
      await q("SELECT 1 FROM audit_log WHERE action = 'email_domain.reject' AND target = $1", [domain]),
    ).toHaveLength(1);
    // the domain is free: org B may claim it
    expect((await call(adminB, "POST", "/v1/admin/email-domains", { domain })).statusCode).toBe(202);
  });

  // ORG-009: who may decide
  it("only_superusers_and_operators_decide", async () => {
    const a = await org();
    const adminA = await signIn(a.slug, "admin");
    const member = await signIn(a.slug, "member");
    const analyst = await signIn(null, "member", "analyst");
    const operator = await signIn(null, "member", "operator");
    const domain = domainName();
    await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    const attempts: ["GET" | "POST", string][] = [
      ["GET", "/v1/platform/email-domain-claims"],
      ["POST", `/v1/platform/email-domain-claims/${domain}/approve`],
      ["POST", `/v1/platform/email-domain-claims/${domain}/reject`],
    ];
    for (const [method, url] of attempts) {
      const m = method;
      // an org admin cannot approve their own claim, a member and an analyst cannot either
      for (const who of [adminA, member, analyst]) {
        expect((await call(who, m, url)).statusCode, `${method} ${url}`).toBe(403);
      }
      expect((await call(null, m, url)).statusCode, `${method} ${url} anonymous`).toBe(401);
    }
    expect(await q("SELECT status FROM org_email_domains WHERE domain = $1", [domain])).toEqual([
      { status: "pending" },
    ]);
    // the CSRF header is needed to decide
    const noHeader = await app.inject({
      method: "POST",
      url: `/v1/platform/email-domain-claims/${domain}/approve`,
      cookies: { gitai_session: operator.cookie },
    });
    expect(noHeader.statusCode).toBe(403);
    expect(
      (await call(operator, "POST", `/v1/platform/email-domain-claims/${domain}/approve`)).statusCode,
    ).toBe(200);
    expect(
      (await call(operator, "POST", "/v1/platform/email-domain-claims/not-claimed.test/approve")).statusCode,
    ).toBe(404);
  });

  // ORG-018: the platform list filters by status
  it("the_platform_list_filters_by_status", async () => {
    const a = await org();
    const adminA = await signIn(a.slug, "admin");
    const operator = await signIn(null, "member", "operator");
    const pending = domainName();
    const approved = domainName();
    await call(adminA, "POST", "/v1/admin/email-domains", { domain: pending });
    await call(adminA, "POST", "/v1/admin/email-domains", { domain: approved });
    await call(operator, "POST", `/v1/platform/email-domain-claims/${approved}/approve`);
    const names = async (status: string): Promise<string[]> =>
      (await call(operator, "GET", `/v1/platform/email-domain-claims?status=${status}`))
        .json<{ items: { domain: string }[] }>()
        .items.map((i) => i.domain);
    expect(await names("pending")).toContain(pending);
    expect(await names("pending")).not.toContain(approved);
    expect(await names("approved")).toContain(approved);
    expect((await call(operator, "GET", "/v1/platform/email-domain-claims?status=bogus")).statusCode).toBe(
      400,
    );
  });
});

describe("round 3 (R4, R9)", () => {
  // R4: revoking an approved claim deletes it and says what it was
  it("rejecting_an_approved_claim_revokes_it", async () => {
    const a = await org();
    const adminA = await signIn(a.slug, "admin");
    const operator = await signIn(null, "member", "operator");
    const domain = domainName();
    await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    await call(operator, "POST", `/v1/platform/email-domain-claims/${domain}/approve`);
    const revoked = await call(operator, "POST", `/v1/platform/email-domain-claims/${domain}/reject`);
    expect(revoked.statusCode).toBe(200);
    expect(await q("SELECT 1 FROM org_email_domains WHERE domain = $1", [domain])).toHaveLength(0);
    const audits = await q<{ details: { was: string; org_id: string } }>(
      "SELECT details FROM audit_log WHERE action = 'email_domain.reject' AND target = $1",
      [domain],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ was: "approved", org_id: a.id });
    // the people of that domain lose code sign-in
    const stranger = `${uniq("late")}@${domain}`;
    await codeRequest(stranger);
    expect(sink.to(stranger)).toHaveLength(0);
  });

  // R9: at most 20 pending claims per org; approved ones do not count
  it("an_org_may_hold_20_pending_claims", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(a.slug, "admin");
    const adminB = await signIn(b.slug, "admin");
    const operator = await signIn(null, "member", "operator");
    const names: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const d = domainName();
      names.push(d);
      expect((await call(adminA, "POST", "/v1/admin/email-domains", { domain: d })).statusCode).toBe(202);
    }
    const over = await call(adminA, "POST", "/v1/admin/email-domains", { domain: domainName() });
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ error: { code: "conflict" } });
    expect(over.json<{ error: { message: string } }>().error.message).toMatch(/20/);
    // another org has its own allowance
    expect((await call(adminB, "POST", "/v1/admin/email-domains", { domain: domainName() })).statusCode).toBe(
      202,
    );
    // an approval makes room
    await call(operator, "POST", `/v1/platform/email-domain-claims/${names[0] ?? ""}/approve`);
    expect((await call(adminA, "POST", "/v1/admin/email-domains", { domain: domainName() })).statusCode).toBe(
      202,
    );
    // asking again for a claim already held is not a new claim
    expect(
      (await call(adminA, "POST", "/v1/admin/email-domains", { domain: names[1] ?? "" })).statusCode,
    ).toBe(200);
  });

  // R9: the platform list is paged by domain
  it("the_platform_list_is_paged", async () => {
    const a = await org();
    const adminA = await signIn(a.slug, "admin");
    const operator = await signIn(null, "member", "operator");
    const prefix = uniq("page");
    const domains = ["a", "b", "c"].map((x) => `${x}-${prefix}.test`);
    for (const d of domains) {
      await call(adminA, "POST", "/v1/admin/email-domains", { domain: d });
    }
    const first = await call(
      operator,
      "GET",
      `/v1/platform/email-domain-claims?status=pending&limit=1&after=${encodeURIComponent(`a-${prefix}.tess`)}`,
    );
    const one = first.json<{ items: { domain: string }[]; next: string | null }>();
    expect(one.items.map((i) => i.domain)).toEqual([domains[0]]);
    expect(one.next).toBe(domains[0]);
    const second = (
      await call(
        operator,
        "GET",
        `/v1/platform/email-domain-claims?status=pending&limit=500&after=${encodeURIComponent(one.next ?? "")}`,
      )
    ).json<{ items: { domain: string }[]; next: string | null }>();
    expect(second.items.map((i) => i.domain).filter((d) => d.endsWith(`${prefix}.test`))).toEqual([
      domains[1],
      domains[2],
    ]);
    expect((await call(operator, "GET", "/v1/platform/email-domain-claims?limit=0")).statusCode).toBe(400);
    expect((await call(operator, "GET", "/v1/platform/email-domain-claims?limit=501")).statusCode).toBe(400);
  });
});
