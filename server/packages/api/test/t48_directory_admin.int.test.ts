// T48 integration tests of the org onboarding admin routes (09 section 4.2 `routes/directory_admin.ts`, 10 G35 items 5, 6
// and 11, G36 items 12 and 13, G39 item 9). Implements IDN-047 (the notices), ORG-017 (invites and CSV import),
// ORG-018 (domains, join requests), ORG-019 (the decision), ORG-022 and ORG-023 (the jobs a decision enqueues), ORG-024
// (manual teams) and the manual seats of CST-002. Every route is exercised for a non-admin, a pending person and a second
// org (G34: nothing leaks across orgs).
import net from "node:net";
import { AppError, directory, email as mail, Secret, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { PUBLIC_MAIL_DOMAINS } from "../src/routes/directory_admin.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { ENTRA_CLIENT_ID, ENTRA_SECRET, MockEntra } from "./t10_mock_entra.js";
import { startSink, type Sink } from "./t48_smtp.js";

const BOM = String.fromCharCode(0xfeff);
const T0 = new Date("2026-12-02T10:00:00.000Z");

let scratch: Scratch;
let bare: Scratch;
let entra: Scratch;
let mock: MockEntra;
let sink: Sink;
let app: FastifyInstance;
let bareApp: FastifyInstance;
let entraApp: FastifyInstance;
let n = 0;

beforeAll(async () => {
  sink = await startSink();
  mock = new MockEntra();
  await mock.start();
  entra = await createScratch({
    ENTRA_TENANT_ID: "tenant-1",
    ENTRA_CLIENT_ID,
    ENTRA_CLIENT_SECRET: ENTRA_SECRET,
    ENTRA_AUTHORITY_URL: mock.entra_issuer,
    GRAPH_API_URL: mock.graph_url,
    ENTRA_TEAM_GROUP_PREFIX: "eng-team-",
  });
  entraApp = await buildApp(createAppState(entra.stores));
  bare = await createScratch(); // no SMTP_URL
  bareApp = await buildApp(createAppState(bare.stores));
  // `email.configure` is process-wide (09 section 10 G36 item 10): the configured stores are built last, the bare ones switch it off for their test
  scratch = await createScratch({
    SMTP_URL: `smtp://127.0.0.1:${String(sink.port)}`,
    EMAIL_FROM: "gitai@example.test",
  });
  app = await buildApp(createAppState(scratch.stores));
  scratch.stores.test_clock?.set(T0);
  bare.stores.test_clock?.set(T0);
});
afterAll(async () => {
  await app.close();
  await bareApp.close();
  await entraApp.close();
  await scratch.drop();
  await bare.drop();
  await entra.drop();
  await mock.stop();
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

async function org(): Promise<{ id: Uuid; slug: string }> {
  const slug = uniq("o");
  return { id: await scratch.insertOrg(slug), slug };
}

async function signIn(
  s: Scratch,
  slug: string,
  role: "member" | "manager" | "admin",
  more: Record<string, unknown> = {},
): Promise<Person> {
  const email = `${uniq(role)}@t48.test`;
  const now = s.stores.clock.now();
  const id = await directory.devLogin(s.stores, { email, orgs: [{ slug, role }], home: slug, ...more }, now);
  const cookie = await directory.createSession(s.stores, s.stores.config.default_org_id, id, null, now);
  return { id, email, cookie };
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Payload = string | Record<string, unknown> | undefined;

function call(
  who: Person,
  method: Method,
  url: string,
  payload?: Payload,
  slug?: string,
  a: FastifyInstance = app,
): Promise<Res> {
  return a.inject({
    method,
    url,
    cookies: { gitai_session: who.cookie },
    headers: {
      "x-requested-with": "gitai-web",
      ...(slug === undefined ? {} : { "x-gitai-org": slug }),
      ...(typeof payload === "string" ? { "content-type": "text/csv" } : {}),
    },
    ...(payload === undefined ? {} : { payload }),
  });
}

async function q<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await scratch.owner.query<T>(sql, params);
  return r.rows;
}

async function addTeam(orgId: Uuid, name: string, source: "entra" | "manual" = "manual"): Promise<Uuid> {
  const id = crypto.randomUUID();
  await scratch.owner.query(
    "INSERT INTO teams (id, org_id, name, idp_group_id, source) VALUES ($1, $2, $3, $4, $5)",
    [id, orgId, name, source === "entra" ? `g-${id}` : null, source],
  );
  return id;
}

// ---- invites and import ------------------------------------------------------------------------------------------

describe("invites", () => {
  // ORG-017, IDN-047
  it("invite_creates_the_person_the_membership_the_team_and_a_notice", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const team = await addTeam(o.id, "Platform");
    const email = `${uniq("new")}@t48.test`;
    const res = await call(admin, "POST", "/v1/admin/invites", {
      email,
      name: "New Person",
      role: "manager",
      teams: ["Platform"],
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ person_id: string; membership_added: boolean }>();
    expect(body).toEqual({ person_id: body.person_id, membership_added: true }); // no hint whether the person was known
    const mem = await q(
      "SELECT role, role_source, is_home FROM org_memberships WHERE org_id = $1 AND person_id = $2",
      [o.id, body.person_id],
    );
    expect(mem).toEqual([{ role: "manager", role_source: "manual", is_home: true }]);
    const members = await q("SELECT team_id FROM team_members WHERE person_id = $1", [body.person_id]);
    expect(members).toEqual([{ team_id: team }]);
    const audit = await q("SELECT action FROM audit_log WHERE org_id = $1 AND action = 'invite.create'", [
      o.id,
    ]);
    expect(audit).toHaveLength(1);
    // the invitee is mailed (IDN-047) with the sign-in address
    const mails = await sink.waitFor(email, 1);
    expect(mails[0]?.text).toContain(`/login`);
    // run twice: nothing changes, no second mail, no second audit row
    const again = await call(admin, "POST", "/v1/admin/invites", {
      email,
      name: "New Person",
      role: "manager",
      teams: ["Platform"],
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      person_id: body.person_id,
      membership_added: false,
    });
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'invite.create'", [o.id]),
    ).toHaveLength(1);
    expect(sink.to(email)).toHaveLength(1); // the mail is sent inside the request
  });

  // ORG-017: an existing person of another org is added, not duplicated
  it("invite_adds_an_existing_person_to_a_second_org", async () => {
    const a = await org();
    const b = await org();
    const adminB = await signIn(scratch, b.slug, "admin");
    const other = await signIn(scratch, a.slug, "member");
    const res = await call(adminB, "POST", "/v1/admin/invites", { email: other.email, role: "member" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ person_id: other.id, membership_added: true });
    expect(
      await q("SELECT org_id FROM org_memberships WHERE person_id = $1 ORDER BY org_id", [other.id]),
    ).toHaveLength(2);
    // their home stays where it was
    expect(
      await q("SELECT org_id FROM org_memberships WHERE person_id = $1 AND is_home", [other.id]),
    ).toEqual([{ org_id: a.id }]);
  });

  // ORG-017
  it("invite_validates", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    expect(
      (await call(admin, "POST", "/v1/admin/invites", { email: "not-an-address", role: "member" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await call(admin, "POST", "/v1/admin/invites", { email: "x@t48.test", role: "owner" })).statusCode,
    ).toBe(400);
    const unknownTeam = await call(admin, "POST", "/v1/admin/invites", {
      email: "x@t48.test",
      role: "member",
      teams: ["Nope"],
    });
    expect(unknownTeam.statusCode).toBe(400);
    expect(await q("SELECT 1 FROM people WHERE primary_email = 'x@t48.test'")).toHaveLength(0);
  });

  // ORG-017, G34: a team of another org cannot be used
  it("invite_cannot_use_another_orgs_team", async () => {
    const a = await org();
    const b = await org();
    await addTeam(b.id, "Secret team");
    const adminA = await signIn(scratch, a.slug, "admin");
    const res = await call(adminA, "POST", "/v1/admin/invites", {
      email: `${uniq("x")}@t48.test`,
      role: "member",
      teams: ["Secret team"],
    });
    expect(res.statusCode).toBe(400);
  });

  // ORG-017: csv_all_or_nothing
  it("csv_all_or_nothing", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const good = `${uniq("g")}@t48.test`;
    const csv = `email,name,role,teams\r\n${good},Good,member,\r\nbad-address,Bad,member,\r\n`;
    const res = await call(admin, "POST", "/v1/admin/invites/import", csv);
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      committed: boolean;
      results: { row: number; status: string; error?: string }[];
    }>();
    expect(body.committed).toBe(false);
    expect(body.results.map((r) => r.status)).toEqual(["ok", "error"]);
    expect(body.results[1]?.row).toBe(3);
    expect(await q("SELECT 1 FROM people WHERE lower(primary_email) = $1", [good])).toHaveLength(0);
    expect(
      await q("SELECT 1 FROM org_memberships WHERE org_id = $1 AND role <> 'admin'", [o.id]),
    ).toHaveLength(0);
    expect(sink.to(good)).toHaveLength(0);
  });

  // ORG-017: a clean file is imported, with quoted fields, teams separated by semicolons, and a re-run is a no-op
  it("csv_import_creates_everything_and_a_second_run_changes_nothing", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    await addTeam(o.id, "Alpha");
    await addTeam(o.id, "Beta, the second");
    const e1 = `${uniq("c1")}@t48.test`;
    const e2 = `${uniq("c2")}@t48.test`;
    const csv = `${BOM}email,name,role,teams\n${e1},"Doe, Jane",member,"Alpha;Beta, the second"\n${e2.toUpperCase()},,admin,\n`;
    const res = await call(admin, "POST", "/v1/admin/invites/import", csv);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ committed: boolean; results: { status: string }[] }>();
    expect(body).toMatchObject({ committed: true });
    expect(body.results.map((r) => r.status)).toEqual(["added", "added"]);
    const people = await q<{ display_name: string }>(
      "SELECT display_name FROM people WHERE lower(primary_email) = $1",
      [e1],
    );
    expect(people[0]?.display_name).toBe("Doe, Jane");
    expect(
      await q(
        "SELECT 1 FROM team_members tm JOIN people p ON p.id = tm.person_id WHERE lower(p.primary_email) = $1",
        [e1],
      ),
    ).toHaveLength(2);
    expect(
      await q(
        "SELECT role FROM org_memberships m JOIN people p ON p.id = m.person_id WHERE lower(p.primary_email) = $1",
        [e2],
      ),
    ).toEqual([{ role: "admin" }]);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'invite.import'", [o.id]),
    ).toHaveLength(1);
    const again = await call(admin, "POST", "/v1/admin/invites/import", csv);
    expect(
      again.json<{ committed: boolean; results: { status: string }[] }>().results.map((r) => r.status),
    ).toEqual(["already_member", "already_member"]);
    expect(await q("SELECT 1 FROM people WHERE lower(primary_email) IN ($1, $2)", [e1, e2])).toHaveLength(2);
  });

  // ORG-017: the same file may be sent as JSON (the web app's client sends JSON)
  it("csv_import_accepts_a_json_wrapper", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const e = `${uniq("j")}@t48.test`;
    const res = await call(admin, "POST", "/v1/admin/invites/import", {
      csv: `email,name,role,teams\n${e},J,member,\n`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ committed: true });
  });

  // ORG-017: more than 5,000 rows is 400
  it("csv_over_5000_rows_is_400", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    let csv = "email,name,role,teams\n";
    for (let i = 0; i < 5001; i += 1) {
      csv += `bulk${String(i)}@t48.test,,member,\n`;
    }
    const res = await call(admin, "POST", "/v1/admin/invites/import", csv);
    expect(res.statusCode).toBe(400);
    expect(await q("SELECT 1 FROM people WHERE primary_email LIKE 'bulk%@t48.test'")).toHaveLength(0);
  });

  // ORG-017: duplicate addresses in one file are a validation error
  it("csv_duplicate_rows_are_an_error", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const e = `${uniq("d")}@t48.test`;
    const res = await call(
      admin,
      "POST",
      "/v1/admin/invites/import",
      `email,name,role,teams\n${e},,member,\n${e.toUpperCase()},,admin,\n`,
    );
    expect(res.json()).toMatchObject({ committed: false });
  });

  // PRV-001, ORG-020: access rules of every onboarding route
  it("only_an_org_admin_may_use_them_and_a_pending_person_is_refused", async () => {
    const o = await org();
    const member = await signIn(scratch, o.slug, "member");
    const manager = await signIn(scratch, o.slug, "manager");
    const pendingEmail = `${uniq("pend")}@t48.test`;
    const pendingId = await directory.devLogin(
      scratch.stores,
      { email: pendingEmail, orgs: [], pending_org: o.slug },
      T0,
    );
    const pendingCookie = await directory.createSession(
      scratch.stores,
      scratch.stores.config.default_org_id,
      pendingId,
      null,
      T0,
    );
    const pending: Person = { id: pendingId, email: pendingEmail, cookie: pendingCookie };
    const routes: [Method, string, Payload][] = [
      ["POST", "/v1/admin/invites", { email: "z@t48.test", role: "member" }],
      ["POST", "/v1/admin/invites/import", "email,name,role,teams\n"],
      ["DELETE", `/v1/admin/memberships/${member.id}`, undefined],
      ["GET", "/v1/admin/email-domains", undefined],
      ["POST", "/v1/admin/email-domains", { domain: "z.test" }],
      ["DELETE", "/v1/admin/email-domains/z.test", undefined],
      ["GET", "/v1/admin/join-requests", undefined],
      ["POST", `/v1/admin/join-requests/${crypto.randomUUID()}/approve`, { role: "member" }],
      ["POST", `/v1/admin/join-requests/${crypto.randomUUID()}/reject`, {}],
      ["POST", "/v1/admin/teams", { name: "T" }],
      ["PATCH", `/v1/admin/teams/${crypto.randomUUID()}`, { name: "T" }],
      ["DELETE", `/v1/admin/teams/${crypto.randomUUID()}`, undefined],
      ["PUT", `/v1/admin/teams/${crypto.randomUUID()}/members`, { person_ids: [] }],
      ["PATCH", "/v1/admin/org", {}],
      ["PUT", "/v1/admin/seats/claude_code", { person_ids: [] }],
    ];
    for (const [m, url, payload] of routes) {
      const method = m;
      expect((await call(member, m, url, payload)).statusCode, `member ${method} ${url}`).toBe(403);
      expect((await call(manager, m, url, payload)).statusCode, `manager ${method} ${url}`).toBe(403);
      const p = await call(pending, m, url, payload);
      expect(p.statusCode, `pending ${method} ${url}`).toBe(403);
      expect(p.json()).toMatchObject({ error: { code: "pending_approval" } });
      const anonymous = await app.inject({
        method: m,
        url,
        headers: { "x-requested-with": "gitai-web" },
        ...(payload === undefined ? {} : { payload }),
      });
      expect(anonymous.statusCode, `anonymous ${method} ${url}`).toBe(401);
    }
  });
});

