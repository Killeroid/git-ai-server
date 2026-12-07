// T17 integration tests: the transcript store (session_events.write) and GET /v1/sessions/:session_key/transcript.
// Implements TRN-001 (stores_claude_lines), TRN-002 (dedupe_resend, dedupe_without_event_id), TRN-003 (owner_reads,
// excluded_events_null, unknown_session_404, pagination), TRN-004 (non_owner_member_forbidden,
// non_owner_manager_forbidden_with_flag_on, analyst_forbidden, other_org_admin_forbidden, service_key_rejected),
// TRN-005 (admin_reads_with_audit, superuser_reads_with_audit), TRN-006 (owner_from_note_sessions),
// ING-011 (excluded_input_stored_without_content, exclusion_end_to_end), ORG-003 (other_org_admin_forbidden),
// ORG-021 (pending_upload_held), PRV-019 (no_transcript_text_in_logs), PRV-005 (the transcript read check).
// Real stores and decoder; no doubles.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { claudeSessionKey, decodeMetricsBatch } from "@gitai/compat";
import { ch as chApi, createLogger, db, newId, settings, type JsonValue, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { IngestPrincipal } from "../src/ingest/metrics.js";
import { write, type SessionEventInput } from "../src/ingest/session_events.js";
import { routes as metricsRoutes } from "../src/routes/metrics.js";
import { routes } from "../src/routes/transcripts.js";
import { createApp } from "../src/app.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { insertToken, openWindow, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

const FIXTURES = resolve(import.meta.dirname, "../../../../tests/fixtures/metrics");
const REPO = "https://github.com/acme/alpha";
const SLUG_B = "globex-t17";

let scratch: Scratch;
let app: FastifyInstance;
let orgA: Uuid;
let slugA = "";
let orgB: Uuid;

interface World {
  alice: Person; // member, owns the sessions
  bob: Person; // member
  carol: Person; // manager of a team that contains alice
  admin: Person;
  su: Person; // platform superuser
  analyst: Person;
  adminB: Person;
}
let w: World;

let counter = 0;
/** A session key unique to the test, so tests never see each other's rows. */
function key(label: string): string {
  counter += 1;
  return `s_${label}${String(counter)}${randomBytes(2).toString("hex")}`;
}

type Row = Record<string, string | number | null>;

async function ch(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
  const rs = await scratch.stores.ch.query({ query: sql, query_params: params, format: "JSONEachRow" });
  return rs.json<Row>();
}

async function stored(session: string, org: Uuid = orgA): Promise<Row[]> {
  return ch(
    `SELECT session_id, external_session_id, parent_session_id, external_parent_session_id, tool, repo_url,
            event_key, external_event_id, external_parent_event_id, external_tool_use_id, trace_id, person_id,
            excluded, event_hash, raw_json
     FROM fact_session_events FINAL WHERE org_id = {org:UUID} AND session_id = {s:String} ORDER BY event_ts, event_key`,
    { org, s: session },
  );
}

function principalOf(person: Uuid, org: Uuid = orgA): IngestPrincipal {
  return { principal_id: person, person_id: person, is_service: false, org_id: org };
}

function input(
  session: string,
  n: number,
  extra: {
    raw?: JsonValue;
    id?: string | null;
    excluded?: boolean;
    person?: Uuid | null;
    tool?: string;
    repo?: string | null;
    hash?: string;
    attrs?: Record<string, string>;
  } = {},
): SessionEventInput {
  const id = extra.id === undefined ? `${session}-e${String(n)}` : extra.id;
  const excluded = extra.excluded ?? false;
  return {
    index: n,
    event_hash: extra.hash ?? `${String(n).padStart(8, "0")}${"ab".repeat(28)}`,
    event_ts: new Date(Date.UTC(2026, 11, 3, 10, 0, n)),
    attrs: {
      session_id: session,
      tool: extra.tool ?? "claude",
      external_session_id: `ext-${session}`,
      ...extra.attrs,
    },
    values: {
      raw_json: excluded ? null : (extra.raw ?? { type: n % 2 === 1 ? "user" : "assistant", n }),
      ...(id === null ? {} : { external_event_id: id }),
    },
    repo_url: extra.repo === undefined ? REPO : extra.repo,
    person_id: extra.person === undefined ? w.alice.id : extra.person,
    excluded,
  };
}

async function put(events: SessionEventInput[], who: IngestPrincipal): Promise<void> {
  await write(scratch.stores, who, events);
}

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

function get(session: string, who: Person | null, query = "", org: string = slugA): Promise<Res> {
  return app.inject({
    method: "GET",
    url: `/v1/sessions/${session}/transcript${query}`,
    headers: who === null ? {} : { cookie: `gitai_session=${who.cookie}`, "x-gitai-org": org },
  });
}

const transcriptSchema = z.object({
  session_key: z.string(),
  agent: z.string(),
  repo_url: z.string().nullable(),
  owner_person_id: z.string().nullable(),
  events: z.array(
    z.object({
      event_ts: z.string(),
      external_event_id: z.string(),
      kind: z.string(),
      raw_json: z.unknown(),
    }),
  ),
});

function errorCode(res: Res): string {
  return z.object({ error: z.object({ code: z.string(), message: z.string() }) }).parse(res.json()).error
    .code;
}

async function auditRows(
  session: string,
): Promise<{ actor: string | null; org: string | null; d: unknown }[]> {
  const r = await scratch.owner.query<{ actor: string | null; org: string | null; d: unknown }>(
    "SELECT actor_person_id AS actor, org_id AS org, details AS d FROM audit_log WHERE action = 'transcript.read' AND target = $1",
    [session],
  );
  return r.rows;
}

beforeAll(async () => {
  scratch = await createScratch();
  orgA = scratch.config.default_org_id;
  const org = await scratch.owner.query<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA]);
  slugA = org.rows[0]?.slug ?? "";
  orgB = await scratch.insertOrg(SLUG_B);
  const s = scratch.stores;
  w = {
    alice: await signIn(s, {
      email: uniqueEmail("alice"),
      orgs: [{ slug: slugA, role: "member", teams: ["x"] }],
    }),
    bob: await signIn(s, { email: uniqueEmail("bob"), orgs: [{ slug: slugA, role: "member" }] }),
    carol: await signIn(s, {
      email: uniqueEmail("carol"),
      orgs: [{ slug: slugA, role: "manager", teams: ["x"], manages: ["x"] }],
    }),
    admin: await signIn(s, { email: uniqueEmail("admin"), orgs: [{ slug: slugA, role: "admin" }] }),
    su: await signIn(s, { email: uniqueEmail("su"), orgs: [], platform_role: "superuser" }),
    analyst: await signIn(s, { email: uniqueEmail("an"), orgs: [], platform_role: "analyst" }),
    adminB: await signIn(s, { email: uniqueEmail("ab"), orgs: [{ slug: SLUG_B, role: "admin" }] }),
  };
  // PRV2: an admin reads another person's transcript only inside an access window, so the admin tests below open one
  for (const [person, org] of [
    [w.admin, orgA],
    [w.su, orgA],
    [w.adminB, orgB],
  ] as const) {
    await openWindow(scratch, person.id, org);
  }
  app = await createApp(createAppState(scratch.stores));
  routes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

describe("session_events.write", () => {
  // TRN-001 (tests 1)
  it("stores_claude_lines", async () => {
    const decoded = await decodeMetricsBatch(await readFile(resolve(FIXTURES, "session_event_claude.json")));
    const events: SessionEventInput[] = decoded.events.flatMap((ev) =>
      ev.values.kind === "session_event"
        ? [
            {
              index: ev.index,
              event_hash: ev.event_hash,
              event_ts: ev.ts,
              attrs: ev.attrs,
              values: ev.values.values,
              repo_url: "https://github.com/acme/alpha",
              person_id: w.alice.id,
              excluded: ev.values.values.raw_json === null,
            },
          ]
        : [],
    );
    expect(events).toHaveLength(3);
    await put(events, principalOf(w.alice.id));
    const rows = await stored("s_6af218189ae27d");
    expect(rows).toHaveLength(3);
    for (const [i, row] of rows.entries()) {
      const source = events[i];
      expect(row.raw_json).toBe(JSON.stringify(source?.values.raw_json));
      expect(row.person_id).toBe(w.alice.id);
      expect(row.tool).toBe("claude");
      expect(row.excluded).toBe(0);
      expect(row.event_key).toBe(source?.values.external_event_id);
      expect(row.event_hash).toBe(source?.event_hash);
    }
    // the parent chain and the tool-use id of the fixture's lines
    expect(rows[1]?.external_parent_event_id).toBe("e1000000-0000-4000-8000-000000000001");
  });

  it("external_parent_session_id_and_trace_id_filled_from_attributes", async () => {
    const s = key("par");
    await put(
      [
        input(s, 1, {
          attrs: {
            external_parent_session_id: "ext-parent",
            parent_session_id: "s_parentkey",
            trace_id: "trace-1",
          },
        }),
      ],
      principalOf(w.alice.id),
    );
    const [row] = await stored(s);
    expect(row).toMatchObject({
      external_parent_session_id: "ext-parent",
      parent_session_id: "s_parentkey",
      trace_id: "trace-1",
      external_session_id: `ext-${s}`,
    });
  });

  // TRN-002 (test 2); NFR-007: a re-sent batch changes nothing
  it("dedupe_resend", async () => {
    const s = key("dup");
    const events = [input(s, 1), input(s, 2), input(s, 3)];
    for (let i = 0; i < 3; i += 1) {
      await put(events, principalOf(w.alice.id));
    }
    expect(await stored(s)).toHaveLength(3);
  });

  // TRN-002 (test 3)
  it("dedupe_without_event_id", async () => {
    const s = key("noid");
    const events = [
      input(s, 1, { id: null, hash: "1".repeat(64) }),
      input(s, 2, { id: null, hash: "2".repeat(64) }),
    ];
    await put(events, principalOf(w.alice.id));
    await put(events, principalOf(w.alice.id));
    const rows = await stored(s);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.event_key).sort()).toEqual([`h_${"1".repeat(64)}`, `h_${"2".repeat(64)}`]);
    expect(rows.every((r) => r.external_event_id === "")).toBe(true);
  });

  // ING-011 AC1 (test 4), D25
  it("excluded_input_stored_without_content", async () => {
    const s = key("exc");
    await put([input(s, 1, { excluded: true })], principalOf(w.alice.id));
    const [row] = await stored(s);
    expect(row).toMatchObject({
      raw_json: "",
      excluded: 1,
      session_id: s,
      event_key: `${s}-e1`,
      tool: "claude",
    });
  });

  it("session_id_from_the_claude_external_id_when_the_attribute_is_missing", async () => {
    const uuid = newId();
    const ev = input("x", 1, { attrs: { external_session_id: uuid } });
    const attrs = { ...ev.attrs };
    attrs.session_id = "";
    await put([{ ...ev, attrs }], principalOf(w.alice.id));
    expect(await stored(claudeSessionKey(uuid))).toHaveLength(1);
  });

  it("an_event_with_no_session_is_skipped", async () => {
    const ev = input("x", 1, { tool: "cursor", attrs: { external_session_id: "" } });
    const attrs = { ...ev.attrs };
    attrs.session_id = "";
    const ok = key("ok");
    await put([{ ...ev, attrs }, input(ok, 2)], principalOf(w.alice.id));
    expect(await stored(ok)).toHaveLength(1);
    const all = await ch("SELECT count() AS n FROM fact_session_events FINAL WHERE session_id = ''");
    expect(Number(all[0]?.n)).toBe(0);
  });

  it("a_write_without_an_org_is_refused", async () => {
    await expect(
      write(scratch.stores, { ...principalOf(w.alice.id), org_id: null }, [input(key("no"), 1)]),
    ).rejects.toMatchObject({ kind: "internal" });
  });
});

