// T14 integration tests: the notes upload and read routes against the real stores (migrated scratch database,
// Azurite), with real keys and bearer tokens. The titles are the names in docs/tasks/T14-notes-api.md.
// Implements ORG-021 (partly: reads and the held-upload route), ORG-005, NOT-001 to NOT-010, NOT-012 to NOT-016,
// NOT-019, REC-010, REC-011, ING-015, NFR-007, NFR-009, CMP-002, CMP-014.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { parseNote } from "@gitai/compat";
import {
  AppError,
  Secret,
  db,
  generateKey,
  newId,
  notes,
  type RawArchive,
  type Stores,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../src/app.js";
import { ingestNotesBody, type PrincipalRef } from "../src/ingest/notes.js";
import { onStartup } from "../src/routes/api_keys.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { insertToken, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

const FIXTURES = resolve(import.meta.dirname, "../../../../tests/fixtures/notes");
const WORKER_KEY = `gai_${"W".repeat(40)}`;

let scratch: Scratch;
let app: FastifyInstance;
let orgA: Uuid;
let slugA = "";

function fixture(name: string): Promise<string> {
  return readFile(resolve(FIXTURES, name), "utf8");
}

/** A 40-character hex SHA, different for every call. */
function newSha(): string {
  return randomBytes(20).toString("hex");
}

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

function body(entries: { commit_sha: string; content: string }[]): string {
  return JSON.stringify({ entries });
}

async function member(slug: string = slugA): Promise<{ person: Person; token: string }> {
  const person = await signIn(scratch.stores, {
    email: uniqueEmail("dev"),
    orgs: [{ slug, role: "member" }],
  });
  return { person, token: await insertToken(scratch, person.id) };
}

/** An org key (`service`) with exactly `scopes`; returns the full key. */
async function serviceKey(org: Uuid, scopes: string[]): Promise<{ key: string; id: Uuid }> {
  const { key, prefix, hash } = generateKey();
  const id = newId();
  await rows(
    `INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, scopes)
     VALUES ($1, $2, 'test', $3, $4, 'service', $5)`,
    [id, org, hash, prefix, scopes],
  );
  return { key, id };
}

async function personalKey(person: Uuid, org: Uuid): Promise<string> {
  const { key, prefix, hash } = generateKey();
  await rows(
    `INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, scopes, person_id)
     VALUES ($1, $2, 'mine', $3, $4, 'personal', '{analyze:read}', $5)`,
    [newId(), org, hash, prefix, person],
  );
  return key;
}

/** A repo in `org` holding commit `sha` (REC-011 needs `created_by_platform`). */
async function addCommit(org: Uuid, sha: string, platform = false): Promise<void> {
  const repo = newId();
  const url = `https://github.com/t14/${repo}`;
  await rows(
    `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key)
     VALUES ($1, $2, 'github', $3, $4, $5, $5)`,
    [repo, org, repo, `t14/${repo}`, url],
  );
  await rows(
    "INSERT INTO repo_commits (org_id, repo_id, commit_sha, created_by_platform) VALUES ($1, $2, $3, $4)",
    [org, repo, sha, platform],
  );
}

type Headers = Record<string, string>;

function upload(
  payload: string | Buffer,
  headers: Headers,
  application: FastifyInstance = app,
  url = "/worker/notes/upload",
) {
  return application.inject({
    method: "POST",
    url,
    headers: { "content-type": "application/json", ...headers },
    payload,
  });
}

function read(commits: string, headers: Headers, url = "/worker/notes/", application: FastifyInstance = app) {
  return application.inject({ method: "GET", url: `${url}?commits=${commits}`, headers });
}

function json(res: Awaited<ReturnType<FastifyInstance["inject"]>>): Record<string, unknown> {
  return res.json<Record<string, unknown>>();
}

const notesBody = z.object({ notes: z.record(z.string(), z.string()) });

/** The `notes` map of a read response (SHA to content). */
function notesOf(res: Awaited<ReturnType<FastifyInstance["inject"]>>): Record<string, string> {
  return notesBody.parse(res.json()).notes;
}

const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });
const apiKey = (key: string): Headers => ({ "x-api-key": key });

async function uploadOne(sha: string, content: string, headers: Headers): Promise<void> {
  const res = await upload(body([{ commit_sha: sha, content }]), headers);
  expect(res.statusCode, res.body).toBe(200);
  expect(json(res)).toEqual({ success_count: 1, failure_count: 0 });
}

async function current(sha: string): Promise<string | undefined> {
  const r = await rows<{ content: string }>("SELECT content FROM notes WHERE commit_sha = $1", [sha]);
  return r[0]?.content;
}