// ---- memberships -------------------------------------------------------------------------------------------------

describe("membership removal", () => {
  // G39 item 9
  it("removal_creates_an_org_scoped_leaver_request_once", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const victim = await signIn(scratch, o.slug, "member");
    const res = await call(admin, "DELETE", `/v1/admin/memberships/${victim.id}`);
    expect(res.statusCode).toBe(202);
    const id = res.json<{ erasure_request_id: string }>().erasure_request_id;
    const row = await q(
      "SELECT mode, scope, status, trigger, requested_by, report FROM erasure_requests WHERE id = $1",
      [id],
    );
    expect(row).toEqual([
      {
        mode: "leaver",
        scope: "org",
        status: "queued",
        trigger: "admin",
        requested_by: admin.id,
        report: { variant: "membership_removal" },
      },
    ]);
    expect(
      await q("SELECT kind FROM jobs WHERE org_id = $1 AND kind = 'person_erasure'", [o.id]),
    ).toHaveLength(1);
    // run twice: the same request, no new one
    const again = await call(admin, "DELETE", `/v1/admin/memberships/${victim.id}`);
    expect(again.statusCode).toBe(202);
    expect(again.json()).toEqual({ erasure_request_id: id });
    expect(
      await q("SELECT 1 FROM erasure_requests WHERE org_id = $1 AND person_id = $2", [o.id, victim.id]),
    ).toHaveLength(1);
  });

  // G39 item 9, G34
  it("removal_is_scoped_to_the_admins_org", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(scratch, a.slug, "admin");
    const inB = await signIn(scratch, b.slug, "member");
    expect((await call(adminA, "DELETE", `/v1/admin/memberships/${inB.id}`)).statusCode).toBe(404);
    expect(await q("SELECT 1 FROM erasure_requests WHERE person_id = $1", [inB.id])).toHaveLength(0);
  });

  // G39 item 9: the last admin cannot be removed
  it("the_last_admin_cannot_be_removed", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const res = await call(admin, "DELETE", `/v1/admin/memberships/${admin.id}`);
    expect(res.statusCode).toBe(409);
    const second = await signIn(scratch, o.slug, "admin");
    expect((await call(admin, "DELETE", `/v1/admin/memberships/${second.id}`)).statusCode).toBe(202);
  });
});

