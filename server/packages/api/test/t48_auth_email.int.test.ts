// T48 integration tests of the email-code sign-in (09 section 10 G35 items 4 and 10, G36 item 14).
// Implements IDN-045 (codes: limits, single use, expiry, attempts), IDN-046 (admins and platform roles), IDN-047 (the
// message), ORG-018 (a code sign-in from an allowed domain creates the join request), PRV-001 (a pending session).
// The relay is a loopback SMTP sink (t48_smtp.ts); the code is read from the message the way a person would read it.
import { createHash } from "node:crypto";
import { directory } from "@gitai/core";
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
  app = await buildApp(createAppState(scratch.stores));
});
afterAll(async () => {
  await app.close();
  await scratch.drop();
  await sink.close();
});

const uniq = (label: string): string => {
  n += 1;
  return `${label}${String(n)}-${Math.random().toString(36).slice(2, 8)}`;
};
let ipCounter = 0;
/** A client address of its own, so the per-IP counter of one test never touches another's. */
const freshIp = (): string => {
  ipCounter += 1;
  return `198.51.100.${String(ipCounter)}`;
};

function at(date: Date): void {
  scratch.stores.test_clock?.set(date);
}

async function request(email: string, ip = freshIp()): Promise<{ status: number; body: unknown }> {
  const res = await app.inject({
    method: "POST",
    url: "/auth/email-code/request",
    headers: { ...CSRF, "x-forwarded-for": ip },
    payload: { email },
  });
  return { status: res.statusCode, body: res.json() };
}

async function verify(email: string, code: string) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/email-code/verify",
    headers: { ...CSRF, "x-forwarded-for": freshIp() },
    payload: { email, code },
  });
  return res;
}

async function org(opts: { code?: boolean; admins?: boolean; domain?: string; provider?: boolean } = {}) {
  const slug = uniq("o");
  const id = await scratch.insertOrg(slug);
  let provider: string | null = null;
  if (opts.provider === true) {
    provider = uniq("prov");
    await scratch.owner.query(
      "INSERT INTO oidc_providers (id, name, issuer_url, client_id) VALUES ($1, $2, $3, $4)",
      [provider, "Corp SSO", "https://sso.example.test", "client"],
    );
  }
  await scratch.owner.query(
    "UPDATE orgs SET email_code_for_admins = $2, oidc_provider_id = $3 WHERE id = $1",
    [id, opts.admins ?? false, provider],
  );
  if (opts.code === false) {
    // ADM1: the only switch for an org's members is the setting `auth.email_code_enabled` (default on)
    await scratch.owner.query(
      "INSERT INTO settings (org_id, key, value) VALUES ($1, 'auth.email_code_enabled', 'false'::jsonb)",
      [id],
    );
  }
  if (opts.domain !== undefined) {
    await scratch.owner.query("INSERT INTO org_email_domains (domain, org_id) VALUES ($1, $2)", [
      opts.domain,
      id,
    ]);
  }
  return { id, slug };
}

async function member(slug: string, role: "member" | "admin" = "member", email = `${uniq("m")}@t48.test`) {
  const id = await directory.devLogin(
    scratch.stores,
    { email, orgs: [{ slug, role }], home: slug },
    scratch.stores.clock.now(),
  );
  return { id, email };
}

async function rowsFor(
  email: string,
): Promise<{ used_at: Date | null; attempts: number; code_hash: string }[]> {
  const r = await scratch.owner.query<{ used_at: Date | null; attempts: number; code_hash: string }>(
    "SELECT used_at, attempts, code_hash FROM email_login_codes WHERE email = $1 ORDER BY created_at",
    [email],
  );
  return r.rows;
}