describe("GET /v1/sessions/:key/transcript", () => {
  // TRN-003 AC1, TRN-006 AC1 (test 5)
  it("owner_reads", async () => {
    const s = key("own");
    await put([input(s, 2), input(s, 1), input(s, 3)], principalOf(w.alice.id));
    const res = await get(s, w.alice);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store"); // R3: a transcript is never cached
    const t = transcriptSchema.parse(res.json());
    expect(t).toMatchObject({ session_key: s, agent: "claude", repo_url: REPO, owner_person_id: w.alice.id });
    expect(t.events.map((e) => e.external_event_id)).toEqual([`${s}-e1`, `${s}-e2`, `${s}-e3`]);
    expect(t.events.map((e) => e.kind)).toEqual(["user", "assistant", "user"]);
    expect(t.events[0]?.raw_json).toEqual({ type: "user", n: 1 });
    expect(t.events[0]?.event_ts).toBe("2026-12-03T10:00:01.000Z");
    expect(await auditRows(s)).toHaveLength(0); // the owner's own read is not audited
  });

  // TRN-004 AC1, AC4 (test 6)
  it("non_owner_member_forbidden", async () => {
    const s = key("mem");
    await put([input(s, 1)], principalOf(w.alice.id));
    const res = await get(s, w.bob);
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("forbidden");
    expect(res.body).not.toContain('"n":1'); // no transcript content in the error
    expect(await auditRows(s)).toHaveLength(0);
  });

  // TRN-004 AC2, AC5 (test 7): the flag does not open transcripts to managers
  it("non_owner_manager_forbidden_with_flag_on", async () => {
    const s = key("mgr");
    await put([input(s, 1)], principalOf(w.alice.id));
    await db.withOrg(scratch.stores, orgA, (tx) =>
      settings.set(tx, orgA, "per_person_views", true, w.admin.id),
    );
    try {
      const res = await get(s, w.carol);
      expect(res.statusCode).toBe(403);
      expect(errorCode(res)).toBe("forbidden");
    } finally {
      await db.withOrg(scratch.stores, orgA, (tx) =>
        settings.set(tx, orgA, "per_person_views", false, w.admin.id),
      );
    }
  });

  // TRN-005 AC1 (test 8)
  it("admin_reads_with_audit", async () => {
    const s = key("adm");
    await put([input(s, 1)], principalOf(w.alice.id));
    const before = await auditRows(s);
    expect(before).toHaveLength(0);
    const res = await get(s, w.admin);
    expect(res.statusCode).toBe(200);
    const rows = await auditRows(s);
    expect(rows).toEqual([{ actor: w.admin.id, org: orgA, d: { owner: w.alice.id } }]);
  });

  // TRN-005, D63 (test 8a)
  it("superuser_reads_with_audit", async () => {
    const s = key("su");
    await put([input(s, 1)], principalOf(w.alice.id));
    const res = await get(s, w.su);
    expect(res.statusCode).toBe(200);
    expect(await auditRows(s)).toEqual([{ actor: w.su.id, org: orgA, d: { owner: w.alice.id } }]);
  });

  // PRV2: no access window, no read, no audit row; the owner reads with no window at all
  it("admin_without_a_window_gets_person_access_reason_required", async () => {
    const s = key("nowin");
    await put([input(s, 1)], principalOf(w.alice.id));
    const noWindow = await signIn(scratch.stores, {
      email: uniqueEmail("admin2"),
      orgs: [{ slug: slugA, role: "admin" }],
    });
    const res = await get(s, noWindow);
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("person_access_reason_required");
    expect(res.body).not.toContain('"events"');
    expect(await auditRows(s)).toHaveLength(0);
    expect((await get(s, w.alice)).statusCode).toBe(200);
  });

  // D63 (test 8b)
  it("analyst_forbidden", async () => {
    const s = key("an");
    await put([input(s, 1)], principalOf(w.alice.id));
    const res = await get(s, w.analyst);
    expect(res.statusCode).toBe(403);
    expect(await auditRows(s)).toHaveLength(0);
  });

  // ORG-003, G34 (test 8c): two-org isolation
  it("other_org_admin_forbidden", async () => {
    const s = key("iso");
    await put([input(s, 1)], principalOf(w.alice.id));
    // the other org's admin, asking in their own org: the session does not exist there
    const own = await get(s, w.adminB, "", SLUG_B);
    expect([403, 404]).toContain(own.statusCode);
    expect(own.body).not.toContain(s);
    // asking in org A without membership: refused before any data
    const foreign = await get(s, w.adminB, "", slugA);
    expect(foreign.statusCode).toBe(403);
    expect(foreign.body).not.toContain('"events"');
    expect(await auditRows(s)).toHaveLength(0);
    // a same-key session in org B is a different session: org A's rows are never returned for it
    await put([input(s, 1, { raw: { type: "user", secret: "B-ONLY" } })], principalOf(w.adminB.id, orgB));
    const b = transcriptSchema.parse((await get(s, w.adminB, "", SLUG_B)).json());
    expect(b.events).toHaveLength(1);
    expect(JSON.stringify(b)).toContain("B-ONLY");
    const a = await get(s, w.alice);
    expect(a.body).not.toContain("B-ONLY");
  });

  // ING-011, TRN-003 AC2 (test 9)
  it("excluded_events_null", async () => {
    const s = key("exr");
    await put([input(s, 1, { excluded: true }), input(s, 2, { excluded: true })], principalOf(w.alice.id));
    const t = transcriptSchema.parse((await get(s, w.alice)).json());
    expect(t.events).toHaveLength(2);
    expect(t.events.every((e) => e.raw_json === null && e.kind === "excluded")).toBe(true);
  });

  // TRN-003 AC3 (test 10)
  it("unknown_session_404", async () => {
    const res = await get("s_doesnotexist", w.alice);
    expect(res.statusCode).toBe(404);
    expect(errorCode(res)).toBe("not_found");
    expect((await get("s_doesnotexist", w.admin)).statusCode).toBe(404);
  });

  // TRN-006 (test 11)
  it("owner_from_note_sessions", async () => {
    const s = key("nots");
    await put([input(s, 1, { person: null })], principalOf(w.alice.id));
    const sha = randomBytes(20).toString("hex");
    await scratch.owner.query(
      "INSERT INTO notes (org_id, commit_sha, current_version, content, content_sha256, parse_status) VALUES ($1, $2, 1, 'x', $3, 'ok')",
      [orgA, sha, "0".repeat(64)],
    );
    await scratch.owner.query(
      "INSERT INTO note_sessions (org_id, commit_sha, session_key, human_author) VALUES ($1, $2, $3, $4)",
      [orgA, sha, s, `Alice <${w.alice.email.toUpperCase()}>`],
    );
    const res = await get(s, w.alice);
    expect(res.statusCode).toBe(200);
    expect(transcriptSchema.parse(res.json()).owner_person_id).toBe(w.alice.id);
    expect((await get(s, w.bob)).statusCode).toBe(403);
  });

  it("no_owner_at_all_only_admins_read", async () => {
    const s = key("noown");
    await put([input(s, 1, { person: null })], principalOf(w.alice.id));
    const res = await get(s, w.alice);
    expect(res.statusCode).toBe(403);
    const admin = await get(s, w.admin);
    expect(admin.statusCode).toBe(200);
    expect(transcriptSchema.parse(admin.json()).owner_person_id).toBeNull();
    expect(await auditRows(s)).toHaveLength(1);
  });

  // TRN-003 (test 12)
  it("pagination", async () => {
    const s = key("pag");
    await put(
      [1, 2, 3, 4, 5].map((n) => input(s, n)),
      principalOf(w.alice.id),
    );
    const page = transcriptSchema.parse((await get(s, w.alice, "?limit=2&offset=2")).json());
    expect(page.events.map((e) => e.external_event_id)).toEqual([`${s}-e3`, `${s}-e4`]);
    expect((await get(s, w.alice, "?limit=6000")).statusCode).toBe(400);
    expect(errorCode(await get(s, w.alice, "?limit=6000"))).toBe("invalid_request");
    expect((await get(s, w.alice, "?limit=0")).statusCode).toBe(400);
    expect((await get(s, w.alice, "?offset=-1")).statusCode).toBe(400);
    const all = transcriptSchema.parse((await get(s, w.alice)).json());
    expect(all.events).toHaveLength(5);
  });

  it("an_admin_read_of_a_page_is_audited_once_per_request", async () => {
    const s = key("aud");
    await put(
      [1, 2, 3].map((n) => input(s, n)),
      principalOf(w.alice.id),
    );
    await get(s, w.admin, "?limit=1");
    await get(s, w.admin, "?limit=1&offset=1");
    expect(await auditRows(s)).toHaveLength(2);
  });

  // IDN: a key is never a transcript reader (test 13)
  it("service_key_rejected", async () => {
    const s = key("key");
    await put([input(s, 1)], principalOf(w.alice.id));
    const res = await app.inject({
      method: "GET",
      url: `/v1/sessions/${s}/transcript`,
      headers: { "x-api-key": "gai_" + "a".repeat(40) },
    });
    expect(res.statusCode).toBe(401);
    expect((await get(s, null)).statusCode).toBe(401);
  });

  it("a_hostile_session_key_is_data_not_sql", async () => {
    const res = await get(encodeURIComponent("x' OR 1=1 --"), w.admin);
    expect(res.statusCode).toBe(404);
  });
});

