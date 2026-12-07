// ADM1 integration tests: the org setting `auth.email_code_enabled`, the platform kill switch (env and
// `PUT /v1/platform/auth/email-code`), `github.identity_pat_enabled` validation and the transcript retention dry run.
// Implements IDN-045 (codes), ADM-002 (settings), RET-012 (retention). The relay is a loopback SMTP sink (t48_smtp.ts).
import { directory } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, signIn, uniqueEmail, type Person } from "./t12_helpers.js";
import { startSink, type Sink } from "./t48_smtp.js";

const DAY_MS = 86_400_000;
let scratch: Scratch;
let sink: Sink;
let app: FastifyInstance;
let appEnvOff: FastifyInstance;
let superuser: Person;
let n = 0;
let ipCounter = 0;

beforeAll(async () => {
  sink = await startSink();
  scratch = await createScratch({
    SMTP_URL: `smtp://127.0.0.1:${String(sink.port)}`,
    EMAIL_FROM: "gitai@example.test",
  });
  app = await buildApp(createAppState(scratch.stores));
  appEnvOff = await buildApp(
    createAppState({
      ...scratch.stores,
      config: { ...scratch.stores.config, platform_email_code_disabled: true },
    }),
  );
  superuser = await signIn(scratch.stores, { email: uniqueEmail("su"), platform_role: "superuser" });
});
afterAll(async () => {
  await app.close();
  await appEnvOff.close();
  await scratch.drop();
  await sink.close();
});

const uniq = (label: string): string => {
  n += 1;
  return `${label}${String(n)}-${Math.random().toString(36).slice(2, 8)}`;
};
const freshIp = (): string => {
  ipCounter += 1;
  return `198.51.101.${String(ipCounter)}`;
};

async function codeOrg(): Promise<{ id: string; slug: string }> {
  const slug = uniq("o");
  // no setup step: email codes are on by default for every org (ADM1)
  const id = await scratch.insertOrg(slug);
  return { id, slug };
}

async function member(slug: string, role: "member" | "admin" = "member") {
  const email = `${uniq("m")}@adm1.test`;
  const id = await directory.devLogin(
    scratch.stores,
    { email, orgs: [{ slug, role }], home: slug },
    scratch.stores.clock.now(),
  );
  const cookie = await directory.createSession(
    scratch.stores,
    scratch.stores.config.default_org_id,
    id,
    null,
    scratch.stores.clock.now(),
  );
  return { id, email, cookie };
}

function request(on: FastifyInstance, email: string) {
  return on.inject({
    method: "POST",
    url: "/auth/email-code/request",
    headers: { ...CSRF, "x-forwarded-for": freshIp() },
    payload: { email },
  });
}

async function liveRows(email: string): Promise<number> {
  const r = await scratch.owner.query<{ n: string }>(
    "SELECT count(*) AS n FROM email_login_codes WHERE email = $1 AND used_at IS NULL",
    [email],
  );
  return Number(r.rows[0]?.n);
}

function discover(on: FastifyInstance, email: string) {
  return on.inject({ method: "POST", url: "/auth/discover", headers: CSRF, payload: { email } });
}

function admin(who: { cookie: string }, slug: string, method: "GET" | "PUT", url: string, payload?: object) {
  return app.inject({
    method,
    url,
    headers: { cookie: `gitai_session=${who.cookie}`, "x-gitai-org": slug, ...CSRF },
    ...(payload === undefined ? {} : { payload }),
  });
}