// ---- domains -----------------------------------------------------------------------------------------------------

describe("email domains", () => {
  // ORG-018: domain_unique
  it("domain_unique", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(scratch, a.slug, "admin");
    const adminB = await signIn(scratch, b.slug, "admin");
    const domain = `${uniq("dom")}.test`;
    expect(
      (await call(adminA, "POST", "/v1/admin/email-domains", { domain: domain.toUpperCase() })).statusCode,
    ).toBe(202);
    const taken = await call(adminB, "POST", "/v1/admin/email-domains", { domain });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ error: { code: "conflict" } });
    // the owner asking again is a no-op, not a conflict
    const again = await call(adminA, "POST", "/v1/admin/email-domains", { domain });
    expect(again.statusCode).toBe(200);
    expect(await q("SELECT org_id FROM org_email_domains WHERE domain = $1", [domain])).toEqual([
      { org_id: a.id },
    ]);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'email_domain.claim'", [a.id]),
    ).toHaveLength(1);
    // each org lists only its own
    expect((await call(adminA, "GET", "/v1/admin/email-domains")).json()).toEqual({
      items: [{ domain, status: "pending" }],
    });
    expect((await call(adminB, "GET", "/v1/admin/email-domains")).json()).toEqual({ items: [] });
    // and B cannot delete A's
    expect((await call(adminB, "DELETE", `/v1/admin/email-domains/${domain}`)).statusCode).toBe(404);
    expect((await call(adminA, "DELETE", `/v1/admin/email-domains/${domain}`)).statusCode).toBe(204);
    expect((await call(adminA, "DELETE", `/v1/admin/email-domains/${domain}`)).statusCode).toBe(404);
  });

  // ORG-018
  it("domain_syntax_is_checked", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    for (const bad of ["", "nodot", "a b.test", "-x.test", "x@y.test", "x..test"]) {
      expect((await call(admin, "POST", "/v1/admin/email-domains", { domain: bad })).statusCode, bad).toBe(
        400,
      );
    }
  });
});