describe("prompt exclusion through the upload route and the privacy rules", () => {
  let metrics: FastifyInstance;
  const lines: string[] = [];

  beforeAll(async () => {
    const log = createLogger("gitai", "debug", {
      write(chunk: string): void {
        lines.push(chunk);
      },
    });
    metrics = await createApp(createAppState({ ...scratch.stores, log }));
    metricsRoutes(metrics);
    routes(metrics);
    await metrics.ready();
  });
  afterAll(async () => {
    await metrics.close();
  });

  function metricsBody(session: string, repo: string, text: string, uuid: string): string {
    return JSON.stringify({
      v: 1,
      events: [
        {
          t: 1730000004,
          e: 5,
          v: { "0": { type: "user", text }, "1": uuid },
          a: { "0": "1.7.7", "1": repo, "20": "claude", "24": session, "23": `ext-${session}` },
        },
      ],
    });
  }

  // ING-011 AC1, TRN-003 AC2, PRV-019 AC2: end to end through the real route
  it("exclusion_end_to_end_and_no_transcript_text_in_logs", async () => {
    const email = uniqueEmail("up");
    const up = await signIn(scratch.stores, { email, orgs: [{ slug: slugA, role: "member" }] });
    const token = await insertToken(scratch, up.id);
    await db.withOrg(scratch.stores, orgA, (tx) =>
      settings.set(
        tx,
        orgA,
        "prompt_exclusion_patterns",
        { add: ["https://github.com/acme/secret*"], remove: [] },
        w.admin.id,
      ),
    );
    const open = key("open");
    const secret = key("sec");
    const post = (body: string): Promise<Res> =>
      metrics.inject({
        method: "POST",
        url: "/worker/metrics/upload",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: body,
      });
    expect(
      (await post(metricsBody(open, "https://github.com/acme/open", "OPEN-TEXT-MARKER", "u-open")))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await post(
          metricsBody(secret, "https://github.com/acme/secret-project", "SECRET-TEXT-MARKER", "u-sec"),
        )
      ).statusCode,
    ).toBe(200);
    const read = async (s: string): Promise<z.infer<typeof transcriptSchema>> =>
      transcriptSchema.parse(
        (
          await metrics.inject({
            method: "GET",
            url: `/v1/sessions/${s}/transcript`,
            headers: { cookie: `gitai_session=${up.cookie}`, "x-gitai-org": slugA },
          })
        ).json(),
      );
    const o = await read(open);
    expect(o.owner_person_id).toBe(up.id);
    expect(o.events[0]?.raw_json).toEqual({ type: "user", text: "OPEN-TEXT-MARKER" });
    const x = await read(secret);
    expect(x.events).toHaveLength(1);
    expect(x.events[0]).toMatchObject({ raw_json: null, kind: "excluded", external_event_id: "u-sec" });
    const rows = await stored(secret);
    expect(rows[0]).toMatchObject({ raw_json: "", excluded: 1, tool: "claude", event_key: "u-sec" });
    // PRV-019: no transcript text, not even at debug level
    const all = lines.join("\n");
    expect(all).toContain("metrics ingest");
    expect(all).not.toContain("SECRET-TEXT-MARKER");
    expect(all).not.toContain("OPEN-TEXT-MARKER");
    // the same upload run twice changes nothing (NFR-007)
    await post(metricsBody(open, "https://github.com/acme/open", "OPEN-TEXT-MARKER", "u-open"));
    expect(await stored(open)).toHaveLength(1);
  });

  // F2: an event refused because the session belongs to someone else is reported as a per-event error, never as stored
  it("a_refused_event_is_reported_in_errors_and_the_owner_resend_is_clean", async () => {
    const s = key("rep");
    const aliceToken = await insertToken(scratch, w.alice.id);
    const bobToken = await insertToken(scratch, w.bob.id);
    const post = (token: string, body: string): Promise<Res> =>
      metrics.inject({
        method: "POST",
        url: "/worker/metrics/upload",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: body,
      });
    const repo = "https://github.com/acme/open";
    const first = await post(aliceToken, metricsBody(s, repo, "ALICE-TEXT", "u-a"));
    expect(first.json()).toEqual({ errors: [] });
    const taken = await post(bobToken, metricsBody(s, repo, "BOB-TEXT", "u-b"));
    expect(taken.statusCode).toBe(200);
    const errs = z
      .object({ errors: z.array(z.object({ index: z.number(), error: z.string() })) })
      .parse(taken.json()).errors;
    expect(errs.map((e) => e.index)).toEqual([0]); // in bounds: the CLI drops the event and does not retry
    expect(JSON.stringify(errs)).not.toContain("BOB-TEXT");
    const rows = await stored(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.person_id).toBe(w.alice.id);
    const again = await post(aliceToken, metricsBody(s, repo, "ALICE-TEXT", "u-a"));
    expect(again.json()).toEqual({ errors: [] });
    expect(await stored(s)).toHaveLength(1);
  });

  // ORG-021: a pending person's SessionEvent upload is never ingested
  it("pending_upload_held", async () => {
    const person = await signIn(scratch.stores, {
      email: uniqueEmail("pend"),
      orgs: [],
      pending_org: SLUG_B,
    });
    const token = await insertToken(scratch, person.id);
    const s = key("pend");
    // the pending person is a member of no org but waits for org B, so nothing may be stored in either
    const res = await metrics.inject({
      method: "POST",
      url: "/worker/metrics/upload",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: metricsBody(s, REPO, "PENDING-TEXT", "u-pend"),
    });
    expect([200, 403]).toContain(res.statusCode);
    expect(await stored(s)).toHaveLength(0);
    expect(await stored(s, orgB)).toHaveLength(0);
  });

  // ORG-021 (T48): the pending person's upload is acknowledged and held, under raw/pending/{person}/
  it("pending_upload_held creates a held raw_batches row", async () => {
    const person = await signIn(scratch.stores, {
      email: uniqueEmail("held"),
      orgs: [],
      pending_org: SLUG_B,
    });
    const token = await insertToken(scratch, person.id);
    const s = key("held");
    const res = await metrics.inject({
      method: "POST",
      url: "/worker/metrics/upload",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: metricsBody(s, REPO, "HELD-TEXT", "u-held"),
    });
    expect(res.statusCode).toBe(200);
    const held = await scratch.owner.query<{ org_id: string; kind: string; blob_key: string }>(
      "SELECT org_id, kind, blob_key FROM raw_batches WHERE held_for_person_id = $1",
      [person.id],
    );
    expect(held.rows).toHaveLength(1);
    expect(held.rows[0]?.kind).toBe("metrics");
    expect(held.rows[0]?.org_id).toBe(orgB);
    expect(held.rows[0]?.blob_key).toMatch(new RegExp(`^raw/pending/${person.id}/metrics/`));
    expect(await stored(s)).toHaveLength(0);
    expect(await stored(s, orgB)).toHaveLength(0);
  });
});