beforeAll(async () => {
  scratch = await createScratch();
  orgA = scratch.config.default_org_id;
  slugA = (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA]))[0]?.slug ?? "";
  // the worker's bootstrap service key (notes:read, notes:write, notes:reconcile; org null)
  await onStartup(
    createAppState({
      ...scratch.stores,
      config: { ...scratch.stores.config, gitai_service_api_key: new Secret(WORKER_KEY) },
    }),
  );
  app = await buildApp(createAppState(scratch.stores));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

describe("notes-backend-spec conformance (section 9)", () => {
  // NOT-001, CMP-002
  it("conformance_1_upload_counts", async () => {
    const { token } = await member();
    const res = await upload(
      body([
        { commit_sha: newSha(), content: "note-a" },
        { commit_sha: newSha(), content: "note-b" },
      ]),
      bearer(token),
    );
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ success_count: 2, failure_count: 0 });
    // an empty batch is valid (NOT-001 AC2)
    const empty = await upload(body([]), bearer(token));
    expect(json(empty)).toEqual({ success_count: 0, failure_count: 0 });
  });

  // NOT-004
  it("conformance_2_roundtrip_bytes", async () => {
    const { token } = await member();
    const sha = newSha();
    const content = "naïve ✓ 🚀 line one \r\nline two with trailing spaces   \r\n\ttabbed\n\n";
    await uploadOne(sha, content, bearer(token));
    const res = await read(sha, bearer(token));
    expect(res.statusCode).toBe(200);
    expect(notesOf(res)[sha]).toBe(content);
    // stored verbatim, parse failed (NOT-004 AC1)
    expect(await rows("SELECT parse_status FROM notes WHERE commit_sha = $1", [sha])).toEqual([
      { parse_status: "failed" },
    ]);
  });

  // NOT-002
  it("conformance_3_unknown", async () => {
    const { token } = await member();
    const res = await read(newSha(), bearer(token));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ notes: {} });
    // empty value (NOT-002 AC3)
    const empty = await read("", bearer(token));
    expect(empty.statusCode).toBe(200);
    expect(json(empty)).toEqual({ notes: {} });
  });

  // NOT-002
  it("conformance_4_mixed", async () => {
    const { token } = await member();
    const [a, b, unknown] = [newSha(), newSha(), newSha()];
    await uploadOne(a, "A", bearer(token));
    await uploadOne(b, "B", bearer(token));
    const res = await read(`${a},${b},${unknown}`, bearer(token));
    expect(json(res)).toEqual({ notes: { [a]: "A", [b]: "B" } });
    // more than 1000 is refused with a JSON error, not a crash
    const many = Array.from({ length: 1001 }, () => newSha()).join(",");
    expect((await read(many, bearer(token))).statusCode).toBe(400);
  });

  // NOT-009
  it("conformance_5_overwrite", async () => {
    const { token } = await member();
    const sha = newSha();
    await uploadOne(sha, "A", bearer(token));
    await uploadOne(sha, "B", bearer(token));
    expect(json(await read(sha, bearer(token)))).toEqual({ notes: { [sha]: "B" } });
    const versions = await rows(
      "SELECT version, content FROM note_versions WHERE commit_sha = $1 ORDER BY version",
      [sha],
    );
    expect(versions).toEqual([
      { version: 1, content: "A" },
      { version: 2, content: "B" },
    ]);
  });

  // NOT-006
  it("conformance_6_malformed", async () => {
    const { token } = await member();
    for (const bad of ["not json", "{}", '{"entries":[{"commit_sha":1}]}', '{"entries":"x"}']) {
      const res = await upload(bad, bearer(token));
      expect(res.statusCode, bad).toBe(400);
      expect(typeof json(res).error).toBe("string");
    }
  });

  // NOT-003
  it("conformance_7_paths", async () => {
    const { token } = await member();
    const sha = newSha();
    const res = await upload(
      body([{ commit_sha: sha, content: "P" }]),
      bearer(token),
      app,
      "/worker/notes/upload/",
    );
    expect(json(res)).toEqual({ success_count: 1, failure_count: 0 });
    const doubled = await upload(
      body([{ commit_sha: sha, content: "P2" }]),
      bearer(token),
      app,
      "//worker/notes/upload",
    );
    expect(json(doubled)).toEqual({ success_count: 1, failure_count: 0 });
    for (const url of ["/worker/notes/", "/worker/notes", "//worker/notes/"]) {
      const got = await read(sha, bearer(token), url);
      expect(got.statusCode, url).toBe(200);
      expect(json(got)).toEqual({ notes: { [sha]: "P2" } });
    }
  });

  // NOT-003
  it("conformance_8_unknown_path", async () => {
    const { token } = await member();
    const res = await app.inject({ method: "GET", url: "/worker/notes/nope", headers: bearer(token) });
    expect(res.statusCode).toBe(404);
  });
});