// ---- join requests -----------------------------------------------------------------------------------------------

async function pendingPerson(o: { id: Uuid; slug: string }): Promise<Person & { request: Uuid }> {
  const email = `${uniq("req")}@t48.test`;
  const id = await directory.devLogin(scratch.stores, { email, orgs: [], pending_org: o.slug }, T0);
  const cookie = await directory.createSession(
    scratch.stores,
    scratch.stores.config.default_org_id,
    id,
    null,
    T0,
  );
  const rows = await q<{ id: Uuid }>(
    "SELECT id FROM org_join_requests WHERE org_id = $1 AND person_id = $2",
    [o.id, id],
  );
  return { id, email, cookie, request: rows[0]?.id ?? "" };
}

describe("join requests", () => {
  // ORG-018
  it("list_shows_the_orgs_requests_only_and_filters_by_status", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(scratch, a.slug, "admin");
    const adminB = await signIn(scratch, b.slug, "admin");
    const pa = await pendingPerson(a);
    await pendingPerson(b);
    const list = (await call(adminA, "GET", "/v1/admin/join-requests?status=pending")).json<{
      items: { id: string; email: string; status: string }[];
    }>();
    expect(list.items.map((r) => r.id)).toEqual([pa.request]);
    expect(list.items[0]?.email).toBe(pa.email);
    expect((await call(adminA, "GET", "/v1/admin/join-requests?status=approved")).json()).toEqual({
      items: [],
    });
    expect((await call(adminA, "GET", "/v1/admin/join-requests?status=bogus")).statusCode).toBe(400);
    expect(
      (await call(adminB, "GET", "/v1/admin/join-requests")).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);
  });

  // ORG-019, ORG-022, IDN-047
  it("approve_adds_the_member_enqueues_the_release_and_mails_the_decision", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    await addTeam(o.id, "Core");
    const p = await pendingPerson(o);
    await scratch.owner.query(
      "INSERT INTO raw_batches (id, org_id, kind, blob_key, size_bytes, principal_id, received_at, held_for_person_id, held_until) VALUES ($1,$2,'metrics',$3,10,$4,$5,$4,$6)",
      [
        crypto.randomUUID(),
        o.id,
        `raw/pending/${p.id}/metrics/x.json.gz`,
        p.id,
        T0,
        new Date(T0.getTime() + 86_400_000),
      ],
    );
    const res = await call(admin, "POST", `/v1/admin/join-requests/${p.request}/approve`, {
      role: "manager",
      teams: ["Core"],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "approved", release: "queued", held_batches: 1 });
    expect(
      await q("SELECT role, role_source, is_home FROM org_memberships WHERE org_id = $1 AND person_id = $2", [
        o.id,
        p.id,
      ]),
    ).toEqual([{ role: "manager", role_source: "manual", is_home: true }]);
    expect(await q("SELECT 1 FROM team_members WHERE person_id = $1", [p.id])).toHaveLength(1);
    const row = await q<{ status: string; decided_by: string }>(
      "SELECT status, decided_by FROM org_join_requests WHERE id = $1",
      [p.request],
    );
    expect(row).toEqual([{ status: "approved", decided_by: admin.id }]);
    const jobs = await q<{ dedupe_key: string; org_id: string }>(
      "SELECT dedupe_key, org_id FROM jobs WHERE kind = 'pending_release'",
    );
    expect(jobs.filter((j) => j.dedupe_key === `prel:${p.request}`)).toEqual([
      { dedupe_key: `prel:${p.request}`, org_id: o.id },
    ]);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'join_request.approve'", [o.id]),
    ).toHaveLength(1);
    const mails = await sink.waitFor(p.email, 1);
    expect(mails[0]?.subject).toMatch(/approved/i);
    expect(mails[0]?.text).toMatch(/7 days/);
    // run twice: no new membership change, job or audit row, and no second mail
    const again = await call(admin, "POST", `/v1/admin/join-requests/${p.request}/approve`, {
      role: "member",
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: "approved" });
    expect(
      (await q("SELECT role FROM org_memberships WHERE org_id = $1 AND person_id = $2", [o.id, p.id]))[0]
        ?.role,
    ).toBe("manager");
    expect((await q("SELECT 1 FROM jobs WHERE dedupe_key = $1", [`prel:${p.request}`])).length).toBe(1);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'join_request.approve'", [o.id]),
    ).toHaveLength(1);
    expect(sink.to(p.email)).toHaveLength(1);
  });

  // ORG-019: the person's own session is a user once approved
  it("approved_person_resolves_as_a_member", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const p = await pendingPerson(o);
    expect((await call(p, "GET", "/v1/session")).json()).toMatchObject({ pending: true });
    await call(admin, "POST", `/v1/admin/join-requests/${p.request}/approve`, { role: "member" });
    const session = (await call(p, "GET", "/v1/session")).json<{ pending: boolean; home_org_slug: string }>();
    expect(session.pending).toBe(false);
    expect(session.home_org_slug).toBe(o.slug);
  });

  // ORG-022: approving an expired request adds the member and says nothing is released
  it("approve_expired_releases_nothing", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const p = await pendingPerson(o);
    await scratch.owner.query("UPDATE org_join_requests SET status = 'expired' WHERE id = $1", [p.request]);
    const res = await call(admin, "POST", `/v1/admin/join-requests/${p.request}/approve`, { role: "member" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "approved", release: "none", held_batches: 0 });
    expect(
      await q("SELECT 1 FROM org_memberships WHERE org_id = $1 AND person_id = $2", [o.id, p.id]),
    ).toHaveLength(1);
    expect(await q("SELECT 1 FROM jobs WHERE dedupe_key = $1", [`prel:${p.request}`])).toHaveLength(0);
  });

  // ORG-023, IDN-047
  it("reject_enqueues_the_purge_and_mails_the_reason", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const p = await pendingPerson(o);
    const res = await call(admin, "POST", `/v1/admin/join-requests/${p.request}/reject`, {
      reason: "Not one of ours",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "rejected" });
    const row = await q<{ status: string; reason: string; decided_by: string }>(
      "SELECT status, reason, decided_by FROM org_join_requests WHERE id = $1",
      [p.request],
    );
    expect(row).toEqual([{ status: "rejected", reason: "Not one of ours", decided_by: admin.id }]);
    expect(
      await q("SELECT org_id FROM jobs WHERE kind = 'pending_purge' AND dedupe_key = $1", [
        `ppur:${p.request}`,
      ]),
    ).toEqual([{ org_id: o.id }]);
    expect(await q("SELECT 1 FROM org_memberships WHERE person_id = $1", [p.id])).toHaveLength(0);
    const mails = await sink.waitFor(p.email, 1);
    expect(mails[0]?.subject).toMatch(/not approved|declined/i);
    expect(mails[0]?.text).toContain("Not one of ours");
    // run twice
    const again = await call(admin, "POST", `/v1/admin/join-requests/${p.request}/reject`, {});
    expect(again.statusCode).toBe(200);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'join_request.reject'", [o.id]),
    ).toHaveLength(1);
    expect(await q("SELECT 1 FROM jobs WHERE dedupe_key = $1", [`ppur:${p.request}`])).toHaveLength(1);
    // a decided request cannot be flipped
    expect(
      (await call(admin, "POST", `/v1/admin/join-requests/${p.request}/approve`, { role: "member" }))
        .statusCode,
    ).toBe(409);
  });

  // ORG-019, G34: another org's admin cannot see or decide the request
  it("another_orgs_admin_cannot_decide", async () => {
    const a = await org();
    const b = await org();
    const adminB = await signIn(scratch, b.slug, "admin");
    const p = await pendingPerson(a);
    expect(
      (await call(adminB, "POST", `/v1/admin/join-requests/${p.request}/approve`, { role: "member" }))
        .statusCode,
    ).toBe(404);
    expect((await call(adminB, "POST", `/v1/admin/join-requests/${p.request}/reject`, {})).statusCode).toBe(
      404,
    );
    expect((await q("SELECT status FROM org_join_requests WHERE id = $1", [p.request]))[0]?.status).toBe(
      "pending",
    );
    expect(await q("SELECT 1 FROM jobs WHERE dedupe_key LIKE $1", [`%${p.request}`])).toHaveLength(0);
  });
});