/** Pins the clock so two writes have different `received_at` (the owner rule orders by it). */
async function at(iso: string, fn: () => Promise<void>): Promise<void> {
  scratch.stores.test_clock?.set(new Date(iso));
  try {
    await fn();
  } finally {
    scratch.stores.test_clock?.set(null);
  }
}

async function insertNote(session: string, author: string, created: string): Promise<void> {
  const sha = randomBytes(20).toString("hex");
  await scratch.owner.query(
    "INSERT INTO notes (org_id, commit_sha, current_version, content, content_sha256, parse_status) VALUES ($1, $2, 1, 'x', $3, 'ok')",
    [orgA, sha, "0".repeat(64)],
  );
  await scratch.owner.query(
    "INSERT INTO note_sessions (org_id, commit_sha, session_key, human_author, created_at) VALUES ($1, $2, $3, $4, $5)",
    [orgA, sha, session, author, created],
  );
}

// R1 (blocker): one member can never take over or overwrite another member's session through the write path.
describe("session ownership on the write path (R1)", () => {
  const T1 = "2026-12-03T09:00:00.000Z";
  const T2 = "2026-12-03T09:05:00.000Z";

  it("a_second_person_cannot_take_over_a_session_and_changes_no_rows", async () => {
    const s = key("take");
    await at(T1, () => put([input(s, 1), input(s, 2)], principalOf(w.alice.id)));
    // mallory: client-controlled event_ts far in the past and a new event id
    const forged = input(s, 9, { person: w.bob.id, raw: { type: "user", text: "MALLORY" } });
    forged.event_ts = new Date(Date.UTC(2001, 8, 9));
    await at(T2, async () => {
      expect(await write(scratch.stores, principalOf(w.bob.id), [forged])).toEqual([9]);
    });
    const rows = await stored(s);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.person_id === w.alice.id)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("MALLORY");
    const mine = await get(s, w.alice);
    expect(mine.statusCode).toBe(200);
    expect(transcriptSchema.parse(mine.json()).owner_person_id).toBe(w.alice.id);
    expect((await get(s, w.bob)).statusCode).toBe(403);
  });

  it("the_same_event_id_from_another_person_does_not_overwrite", async () => {
    const s = key("over");
    await at(T1, () =>
      put([input(s, 1, { raw: { type: "user", text: "ALICE-ORIGINAL" } })], principalOf(w.alice.id)),
    );
    await at(T2, async () => {
      const skipped = await write(scratch.stores, principalOf(w.bob.id), [
        input(s, 1, { person: w.bob.id, raw: { type: "user", text: "BOB-OVERWRITE" } }),
      ]);
      expect(skipped).toEqual([1]);
    });
    const rows = await stored(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.person_id).toBe(w.alice.id);
    expect(rows[0]?.raw_json).toContain("ALICE-ORIGINAL");
  });

  it("the_owner_can_still_append_and_resend", async () => {
    const s = key("app");
    await at(T1, () => put([input(s, 1), input(s, 2)], principalOf(w.alice.id)));
    await at(T2, async () => {
      expect(await write(scratch.stores, principalOf(w.alice.id), [input(s, 2), input(s, 3)])).toEqual([]);
      expect(await write(scratch.stores, principalOf(w.alice.id), [input(s, 2), input(s, 3)])).toEqual([]);
    });
    expect(await stored(s)).toHaveLength(3);
    expect(transcriptSchema.parse((await get(s, w.alice)).json()).owner_person_id).toBe(w.alice.id);
  });

  it("a_null_person_upload_cannot_take_over_or_overwrite", async () => {
    const s = key("nul");
    await at(T1, () =>
      put([input(s, 1, { raw: { type: "user", text: "ALICE-ORIGINAL" } })], principalOf(w.alice.id)),
    );
    await at(T2, async () => {
      const service = { ...principalOf(w.alice.id), person_id: null, is_service: true };
      const skipped = await write(scratch.stores, service, [
        input(s, 1, { person: null, raw: { type: "user", text: "SERVICE-OVERWRITE" } }),
        input(s, 8, { person: null }),
      ]);
      expect(skipped).toEqual([1, 8]);
    });
    const rows = await stored(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.raw_json).toContain("ALICE-ORIGINAL");
    expect(transcriptSchema.parse((await get(s, w.alice)).json()).owner_person_id).toBe(w.alice.id);
  });

  it("a_null_person_never_becomes_the_owner_of_a_new_session", async () => {
    const s = key("nul2");
    await at(T1, () => put([input(s, 1, { person: null })], principalOf(w.alice.id)));
    expect(transcriptSchema.parse((await get(s, w.admin)).json()).owner_person_id).toBeNull();
    // the first person to write becomes the owner; the earlier unowned row stays readable by them
    await at(T2, () => put([input(s, 2)], principalOf(w.alice.id)));
    const t = transcriptSchema.parse((await get(s, w.alice)).json());
    expect(t.owner_person_id).toBe(w.alice.id);
    expect(t.events).toHaveLength(2);
  });

  it("two_orgs_keep_separate_owners_for_the_same_session_key", async () => {
    const s = key("two");
    await at(T1, () => put([input(s, 1)], principalOf(w.alice.id)));
    await at(T2, async () => {
      const skipped = await write(scratch.stores, principalOf(w.adminB.id, orgB), [
        input(s, 1, { person: w.adminB.id }),
      ]);
      expect(skipped).toEqual([]);
    });
    expect(await stored(s, orgB)).toHaveLength(1);
    expect((await stored(s, orgA))[0]?.person_id).toBe(w.alice.id);
    const b = transcriptSchema.parse((await get(s, w.adminB, "", SLUG_B)).json());
    expect(b.owner_person_id).toBe(w.adminB.id);
  });

  // F3: a person never overwrites a row a service key stored without a person; a NEW key into a session with only
  // person-less rows is allowed and makes that person the owner (person-less never owns)
  it("a_member_cannot_overwrite_a_person_less_row", async () => {
    const s = key("svc");
    const service = { ...principalOf(w.alice.id), person_id: null, is_service: true };
    await at(T1, () =>
      put([input(s, 1, { person: null, raw: { type: "user", text: "SERVICE-ORIGINAL" } })], service),
    );
    await at(T2, async () => {
      const refused = await write(scratch.stores, principalOf(w.bob.id), [
        input(s, 1, { person: w.bob.id, raw: { type: "user", text: "MALLORY-OVERWRITE" } }),
        input(s, 2, { person: w.bob.id }),
      ]);
      expect(refused).toEqual([1]);
    });
    const rows = await stored(s);
    expect(rows.map((r) => [r.event_key, r.person_id])).toEqual([
      [`${s}-e1`, null],
      [`${s}-e2`, w.bob.id],
    ]);
    expect(rows[0]?.raw_json).toContain("SERVICE-ORIGINAL");
  });

  it("a_batch_with_two_people_keeps_only_the_first_as_owner", async () => {
    const s = key("mix");
    await at(T1, async () => {
      const skipped = await write(scratch.stores, principalOf(w.alice.id), [
        input(s, 1, { person: w.alice.id }),
        input(s, 2, { person: w.bob.id }),
      ]);
      expect(skipped).toEqual([2]);
    });
    expect((await stored(s)).map((r) => r.person_id)).toEqual([w.alice.id]);
  });
});