describe("versions, precedence and sources", () => {
  // NOT-008, NOT-014, NFR-007
  it("replay_no_new_version", async () => {
    const { token } = await member();
    const sha = newSha();
    const payload = body([{ commit_sha: sha, content: "same" }]);
    const before = await rows<{ n: string }>("SELECT count(*) AS n FROM raw_batches WHERE kind = 'notes'");
    expect(json(await upload(payload, bearer(token)))).toEqual({ success_count: 1, failure_count: 0 });
    expect(json(await upload(payload, bearer(token)))).toEqual({ success_count: 1, failure_count: 0 });
    expect(await rows("SELECT version FROM note_versions WHERE commit_sha = $1", [sha])).toHaveLength(1);
    const after = await rows<{ n: string }>("SELECT count(*) AS n FROM raw_batches WHERE kind = 'notes'");
    expect(Number(after[0]?.n) - Number(before[0]?.n)).toBe(2); // the archive always happens
    // no second note_arrived job: the dedupe key holds one queued job (NOT-008 AC1)
    expect(await rows("SELECT id FROM jobs WHERE dedupe_key = $1", [`note:${sha}`])).toHaveLength(1);
  });

  // NOT-009
  it("old_content_resend_live", async () => {
    const { token } = await member();
    const sha = newSha();
    await uploadOne(sha, "A", bearer(token));
    await uploadOne(sha, "B", bearer(token));
    await uploadOne(sha, "A", bearer(token));
    expect(
      await rows("SELECT version, content FROM note_versions WHERE commit_sha = $1 ORDER BY version", [sha]),
    ).toEqual([
      { version: 1, content: "A" },
      { version: 2, content: "B" },
      { version: 3, content: "A" },
    ]);
    expect(await rows("SELECT current_version, content FROM notes WHERE commit_sha = $1", [sha])).toEqual([
      { current_version: 3, content: "A" },
    ]);
  });

  // NOT-008
  it("old_content_replay_mode", async () => {
    const { person, token } = await member();
    const sha = newSha();
    await uploadOne(sha, "A", bearer(token));
    await uploadOne(sha, "B", bearer(token));
    const ref: PrincipalRef = { principal_id: person.id, principal_type: "user", reconcile: false };
    const out = await ingestNotesBody(
      scratch.stores,
      orgA,
      ref,
      Buffer.from(body([{ commit_sha: sha, content: "A" }])),
      false,
    );
    expect(out).toEqual({ success_count: 1, failure_count: 0, changed_shas: [] });
    expect(await rows("SELECT version FROM note_versions WHERE commit_sha = $1", [sha])).toHaveLength(2);
    expect(await current(sha)).toBe("B");
    // replay does not archive again
    const batches = await rows<{ n: string }>("SELECT count(*) AS n FROM raw_batches WHERE kind = 'notes'");
    await ingestNotesBody(
      scratch.stores,
      orgA,
      ref,
      Buffer.from(body([{ commit_sha: sha, content: "A" }])),
      false,
    );
    expect(
      (await rows<{ n: string }>("SELECT count(*) AS n FROM raw_batches WHERE kind = 'notes'"))[0]?.n,
    ).toBe(batches[0]?.n);
  });

  // NOT-005
  it("sha_case_sensitive", async () => {
    const { token } = await member();
    await upload(
      body([
        { commit_sha: "abcd1234", content: "X" },
        { commit_sha: "ABCD1234", content: "Y" },
      ]),
      bearer(token),
    );
    expect(
      await rows(
        "SELECT commit_sha, content FROM notes WHERE lower(commit_sha) = 'abcd1234' ORDER BY content",
      ),
    ).toEqual([
      { commit_sha: "abcd1234", content: "X" },
      { commit_sha: "ABCD1234", content: "Y" },
    ]);
    expect(json(await read("abcd1234", bearer(token)))).toEqual({ notes: { abcd1234: "X" } });
    expect(json(await read("ABCD1234", bearer(token)))).toEqual({ notes: { ABCD1234: "Y" } });
  });

  // NOT-007
  it("large_note_accepted", async () => {
    const { token } = await member();
    const sha = newSha();
    const content = "x".repeat(8 * 1024 * 1024);
    const res = await upload(body([{ commit_sha: sha, content }]), bearer(token));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ success_count: 1, failure_count: 0 });
    const back = await read(sha, bearer(token));
    expect(notesOf(back)[sha]).toBe(content);
    // above 64 MiB the body is refused with a JSON error
    const huge = await upload(Buffer.alloc(65 * 1024 * 1024, 0x61), bearer(token));
    expect(huge.statusCode).toBe(413);
    expect(typeof json(huge).error).toBe("string");
  });

  // NOT-010
  it("source_from_principal", async () => {
    const { person, token } = await member();
    const viaWorker = newSha();
    await addCommit(orgA, viaWorker);
    await uploadOne(viaWorker, "from the worker", apiKey(WORKER_KEY));
    const worker = await rows<{ source: string; principal_type: string }>(
      "SELECT source, principal_type FROM note_versions WHERE commit_sha = $1",
      [viaWorker],
    );
    expect(worker).toEqual([{ source: "server_reconcile", principal_type: "service" }]);
    const viaUser = newSha();
    await uploadOne(viaUser, "from a developer", bearer(token));
    expect(
      await rows(
        "SELECT source, principal_type, uploaded_by_principal FROM note_versions WHERE commit_sha = $1",
        [viaUser],
      ),
    ).toEqual([{ source: "client", principal_type: "user", uploaded_by_principal: person.id }]);
  });

  // ING-015
  it("client_installs_updated", async () => {
    const { person, token } = await member();
    const install = `D-${randomBytes(4).toString("hex")}`;
    const headers = { ...bearer(token), "x-distinct-id": install, "user-agent": "git-ai/1.7.6" };
    await uploadOne(newSha(), "n", headers);
    const first = await rows<{ git_ai_version: string; person_id: string; last_notes_at: Date }>(
      "SELECT git_ai_version, person_id, last_notes_at FROM client_installs WHERE install_id = $1",
      [install],
    );
    expect(first).toHaveLength(1);
    expect(first[0]?.git_ai_version).toBe("1.7.6");
    expect(first[0]?.person_id).toBe(person.id);
    expect(
      Math.abs(scratch.stores.clock.now().getTime() - (first[0]?.last_notes_at.getTime() ?? 0)),
    ).toBeLessThan(60_000);
    // a second upload keeps one row and updates the version
    await uploadOne(newSha(), "n2", { ...headers, "user-agent": "git-ai/1.7.7" });
    const again = await rows<{ git_ai_version: string }>(
      "SELECT git_ai_version FROM client_installs WHERE install_id = $1",
      [install],
    );
    expect(again).toEqual([{ git_ai_version: "1.7.7" }]);
    // another User-Agent form leaves the version alone
    await uploadOne(newSha(), "n3", { ...headers, "user-agent": "curl/8" });
    expect(await rows("SELECT git_ai_version FROM client_installs WHERE install_id = $1", [install])).toEqual(
      [{ git_ai_version: "1.7.7" }],
    );
  });

  // REC-011, REC-010
  it("platform_precedence", async () => {
    const { token } = await member();
    const sha = newSha();
    await addCommit(orgA, sha, true);
    await uploadOne(sha, "server note", apiKey(WORKER_KEY));
    await uploadOne(sha, "client note", bearer(token));
    expect(
      await rows("SELECT version, source FROM note_versions WHERE commit_sha = $1 ORDER BY version", [sha]),
    ).toEqual([
      { version: 1, source: "server_reconcile" },
      { version: 2, source: "client" },
    ]);
    expect(await rows("SELECT current_version, content FROM notes WHERE commit_sha = $1", [sha])).toEqual([
      { current_version: 1, content: "server note" },
    ]);
    expect(json(await read(sha, bearer(token)))).toEqual({ notes: { [sha]: "server note" } });
    // a commit the platform did not create: the newest wins (REC-011 AC3)
    const plain = newSha();
    await addCommit(orgA, plain, false);
    await uploadOne(plain, "server note", apiKey(WORKER_KEY));
    await uploadOne(plain, "client note", bearer(token));
    expect(await current(plain)).toBe("client note");
  });

  // NOT-010
  it("migration_source", async () => {
    const { token } = await member();
    const { key } = await serviceKey(orgA, ["notes:write", "notes:migrate"]);
    const sha = newSha();
    await uploadOne(sha, "imported", apiKey(key));
    expect(
      await rows("SELECT source, principal_type FROM note_versions WHERE commit_sha = $1", [sha]),
    ).toEqual([{ source: "migration", principal_type: "service" }]);
    await uploadOne(sha, "newer", bearer(token));
    expect(await current(sha)).toBe("newer");
    // on a platform-created SHA whose current version is server_reconcile, a migration upload is only history
    const platformSha = newSha();
    await addCommit(orgA, platformSha, true);
    await uploadOne(platformSha, "server", apiKey(WORKER_KEY));
    await uploadOne(platformSha, "imported", apiKey(key));
    expect(await current(platformSha)).toBe("server");
    expect(await rows("SELECT version FROM note_versions WHERE commit_sha = $1", [platformSha])).toHaveLength(
      2,
    );
  });
});