describe("email code request", () => {
  // IDN-045, IDN-047
  it("a_member_of_a_code_org_gets_a_hashed_code_by_mail", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    expect(await request(email)).toEqual({ status: 202, body: {} });
    const code = await sink.code(email);
    expect(code).toMatch(/^\d{6}$/);
    const rows = await rowsFor(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.used_at).toBeNull();
    expect(rows[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.code_hash).not.toContain(code);
    expect(sink.to(email)[0]?.subject).toMatch(/sign-in code/i);
  });

  // IDN-045: always 202, and an unknown address looks the same and gets nothing
  it("an_unknown_address_gets_202_and_no_mail", async () => {
    at(T0);
    await org({ domain: "known.test" });
    const email = `${uniq("nobody")}@elsewhere.test`;
    expect(await request(email)).toEqual({ status: 202, body: {} });
    // a spent decoy row proves the ineligible path was taken: no mail was ever started
    expect((await rowsFor(email))[0]?.used_at).not.toBeNull();
    expect(sink.to(email)).toHaveLength(0);
    // a spent decoy row keeps the per-address count the same as for a real address
    const rows = await rowsFor(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.used_at).not.toBeNull();
  });

  // IDN-045: code_rate_limits, per address
  it("code_rate_limits_per_email", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    for (let i = 0; i < 5; i += 1) {
      expect((await request(email)).status).toBe(202);
    }
    const sixth = await request(email);
    expect(sixth.status).toBe(429);
    // the same for an address that gets nothing, so the limit tells nothing about the account
    const stranger = `${uniq("none")}@elsewhere.test`;
    for (let i = 0; i < 5; i += 1) {
      expect((await request(stranger)).status).toBe(202);
    }
    expect((await request(stranger)).status).toBe(429);
    // an hour later the window has moved on
    at(new Date(T0.getTime() + 61 * 60_000));
    expect((await request(email)).status).toBe(202);
    at(T0);
  });

  // IDN-045: code_rate_limits, per client address (the last X-Forwarded-For entry is the proxy's view of the client)
  it("code_rate_limits_per_ip", async () => {
    at(T0);
    const ip = freshIp();
    for (let i = 0; i < 20; i += 1) {
      expect((await request(`${uniq("ip")}@elsewhere.test`, ip)).status).toBe(202);
    }
    expect((await request(`${uniq("ip")}@elsewhere.test`, ip)).status).toBe(429);
    // a forged first entry does not buy a fresh counter
    const res = await app.inject({
      method: "POST",
      url: "/auth/email-code/request",
      headers: { ...CSRF, "x-forwarded-for": `203.0.113.99, ${ip}` },
      payload: { email: `${uniq("ip")}@elsewhere.test` },
    });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("3600");
    // another client is not affected
    expect((await request(`${uniq("ip")}@elsewhere.test`, freshIp())).status).toBe(202);
  });

  // IDN-045: a new code replaces the older one
  it("a_second_request_invalidates_the_first_code", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    await request(email);
    const first = await sink.code(email, 1);
    await request(email);
    const second = await sink.code(email, 2);
    expect((await verify(email, first)).statusCode).toBe(first === second ? 200 : 400);
    expect((await verify(email, second)).statusCode).toBe(200);
  });

  // IDN-046: admin_code_refused
  it("admin_code_refused", async () => {
    at(T0);
    const o = await org({ provider: true, admins: false });
    const admin = await member(o.slug, "admin");
    expect((await request(admin.email)).status).toBe(202);
    // a spent decoy row proves the ineligible path was taken: no mail was ever started
    expect((await rowsFor(admin.email))[0]?.used_at).not.toBeNull();
    expect(sink.to(admin.email)).toHaveLength(0);
    // discover offers only the identity provider
    const found = await app.inject({
      method: "POST",
      url: "/auth/discover",
      headers: CSRF,
      payload: { email: admin.email },
    });
    expect(found.json()).toMatchObject({ methods: ["oidc"] });
    // an ordinary member of the same org may still use a code
    const plain = await member(o.slug);
    await request(plain.email);
    expect(await sink.code(plain.email)).toMatch(/^\d{6}$/);
  });

  // IDN-046: allowed when the org says so
  it("admin_code_allowed_when_the_org_allows_it", async () => {
    at(T0);
    const o = await org({ admins: true });
    const admin = await member(o.slug, "admin");
    await request(admin.email);
    expect(await sink.code(admin.email)).toMatch(/^\d{6}$/);
  });

  // IDN-046: a platform role holder is refused unless every org they administer allows it
  it("platform_role_holder_is_refused_when_an_admin_org_forbids_it", async () => {
    at(T0);
    const strict = await org({ admins: false });
    const lax = await org({ admins: true });
    const holder = await member(strict.slug, "admin");
    await directory.devLogin(
      scratch.stores,
      {
        email: holder.email,
        orgs: [
          { slug: strict.slug, role: "admin" },
          { slug: lax.slug, role: "admin" },
        ],
        platform_role: "operator",
      },
      T0,
    );
    await request(holder.email);
    // a spent decoy row proves the ineligible path was taken: no mail was ever started
    expect((await rowsFor(holder.email))[0]?.used_at).not.toBeNull();
    expect(sink.to(holder.email)).toHaveLength(0);
    // with only the permissive org it works
    const ok = await member(lax.slug, "admin");
    await directory.devLogin(
      scratch.stores,
      { email: ok.email, orgs: [{ slug: lax.slug, role: "admin" }], platform_role: "operator" },
      T0,
    );
    await request(ok.email);
    expect(await sink.code(ok.email)).toMatch(/^\d{6}$/);
  });

  // ORG-003, G34: only the code methods of the person's own orgs count
  it("a_member_of_an_org_without_codes_gets_none", async () => {
    at(T0);
    await org({ code: true, domain: "shared-domain.test" });
    const closed = await org({ code: false });
    const { email } = await member(closed.slug);
    await request(email);
    // a spent decoy row proves the ineligible path was taken: no mail was ever started
    expect((await rowsFor(email))[0]?.used_at).not.toBeNull();
    expect(sink.to(email)).toHaveLength(0);
  });
});