// R7: the owner is the first writer by `received_at` (ties by person id), whatever `event_ts` the client claims.
describe("owner rule on the read path (R7)", () => {
  function row(
    s: string,
    n: number,
    person: Uuid | null,
    received: string,
    event: string,
  ): Record<string, unknown> {
    return {
      org_id: orgA,
      event_ts: event,
      received_at: received,
      person_id: person,
      session_id: s,
      external_session_id: "",
      parent_session_id: "",
      external_parent_session_id: "",
      tool: "claude",
      repo_url: REPO,
      event_key: `${s}-r${String(n)}`,
      external_event_id: `${s}-r${String(n)}`,
      external_parent_event_id: "",
      external_tool_use_id: "",
      trace_id: "",
      excluded: 0,
      event_hash: "",
      raw_json: '{"type":"user"}',
    };
  }

  it("owner_is_the_first_receiver_not_the_earliest_event_time_and_never_a_null_person", async () => {
    const s = key("rule");
    await chApi.insertRows(scratch.stores, "fact_session_events", [
      row(s, 1, null, "2026-12-03 08:00:00.000", "2026-12-03 08:00:00.000"), // earliest received, no person
      row(s, 2, w.alice.id, "2026-12-03 09:00:00.000", "2026-12-03 09:30:00.000"), // first person received
      row(s, 3, w.bob.id, "2026-12-03 09:10:00.000", "2001-01-01 00:00:00.000"), // earliest event_ts
    ]);
    const t = transcriptSchema.parse((await get(s, w.admin)).json());
    expect(t.owner_person_id).toBe(w.alice.id);
  });

  it("a_received_at_tie_is_broken_by_the_smaller_person_id", async () => {
    const s = key("tie");
    // "smaller" is ClickHouse's UUID order, which is not the order of the strings
    const [min] = await ch("SELECT toString(least(toUUID({a:String}), toUUID({b:String}))) AS m", {
      a: w.alice.id,
      b: w.bob.id,
    });
    const low = String(min?.m);
    const high = low === w.alice.id ? w.bob.id : w.alice.id;
    await chApi.insertRows(scratch.stores, "fact_session_events", [
      row(s, 1, high, "2026-12-03 09:00:00.000", "2026-12-03 09:00:00.000"),
      row(s, 2, low, "2026-12-03 09:00:00.000", "2026-12-03 09:00:01.000"),
    ]);
    expect(transcriptSchema.parse((await get(s, w.admin)).json()).owner_person_id).toBe(low);
  });
});