// ---- manual teams ------------------------------------------------------------------------------------------------

describe("manual teams", () => {
  // ORG-024: manual_teams
  it("manual_teams", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const m1 = await signIn(scratch, o.slug, "member");
    const m2 = await signIn(scratch, o.slug, "member");
    const parent = (await call(admin, "POST", "/v1/admin/teams", { name: "Product" })).json<{ id: string }>()
      .id;
    const res = await call(admin, "POST", "/v1/admin/teams", { name: "Search", parent_team_id: parent });
    expect(res.statusCode).toBe(201);
    const child = res.json<{ id: string; source: string; parent_team_id: string }>();
    expect(child).toMatchObject({ source: "manual", parent_team_id: parent });
    expect(
      await q("SELECT source, parent_source, parent_team_id FROM teams WHERE id = $1", [child.id]),
    ).toEqual([{ source: "manual", parent_source: "admin", parent_team_id: parent }]);
    // members: set, change, clear
    expect(
      (
        await call(admin, "PUT", `/v1/admin/teams/${child.id}/members`, { person_ids: [m1.id, m2.id] })
      ).json(),
    ).toEqual({ member_count: 2 });
    expect(
      (await call(admin, "PUT", `/v1/admin/teams/${child.id}/members`, { person_ids: [m2.id] })).json(),
    ).toEqual({ member_count: 1 });
    expect(await q("SELECT person_id FROM team_members WHERE team_id = $1", [child.id])).toEqual([
      { person_id: m2.id },
    ]);
    const same = await call(admin, "PUT", `/v1/admin/teams/${child.id}/members`, {
      person_ids: [m2.id, m2.id],
    });
    expect(same.json()).toEqual({ member_count: 1 });
    // a person who is not a member of this org is refused, nothing changes
    const stranger = await signIn(scratch, (await org()).slug, "member");
    expect(
      (await call(admin, "PUT", `/v1/admin/teams/${child.id}/members`, { person_ids: [stranger.id] }))
        .statusCode,
    ).toBe(400);
    expect(await q("SELECT person_id FROM team_members WHERE team_id = $1", [child.id])).toEqual([
      { person_id: m2.id },
    ]);
    // rename (twice is a no-op)
    expect(
      (await call(admin, "PATCH", `/v1/admin/teams/${child.id}`, { name: "Search & Relevance" })).statusCode,
    ).toBe(200);
    expect(
      (await call(admin, "PATCH", `/v1/admin/teams/${child.id}`, { name: "Search & Relevance" })).statusCode,
    ).toBe(200);
    expect(await q("SELECT name FROM teams WHERE id = $1", [child.id])).toEqual([
      { name: "Search & Relevance" },
    ]);
    // a duplicate name is a conflict
    expect((await call(admin, "POST", "/v1/admin/teams", { name: "product" })).statusCode).toBe(409);
    // deleting a team with sub-teams is a conflict, then leaf first
    expect((await call(admin, "DELETE", `/v1/admin/teams/${parent}`)).statusCode).toBe(409);
    expect((await call(admin, "DELETE", `/v1/admin/teams/${child.id}`)).statusCode).toBe(204);
    expect(await q("SELECT 1 FROM team_members WHERE team_id = $1", [child.id])).toHaveLength(0);
    expect((await call(admin, "DELETE", `/v1/admin/teams/${parent}`)).statusCode).toBe(204);
    expect((await call(admin, "DELETE", `/v1/admin/teams/${parent}`)).statusCode).toBe(404);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action LIKE 'team.%'", [o.id]),
    ).not.toHaveLength(0);
  });

  // ORG-024: a directory team belongs to the sync
  it("directory_teams_cannot_be_edited_here", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const t = await addTeam(o.id, "From Entra", "entra");
    expect((await call(admin, "PATCH", `/v1/admin/teams/${t}`, { name: "x" })).statusCode).toBe(409);
    expect((await call(admin, "DELETE", `/v1/admin/teams/${t}`)).statusCode).toBe(409);
    expect((await call(admin, "PUT", `/v1/admin/teams/${t}/members`, { person_ids: [] })).statusCode).toBe(
      409,
    );
  });

  // ORG-024, G34: a team of another org is not found
  it("another_orgs_team_is_not_found", async () => {
    const a = await org();
    const b = await org();
    const adminA = await signIn(scratch, a.slug, "admin");
    const theirs = await addTeam(b.id, "Theirs");
    expect((await call(adminA, "PATCH", `/v1/admin/teams/${theirs}`, { name: "x" })).statusCode).toBe(404);
    expect((await call(adminA, "DELETE", `/v1/admin/teams/${theirs}`)).statusCode).toBe(404);
    expect(
      (await call(adminA, "PUT", `/v1/admin/teams/${theirs}/members`, { person_ids: [] })).statusCode,
    ).toBe(404);
    expect(
      (await call(adminA, "POST", "/v1/admin/teams", { name: "Mine", parent_team_id: theirs })).statusCode,
    ).toBe(404);
  });

  // ORG-024: the directory sync leaves manual teams and their members alone
  it("the_sync_leaves_manual_teams_and_members_unchanged", async () => {
    // the default org of the `entra` scratch is an Entra org (ENTRA_TENANT_ID is set)
    const slug =
      (
        await entra.owner.query<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [
          entra.config.default_org_id,
        ])
      ).rows[0]?.slug ?? "";
    const admin = await signIn(entra, slug, "admin");
    const m = await signIn(entra, slug, "member");
    const id = (
      await call(admin, "POST", "/v1/admin/teams", { name: "Hand made" }, undefined, entraApp)
    ).json<{ id: string }>().id;
    await call(admin, "PUT", `/v1/admin/teams/${id}/members`, { person_ids: [m.id] }, undefined, entraApp);
    mock.addUser("oid-sync", `sync-${uniq("u")}@t48.test`);
    mock.addGroup("g-sync", "eng-team-core", ["oid-sync"]);
    const graph = directory.GraphClient.fromConfig(entra.stores.config);
    if (graph === null) {
      throw AppError.internal("graph is not configured");
    }
    await directory.syncAll(entra.stores, graph);
    // the Entra team arrived, the manual one and its members are as they were
    const teams = await entra.owner.query<{ name: string; source: string }>(
      "SELECT name, source FROM teams WHERE org_id = $1 ORDER BY name",
      [entra.config.default_org_id],
    );
    expect(teams.rows.map((t) => `${t.name}:${t.source}`)).toEqual(
      expect.arrayContaining(["Hand made:manual", "core:entra"]),
    );
    const members = await entra.owner.query("SELECT person_id FROM team_members WHERE team_id = $1", [id]);
    expect(members.rows).toEqual([{ person_id: m.id }]);
  });
});