describe("auth.email_code_enabled (ADM1 item 2)", () => {
  // IDN-045: two orgs; turning the setting off for one leaves the other alone
  it("an org admin turning codes off refuses that org's members only, audited; the setting validates", async () => {
    const a = await codeOrg();
    const b = await codeOrg();
    const adminA = await member(a.slug, "admin");
    const inA = await member(a.slug);
    const inB = await member(b.slug);

    // default on: both get a live code
    expect((await request(app, inA.email)).statusCode).toBe(202);
    expect((await request(app, inB.email)).statusCode).toBe(202);
    expect(await liveRows(inA.email)).toBe(1);
    expect(await liveRows(inB.email)).toBe(1);
    expect((await discover(app, inA.email)).json<{ methods: string[] }>().methods).toEqual(["email_code"]);

    const bad = await admin(adminA, a.slug, "PUT", "/v1/admin/settings/auth.email_code_enabled", {
      value: "no",
    });
    expect(bad.statusCode).toBe(400);
    const off = await admin(adminA, a.slug, "PUT", "/v1/admin/settings/auth.email_code_enabled", {
      value: false,
    });
    expect(off.statusCode, off.body).toBe(200);
    const audits = await scratch.owner.query<{ details: { old: unknown; new: unknown } }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'settings.auth.email_code_enabled'",
      [a.id],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.details).toMatchObject({ old: true, new: false });

    // org A: no new live code (a spent decoy row, the same 202), and an older code no longer verifies
    // the first code's mail is sent asynchronously: wait for it, or it can land after the count is taken (slow hosts)
    await sink.waitFor(inA.email, 1);
    const before = sink.to(inA.email).length;
    expect((await request(app, inA.email)).statusCode).toBe(202);
    expect(await liveRows(inA.email)).toBe(0);
    expect(sink.to(inA.email).length).toBe(before);
    const stale = await app.inject({
      method: "POST",
      url: "/auth/email-code/verify",
      headers: { ...CSRF, "x-forwarded-for": freshIp() },
      payload: { email: inA.email, code: await sink.code(inA.email) },
    });
    expect(stale.statusCode).toBe(400);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe("code_invalid");
    // the login page learns it (owner decision 2026-12-06: the small membership signal is accepted): no method for a
    // member of org A, while an unknown address is still offered the generic code
    expect((await discover(app, inA.email)).json<{ methods: string[] }>().methods).toEqual([]);
    expect((await discover(app, `${uniq("x")}@nowhere.test`)).json<{ methods: string[] }>().methods).toEqual([
      "email_code",
    ]);

    // org B is untouched: a code is issued, mailed and signs in
    expect((await request(app, inB.email)).statusCode).toBe(202);
    const code = await sink.code(inB.email, 2);
    const ok = await app.inject({
      method: "POST",
      url: "/auth/email-code/verify",
      headers: { ...CSRF, "x-forwarded-for": freshIp() },
      payload: { email: inB.email, code },
    });
    expect(ok.statusCode).toBe(200);
    expect((await discover(app, inB.email)).json<{ methods: string[] }>().methods).toEqual(["email_code"]);

    // turning it back on restores org A; a repeated PUT of the same value writes no second audit row
    await admin(adminA, a.slug, "PUT", "/v1/admin/settings/auth.email_code_enabled", { value: true });
    await admin(adminA, a.slug, "PUT", "/v1/admin/settings/auth.email_code_enabled", { value: true });
    expect((await request(app, inA.email)).statusCode).toBe(202);
    expect(await liveRows(inA.email)).toBe(1);
    const again = await scratch.owner.query(
      "SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'settings.auth.email_code_enabled'",
      [a.id],
    );
    expect(again.rowCount).toBe(2);
  });

  // ADM-002
  it("github.identity_pat_enabled is an org setting with a boolean value", async () => {
    const o = await codeOrg();
    const adm = await member(o.slug, "admin");
    const get = await admin(adm, o.slug, "GET", "/v1/admin/settings/github.identity_pat_enabled");
    expect(get.json<{ value: boolean }>().value).toBe(true);
    expect(
      (
        await admin(adm, o.slug, "PUT", "/v1/admin/settings/github.identity_pat_enabled", {
          value: "off",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await admin(adm, o.slug, "PUT", "/v1/admin/settings/github.identity_pat_enabled", {
          value: false,
        })
      ).statusCode,
    ).toBe(200);
  });
});

describe("platform email-code kill switch (ADM1 item 2)", () => {
  async function put(who: Person | null, enabled: boolean) {
    return app.inject({
      method: "PUT",
      url: "/v1/platform/auth/email-code",
      headers: who === null ? CSRF : { cookie: `gitai_session=${who.cookie}`, ...CSRF },
      payload: { enabled },
    });
  }

  it("the route needs a platform role, stops every org's codes and discover, is audited once and restores", async () => {
    const a = await codeOrg();
    const b = await codeOrg();
    const inA = await member(a.slug);
    const inB = await member(b.slug);
    const plain = await member(a.slug);

    expect((await put(null, false)).statusCode).toBe(401);
    expect((await put({ id: plain.id, email: plain.email, cookie: plain.cookie }, false)).statusCode).toBe(
      403,
    );

    const off = await put(superuser, false);
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({ enabled: false, env_disabled: false, effective: false });
    // the same value again changes nothing and writes no second audit row
    expect((await put(superuser, false)).statusCode).toBe(200);
    const audits = await scratch.owner.query(
      "SELECT 1 FROM audit_log WHERE org_id IS NULL AND action = 'auth.email_code_platform'",
    );
    expect(audits.rowCount).toBe(1);

    for (const m of [inA, inB]) {
      expect((await request(app, m.email)).statusCode).toBe(202);
      expect(await liveRows(m.email)).toBe(0);
      expect((await discover(app, m.email)).json<{ methods: string[] }>().methods).toEqual([]);
    }
    // an unknown address gets no offer either
    expect((await discover(app, `${uniq("x")}@nowhere.test`)).json<{ methods: string[] }>().methods).toEqual(
      [],
    );

    const on = await put(superuser, true);
    expect(on.json()).toEqual({ enabled: true, env_disabled: false, effective: true });
    for (const m of [inA, inB]) {
      expect((await request(app, m.email)).statusCode).toBe(202);
      expect(await liveRows(m.email)).toBe(1);
    }
    const get = await app.inject({
      method: "GET",
      url: "/v1/platform/auth/email-code",
      headers: { cookie: `gitai_session=${superuser.cookie}`, ...CSRF },
    });
    expect(get.json()).toEqual({ enabled: true, env_disabled: false, effective: true });
  });

  it("PLATFORM_EMAIL_CODE_DISABLED stops all codes whatever the stored switch says", async () => {
    const o = await codeOrg();
    const m = await member(o.slug);
    expect((await request(appEnvOff, m.email)).statusCode).toBe(202);
    expect(await liveRows(m.email)).toBe(0);
    expect((await discover(appEnvOff, m.email)).json<{ methods: string[] }>().methods).toEqual([]);
    const get = await appEnvOff.inject({
      method: "GET",
      url: "/v1/platform/auth/email-code",
      headers: { cookie: `gitai_session=${superuser.cookie}`, ...CSRF },
    });
    expect(get.json()).toEqual({ enabled: true, env_disabled: true, effective: false });
  });
});

describe("one switch (ADM1 review)", () => {
  // IDN-045: a new org needs no extra step
  it("an org created through POST /v1/platform/orgs can use email codes at once, and the column is no switch", async () => {
    const slug = uniq("new");
    const res = await app.inject({
      method: "POST",
      url: "/v1/platform/orgs",
      headers: { cookie: `gitai_session=${superuser.cookie}`, ...CSRF },
      payload: { name: `Org ${slug}`, slug, email_code_enabled: false },
    });
    expect(res.statusCode, res.body).toBe(201);
    // the field is accepted and ignored: the org still reports codes on
    expect(res.json<{ email_code_enabled: boolean }>().email_code_enabled).toBe(true);
    const m = await member(slug);
    expect((await request(app, m.email)).statusCode).toBe(202);
    expect(await liveRows(m.email)).toBe(1);
    expect(await sink.code(m.email)).toMatch(/^\d{6}$/);
    // the old column set to false by hand changes nothing either
    await scratch.owner.query("UPDATE orgs SET email_code_enabled = false WHERE slug = $1", [slug]);
    expect((await request(app, m.email)).statusCode).toBe(202);
    expect(await liveRows(m.email)).toBe(1);
  });

  it("PATCH /v1/admin/org email_code_enabled writes the setting, which refuses that org only", async () => {
    const a = await codeOrg();
    const b = await codeOrg();
    const adm = await member(a.slug, "admin");
    const inA = await member(a.slug);
    const inB = await member(b.slug);
    const res = await app.inject({
      method: "PATCH",
      url: "/v1/admin/org",
      headers: { cookie: `gitai_session=${adm.cookie}`, "x-gitai-org": a.slug, ...CSRF },
      payload: { email_code_enabled: false },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ email_code_enabled: false });
    await request(app, inA.email);
    await request(app, inB.email);
    expect(await liveRows(inA.email)).toBe(0);
    expect(await liveRows(inB.email)).toBe(1);
  });

  // fail closed
  it("a malformed stored platform switch disables codes", async () => {
    const o = await codeOrg();
    const m = await member(o.slug);
    await scratch.owner.query(
      "INSERT INTO deployment_settings (key, value) VALUES ('auth.email_code_platform', '\"maybe\"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
    await request(app, m.email);
    expect(await liveRows(m.email)).toBe(0);
    await scratch.owner.query("DELETE FROM deployment_settings WHERE key = 'auth.email_code_platform'");
    await request(app, m.email);
    expect(await liveRows(m.email)).toBe(1);
  });
});

describe("transcript retention dry run (ADM1 item 1)", () => {
  it("counts only the request org's transcript events older than the cutoff, for admins only", async () => {
    const a = await codeOrg();
    const b = await codeOrg();
    const adm = await member(a.slug, "admin");
    const plain = await member(a.slug);
    const now = scratch.stores.clock.now();
    const ts = (days: number): string =>
      new Date(now.getTime() - days * DAY_MS).toISOString().replace("T", " ").replace("Z", "");
    const row = (org: string, days: number, key: string) => ({
      org_id: org,
      event_ts: ts(days),
      received_at: ts(0),
      person_id: null,
      session_id: `s-${key}`,
      external_session_id: "",
      parent_session_id: "",
      external_parent_session_id: "",
      tool: "claude_code",
      repo_url: "",
      event_key: key,
      external_event_id: "",
      external_parent_event_id: "",
      external_tool_use_id: "",
      trace_id: "",
      excluded: 0,
      raw_json: "{}",
    });
    await scratch.stores.ch.insert({
      table: "fact_session_events",
      values: [row(a.id, 100, "a1"), row(a.id, 50, "a2"), row(a.id, 1, "a3"), row(b.id, 100, "b1")],
      format: "JSONEachRow",
    });
    const res = await admin(adm, a.slug, "GET", "/v1/admin/retention/transcripts/preview?days=30");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ days: 30, events: 2 });
    const wide = await admin(adm, a.slug, "GET", "/v1/admin/retention/transcripts/preview?days=75");
    expect(wide.json()).toMatchObject({ days: 75, events: 1 });
    expect(
      (await admin(adm, a.slug, "GET", "/v1/admin/retention/transcripts/preview?days=0")).statusCode,
    ).toBe(400);
    expect(
      (await admin(plain, a.slug, "GET", "/v1/admin/retention/transcripts/preview?days=30")).statusCode,
    ).toBe(403);
    // saving a finite value audits the dry-run count of that moment, server-side
    const put = await admin(adm, a.slug, "PUT", "/v1/admin/settings/retention_days.transcripts", {
      value: 30,
    });
    expect(put.statusCode, put.body).toBe(200);
    const audits = await scratch.owner.query<{ details: { new: number; dry_run_events: number } }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'settings.retention_days.transcripts'",
      [a.id],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.details).toMatchObject({ new: 30, dry_run_events: 2 });
  });
});