describe("the notes fallback owner", () => {
  it("a_forged_note_cannot_override_an_event_derived_owner", async () => {
    const s = key("forge");
    await put([input(s, 1)], principalOf(w.alice.id));
    await insertNote(s, `Bob <${w.bob.email}>`, "2020-01-01T00:00:00Z");
    expect((await get(s, w.bob)).statusCode).toBe(403);
    expect(transcriptSchema.parse((await get(s, w.alice)).json()).owner_person_id).toBe(w.alice.id);
  });

  it("the_fallback_is_the_oldest_note_whatever_the_insert_order", async () => {
    const s = key("notes");
    await put([input(s, 1, { person: null })], principalOf(w.alice.id));
    await insertNote(s, `Bob <${w.bob.email}>`, "2026-12-02T00:00:00Z"); // newer, inserted first
    await insertNote(s, `Alice <${w.alice.email}>`, "2026-12-01T00:00:00Z");
    expect(transcriptSchema.parse((await get(s, w.alice)).json()).owner_person_id).toBe(w.alice.id);
    expect((await get(s, w.bob)).statusCode).toBe(403);
  });
});

describe("audit ordering and kind cap (R2, R8)", () => {
  it("an_audit_failure_answers_5xx_with_no_content", async () => {
    const s = key("auf");
    await put([input(s, 1, { raw: { type: "user", text: "AUDIT-FAIL-MARKER" } })], principalOf(w.alice.id));
    await scratch.owner.query(
      "ALTER TABLE audit_log ADD CONSTRAINT t17_block CHECK (action <> 'transcript.read') NOT VALID",
    );
    try {
      const res = await get(s, w.admin);
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(res.body).not.toContain("AUDIT-FAIL-MARKER");
    } finally {
      await scratch.owner.query("ALTER TABLE audit_log DROP CONSTRAINT t17_block");
    }
    expect(await auditRows(s)).toHaveLength(0);
  });

  it("the_audit_row_exists_even_when_the_content_read_fails", async () => {
    const s = key("cf");
    await put([input(s, 1, { raw: { type: "user", text: "READ-FAIL-MARKER" } })], principalOf(w.alice.id));
    const real = scratch.stores.ch;
    const failing = new Proxy(real, {
      get(target, prop): unknown {
        if (prop === "query") {
          return (params: Parameters<typeof real.query>[0]): ReturnType<typeof real.query> =>
            params.query.includes("ORDER BY event_ts")
              ? Promise.reject(new Error("clickhouse down"))
              : target.query(params);
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const broken = await createApp(createAppState({ ...scratch.stores, ch: failing }));
    routes(broken);
    await broken.ready();
    try {
      const res = await broken.inject({
        method: "GET",
        url: `/v1/sessions/${s}/transcript`,
        headers: { cookie: `gitai_session=${w.admin.cookie}`, "x-gitai-org": slugA },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(res.body).not.toContain("READ-FAIL-MARKER");
    } finally {
      await broken.close();
    }
    expect(await auditRows(s)).toHaveLength(1);
  });

  it("kind_is_capped_at_64_characters", async () => {
    const s = key("kind");
    await put([input(s, 1, { raw: { type: "x".repeat(500) } })], principalOf(w.alice.id));
    const t = transcriptSchema.parse((await get(s, w.alice)).json());
    expect(t.events[0]?.kind).toBe("x".repeat(64));
  });
});