// ---- org settings and seats --------------------------------------------------------------------------------------

describe("org sign-in settings", () => {
  // IDN-045, IDN-047
  it("patch_toggles_the_code_flags_and_an_empty_patch_reads", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    expect((await call(admin, "PATCH", "/v1/admin/org", {})).json()).toEqual({
      email_code_enabled: true,
      email_code_for_admins: false,
      email_configured: true,
    });
    // ADM1: email_code_enabled is the setting `auth.email_code_enabled` (default on); the orgs column is not a switch
    const res = await call(admin, "PATCH", "/v1/admin/org", {
      email_code_enabled: false,
      email_code_for_admins: true,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ email_code_enabled: false, email_code_for_admins: true });
    expect(
      await q("SELECT value FROM settings WHERE org_id = $1 AND key = 'auth.email_code_enabled'", [o.id]),
    ).toEqual([{ value: false }]);
    expect(await q("SELECT email_code_for_admins FROM orgs WHERE id = $1", [o.id])).toEqual([
      { email_code_for_admins: true },
    ]);
    expect(
      await q("SELECT details FROM audit_log WHERE org_id = $1 AND action = 'org.update'", [o.id]),
    ).toHaveLength(1);
    // the same patch again changes nothing and writes no second audit row
    await call(admin, "PATCH", "/v1/admin/org", { email_code_enabled: false, email_code_for_admins: true });
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action IN ('org.update', 'settings.update')", [
        o.id,
      ]),
    ).toHaveLength(2);
    // another org is untouched: codes stay on by default
    const other = await org();
    expect(await q("SELECT 1 FROM settings WHERE org_id = $1", [other.id])).toHaveLength(0);
    expect(
      (await call(await signIn(scratch, other.slug, "admin"), "PATCH", "/v1/admin/org", {})).json(),
    ).toMatchObject({
      email_code_enabled: true,
    });
  });

  // IDN-047: with SMTP_URL unset, enabling codes is 409 email_not_configured
  it("enabling_codes_without_smtp_is_409_email_not_configured", async () => {
    mail.configure(bare.stores.config);
    const slug = uniq("b");
    const id = await bare.insertOrg(slug);
    const admin = await signIn(bare, slug, "admin");
    const res = await call(
      admin,
      "PATCH",
      "/v1/admin/org",
      { email_code_for_admins: true },
      undefined,
      bareApp,
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "email_not_configured" } });
    const rows = await bare.owner.query("SELECT email_code_for_admins FROM orgs WHERE id = $1", [id]);
    expect(rows.rows).toEqual([{ email_code_for_admins: false }]);
    // switching off is always allowed and reading reports the state
    const read = await call(admin, "PATCH", "/v1/admin/org", {}, undefined, bareApp);
    expect(read.json()).toMatchObject({ email_configured: false });
    mail.configure(scratch.stores.config);
  });
});