describe("parsing", () => {
  // NOT-012
  it("parse_into_ranges", async () => {
    const { token } = await member();
    const sha = newSha();
    const content = await fixture("ai_two_sessions.txt");
    await uploadOne(sha, content, bearer(token));
    const expected = parseNote(content);
    expect(await rows("SELECT parse_status, schema_version FROM notes WHERE commit_sha = $1", [sha])).toEqual(
      [{ parse_status: "ok", schema_version: "authorship/3.0.0" }],
    );
    const sessions = await rows<{ session_key: string; agent: string }>(
      "SELECT session_key, agent FROM note_sessions WHERE commit_sha = $1 ORDER BY session_key",
      [sha],
    );
    expect(sessions).toHaveLength(2);
    expect(sessions.map((s) => s.session_key)).toEqual(["s_c9883b05a2487d", "s_e7f2a90b31cc48"]);
    const ranges = await rows(
      "SELECT file_path, session_key, start_line, end_line FROM note_ranges WHERE commit_sha = $1 ORDER BY file_path, start_line",
      [sha],
    );
    expect(ranges).toEqual(
      [...expected.ranges].sort(
        (x, y) => x.file_path.localeCompare(y.file_path) || x.start_line - y.start_line,
      ),
    );
    expect(ranges).toHaveLength(3);
    // a new current version replaces the parsed rows
    await uploadOne(sha, await fixture("ai_session.txt"), bearer(token));
    expect(await rows("SELECT session_key FROM note_sessions WHERE commit_sha = $1", [sha])).toEqual([
      { session_key: "s_c9883b05a2487d" },
    ]);
    // the repository functions (NOT-019)
    const viaRepo = await db.withOrg(scratch.stores, orgA, async (tx) => ({
      ranges: await notes.currentRanges(tx, orgA, sha),
      sessions: await notes.sessions(tx, orgA, sha),
    }));
    expect(viaRepo.ranges).toHaveLength(3);
    expect(viaRepo.sessions).toMatchObject([{ session_key: "s_c9883b05a2487d", agent: "claude" }]);
  });

  // NOT-012, NOT-019
  it("human_only_note", async () => {
    const { token } = await member();
    for (const name of ["human_only.txt", "human_with_h_entries.txt"]) {
      const sha = newSha();
      await uploadOne(sha, await fixture(name), bearer(token));
      expect(await rows("SELECT parse_status FROM notes WHERE commit_sha = $1", [sha])).toEqual([
        { parse_status: "ok" },
      ]);
      expect(await rows("SELECT 1 FROM note_ranges WHERE commit_sha = $1", [sha])).toHaveLength(0);
      const viaRepo = await db.withOrg(scratch.stores, orgA, async (tx) => ({
        ranges: await notes.currentRanges(tx, orgA, sha),
        has: await notes.hasNote(tx, orgA, sha),
        content: await notes.currentNote(tx, orgA, sha),
      }));
      expect(viaRepo.ranges).toEqual([]);
      expect(viaRepo.has).toBe(true);
      expect(viaRepo.content).toBe(await fixture(name));
    }
    // no note at all: null and false (NOT-019)
    const none = await db.withOrg(scratch.stores, orgA, async (tx) => ({
      ranges: await notes.currentRanges(tx, orgA, newSha()),
      has: await notes.hasNote(tx, orgA, newSha()),
    }));
    expect(none).toEqual({ ranges: null, has: false });
  });

  // NOT-012 AC4
  it("legacy_schema_note", async () => {
    const { token } = await member();
    const sha = newSha();
    const content = (await fixture("ai_session.txt")).replace("authorship/3.0.0", "authorship/2.0.0");
    await uploadOne(sha, content, bearer(token));
    expect(await rows("SELECT parse_status, schema_version FROM notes WHERE commit_sha = $1", [sha])).toEqual(
      [{ parse_status: "legacy", schema_version: "authorship/2.0.0" }],
    );
  });

  // NOT-006
  it("invalid_sha_counts_failure", async () => {
    const { token } = await member();
    const good = newSha();
    const res = await upload(
      body([
        { commit_sha: "xyz", content: "bad" },
        { commit_sha: good, content: "good" },
      ]),
      bearer(token),
    );
    expect(json(res)).toEqual({ success_count: 1, failure_count: 1 });
    expect(await current(good)).toBe("good");
  });
});