describe("email code verify", () => {
  // IDN-045: code_single_use_and_expiry
  it("code_single_use_and_expiry", async () => {
    at(T0);
    const o = await org();
    const { email, id } = await member(o.slug);
    await request(email);
    const code = await sink.code(email);
    const ok = await verify(email, code);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["set-cookie"]).toMatch(/gitai_session=[A-Za-z0-9_-]{43}.*HttpOnly.*SameSite=Lax/i);
    expect(ok.json()).toMatchObject({ person_id: id, email, pending: false });
    // reuse
    const again = await verify(email, code);
    expect(again.statusCode).toBe(400);
    expect(again.json()).toMatchObject({ error: { code: "code_invalid" } });
    // the cookie is a working session (T10 createSession)
    const cookie = /gitai_session=([^;]+)/.exec(String(ok.headers["set-cookie"]))?.[1] ?? "";
    const session = await app.inject({
      method: "GET",
      url: "/v1/session",
      cookies: { gitai_session: cookie },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ person_id: id });
    // expiry
    await request(email);
    const second = await sink.code(email, 2);
    at(new Date(T0.getTime() + 10 * 60_000 + 1000));
    expect((await verify(email, second)).statusCode).toBe(400);
    at(T0);
  });

  // IDN-045: the sixth attempt fails even with the right code
  it("sixth_attempt_is_code_invalid", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    await request(email);
    const code = await sink.code(email);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      expect((await verify(email, wrong)).statusCode).toBe(400);
    }
    expect((await verify(email, code)).statusCode).toBe(400);
    expect((await rowsFor(email))[0]?.used_at).toBeNull();
  });

  // IDN-045: every failure looks the same (no account enumeration through the answer)
  it("failures_do_not_tell_why", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    await request(email);
    const wrongCode = await verify(email, "123456");
    const unknown = await verify(`${uniq("nobody")}@elsewhere.test`, "123456");
    expect(wrongCode.statusCode).toBe(400);
    expect(unknown.statusCode).toBe(400);
    expect(wrongCode.json()).toEqual(unknown.json());
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/auth/email-code/verify",
          headers: CSRF,
          payload: { email, code: "12ab" },
        })
      ).statusCode,
    ).toBe(400);
  });

  // IDN-046: a person who became an admin of a no-codes org after the code was sent is refused at verify
  it("verify_refuses_an_admin_of_a_strict_org", async () => {
    at(T0);
    const o = await org({ admins: false });
    const { email, id } = await member(o.slug);
    await request(email);
    const code = await sink.code(email);
    await scratch.owner.query("UPDATE org_memberships SET role = 'admin' WHERE person_id = $1", [id]);
    expect((await verify(email, code)).statusCode).toBe(400);
  });

  // ORG-018, PRV-001: an unknown person in an allowed domain becomes a pending person, and the admins are told
  it("allowed_domain_creates_a_pending_person_and_a_join_request", async () => {
    at(T0);
    const domain = `${uniq("co")}.test`;
    const o = await org({ domain });
    const admin = await member(o.slug, "admin", `${uniq("adm")}@t48.test`);
    const email = `${uniq("newbie")}@${domain}`;
    await request(email);
    const code = await sink.code(email);
    const res = await verify(email, code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pending: true, email });
    const requests = await scratch.owner.query(
      "SELECT r.status, r.org_id FROM org_join_requests r JOIN people p ON p.id = r.person_id WHERE lower(p.primary_email) = $1",
      [email],
    );
    expect(requests.rows).toEqual([{ status: "pending", org_id: o.id }]);
    const mails = await sink.waitFor(admin.email, 1);
    expect(mails[0]?.subject).toMatch(/join/i);
    // run twice: the same code again changes nothing
    expect((await verify(email, code)).statusCode).toBe(400);
    const after = await scratch.owner.query(
      "SELECT count(*)::int AS n FROM org_join_requests r JOIN people p ON p.id = r.person_id WHERE lower(p.primary_email) = $1",
      [email],
    );
    expect(after.rows[0]).toEqual({ n: 1 });
  });

  // ORG-018: a recently rejected address cannot ask again through a code
  it("a_rejected_address_is_blocked_for_the_retry_period", async () => {
    at(T0);
    const domain = `${uniq("co")}.test`;
    const o = await org({ domain });
    const email = `${uniq("rej")}@${domain}`;
    await request(email);
    expect((await verify(email, await sink.code(email))).statusCode).toBe(200);
    await scratch.owner.query(
      "UPDATE org_join_requests SET status = 'rejected', decided_at = $2 WHERE org_id = $1",
      [o.id, T0],
    );
    await request(email);
    const code2 = await sink.code(email, 2);
    expect((await verify(email, code2)).statusCode).toBe(400);
  });

  // IDN-045: the identity is recorded as (email, address) and the session uses T10's createSession
  it("the_sign_in_records_an_email_identity", async () => {
    at(T0);
    const o = await org();
    const { email, id } = await member(o.slug);
    await request(email);
    await verify(email, await sink.code(email));
    const r = await scratch.owner.query(
      "SELECT person_id FROM person_identities WHERE provider = 'email' AND subject = $1",
      [email],
    );
    expect(r.rows).toEqual([{ person_id: id }]);
  });
});