describe("manual seats", () => {
  // CST-002
  it("seats_replace_only_the_manual_rows_of_the_org", async () => {
    const a = await org();
    const b = await org();
    const admin = await signIn(scratch, a.slug, "admin");
    const p1 = await signIn(scratch, a.slug, "member");
    const p2 = await signIn(scratch, a.slug, "member");
    const p3 = await signIn(scratch, a.slug, "member");
    const inB = await signIn(scratch, b.slug, "member");
    await scratch.owner.query(
      "INSERT INTO seat_assignments (org_id, product, person_id, source) VALUES ($1,'claude_code',$2,'entra_group')",
      [a.id, p3.id],
    );
    await scratch.owner.query(
      "INSERT INTO seat_assignments (org_id, product, person_id, source) VALUES ($1,'claude_code',$2,'manual')",
      [b.id, inB.id],
    );
    const res = await call(admin, "PUT", "/v1/admin/seats/claude_code", { person_ids: [p1.id, p2.id] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ product: "claude_code", person_ids: [p1.id, p2.id].sort() });
    const rows = await q<{ person_id: string; source: string }>(
      "SELECT person_id, source FROM seat_assignments WHERE org_id = $1 AND product = 'claude_code' ORDER BY person_id",
      [a.id],
    );
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.person_id === p3.id)?.source).toBe("entra_group");
    // narrowing removes only manual rows; the other org's rows stay
    await call(admin, "PUT", "/v1/admin/seats/claude_code", { person_ids: [p1.id] });
    expect(
      await q(
        "SELECT person_id FROM seat_assignments WHERE org_id = $1 AND product = 'claude_code' AND source = 'manual'",
        [a.id],
      ),
    ).toEqual([{ person_id: p1.id }]);
    expect(await q("SELECT 1 FROM seat_assignments WHERE org_id = $1", [b.id])).toHaveLength(1);
    // run twice: one audit row per change, not per call
    const before = (await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'seats.set'", [a.id]))
      .length;
    await call(admin, "PUT", "/v1/admin/seats/claude_code", { person_ids: [p1.id] });
    expect(
      (await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'seats.set'", [a.id])).length,
    ).toBe(before);
    // people outside the org are refused
    expect(
      (await call(admin, "PUT", "/v1/admin/seats/claude_code", { person_ids: [inB.id] })).statusCode,
    ).toBe(400);
    expect((await call(admin, "PUT", "/v1/admin/seats/Not A Product!", { person_ids: [] })).statusCode).toBe(
      400,
    );
  });
});

describe("review findings", () => {
  // F1
  it("public_mail_domains_cannot_be_claimed", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    expect(PUBLIC_MAIL_DOMAINS.length).toBeGreaterThanOrEqual(16);
    for (const d of [
      "gmail.com",
      "googlemail.com",
      "outlook.com",
      "hotmail.com",
      "live.com",
      "msn.com",
      "yahoo.com",
      "icloud.com",
      "me.com",
      "aol.com",
      "proton.me",
      "protonmail.com",
      "gmx.com",
      "mail.com",
      "yandex.com",
      "zoho.com",
    ]) {
      expect(PUBLIC_MAIL_DOMAINS, d).toContain(d);
    }
    for (const d of PUBLIC_MAIL_DOMAINS) {
      for (const form of [d, d.toUpperCase(), `team.${d}`]) {
        const res = await call(admin, "POST", "/v1/admin/email-domains", { domain: form });
        expect(res.statusCode, form).toBe(400);
        expect(res.json()).toMatchObject({ error: { code: "invalid_request" } });
      }
    }
    expect(await q("SELECT 1 FROM org_email_domains WHERE org_id = $1", [o.id])).toHaveLength(0);
    // a company domain that merely contains a provider's name is fine
    expect(
      (await call(admin, "POST", "/v1/admin/email-domains", { domain: "notgmail.com" })).statusCode,
    ).toBe(202);
  });

  // F2
  it("make_home_moves_only_the_home_of_a_person_created_by_the_call", async () => {
    const a = await org();
    const b = await org();
    const adminB = await signIn(scratch, b.slug, "admin");
    // a new person: make_home is honoured (it is their only org anyway)
    const fresh = await call(adminB, "POST", "/v1/admin/invites", {
      email: `${uniq("n")}@t48.test`,
      role: "member",
      make_home: true,
    });
    expect(fresh.statusCode).toBe(201);
    const freshId = fresh.json<{ person_id: string }>().person_id;
    expect(await q("SELECT org_id FROM org_memberships WHERE person_id = $1 AND is_home", [freshId])).toEqual(
      [{ org_id: b.id }],
    );
    // a person who exists on the platform with a home elsewhere: the home stays, the answer has the same shape
    const known = await signIn(scratch, a.slug, "member");
    const moved = await call(adminB, "POST", "/v1/admin/invites", {
      email: known.email,
      role: "member",
      make_home: true,
    });
    expect(moved.statusCode).toBe(201);
    expect(Object.keys(moved.json()).sort()).toEqual(Object.keys(fresh.json()).sort());
    expect(
      await q("SELECT org_id FROM org_memberships WHERE person_id = $1 AND is_home", [known.id]),
    ).toEqual([{ org_id: a.id }]);
    expect(
      await q("SELECT org_id FROM org_memberships WHERE person_id = $1 ORDER BY org_id", [known.id]),
    ).toHaveLength(2);
    // a person with no home yet gets this org as home
    const homeless = await signIn(scratch, a.slug, "member");
    await scratch.owner.query("UPDATE org_memberships SET is_home = false WHERE person_id = $1", [
      homeless.id,
    ]);
    await call(adminB, "POST", "/v1/admin/invites", { email: homeless.email, role: "member" });
    expect(
      await q("SELECT 1 FROM org_memberships WHERE person_id = $1 AND is_home", [homeless.id]),
    ).toHaveLength(1);
  });

  // F8-style: the web routes need the CSRF header
  it("admin_routes_need_the_csrf_header", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const victim = await signIn(scratch, o.slug, "member");
    const res = await app.inject({
      method: "DELETE",
      url: `/v1/admin/memberships/${victim.id}`,
      cookies: { gitai_session: admin.cookie },
    });
    expect(res.statusCode).toBe(403);
    expect(await q("SELECT 1 FROM erasure_requests WHERE person_id = $1", [victim.id])).toHaveLength(0);
  });

  // F9: two admins removing each other at once: one is refused, the org keeps an admin
  it("two_admins_cannot_remove_each_other_at_once", async () => {
    const o = await org();
    const a1 = await signIn(scratch, o.slug, "admin");
    const a2 = await signIn(scratch, o.slug, "admin");
    const results = await Promise.all([
      call(a1, "DELETE", `/v1/admin/memberships/${a2.id}`),
      call(a2, "DELETE", `/v1/admin/memberships/${a1.id}`),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([202, 409]);
  });

  // F14: two approvals at once change things once
  it("concurrent_approvals_act_once", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const p = await pendingPerson(o);
    await scratch.owner.query(
      "INSERT INTO raw_batches (id, org_id, kind, blob_key, size_bytes, principal_id, received_at, held_for_person_id, held_until) VALUES ($1,$2,'metrics',$3,10,$4,$5,$4,$6)",
      [
        crypto.randomUUID(),
        o.id,
        `raw/pending/${p.id}/metrics/y.json.gz`,
        p.id,
        T0,
        new Date(T0.getTime() + 86_400_000),
      ],
    );
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        call(admin, "POST", `/v1/admin/join-requests/${p.request}/approve`, { role: "member" }),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(
      await q("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'join_request.approve'", [o.id]),
    ).toHaveLength(1);
    expect(await q("SELECT 1 FROM jobs WHERE dedupe_key = $1", [`prel:${p.request}`])).toHaveLength(1);
    expect(await q("SELECT 1 FROM org_memberships WHERE person_id = $1", [p.id])).toHaveLength(1);
  });
});