describe("jobs and durability", () => {
  // NOT-013
  it("note_arrived_enqueued_and_wake", async () => {
    const { token } = await member();
    const sha = newSha();
    const parked = newId();
    await rows(
      `INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, waiting_on, deadline)
       VALUES ($1, $2, 'reconcile_merge', $3, '{}', 'parked', $4, now() + interval '1 hour')`,
      [parked, orgA, `rmerge:${sha}`, `note:${sha}`],
    );
    await uploadOne(sha, "arrived", bearer(token));
    expect(await rows("SELECT status FROM jobs WHERE id = $1", [parked])).toEqual([{ status: "queued" }]);
    expect(
      await rows("SELECT kind, status, payload, org_id FROM jobs WHERE dedupe_key = $1", [`note:${sha}`]),
    ).toEqual([{ kind: "note_arrived", status: "queued", payload: { commit_sha: sha }, org_id: orgA }]);
  });

  // NOT-016
  it("auth_required", async () => {
    const { person, token } = await member();
    const none = await upload(body([]), {});
    expect(none.statusCode).toBe(401);
    expect(typeof json(none).error).toBe("string");
    expect((await read(newSha(), {})).statusCode).toBe(401);
    // a personal key lacks notes:write and notes:read
    const mine = await personalKey(person.id, orgA);
    expect((await upload(body([]), apiKey(mine))).statusCode).toBe(403);
    expect((await read(newSha(), apiKey(mine))).statusCode).toBe(403);
    // a service key with only notes:read
    const { key } = await serviceKey(orgA, ["notes:read"]);
    const forbidden = await upload(body([{ commit_sha: newSha(), content: "x" }]), apiKey(key));
    expect(forbidden.statusCode).toBe(403);
    expect(typeof json(forbidden).error).toBe("string");
    expect((await read(newSha(), apiKey(key))).statusCode).toBe(200);
    // and the bearer still works
    expect((await upload(body([]), bearer(token))).statusCode).toBe(200);
  });

  // NOT-014, NFR-009
  it("raw_archive_before_ack", async () => {
    const { token } = await member();
    const failing: RawArchive = {
      put: () => Promise.reject(AppError.internal("blob unavailable")),
      get: () => Promise.reject(AppError.internal("blob unavailable")),
    };
    const stores: Stores = { ...scratch.stores, raw: failing };
    const broken = await buildApp(createAppState(stores));
    const sha = newSha();
    const res = await upload(body([{ commit_sha: sha, content: "lost" }]), bearer(token), broken);
    expect(res.statusCode).toBe(500);
    expect(typeof json(res).error).toBe("string");
    expect(await rows("SELECT 1 FROM notes WHERE commit_sha = $1", [sha])).toHaveLength(0);
    await broken.close();
    // and a healthy upload leaves a raw_batches row whose blob exists and holds the body as received
    const payload = body([{ commit_sha: sha, content: "kept" }]);
    await uploadOne(sha, "kept", bearer(token));
    const batch = (
      await rows<{ blob_key: string }>(
        "SELECT blob_key FROM raw_batches WHERE kind = 'notes' ORDER BY received_at DESC LIMIT 1",
      )
    )[0];
    expect(batch?.blob_key).toMatch(
      new RegExp(`^raw/${orgA}/notes/\\d{4}/\\d{2}/\\d{2}/[0-9a-f-]+\\.json\\.gz$`),
    );
    expect(Buffer.from(await scratch.stores.raw.get(batch?.blob_key ?? "")).toString("utf8")).toBe(payload);
  });

  // NOT-015
  it("read_after_write", async () => {
    const { token } = await member();
    const sha = newSha();
    await uploadOne(sha, "visible", bearer(token));
    const second = await buildApp(createAppState(scratch.stores));
    const res = await read(sha, bearer(token), "/worker/notes/", second);
    expect(json(res)).toEqual({ notes: { [sha]: "visible" } });
    await second.close();
  });

  // NOT-001 (robustness): a gzip body, as a client may send it
  it("gzip_body_accepted", async () => {
    const { token } = await member();
    const sha = newSha();
    const res = await upload(gzipSync(body([{ commit_sha: sha, content: "zipped" }])), {
      ...bearer(token),
      "content-encoding": "gzip",
    });
    expect(json(res)).toEqual({ success_count: 1, failure_count: 0 });
    expect(await current(sha)).toBe("zipped");
  });

  // NFR-007: concurrent uploads of the same SHA end in one consistent state
  it("concurrent_uploads_same_sha", async () => {
    const { token } = await member();
    const sha = newSha();
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        upload(body([{ commit_sha: sha, content: `c${String(i)}` }]), bearer(token)),
      ),
    );
    for (const r of results) {
      expect(json(r)).toEqual({ success_count: 1, failure_count: 0 });
    }
    const versions = await rows<{ version: number }>(
      "SELECT version FROM note_versions WHERE commit_sha = $1",
      [sha],
    );
    expect(versions).toHaveLength(4);
    const head = await rows<{ current_version: number }>(
      "SELECT current_version FROM notes WHERE commit_sha = $1",
      [sha],
    );
    expect(head).toHaveLength(1);
  });
});

