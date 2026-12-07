// PRV2 integration tests: the audited reason step for admin access to person-level data. The principals come from the
// real `resolveWeb`, the routes are the real person-access, coverage, export and settings routes, and time moves with
// the test clock. Implements PRV-005, PRV-006, ORG-010, D63 item 5 (as amended by PRV2).
import { AppError, db, newId, policy, resolveWeb, settings, type Principal, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { routes as adminRoutes } from "../src/routes/admin.js";
import { routes as coverageRoutes } from "../src/routes/coverage.js";
import { routes as exportRoutes } from "../src/routes/export.js";
import { routes as accessRoutes } from "../src/routes/person_access.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

const CODE = "person_access_reason_required";
const REASON = "Investigating a metrics discrepancy (ticket 4711)";
const T0 = new Date("2026-12-06T10:00:00.000Z");

let scratch: Scratch;
let app: FastifyInstance;
let orgA: Uuid;
let orgB: Uuid;
let slugA = "";
const slugB = "globex-prv2";

let admin: Person;
let su: Person; // platform superuser
let analyst: Person;
let alice: Person;
let bob: Person;
let adminB: Person;
let fred: Person; // member of org B only

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function call(
  who: Person,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
  slug = slugA,
): Promise<Res> {
  return app.inject({
    method,
    url,
    headers: { cookie: `gitai_session=${who.cookie}`, "x-gitai-org": slug, ...CSRF },
    ...(payload === undefined ? {} : { payload }),
  });
}

const personCoverage = (who: Person, subject: Person, slug = slugA): Promise<Res> =>
  call(who, "GET", `/v1/coverage?scope=person&person_id=${subject.id}`, undefined, slug);

const windowBody = z.object({
  id: z.uuid(),
  reason: z.string(),
  person_ids: z.array(z.uuid()).nullable(),
  starts_at: z.string(),
  ends_at: z.string(),
});

function code(res: Res): string | undefined {
  return z.object({ error: z.object({ code: z.string() }) }).safeParse(res.json()).data?.error.code;
}

async function open(
  who: Person,
  extra: Record<string, unknown> = {},
  slug = slugA,
): Promise<z.infer<typeof windowBody>> {
  const res = await call(who, "POST", "/v1/admin/person-access", { reason: REASON, ...extra }, slug);
  expect(res.statusCode).toBe(201);
  return windowBody.parse(res.json());
}

async function setReasonSetting(on: boolean): Promise<void> {
  await db.withOrg(scratch.stores, orgA, (tx) =>
    settings.set(tx, orgA, "privacy.admin_access_requires_reason", on, admin.id),
  );
}

async function audits(action: string, actor: Person): Promise<{ target: string; details: unknown }[]> {
  const r = await scratch.owner.query<{ target: string; details: unknown }>(
    "SELECT target, details FROM audit_log WHERE action = $1 AND actor_person_id = $2 ORDER BY at",
    [action, actor.id],
  );
  return r.rows;
}

async function principal(p: Person, slug = slugA): Promise<Principal> {
  return resolveWeb(scratch.stores, { gitai_session: p.cookie }, { "x-gitai-org": slug });
}

beforeAll(async () => {
  scratch = await createScratch();
  scratch.stores.test_clock?.set(T0);
  orgA = scratch.config.default_org_id;
  orgB = await scratch.insertOrg(slugB);
  slugA =
    (await scratch.owner.query<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA])).rows[0]
      ?.slug ?? "";
  const s = scratch.stores;
  admin = await signIn(s, { email: uniqueEmail("admin"), orgs: [{ slug: slugA, role: "admin" }] });
  su = await signIn(s, { email: uniqueEmail("su"), orgs: [], platform_role: "superuser" });
  analyst = await signIn(s, { email: uniqueEmail("an"), orgs: [], platform_role: "analyst" });
  alice = await signIn(s, {
    email: uniqueEmail("alice"),
    orgs: [{ slug: slugA, role: "member", teams: ["x"] }],
  });
  bob = await signIn(s, { email: uniqueEmail("bob"), orgs: [{ slug: slugA, role: "member", teams: ["x"] }] });
  adminB = await signIn(s, { email: uniqueEmail("adminb"), orgs: [{ slug: slugB, role: "admin" }] });
  fred = await signIn(s, { email: uniqueEmail("fred"), orgs: [{ slug: slugB, role: "member" }] });
  app = await createApp(createAppState(s));
  accessRoutes(app);
  coverageRoutes(app);
  exportRoutes(app);
  adminRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

describe("the reason step (PRV2)", () => {
  // PRV-005
  it("without a window an org admin, a superuser and an analyst get 403 person_access_reason_required", async () => {
    for (const who of [admin, su, analyst]) {
      const res = await personCoverage(who, alice);
      expect(res.statusCode, who.email).toBe(403);
      expect(code(res), who.email).toBe(CODE);
    }
    const exp = await call(admin, "GET", "/v1/export/coverage.csv");
    expect(exp.statusCode).toBe(403);
    expect(code(exp)).toBe(CODE);
  });

  // PRV-006
  it("a person always sees their own data, with no window", async () => {
    expect((await personCoverage(alice, alice)).statusCode).toBe(200);
    expect((await personCoverage(admin, admin)).statusCode).toBe(200);
    const mine = await call(admin, "GET", `/v1/clients?person_id=${admin.id}`);
    expect(mine.statusCode).toBe(200);
  });

  it("a member still gets per_person_disabled, not the reason code", async () => {
    const res = await personCoverage(alice, bob);
    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe("per_person_disabled");
  });

  // PRV-005, D63 item 5
  it("a window grants access for everyone, audits the grant, and each person read still audits", async () => {
    const w = await open(admin, { duration_minutes: 30 });
    expect(new Date(w.ends_at).getTime() - new Date(w.starts_at).getTime()).toBe(30 * 60_000);
    expect(w.person_ids).toBeNull();
    const granted = await audits("person_access.granted", admin);
    expect(granted.at(-1)?.target).toBe(w.id);
    expect(granted.at(-1)?.details).toMatchObject({ reason: REASON, ends_at: w.ends_at, person_ids: null });

    const before = (await audits("view_person", admin)).length;
    const res = await personCoverage(admin, alice);
    expect(res.statusCode).toBe(200);
    expect((await audits("view_person", admin)).length).toBe(before + 1);
    expect((await call(admin, "GET", "/v1/export/coverage.csv")).statusCode).toBe(200);
    // the window belongs to the admin: the superuser and the analyst still have none
    expect((await personCoverage(su, alice)).statusCode).toBe(403);
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
  });

  it("a superuser and an analyst open their own windows", async () => {
    for (const who of [su, analyst]) {
      const w = await open(who);
      expect((await personCoverage(who, alice)).statusCode, who.email).toBe(200);
      await call(who, "DELETE", `/v1/admin/person-access/${w.id}`);
      expect((await personCoverage(who, alice)).statusCode, `${who.email} after`).toBe(403);
    }
  });

  it("a window for named people covers only them", async () => {
    const w = await open(admin, { person_ids: [alice.id] });
    expect(w.person_ids).toEqual([alice.id]);
    expect((await personCoverage(admin, alice)).statusCode).toBe(200);
    const other = await personCoverage(admin, bob);
    expect(other.statusCode).toBe(403);
    expect(code(other)).toBe(CODE);
    const p = await principal(admin);
    const v = await db.withOrg(scratch.stores, orgA, (tx) => policy.viewablePeople(tx, orgA, p));
    expect(v).toEqual({ kind: "only", person_ids: [admin.id, alice.id].sort() });
    // the named people must belong to the org
    const bad = await call(admin, "POST", "/v1/admin/person-access", {
      reason: REASON,
      person_ids: [fred.id],
    });
    expect(bad.statusCode).toBe(400);
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
  });

  it("a window expires with the test clock", async () => {
    const w = await open(admin, { duration_minutes: 5 });
    expect((await personCoverage(admin, alice)).statusCode).toBe(200);
    scratch.stores.test_clock?.set(new Date(T0.getTime() + 5 * 60_000 - 1));
    expect((await personCoverage(admin, alice)).statusCode).toBe(200);
    scratch.stores.test_clock?.set(new Date(T0.getTime() + 5 * 60_000));
    const res = await personCoverage(admin, alice);
    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe(CODE);
    const own = z
      .object({ items: z.array(windowBody) })
      .parse((await call(admin, "GET", "/v1/admin/person-access")).json());
    expect(own.items.find((x) => x.id === w.id)).toBeUndefined();
    scratch.stores.test_clock?.set(T0);
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`); // the clock is back inside the window
  });

  it("ending a window early closes it, audits once and is idempotent", async () => {
    const w = await open(admin);
    expect((await personCoverage(admin, alice)).statusCode).toBe(200);
    expect((await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`)).statusCode).toBe(204);
    expect((await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`)).statusCode).toBe(204);
    expect((await audits("person_access.ended", admin)).filter((a) => a.target === w.id)).toHaveLength(1);
    expect(code(await personCoverage(admin, alice))).toBe(CODE);
    // someone else's window, or none at all, is 404
    const mine = await open(admin);
    expect((await call(su, "DELETE", `/v1/admin/person-access/${mine.id}`)).statusCode).toBe(404);
    expect((await call(admin, "DELETE", `/v1/admin/person-access/${newId()}`)).statusCode).toBe(404);
    await call(admin, "DELETE", `/v1/admin/person-access/${mine.id}`);
  });

  it("granting the same request twice returns the open window and audits once", async () => {
    const first = await open(admin);
    const again = await open(admin);
    expect(again.id).toBe(first.id);
    expect((await audits("person_access.granted", admin)).filter((a) => a.target === first.id)).toHaveLength(
      1,
    );
    await call(admin, "DELETE", `/v1/admin/person-access/${first.id}`);
  });

  it("validates the reason and the duration", async () => {
    for (const body of [
      { reason: "too short" },
      { reason: "x".repeat(501) },
      { reason: REASON, duration_minutes: 4 },
      { reason: REASON, duration_minutes: 481 },
      { reason: REASON, person_ids: [] },
    ]) {
      expect((await call(admin, "POST", "/v1/admin/person-access", body)).statusCode).toBe(400);
    }
    const w = await open(admin, { duration_minutes: 480 });
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
    const dflt = await open(admin);
    expect(new Date(dflt.ends_at).getTime() - new Date(dflt.starts_at).getTime()).toBe(60 * 60_000);
    await call(admin, "DELETE", `/v1/admin/person-access/${dflt.id}`);
  });

  it("members cannot open a window", async () => {
    const res = await call(alice, "POST", "/v1/admin/person-access", { reason: REASON });
    expect(res.statusCode).toBe(403);
    expect((await call(alice, "GET", "/v1/admin/person-access")).statusCode).toBe(403);
  });

  // ORG-010, ORG-003
  it("two orgs: a window in one org opens nothing in the other, and org B people stay hidden", async () => {
    const w = await open(admin);
    expect((await personCoverage(admin, fred)).statusCode).toBe(403); // fred is only in org B
    // adminB has no window in org B, and admin's window does not carry over
    const b = await personCoverage(adminB, fred, slugB);
    expect(b.statusCode).toBe(403);
    expect(code(b)).toBe(CODE);
    const rows = await scratch.owner.query("SELECT 1 FROM person_access_windows WHERE org_id = $1", [orgB]);
    expect(rows.rowCount).toBe(0);
    // a window opened in org B is invisible to a session scoped to org A (row-level security)
    const wB = await open(adminB, {}, slugB);
    const seenFromA = await db.withOrg(scratch.stores, orgA, (tx) =>
      tx.selectFrom("person_access_windows").select("id").where("id", "=", wB.id).execute(),
    );
    expect(seenFromA).toHaveLength(0);
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
  });

  it("transcript reads need a window for an admin, never for the owner", async () => {
    const closed = await principal(admin);
    expect(policy.canReadTranscript(closed, alice.id)).toBe(false);
    expect(policy.canReadTranscript(closed, admin.id)).toBe(true);
    expect(policy.canOpenTranscript(closed, alice.id)).toBe(true);
    expect(policy.transcriptDenial(closed, orgA, alice.id)).toMatchObject({ status: 403, code: CODE });
    expect(policy.canReadTranscript(await principal(alice), alice.id)).toBe(true);
    const w = await open(admin, { person_ids: [alice.id] });
    const opened = await principal(admin);
    expect(policy.canReadTranscript(opened, alice.id)).toBe(true);
    expect(policy.canReadTranscript(opened, bob.id)).toBe(false);
    expect(policy.canReadTranscript(opened, null)).toBe(false); // the Cube context: only an all-people window opens it
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
    // an analyst never reads transcripts, window or not
    const wa = await open(analyst);
    expect(policy.canReadTranscript(await principal(analyst), alice.id)).toBe(false);
    expect(policy.transcriptDenial(await principal(analyst), orgA, alice.id)).toMatchObject({
      code: "forbidden",
    });
    await call(analyst, "DELETE", `/v1/admin/person-access/${wa.id}`);
  });

  it("with the setting off the old behaviour is back and no window is needed", async () => {
    await setReasonSetting(false);
    for (const who of [admin, su, analyst]) {
      expect((await personCoverage(who, alice)).statusCode, who.email).toBe(200);
    }
    const p = await principal(admin);
    expect(policy.canReadTranscript(p, alice.id)).toBe(true);
    const status = z
      .object({ required: z.boolean() })
      .parse((await call(admin, "GET", "/v1/admin/person-access")).json());
    expect(status.required).toBe(false);
    await setReasonSetting(true);
    expect(code(await personCoverage(admin, alice))).toBe(CODE);
  });

  const SETTING_URL = "/v1/admin/settings/privacy.admin_access_requires_reason";

  it("the setting is on by default and validates its value", async () => {
    const def = await call(admin, "GET", SETTING_URL);
    expect(def.statusCode).toBe(200);
    expect(def.json()).toMatchObject({ value: true, default: true });
    const bad = await call(admin, "PUT", SETTING_URL, { value: "no" });
    expect(bad.statusCode).toBe(400);
  });

  it("switching the setting off or resetting it needs an all-people window; the audit row has old and new", async () => {
    for (const method of ["PUT", "DELETE"] as const) {
      const refused = await call(admin, method, SETTING_URL, method === "PUT" ? { value: false } : undefined);
      expect(refused.statusCode, method).toBe(403);
      expect(code(refused), method).toBe(CODE);
    }
    const su2 = await call(su, "PUT", SETTING_URL, { value: false });
    expect(code(su2)).toBe(CODE);
    // a window for named people is not enough
    const named = await open(admin, { person_ids: [alice.id] });
    expect(code(await call(admin, "PUT", SETTING_URL, { value: false }))).toBe(CODE);
    await call(admin, "DELETE", `/v1/admin/person-access/${named.id}`);
    expect((await call(admin, "GET", SETTING_URL)).json()).toMatchObject({ value: true });

    const w = await open(admin);
    const put = await call(admin, "PUT", SETTING_URL, { value: false });
    expect(put.statusCode).toBe(200);
    const logged = await audits("settings.privacy.admin_access_requires_reason", admin);
    expect(logged.at(-1)?.details).toMatchObject({ old: true, new: false });
    expect((await personCoverage(su, alice)).statusCode).toBe(200); // the org no longer requires a window
    await call(admin, "PUT", SETTING_URL, { value: true });
    expect((await call(admin, "DELETE", SETTING_URL)).statusCode).toBe(204);
    await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
    expect(code(await personCoverage(admin, alice))).toBe(CODE);
  });

  it("a platform lock still wins over a window", async () => {
    await scratch.owner.query(
      "INSERT INTO deployment_settings (key, value, locked) VALUES ('privacy.admin_access_requires_reason', 'true'::jsonb, true)",
    );
    try {
      const w = await open(admin);
      const put = await call(admin, "PUT", SETTING_URL, { value: false });
      expect(put.statusCode).toBe(409);
      expect(code(put)).toBe("setting_locked");
      await call(admin, "DELETE", `/v1/admin/person-access/${w.id}`);
    } finally {
      await scratch.owner.query(
        "DELETE FROM deployment_settings WHERE key = 'privacy.admin_access_requires_reason'",
      );
    }
  });

  it("the reason error is only for admin actors, never for a member", async () => {
    const member = await principal(alice);
    expect(policy.reasonRequired(member, orgA, bob.id)).toBe(false);
    expect(policy.denial(member, orgA, AppError.perPersonDisabled())).toMatchObject({
      code: "per_person_disabled",
    });
  });
});