describe("round 3 (R2, R3, R8)", () => {
  // R2: invite mails of a CSV import go out after the response; a relay that never answers cannot hold it
  it("csv_import_does_not_wait_for_the_mail_relay", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const sockets = new Set<net.Socket>();
    const stall = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.write("220 stalled\r\n"); // greets, then never answers
    });
    await new Promise<void>((resolve) => {
      stall.listen(0, "127.0.0.1", resolve);
    });
    const address = stall.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    mail.configure({
      ...scratch.stores.config,
      smtp_url: new Secret(`smtp://127.0.0.1:${String(port)}`),
      deadline_ms: 3000,
    });
    try {
      const people = [1, 2, 3, 4].map(() => `${uniq("slow")}@t48.test`);
      const started = performance.now();
      const res = await call(
        admin,
        "POST",
        "/v1/admin/invites/import",
        `email,name,role,teams\n${people.map((e) => `${e},,member,`).join("\n")}\n`,
      );
      const took = performance.now() - started;
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ committed: true });
      expect(res.json<{ results: { status: string }[] }>().results.map((r) => r.status)).toEqual([
        "added",
        "added",
        "added",
        "added",
      ]);
      expect(took).toBeLessThan(2500); // one stalled send alone takes 3 s
      expect(
        await q("SELECT 1 FROM org_memberships WHERE org_id = $1 AND role = 'member'", [o.id]),
      ).toHaveLength(4);
    } finally {
      mail.configure(scratch.stores.config);
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => {
        stall.close(() => {
          resolve();
        });
      });
    }
  });

  // R2: the mails of a CSV import do arrive (in the background)
  it("csv_import_mails_arrive_after_the_response", async () => {
    const o = await org();
    const admin = await signIn(scratch, o.slug, "admin");
    const people = [1, 2, 3].map(() => `${uniq("bg")}@t48.test`);
    await call(
      admin,
      "POST",
      "/v1/admin/invites/import",
      `email,name,role,teams\n${people.map((e) => `${e},,member,`).join("\n")}\n`,
    );
    for (const e of people) {
      expect((await sink.waitFor(e, 1))[0]?.subject).toMatch(/invited/i);
    }
  });

  // R3: a deactivated person is not disclosed: the same outcome as an ordinary refusal to add, no membership, no mail
  it("a_deactivated_person_is_not_revealed_by_an_invite", async () => {
    const a = await org();
    const b = await org();
    const adminB = await signIn(scratch, b.slug, "admin");
    const gone = await signIn(scratch, a.slug, "member");
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [gone.id]);
    const normal = await call(adminB, "POST", "/v1/admin/invites", {
      email: `${uniq("fresh")}@t48.test`,
      role: "member",
    });
    const refused = await call(adminB, "POST", "/v1/admin/invites", { email: gone.email, role: "member" });
    expect(refused.statusCode).toBe(200);
    expect(Object.keys(refused.json()).sort()).toEqual(Object.keys(normal.json()).sort());
    expect(refused.json()).toMatchObject({ membership_added: false });
    expect(refused.json<{ person_id: string }>().person_id).not.toBe(gone.id);
    expect(
      await q("SELECT 1 FROM org_memberships WHERE org_id = $1 AND person_id = $2", [b.id, gone.id]),
    ).toHaveLength(0);
    expect(sink.to(gone.email)).toHaveLength(0);
    // in a CSV the row is "already_member", the rest of the file still goes in
    const other = `${uniq("ok")}@t48.test`;
    const csv = await call(
      adminB,
      "POST",
      "/v1/admin/invites/import",
      `email,name,role,teams\n${gone.email},,member,\n${other},,member,\n`,
    );
    expect(csv.json()).toMatchObject({ committed: true });
    expect(csv.json<{ results: { status: string }[] }>().results.map((r) => r.status)).toEqual([
      "already_member",
      "added",
    ]);
    expect(
      await q("SELECT 1 FROM org_memberships WHERE org_id = $1 AND person_id = $2", [b.id, gone.id]),
    ).toHaveLength(0);
  });

  // R8
  it("more_public_providers_are_refused", () => {
    for (const d of [
      "hotmail.fr",
      "yahoo.fr",
      "outlook.fr",
      "live.co.uk",
      "t-online.de",
      "163.com",
      "126.com",
      "qq.com",
      "hey.com",
      "fastmail.com",
      "web.de",
      "gmx.de",
      "gmx.net",
      "mail.ru",
      "yahoo.co.uk",
      "yahoo.co.jp",
      "hotmail.co.uk",
      "btinternet.com",
      "orange.fr",
      "free.fr",
    ]) {
      expect(PUBLIC_MAIL_DOMAINS, d).toContain(d);
    }
  });
});