describe("email code hardening (review F5, F8)", () => {
  // F8: a browser-only route: no X-Requested-With, no answer
  it("both_routes_need_the_csrf_header", async () => {
    at(T0);
    for (const [url, payload] of [
      ["/auth/email-code/request", { email: "a@t48.test" }],
      ["/auth/email-code/verify", { email: "a@t48.test", code: "123456" }],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url,
        headers: { "x-forwarded-for": freshIp() },
        payload,
      });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    expect(await rowsFor("a@t48.test")).toHaveLength(0);
  });

  // F5: a keyed hash, not a plain SHA-256 of the address and code
  it("the_stored_hash_is_keyed", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    await request(email);
    const code = await sink.code(email);
    const row = (await rowsFor(email))[0];
    expect(row?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    for (const plain of [`${email}:${code}`, code, `${email}${code}`]) {
      expect(row?.code_hash).not.toBe(createHash("sha256").update(plain).digest("hex"));
    }
    expect((await verify(email, code)).statusCode).toBe(200);
  });

  // F14: two verifies of the one good code at once: exactly one signs in
  it("concurrent_verifies_of_one_code_let_one_through", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    await request(email);
    const code = await sink.code(email);
    const results = await Promise.all([verify(email, code), verify(email, code), verify(email, code)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400, 400]);
    expect((await rowsFor(email))[0]?.used_at).not.toBeNull();
  });

  // F14: wrong guesses at once still stop at five attempts
  it("concurrent_wrong_guesses_are_still_bounded", async () => {
    at(T0);
    const o = await org();
    const { email } = await member(o.slug);
    await request(email);
    const code = await sink.code(email);
    const wrong = code === "000000" ? "111111" : "000000";
    await Promise.all(Array.from({ length: 12 }, () => verify(email, wrong)));
    expect((await rowsFor(email))[0]?.attempts).toBe(5);
    expect((await verify(email, code)).statusCode).toBe(400);
  });
});