describe("orgs", () => {
  // ORG-005
  it("note_across_orgs", async () => {
    const orgB = await scratch.insertOrg(`globex-${randomBytes(3).toString("hex")}`);
    const orgC = await scratch.insertOrg(`initech-${randomBytes(3).toString("hex")}`);
    const slugB =
      (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgB]))[0]?.slug ?? "";
    const slugC =
      (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgC]))[0]?.slug ?? "";
    const erin = await member(slugA);
    const frank = await member(slugB);
    const carol = await member(slugC);
    const sha = newSha();
    await addCommit(orgB, sha);
    await uploadOne(sha, await fixture("ai_two_sessions.txt"), bearer(erin.token));
    // stored under erin's home org (A)
    expect(await rows("SELECT org_id FROM notes WHERE commit_sha = $1", [sha])).toEqual([{ org_id: orgA }]);
    // frank (Globex only) reads it, carol (Initech) does not (ORG-005 AC2, AC3)
    expect(Object.keys(notesOf(await read(sha, bearer(frank.token))))).toEqual([sha]);
    expect(json(await read(sha, bearer(carol.token)))).toEqual({ notes: {} });
    // Globex's attribution jobs see it through the repository functions (AC1)
    const asB = await db.withOrg(scratch.stores, orgB, async (tx) => ({
      has: await notes.hasNote(tx, orgB, sha),
      ranges: await notes.currentRanges(tx, orgB, sha),
      sessions: await notes.sessions(tx, orgB, sha),
    }));
    expect(asB.has).toBe(true);
    expect(asB.ranges).toHaveLength(3);
    expect(asB.sessions).toHaveLength(2);
    const asC = await db.withOrg(scratch.stores, orgC, (tx) => notes.hasNote(tx, orgC, sha));
    expect(asC).toBe(false);
    // note_arrived fanned out to both orgs
    expect(
      await rows("SELECT org_id FROM jobs WHERE dedupe_key = $1 ORDER BY org_id", [`note:${sha}`]),
    ).toEqual([{ org_id: orgA }, { org_id: orgB }].sort((x, y) => x.org_id.localeCompare(y.org_id)));
    // running the upload again changes nothing
    await uploadOne(sha, await fixture("ai_two_sessions.txt"), bearer(erin.token));
    expect(await rows("SELECT 1 FROM note_versions WHERE commit_sha = $1", [sha])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM jobs WHERE dedupe_key = $1", [`note:${sha}`])).toHaveLength(2);
  });

  // ORG-005, D9: across orgs the platform's server_reconcile note wins
  it("cross_org_precedence", async () => {
    const orgB = await scratch.insertOrg(`hooli-${randomBytes(3).toString("hex")}`);
    const slugB =
      (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgB]))[0]?.slug ?? "";
    const erin = await member(slugA);
    const frank = await member(slugB);
    const sha = newSha();
    await addCommit(orgB, sha, true);
    await uploadOne(sha, "server note", apiKey(WORKER_KEY)); // stored under the repo's org B
    await uploadOne(sha, "erin's later note", bearer(erin.token)); // stored under A
    expect(await rows("SELECT org_id FROM notes WHERE commit_sha = $1 ORDER BY content", [sha])).toHaveLength(
      2,
    );
    expect(json(await read(sha, bearer(frank.token)))).toEqual({ notes: { [sha]: "server note" } });
  });

  // ORG-021 (read side): a pending person gets nothing back; the upload is never ingested
  it("pending_person_reads_nothing", async () => {
    const pendingPerson = await signIn(scratch.stores, {
      email: uniqueEmail("pat"),
      orgs: [],
      pending_org: slugA,
    });
    const token = await insertToken(scratch, pendingPerson.id);
    const sha = newSha();
    await uploadOne(sha, "someone else's", bearer((await member()).token));
    expect(json(await read(sha, bearer(token)))).toEqual({ notes: {} });
    const attempt = await upload(body([{ commit_sha: newSha(), content: "held" }]), bearer(token));
    expect([200, 403]).toContain(attempt.statusCode); // 200 once T48's pending.hold exists
    expect(await rows("SELECT 1 FROM notes WHERE content = 'held'")).toHaveLength(0);
  });

  it("bootstrap_key_unknown_commit_is_400", async () => {
    const res = await upload(body([{ commit_sha: newSha(), content: "orphan" }]), apiKey(WORKER_KEY));
    expect(res.statusCode).toBe(400);
    expect(typeof json(res).error).toBe("string");
  });
});

describe("poison entries must not fail the batch (review R1, R2, R9)", () => {
  // NOT-006: only an invalid SHA is a failure; the client re-sends the whole batch on any failure
  it("nul_in_content_is_stored_as_failed_parse", async () => {
    const { token } = await member();
    const sha = newSha();
    const payload = body([{ commit_sha: sha, content: "a\u0000b" }]);
    const res = await upload(payload, bearer(token));
    expect(json(res)).toEqual({ success_count: 1, failure_count: 0 });
    expect(await rows("SELECT content, parse_status FROM notes WHERE commit_sha = $1", [sha])).toEqual([
      { content: "a�b", parse_status: "failed" },
    ]);
    // the raw archive keeps the bytes as received (D52)
    const batch = (
      await rows<{ blob_key: string }>(
        "SELECT blob_key FROM raw_batches WHERE kind = 'notes' ORDER BY received_at DESC LIMIT 1",
      )
    )[0];
    expect(Buffer.from(await scratch.stores.raw.get(batch?.blob_key ?? "")).toString("utf8")).toBe(payload);
  });

  it.each([["1-4294967295"], ["5-3"], ["0-5"]])(
    "invalid_range_%s_is_stored_without_ranges",
    async (range) => {
      const { token } = await member();
      const sha = newSha();
      const content = (await fixture("ai_session.txt")).replace("1-10,15-20", range);
      expect(content).toContain(range);
      const other = { commit_sha: newSha(), content: "second entry" };
      const res = await upload(body([{ commit_sha: sha, content }, other]), bearer(token));
      expect(json(res)).toEqual({ success_count: 2, failure_count: 0 });
      expect(await rows("SELECT content, parse_status FROM notes WHERE commit_sha = $1", [sha])).toEqual([
        { content, parse_status: "failed" },
      ]);
      expect(await rows("SELECT 1 FROM note_ranges WHERE commit_sha = $1", [sha])).toHaveLength(0);
    },
  );

  // NOT-008, REC-011: a retried client upload on a platform-held SHA adds one version, not one per retry
  it("held_branch_retry_is_idempotent", async () => {
    const { token } = await member();
    const sha = newSha();
    await addCommit(orgA, sha, true);
    await uploadOne(sha, "server note", apiKey(WORKER_KEY));
    for (let i = 0; i < 3; i++) {
      await uploadOne(sha, "client note", bearer(token));
    }
    expect(
      await rows("SELECT version, source FROM note_versions WHERE commit_sha = $1 ORDER BY version", [sha]),
    ).toEqual([
      { version: 1, source: "server_reconcile" },
      { version: 2, source: "client" },
    ]);
    // A, B, A still adds a version (NOT-009)
    await uploadOne(sha, "other client note", bearer(token));
    await uploadOne(sha, "client note", bearer(token));
    expect(await rows("SELECT version FROM note_versions WHERE commit_sha = $1", [sha])).toHaveLength(4);
    expect(await current(sha)).toBe("server note");
  });

  it("too_many_entries_is_400", async () => {
    const { token } = await member();
    const many = (n: number) => body(Array.from({ length: n }, () => ({ commit_sha: "xyz", content: "n" })));
    const res = await upload(many(1001), bearer(token));
    expect(res.statusCode).toBe(400);
    expect(json(res).error).toBe("too many entries");
    // 1000 is accepted (all of them are invalid SHAs here, so 1000 failures)
    expect(json(await upload(many(1000), bearer(token)))).toEqual({ success_count: 0, failure_count: 1000 });
  });

  it("body_too_large_message_is_the_app_default", async () => {
    const { token } = await member();
    const huge = await upload(Buffer.alloc(65 * 1024 * 1024, 0x61), bearer(token));
    expect(huge.statusCode).toBe(413);
    expect(json(huge).error).toBe("request body too large");
  });
});

describe("benchmark", () => {
  // run with BENCH=1: a 50-entry batch of 10 KB notes must answer in under 500 ms
  it.skipIf(process.env.BENCH !== "1")("bench_50_notes_10kb", async () => {
    const { token } = await member();
    const batch = (): { commit_sha: string; content: string }[] =>
      Array.from({ length: 50 }, () => ({ commit_sha: newSha(), content: "n".repeat(10 * 1024) }));
    await upload(body(batch()), bearer(token)); // warm-up: connections, JIT
    const entries = batch();
    const started = performance.now();
    const res = await upload(body(entries), bearer(token));
    const ms = performance.now() - started;
    process.stdout.write(`BENCH 50 x 10 KB upload: ${String(Math.round(ms))} ms\n`);
    expect(json(res)).toEqual({ success_count: 50, failure_count: 0 });
    expect(ms).toBeLessThan(500);
  });
});
