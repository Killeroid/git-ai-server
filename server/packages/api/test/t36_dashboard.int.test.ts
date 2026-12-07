// T36 integration tests: the dashboard routes (`/v1/repos`, `/v1/teams`, `/v1/prs`, `/v1/prs/{id}`,
// `/v1/prs/{id}/attribution`, `/v1/me`) and the bulk CSV export, against real Postgres, ClickHouse and Azurite
// (a scratch database each). Real keys, sessions and policy; only the Cube call of `/v1/me` is replaced.
// Implements DSH-018, DSH-022, DSH-023, DSH-024, DSH-029, DSH-030, DSH-032, FUN-012, FUN-013, ORG-006, PRV-005,
// PRV-006, PRV-013.
import { randomBytes } from "node:crypto";
import { AppError, ch, newId, type JsonValue, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { CubeError, load } from "../src/cube-client.js";
import * as dashboard from "../src/routes/dashboard.js";
import * as exportCsv from "../src/routes/export.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { CSRF, openWindow, signIn, uniqueEmail, type Person } from "./t12_helpers.js";

vi.mock("../src/cube-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cube-client.js")>();
  return { ...actual, load: vi.fn(actual.load) };
});

let scratch: Scratch;
let app: FastifyInstance;

beforeAll(async () => {
  scratch = await createScratch();
  app = await createApp(createAppState(scratch.stores));
  dashboard.routes(app);
  exportCsv.routes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await scratch.drop();
});

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

interface World {
  id: Uuid;
  slug: string;
  admin: Person;
  alice: Person;
  bob: Person;
}

async function world(settings: Record<string, JsonValue> = {}): Promise<World> {
  const slug = `t36-${randomBytes(3).toString("hex")}`;
  const id = await scratch.insertOrg(slug);
  for (const [key, value] of Object.entries(settings)) {
    await rows("INSERT INTO settings (org_id, key, value) VALUES ($1, $2, $3::jsonb)", [
      id,
      key,
      JSON.stringify(value),
    ]);
  }
  const make = (label: string, role: "member" | "admin"): Promise<Person> =>
    signIn(scratch.stores, { email: uniqueEmail(label), orgs: [{ slug, role }] });
  const admin = await make("admin", "admin");
  await openWindow(scratch, admin.id, id); // PRV2: an admin reads other people's data only inside an access window
  return {
    id,
    slug,
    admin,
    alice: await make("alice", "member"),
    bob: await make("bob", "member"),
  };
}

function get(p: Person, w: Pick<World, "slug">, url: string): Promise<Res> {
  return app.inject({
    method: "GET",
    url,
    headers: { cookie: `gitai_session=${p.cookie}`, "x-gitai-org": w.slug, ...CSRF },
  });
}

function json(res: Res): unknown {
  expect(res.statusCode, res.body).toBeLessThan(300);
  const parsed: unknown = JSON.parse(res.body);
  return parsed;
}

const anyObject = z.record(z.string(), z.unknown());
const body = (res: Res): Record<string, unknown> => anyObject.parse(json(res));

function errorCode(res: Res): string {
  return z.object({ error: z.object({ code: z.string() }) }).parse(JSON.parse(res.body)).error.code;
}

// ---- rows ----------------------------------------------------------------------------------------------------------

let counter = 100;

async function repo(w: World, name: string, archived = false): Promise<Uuid> {
  counter += 1;
  const id = newId();
  await rows(
    `INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key, archived, default_branch, last_fetched_at, private)
     VALUES ($1, $2, 'github', $3, $4, $5, $6, $7, 'main', '2026-10-28T10:00:00Z', true)`,
    [
      id,
      w.id,
      String(counter),
      `acme/${name}`,
      `https://github.com/acme/${name}`,
      `https://github.com/acme/${name}-${String(counter)}`,
      archived,
    ],
  );
  return id;
}

interface PrOpts {
  state?: "open" | "closed" | "merged";
  method?: string | null;
  author?: Uuid | null;
  share?: number | null;
  opened?: string;
  title?: string;
}

async function pr(
  w: World,
  repo_id: Uuid,
  o: PrOpts = {},
): Promise<{ id: Uuid; number: number; head: string; merge: string }> {
  counter += 1;
  const id = newId();
  const state = o.state ?? "merged";
  const head = randomBytes(20).toString("hex");
  const merge = randomBytes(20).toString("hex");
  await rows(
    `INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, title, state, merge_method, base_ref, head_ref, head_sha,
        merge_commit_sha, opened_at, merged_at, closed_at, additions, deletions, author_person_id, ai_share_landed)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'main', 'feature', $9, $10, $11, $12, $13, 120, 8, $14, $15)`,
    [
      id,
      w.id,
      repo_id,
      counter,
      `pr-${id}`,
      o.title ?? "Add the generated module",
      state,
      o.method === undefined ? (state === "merged" ? "squash" : null) : o.method,
      head,
      state === "merged" ? merge : null,
      o.opened ?? "2026-11-10T09:00:00Z",
      state === "merged" ? "2026-11-11T09:00:00Z" : null,
      state === "open" ? null : "2026-11-11T09:00:00Z",
      o.author ?? null,
      o.share === undefined ? (state === "merged" ? 0.7 : null) : o.share,
    ],
  );
  return { id, number: counter, head, merge };
}

async function landed(w: World, repo_id: Uuid, pr_id: Uuid, tracking: string): Promise<string> {
  const sha = randomBytes(20).toString("hex");
  await rows(
    "INSERT INTO repo_commits (org_id, repo_id, commit_sha, tracking, landed, landed_at, parent_count) VALUES ($1, $2, $3, $4, true, now(), 1)",
    [w.id, repo_id, sha, tracking],
  );
  await rows("INSERT INTO pr_landed_commits (org_id, pr_id, commit_sha) VALUES ($1, $2, $3)", [
    w.id,
    pr_id,
    sha,
  ]);
  return sha;
}

async function noteSession(
  w: World,
  pr_id: Uuid,
  sha: string,
  session_key: string,
  human_author: string | null = null,
): Promise<void> {
  await rows(
    "INSERT INTO pr_commits (org_id, pr_id, commit_sha, position) VALUES ($1, $2, $3, 0) ON CONFLICT DO NOTHING",
    [w.id, pr_id, sha],
  );
  await rows(
    `INSERT INTO notes (org_id, commit_sha, current_version, content, content_sha256, parse_status)
     VALUES ($1, $2, 1, '{}', $3, 'ok') ON CONFLICT DO NOTHING`,
    [w.id, sha, "1".padStart(64, "0")],
  );
  await rows(
    "INSERT INTO note_sessions (org_id, commit_sha, session_key, agent, model, human_author) VALUES ($1, $2, $3, 'claude_code', 'claude-sonnet-4-5', $4)",
    [w.id, sha, session_key, human_author],
  );
}

/** What the route compares a blob's `fingerprint` with: the notes and the tracking class of the PR's commits. */
async function fingerprint(pr_id: Uuid): Promise<string> {
  const commits = `SELECT commit_sha FROM pr_commits WHERE pr_id = $1 UNION SELECT commit_sha FROM pr_landed_commits WHERE pr_id = $1`;
  const [n] = await rows<{ n: string; t: Date | null }>(
    `SELECT count(*)::text AS n, max(updated_at) AS t FROM notes WHERE commit_sha IN (${commits})`,
    [pr_id],
  );
  const [c] = await rows<{ n: string; t: Date | null }>(
    `SELECT count(*)::text AS n, max(updated_at) AS t FROM repo_commits WHERE commit_sha IN (${commits})`,
    [pr_id],
  );
  return [n?.n ?? "0", n?.t?.getTime() ?? 0, c?.n ?? "0", c?.t?.getTime() ?? 0].join(":");
}

async function eventually<T>(probe: () => Promise<T | null>): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const v = await probe();
    if (v !== null) {
      return v;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw AppError.internal("condition not met");
}

async function sessionOwner(w: World, session_id: string, person: Uuid): Promise<void> {
  await ch.insertRows(scratch.stores, "fact_session_events", [
    {
      org_id: w.id,
      event_ts: "2026-11-10T09:00:00.000Z",
      received_at: "2026-11-10T09:00:01.000Z",
      person_id: person,
      session_id,
      external_session_id: "",
      parent_session_id: "",
      external_parent_session_id: "",
      tool: "claude_code",
      repo_url: "",
      event_key: `${session_id}-1`,
      external_event_id: "",
      external_parent_event_id: "",
      external_tool_use_id: "",
      trace_id: "",
      excluded: 0,
      raw_json: "{}",
    },
  ]);
}

// ---- repos and teams -----------------------------------------------------------------------------------------------

describe("repos", () => {
  it("lists_repos_sorted_and_hides_archived_ones_unless_asked", async () => {
    // DSH-023
    const w = await world();
    await repo(w, "zeta");
    const archived = await repo(w, "beta", true);
    await repo(w, "alpha");
    const res = await get(w.alice, w, "/v1/repos");
    const list = z.object({ repos: z.array(anyObject) }).parse(json(res)).repos;
    expect(list.map((r) => r.full_name)).toEqual(["acme/alpha", "acme/zeta"]);
    expect(list[0]).toMatchObject({
      url: expect.stringContaining("https://github.com/acme/alpha") as unknown,
      default_branch: "main",
      archived: false,
      private: true,
      last_fetched_at: "2026-10-28T10:00:00.000Z",
    });
    const all = z
      .object({ repos: z.array(anyObject) })
      .parse(json(await get(w.alice, w, "/v1/repos?include_archived=true"))).repos;
    expect(all.map((r) => r.full_name)).toEqual(["acme/alpha", "acme/beta", "acme/zeta"]);
    expect(all.find((r) => r.full_name === "acme/beta")).toMatchObject({ id: archived, archived: true });
  });

  it("never_returns_another_orgs_repos", async () => {
    // ORG-006, 09 section 10 G34
    const a = await world();
    const b = await world();
    await repo(b, "secret");
    const res = await get(a.alice, a, "/v1/repos");
    expect(z.object({ repos: z.array(anyObject) }).parse(json(res)).repos).toEqual([]);
  });
});

describe("teams", () => {
  async function team(w: World, name: string, size: number, parent: Uuid | null = null): Promise<Uuid> {
    const id = newId();
    await rows("INSERT INTO teams (id, org_id, name, parent_team_id) VALUES ($1, $2, $3, $4)", [
      id,
      w.id,
      name,
      parent,
    ]);
    for (let i = 0; i < size; i += 1) {
      const p = await signIn(scratch.stores, {
        email: uniqueEmail(name),
        orgs: [{ slug: w.slug, role: "member" }],
      });
      await rows("INSERT INTO team_members (org_id, team_id, person_id) VALUES ($1, $2, $3)", [
        w.id,
        id,
        p.id,
      ]);
    }
    return id;
  }

  it("rolls_a_small_team_up_to_the_nearest_team_of_min_team_size", async () => {
    // DSH-023, PRV-009, D47: B has 3 members under A (5), min_team_size 5
    const w = await world();
    const a = await team(w, "A", 5);
    const b = await team(w, "B", 3, a);
    const c = await team(w, "C", 2);
    const res = await get(w.alice, w, "/v1/teams");
    const list = z.object({ teams: z.array(anyObject) }).parse(json(res)).teams;
    const byName = new Map(list.map((t) => [t.name, t]));
    expect(byName.get("A")).toMatchObject({
      id: a,
      parent_team_id: null,
      member_count: 5,
      effective_team_id: a,
      reported_as_parent: false,
    });
    expect(byName.get("B")).toMatchObject({
      id: b,
      parent_team_id: a,
      member_count: 3,
      effective_team_id: a,
      reported_as_parent: true,
    });
    // no ancestor reaches the minimum: the team is left out
    expect(byName.has("C")).toBe(false);
    expect(c).toBeTruthy();
    // names of members are never returned
    expect(Object.keys(byName.get("A") ?? {}).sort()).toEqual(
      ["effective_team_id", "id", "member_count", "name", "parent_team_id", "reported_as_parent"].sort(),
    );
  });

  it("follows_the_min_team_size_setting", async () => {
    // PRV-009: with min_team_size 2, C (2 members) is its own reported team
    const w = await world({ min_team_size: 2 });
    const c = await team(w, "C", 2);
    const list = z
      .object({ teams: z.array(anyObject) })
      .parse(json(await get(w.alice, w, "/v1/teams"))).teams;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: c, effective_team_id: c, reported_as_parent: false });
  });
});

// ---- one PR --------------------------------------------------------------------------------------------------------

describe("pr summary", () => {
  it("returns_the_summary_funnel_coverage_and_sessions_of_a_merged_pr", async () => {
    // DSH-024, FUN-013
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { method: "merge" });
    const t1 = await landed(w, r, p.id, "tracked");
    await landed(w, r, p.id, "bot");
    await landed(w, r, p.id, "untracked");
    await landed(w, r, p.id, "merge");
    await noteSession(w, p.id, t1, "s_1");
    await ch.insertRows(scratch.stores, "fact_pr_final", [
      {
        org_id: w.id,
        repo_id: r,
        pr_id: p.id,
        outcome: "merged",
        merge_method: "merge",
        closed_at: "2026-11-11T09:00:00.000Z",
        session_key: "s_1",
        agent: "claude_code",
        model: "m",
        peak_ai_lines: 100,
        landed_ai_lines: 70,
        rejected_ai_lines: 30,
        landed_human_lines: 0,
        computed_at: "2026-11-11T09:05:00.000Z",
      },
      {
        org_id: w.id,
        repo_id: r,
        pr_id: p.id,
        outcome: "merged",
        merge_method: "merge",
        closed_at: "2026-11-11T09:00:00.000Z",
        session_key: "",
        agent: "",
        model: "",
        peak_ai_lines: 0,
        landed_ai_lines: 0,
        rejected_ai_lines: 0,
        landed_human_lines: 30,
        computed_at: "2026-11-11T09:05:00.000Z",
      },
    ]);
    const res = body(await get(w.alice, w, `/v1/prs/${p.id}`));
    expect(res).toMatchObject({
      id: p.id,
      repo_id: r,
      repo_full_name: "acme/alpha",
      number: p.number,
      title: "Add the generated module",
      state: "merged",
      merge_method: "merge",
      draft: false,
      merged_at: "2026-11-11T09:00:00.000Z",
      additions: 120,
      deletions: 8,
      head_sha: p.head,
      funnel: { peak_ai_lines: 100, landed_ai_lines: 70, rejected_ai_lines: 30 },
    });
    expect(res.ai_share_landed).toBeCloseTo(0.7, 5);
    // tracked and bot over tracked, bot and untracked (the merge commit is in neither)
    expect(res.coverage).toBeCloseTo(2 / 3, 10);
    // T36F1, PRV1: the PR has no known author and its session no resolved owner, so a member sees no key, agent or model
    expect(res.sessions).toEqual([
      { session_key: null, agent: null, model: null, can_open_transcript: false },
    ]);
  });

  it("has_null_share_funnel_and_coverage_while_open", async () => {
    // DSH-024: nothing landed yet
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { state: "open" });
    const res = body(await get(w.alice, w, `/v1/prs/${p.id}`));
    expect(res).toMatchObject({
      state: "open",
      merge_method: null,
      merged_at: null,
      ai_share_landed: null,
      funnel: null,
      coverage: null,
    });
    expect(res.sessions).toEqual([]);
  });

  it("answers_404_for_an_unknown_pr_and_for_another_orgs_pr", async () => {
    // DSH-024, ORG-008
    const a = await world();
    const b = await world();
    const other = await pr(b, await repo(b, "secret"));
    for (const id of [newId(), other.id]) {
      for (const url of [`/v1/prs/${id}`, `/v1/prs/${id}/attribution`]) {
        const res = await get(a.alice, a, url);
        expect(res.statusCode).toBe(404);
        expect(errorCode(res)).toBe("not_found");
      }
    }
    expect((await get(a.alice, a, "/v1/prs/not-a-uuid")).statusCode).toBe(400);
  });

  it("tells_each_caller_whether_the_transcript_may_be_opened_without_naming_the_owner", async () => {
    // FUN-013, DSH-020: owner yes, member no, org admin yes, platform superuser yes, platform analyst no (G34 item 10)
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r);
    const sha = await landed(w, r, p.id, "tracked");
    await noteSession(w, p.id, sha, "s_owned");
    await sessionOwner(w, "s_owned", w.alice.id);
    const su = await signIn(scratch.stores, { email: uniqueEmail("su"), platform_role: "superuser" });
    const an = await signIn(scratch.stores, { email: uniqueEmail("an"), platform_role: "analyst" });
    const can = async (who: Person): Promise<unknown> => {
      const res = body(await get(who, w, `/v1/prs/${p.id}`));
      const s = z.array(anyObject).parse(res.sessions);
      expect(JSON.stringify(res)).not.toContain(w.alice.id);
      return s[0]?.can_open_transcript;
    };
    expect(await can(w.alice)).toBe(true);
    expect(await can(w.bob)).toBe(false);
    expect(await can(w.admin)).toBe(true);
    expect(await can(su)).toBe(true);
    expect(await can(an)).toBe(false);
  });

  it("falls_back_to_the_note_author_when_no_event_names_the_owner", async () => {
    // FUN-013: the owner of a session with no transcript events is the note's human author (TRN-006)
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r);
    const sha = await landed(w, r, p.id, "tracked");
    await noteSession(w, p.id, sha, "s_note", `Bob <${w.bob.email}>`);
    const can = z
      .array(anyObject)
      .parse(body(await get(w.bob, w, `/v1/prs/${p.id}`)).sessions)[0]?.can_open_transcript;
    expect(can).toBe(true);
    const other = z
      .array(anyObject)
      .parse(body(await get(w.alice, w, `/v1/prs/${p.id}`)).sessions)[0]?.can_open_transcript;
    expect(other).toBe(false);
  });
});

// ---- the attribution blob ------------------------------------------------------------------------------------------

describe("pr attribution", () => {
  const rendered = (pr_id: string, repo_id: string, number: number): Record<string, JsonValue> => ({
    pr_id,
    repo_id,
    number,
    title: "Add the generated module",
    merge_method: "squash",
    state: "merged",
    ai_share_landed: 0.7,
    fingerprint: "0:0:0:0",
    files: [
      {
        path: "src/a.py",
        lines: [{ line: 1, kind: "ai", session_key: "s_1", agent: "claude_code", model: "m" }],
      },
    ],
  });

  it("answers_202_and_queues_one_render_then_serves_the_blob_with_the_cost", async () => {
    // DSH-018, FUN-012, G40 item 5: the key uses the merge commit; a second GET does not queue a second job
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { author: w.alice.id }); // T36F1: cost is returned to callers who may see the author
    await sessionOwner(w, "s_1", w.alice.id); // and the owner of every session on the PR
    const first = await get(w.alice, w, `/v1/prs/${p.id}/attribution`);
    expect(first.statusCode).toBe(202);
    expect(JSON.parse(first.body)).toEqual({ status: "pending" });
    await get(w.alice, w, `/v1/prs/${p.id}/attribution`);
    const jobs = await rows<{ payload: { pr_id: string; head_sha: string }; dedupe_key: string }>(
      "SELECT payload, dedupe_key FROM jobs WHERE org_id = $1 AND kind = 'pr_attribution_render' AND status IN ('queued','running','parked')",
      [w.id],
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toEqual({ pr_id: p.id, head_sha: p.merge });
    expect(jobs[0]?.dedupe_key).toBe(`pra:${p.id}:${p.merge}`);

    await scratch.stores
      .blobContainer("cache")
      .put(
        `pr-attribution/${w.id}/${p.id}/${p.merge}.json`,
        Buffer.from(JSON.stringify(rendered(p.id, r, p.number))),
      );
    await ch.insertRows(scratch.stores, "fact_commit_cost", [
      {
        org_id: w.id,
        repo_id: r,
        commit_sha: "c1",
        pr_id: p.id,
        session_key: "s_1",
        model: "m",
        share: 1,
        cost_usd: 1.5,
        tokens: 1000,
        landed: 1,
        computed_at: "2026-11-11T10:00:00.000Z",
      },
      {
        org_id: w.id,
        repo_id: r,
        commit_sha: "c2",
        pr_id: p.id,
        session_key: "s_1",
        model: "m",
        share: 1,
        cost_usd: 0.5,
        tokens: 500,
        landed: 1,
        computed_at: "2026-11-11T10:00:00.000Z",
      },
    ]);
    const ready = await get(w.alice, w, `/v1/prs/${p.id}/attribution`);
    expect(ready.statusCode).toBe(200);
    const out = body(ready);
    expect(out).toMatchObject({ pr_id: p.id, ai_share_landed: 0.7, state: "merged" });
    expect(out.cost).toEqual({
      cost_usd: 2,
      tokens: 1500,
      sessions: [{ session_key: "s_1", agent: "", model: "m", tokens: 1500, cost_usd: 2 }],
    });
  });

  it("renders_again_when_a_note_arrived_after_the_render_and_takes_the_pr_row_over_the_blob", async () => {
    // DSH-018, FUN-012: an open PR is rendered before the CLI uploads its notes; the blob must not stay that way
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { state: "open", title: "Retitled in GitHub" });
    const key = `pr-attribution/${w.id}/${p.id}/${p.head}.json`;
    const blob = {
      ...rendered(p.id, r, p.number),
      state: "closed",
      title: "Old title",
      merge_method: "merge",
    };
    await scratch.stores.blobContainer("cache").put(key, Buffer.from(JSON.stringify(blob)));
    const fresh = await get(w.alice, w, `/v1/prs/${p.id}/attribution`);
    expect(fresh.statusCode).toBe(200);
    // state, title and merge method are the row's, not the blob's
    expect(body(fresh)).toMatchObject({ state: "open", title: "Retitled in GitHub", merge_method: null });
    const sha = randomBytes(20).toString("hex");
    await noteSession(w, p.id, sha, "s_late");
    const stale = await get(w.alice, w, `/v1/prs/${p.id}/attribution`);
    expect(stale.statusCode).toBe(202);
    const queued = await rows<{ payload: { head_sha: string } }>(
      "SELECT payload FROM jobs WHERE org_id = $1 AND kind = 'pr_attribution_render' AND status = 'queued'",
      [w.id],
    );
    expect(queued.map((j) => j.payload.head_sha)).toEqual([p.head]);
    // once the worker has rendered at the new state the blob is served again
    await scratch.stores
      .blobContainer("cache")
      .put(key, Buffer.from(JSON.stringify({ ...blob, fingerprint: await fingerprint(p.id) })));
    expect((await get(w.alice, w, `/v1/prs/${p.id}/attribution`)).statusCode).toBe(200);
  });

  it("serves_cost_null_when_nothing_was_allocated_and_uses_the_head_for_an_open_pr", async () => {
    // G40 item 5
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { state: "open", author: w.alice.id });
    await scratch.stores.blobContainer("cache").put(
      `pr-attribution/${w.id}/${p.id}/${p.head}.json`,
      Buffer.from(
        JSON.stringify({
          ...rendered(p.id, r, p.number),
          state: "open",
          ai_share_landed: null,
        }),
      ),
    );
    const out = body(await get(w.alice, w, `/v1/prs/${p.id}/attribution`));
    expect(out.cost).toBeNull();
    expect(out.state).toBe("open");
  });
});

// ---- PR list -------------------------------------------------------------------------------------------------------

async function costRow(
  w: World,
  repo_id: Uuid,
  pr_id: Uuid,
  sha: string,
  cost_usd: number,
  session_key = "s_1",
): Promise<void> {
  await ch.insertRows(scratch.stores, "fact_commit_cost", [
    {
      org_id: w.id,
      repo_id,
      commit_sha: sha,
      pr_id,
      session_key,
      model: "m",
      share: 1,
      cost_usd,
      tokens: 100,
      landed: 1,
      computed_at: "2026-11-11T10:00:00.000Z",
    },
  ]);
}

async function listItem(p: Person, w: World, pr_id: Uuid): Promise<Record<string, unknown> | undefined> {
  return z
    .array(anyObject)
    .parse(body(await get(p, w, "/v1/prs?limit=200")).prs)
    .find((i) => i.pr_id === pr_id);
}

describe("pr cost privacy (T36F1, PRV-005, PRV-013, DSH-029, DSH-030)", () => {
  const repos = new Map<Uuid, Uuid>();
  /** A merged PR by `author` with one session (owned by `owner`, default the author) that cost 2.5. */
  async function costPr(w: World, author: Uuid | null, owner: Uuid | null | undefined = author) {
    const r = repos.get(w.id) ?? (await repo(w, "alpha"));
    repos.set(w.id, r);
    const p = await pr(w, r, { author });
    const sha = await landed(w, r, p.id, "tracked");
    const key = `s_${newId()}`;
    await noteSession(w, p.id, sha, key);
    if (owner !== null) {
      await sessionOwner(w, key, owner);
    }
    await costRow(w, r, p.id, sha, 2.5, key);
    return { r, p, sha };
  }
  /** Another session with its own owner and a cost of 2.5 on the same PR. */
  async function addSession(w: World, c: { r: Uuid; p: { id: Uuid }; sha: string }, owner: Uuid | null) {
    const key = `s_${newId()}`;
    await noteSession(w, c.p.id, c.sha, key);
    if (owner !== null) {
      await sessionOwner(w, key, owner);
    }
    await costRow(w, c.r, c.p.id, c.sha, 2.5, key);
    return key;
  }
  const auditRows = (w: World) =>
    rows<{ details: { person_ids: string[] } }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'prs.authors_read'",
      [w.id],
    );
  const HIDDEN = { cost_usd: null, tokens: null, agents: null, models: null };

  it("hides_cost_of_another_persons_pr_from_a_member_and_shows_their_own", async () => {
    const w = await world();
    const mine = await costPr(w, w.alice.id);
    const theirs = await costPr(w, w.bob.id);
    const noAuthor = await costPr(w, null, null);
    expect(await listItem(w.alice, w, mine.p.id)).toMatchObject({
      cost_usd: 2.5,
      tokens: 100,
      agents: ["claude_code"],
      models: ["claude-sonnet-4-5"],
    });
    expect(await listItem(w.alice, w, theirs.p.id)).toMatchObject(HIDDEN);
    expect(await listItem(w.alice, w, noAuthor.p.id)).toMatchObject(HIDDEN);
    // run twice: same answer
    expect(await listItem(w.alice, w, theirs.p.id)).toMatchObject(HIDDEN);
    expect(await listItem(w.alice, w, mine.p.id)).toMatchObject({ cost_usd: 2.5 });
    // the summary never carried cost
    expect(body(await get(w.alice, w, `/v1/prs/${theirs.p.id}`))).not.toHaveProperty("cost_usd");
  });

  it("hides_cost_when_any_session_owner_is_not_visible_all_or_nothing", async () => {
    // F3: author visible is not enough, and a mix of visible and hidden sessions shows nothing (no partial sum)
    const w = await world();
    const bobSession = await costPr(w, w.alice.id, w.alice.id);
    await addSession(w, bobSession, w.bob.id);
    const aliceSessionOnBobsPr = await costPr(w, w.bob.id, w.alice.id);
    const unresolved = await costPr(w, w.alice.id, null);
    for (const c of [bobSession, aliceSessionOnBobsPr, unresolved]) {
      expect(await listItem(w.alice, w, c.p.id)).toMatchObject(HIDDEN);
    }
    expect(await listItem(w.admin, w, bobSession.p.id)).toMatchObject({ cost_usd: 5, tokens: 200 });
    expect(await listItem(w.admin, w, aliceSessionOnBobsPr.p.id)).toMatchObject({ cost_usd: 2.5 });
    expect(await listItem(w.admin, w, unresolved.p.id)).toMatchObject({ cost_usd: 2.5 });
  });

  it("hides_agent_and_model_of_sessions_on_the_pr_summary_for_others", async () => {
    // F1
    const w = await world();
    const mine = await costPr(w, w.alice.id);
    const theirs = await costPr(w, w.bob.id);
    const sessionsOf = async (who: Person, id: Uuid) =>
      z.array(anyObject).parse(body(await get(who, w, `/v1/prs/${id}`)).sessions);
    expect(await sessionsOf(w.alice, mine.p.id)).toMatchObject([
      { agent: "claude_code", model: "claude-sonnet-4-5" },
    ]);
    const hidden = await sessionsOf(w.alice, theirs.p.id);
    expect(hidden).toHaveLength(1);
    expect(hidden[0]).toMatchObject({ agent: null, model: null, can_open_transcript: false });
    expect(hidden[0]?.session_key).toBeNull(); // PRV1: the opaque key is hidden with the rest
    expect(await sessionsOf(w.admin, theirs.p.id)).toMatchObject([{ agent: "claude_code" }]);
  });

  it("audits_only_people_other_than_the_caller_and_nothing_for_own_prs", async () => {
    // F5, F7
    const w = await world();
    const mine = await costPr(w, w.alice.id);
    await listItem(w.alice, w, mine.p.id);
    await get(w.alice, w, `/v1/prs/${mine.p.id}`);
    expect(await auditRows(w)).toHaveLength(0);
    const shared = await costPr(w, w.alice.id);
    await addSession(w, shared, w.bob.id);
    await listItem(w.admin, w, shared.p.id);
    const ids = (await auditRows(w)).flatMap((a) => a.details.person_ids);
    expect(ids.sort()).toEqual([w.alice.id, w.bob.id].sort());
    // admin who is also not a person in the set: caller never listed
    expect(ids).not.toContain(w.admin.id);
  });

  it("writes_no_audit_row_for_an_attribution_that_is_pending_or_returns_no_cost", async () => {
    // F4
    const w = await world();
    const theirs = await costPr(w, w.bob.id);
    expect((await get(w.admin, w, `/v1/prs/${theirs.p.id}/attribution`)).statusCode).toBe(202);
    expect(await auditRows(w)).toHaveLength(0);
  });

  it("is_not_affected_by_another_orgs_authors_or_session_owners", async () => {
    // F7: the same session key owned by a person in org B does not make org A's cost visible or hidden
    const a = await world();
    const b = await world();
    const c = await costPr(a, a.alice.id, null); // owner unresolved in A
    const key = (
      await rows<{ session_key: string }>("SELECT session_key FROM note_sessions WHERE org_id = $1", [a.id])
    )[0]?.session_key;
    expect(key).toBeDefined();
    await sessionOwner(b, key ?? "", b.alice.id);
    expect(await listItem(a.alice, a, c.p.id)).toMatchObject(HIDDEN);
    expect(await listItem(a.admin, a, c.p.id)).toMatchObject({ cost_usd: 2.5 });
  });

  it("shows_cost_to_an_org_admin_and_audits_the_read_of_others", async () => {
    const w = await world();
    const theirs = await costPr(w, w.bob.id);
    expect(await listItem(w.admin, w, theirs.p.id)).toMatchObject({ cost_usd: 2.5, tokens: 100 });
    const audits = await rows<{ details: { person_ids: string[] } }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'prs.authors_read'",
      [w.id],
    );
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.flatMap((a) => a.details.person_ids)).toContain(w.bob.id);
  });

  it("follows_per_person_views_for_a_manager_of_the_authors_team", async () => {
    const w = await world();
    const mgr = await signIn(scratch.stores, {
      email: uniqueEmail("mgr"),
      orgs: [{ slug: w.slug, role: "manager", teams: ["X"], manages: ["X"] }],
    });
    const mate = await signIn(scratch.stores, {
      email: uniqueEmail("mate"),
      orgs: [{ slug: w.slug, role: "member", teams: ["X"] }],
    });
    const inTeam = await costPr(w, mate.id);
    const outside = await costPr(w, w.bob.id);
    const flag = (v: boolean): Promise<unknown> =>
      rows(
        "INSERT INTO settings (org_id, key, value) VALUES ($1, 'per_person_views', $2::jsonb) ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
        [w.id, JSON.stringify(v)],
      );
    await flag(false);
    expect(await listItem(mgr, w, inTeam.p.id)).toMatchObject(HIDDEN);
    await flag(true);
    expect(await listItem(mgr, w, inTeam.p.id)).toMatchObject({ cost_usd: 2.5 });
    expect(await listItem(mgr, w, outside.p.id)).toMatchObject(HIDDEN);
  });

  it("shows_a_multi_author_pr_only_when_every_author_is_visible", async () => {
    const w = await world();
    const multi = await costPr(w, w.alice.id);
    // a second landed commit by bob
    const sha2 = await landed(w, multi.r, multi.p.id, "tracked");
    await rows("UPDATE repo_commits SET author_person_id = $1 WHERE org_id = $2 AND commit_sha = $3", [
      w.bob.id,
      w.id,
      sha2,
    ]);
    expect(await listItem(w.alice, w, multi.p.id)).toMatchObject(HIDDEN);
    expect(await listItem(w.bob, w, multi.p.id)).toMatchObject(HIDDEN);
    expect(await listItem(w.admin, w, multi.p.id)).toMatchObject({ cost_usd: 2.5 });
  });

  it("returns_attribution_cost_null_to_callers_who_may_not_see_the_author", async () => {
    const w = await world();
    const theirs = await costPr(w, w.bob.id);
    await scratch.stores.blobContainer("cache").put(
      `pr-attribution/${w.id}/${theirs.p.id}/${theirs.p.merge}.json`,
      Buffer.from(
        JSON.stringify({
          pr_id: theirs.p.id,
          repo_id: theirs.r,
          number: theirs.p.number,
          title: "t",
          merge_method: "squash",
          state: "merged",
          ai_share_landed: 0.7,
          fingerprint: await fingerprint(theirs.p.id),
          files: [],
        }),
      ),
    );
    for (let i = 0; i < 2; i += 1) {
      const asAlice = await get(w.alice, w, `/v1/prs/${theirs.p.id}/attribution`);
      expect(asAlice.statusCode).toBe(200);
      expect(body(asAlice).cost).toBeNull();
    }
    expect(body(await get(w.bob, w, `/v1/prs/${theirs.p.id}/attribution`)).cost).toMatchObject({
      cost_usd: 2.5,
    });
    expect(body(await get(w.admin, w, `/v1/prs/${theirs.p.id}/attribution`)).cost).toMatchObject({
      cost_usd: 2.5,
    });
  });

  it("never_shows_another_orgs_cost", async () => {
    const a = await world();
    const b = await world();
    const mine = await costPr(a, a.alice.id);
    await costPr(b, b.alice.id);
    const seen = z.array(anyObject).parse(body(await get(a.admin, a, "/v1/prs")).prs);
    expect(seen.map((i) => i.pr_id)).toEqual([mine.p.id]);
    expect((await get(b.admin, b, `/v1/prs/${mine.p.id}/attribution`)).statusCode).toBe(404);
  });
});

describe("per-line attribution privacy (PRV1, PRV-005, PRV-013, DSH-018)", () => {
  interface Opts {
    cost?: boolean;
    /** Owners of extra lines whose session has no note row (so it is not in the PR's session list). */
    extra?: Uuid[];
  }
  /** A merged PR by `author` with one AI line per `owners` entry; the blob is served as rendered. */
  async function linesPr(w: World, author: Uuid, owners: Uuid[], opts: Opts = {}) {
    const r = await repo(w, `r-${randomBytes(3).toString("hex")}`);
    const p = await pr(w, r, { author });
    const sha = await landed(w, r, p.id, "tracked");
    const keys: string[] = [];
    for (const owner of owners) {
      const key = `s_${newId()}`;
      keys.push(key);
      await noteSession(w, p.id, sha, key);
      await sessionOwner(w, key, owner);
      if (opts.cost === true) {
        await costRow(w, r, p.id, sha, 1, key);
      }
    }
    const extraKeys: string[] = [];
    for (const owner of opts.extra ?? []) {
      const key = `s_${newId()}`;
      extraKeys.push(key);
      await sessionOwner(w, key, owner);
    }
    await scratch.stores.blobContainer("cache").put(
      `pr-attribution/${w.id}/${p.id}/${p.merge}.json`,
      Buffer.from(
        JSON.stringify({
          pr_id: p.id,
          repo_id: r,
          number: p.number,
          title: "t",
          merge_method: "squash",
          state: "merged",
          ai_share_landed: 0.7,
          fingerprint: await fingerprint(p.id),
          files: [
            {
              path: "src/a.py",
              lines: [...keys, ...extraKeys].map((k, i) => ({
                line: i + 1,
                kind: "ai",
                session_key: k,
                agent: "claude_code",
                model: "m",
              })),
            },
          ],
        }),
      ),
    );
    return { p, keys, extraKeys };
  }
  const attribution = async (who: Person, w: World, id: Uuid) => {
    const res = await get(who, w, `/v1/prs/${id}/attribution`);
    expect(res.statusCode).toBe(200);
    return body(res);
  };
  const linesOf = async (who: Person, w: World, id: Uuid) => {
    const files = z
      .array(z.object({ lines: z.array(anyObject) }))
      .parse((await attribution(who, w, id)).files);
    return files.flatMap((f) => f.lines);
  };
  const sessionsOf = async (who: Person, w: World, id: Uuid) =>
    z.array(anyObject).parse(body(await get(who, w, `/v1/prs/${id}`)).sessions);
  const HIDDEN_LINE = { kind: "ai", session_key: null, agent: null, model: null };
  const setting = (w: World, v: boolean): Promise<unknown> =>
    rows(
      "INSERT INTO settings (org_id, key, value) VALUES ($1, 'privacy.per_line_agent_visible', $2::jsonb) ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
      [w.id, JSON.stringify(v)],
    );
  const audits = (w: World) =>
    rows<{ details: { person_ids: string[] } }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'prs.authors_read' ORDER BY at",
      [w.id],
    );

  it("hides_agent_model_and_session_of_another_persons_lines_from_a_member_but_not_their_own", async () => {
    const w = await world();
    const mine = await linesPr(w, w.alice.id, [w.alice.id]);
    const theirs = await linesPr(w, w.bob.id, [w.bob.id]);
    expect(await linesOf(w.alice, w, mine.p.id)).toMatchObject([
      { session_key: mine.keys[0], agent: "claude_code", model: "m" },
    ]);
    for (let i = 0; i < 2; i += 1) {
      // run twice: same answer
      expect(await linesOf(w.alice, w, theirs.p.id)).toMatchObject([HIDDEN_LINE]);
    }
    expect(await linesOf(w.bob, w, theirs.p.id)).toMatchObject([{ agent: "claude_code", model: "m" }]);
  });

  it("hides_each_line_whose_session_owner_is_not_visible_and_keeps_the_kind", async () => {
    const w = await world();
    const mixed = await linesPr(w, w.alice.id, [w.alice.id, w.bob.id]);
    expect(await linesOf(w.alice, w, mixed.p.id)).toMatchObject([
      { line: 1, session_key: mixed.keys[0], agent: "claude_code" },
      { line: 2, ...HIDDEN_LINE },
    ]);
  });

  it("writes_exactly_one_sorted_unique_audit_row_per_admin_request_for_cost_and_lines_together", async () => {
    const w = await world();
    const c = await linesPr(w, w.alice.id, [w.alice.id, w.bob.id, w.bob.id], { cost: true });
    expect(await linesOf(w.admin, w, c.p.id)).toHaveLength(3);
    expect(body(await get(w.admin, w, `/v1/prs/${c.p.id}/attribution`)).cost).not.toBeNull();
    const rowsAfterTwo = await audits(w);
    expect(rowsAfterTwo).toHaveLength(2); // two requests, two rows (cost and lines share one row per request)
    for (const row of rowsAfterTwo) {
      expect(row.details.person_ids).toEqual([w.alice.id, w.bob.id].sort());
    }
    await get(w.admin, w, `/v1/prs/${c.p.id}/attribution`);
    expect(await audits(w)).toHaveLength(3);
  });

  it("writes_one_audit_row_for_the_lines_alone_and_none_for_the_callers_own_data", async () => {
    const w = await world();
    const theirs = await linesPr(w, w.bob.id, [w.bob.id]);
    const mine = await linesPr(w, w.alice.id, [w.alice.id]);
    await linesOf(w.admin, w, theirs.p.id);
    expect((await audits(w)).map((a) => a.details.person_ids)).toEqual([[w.bob.id]]);
    await linesOf(w.alice, w, mine.p.id);
    await linesOf(w.alice, w, theirs.p.id); // hidden lines: nothing of anyone else's is returned
    expect(await audits(w)).toHaveLength(1);
  });

  it("shows_the_lines_to_platform_superusers_and_analysts", async () => {
    const w = await world();
    const theirs = await linesPr(w, w.bob.id, [w.bob.id]);
    const su = await signIn(scratch.stores, { email: uniqueEmail("su"), platform_role: "superuser" });
    const an = await signIn(scratch.stores, { email: uniqueEmail("an"), platform_role: "analyst" });
    for (const who of [su, an]) {
      // PRV2: a platform actor reads other people's data only inside an access window
      expect(await linesOf(who, w, theirs.p.id)).toMatchObject([HIDDEN_LINE]);
      await openWindow(scratch, who.id, w.id);
      expect(await linesOf(who, w, theirs.p.id)).toMatchObject([
        { session_key: theirs.keys[0], agent: "claude_code", model: "m" },
      ]);
    }
  });

  it("follows_per_person_views_for_a_manager_of_the_authors_team", async () => {
    const w = await world();
    const mgr = await signIn(scratch.stores, {
      email: uniqueEmail("mgr"),
      orgs: [{ slug: w.slug, role: "manager", teams: ["X"], manages: ["X"] }],
    });
    const mate = await signIn(scratch.stores, {
      email: uniqueEmail("mate"),
      orgs: [{ slug: w.slug, role: "member", teams: ["X"] }],
    });
    const c = await linesPr(w, mate.id, [mate.id]);
    const flag = (v: boolean): Promise<unknown> =>
      rows(
        "INSERT INTO settings (org_id, key, value) VALUES ($1, 'per_person_views', $2::jsonb) ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
        [w.id, JSON.stringify(v)],
      );
    await flag(false);
    expect(await linesOf(mgr, w, c.p.id)).toMatchObject([HIDDEN_LINE]);
    await flag(true);
    expect(await linesOf(mgr, w, c.p.id)).toMatchObject([{ agent: "claude_code", model: "m" }]);
  });

  it("shows_cost_while_hiding_a_line_of_a_session_the_caller_may_not_see", async () => {
    // the cost block covers the PR's note sessions; a rendered line can name a session outside that list
    const w = await world();
    const c = await linesPr(w, w.alice.id, [w.alice.id], { cost: true, extra: [w.bob.id] });
    const out = await attribution(w.alice, w, c.p.id);
    expect(out.cost).toMatchObject({ cost_usd: 1 });
    const files = z.array(z.object({ lines: z.array(anyObject) })).parse(out.files);
    expect(files[0]?.lines).toMatchObject([{ session_key: c.keys[0], agent: "claude_code" }, HIDDEN_LINE]);
    expect(await audits(w)).toHaveLength(0);
  });

  it("reveals_the_values_to_every_member_on_both_routes_when_the_org_setting_is_on_without_an_audit_row", async () => {
    const w = await world();
    const theirs = await linesPr(w, w.bob.id, [w.bob.id]);
    expect(await linesOf(w.alice, w, theirs.p.id)).toMatchObject([HIDDEN_LINE]);
    expect(await sessionsOf(w.alice, w, theirs.p.id)).toMatchObject([
      { session_key: null, agent: null, model: null },
    ]);
    await setting(w, true);
    expect(await linesOf(w.alice, w, theirs.p.id)).toMatchObject([
      { session_key: theirs.keys[0], agent: "claude_code", model: "m" },
    ]);
    expect(await sessionsOf(w.alice, w, theirs.p.id)).toMatchObject([
      { session_key: theirs.keys[0], agent: "claude_code", model: "claude-sonnet-4-5" },
    ]);
    expect(await audits(w)).toHaveLength(0);
    await setting(w, false);
    expect(await linesOf(w.alice, w, theirs.p.id)).toMatchObject([HIDDEN_LINE]);
  });

  it("applies_the_same_rule_to_the_session_list_of_the_pr_summary", async () => {
    const w = await world();
    const mixed = await linesPr(w, w.alice.id, [w.alice.id, w.bob.id]);
    const theirs = await linesPr(w, w.bob.id, [w.bob.id]);
    const sessions = await sessionsOf(w.alice, w, mixed.p.id);
    expect(sessions).toHaveLength(2);
    const key = (k: string | undefined) => sessions.find((s) => s.session_key === k);
    expect(key(mixed.keys[0])).toMatchObject({ agent: "claude_code" });
    expect(sessions.filter((s) => s.session_key === null)).toMatchObject([{ agent: null, model: null }]);
    expect(await sessionsOf(w.alice, w, theirs.p.id)).toMatchObject([
      { session_key: null, agent: null, model: null },
    ]);
    expect(await sessionsOf(w.admin, w, theirs.p.id)).toMatchObject([
      { session_key: theirs.keys[0], agent: "claude_code" },
    ]);
    // one audit row for the admin's request, none for alice's
    expect((await audits(w)).map((a) => a.details.person_ids)).toEqual([[w.bob.id]]);
  });

  it("hides_the_values_when_a_session_owner_is_unresolved_except_from_callers_who_see_everyone", async () => {
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { author: w.alice.id });
    const sha = await landed(w, r, p.id, "tracked");
    await noteSession(w, p.id, sha, "s_unowned");
    await scratch.stores.blobContainer("cache").put(
      `pr-attribution/${w.id}/${p.id}/${p.merge}.json`,
      Buffer.from(
        JSON.stringify({
          pr_id: p.id,
          repo_id: r,
          number: p.number,
          title: "t",
          merge_method: "squash",
          state: "merged",
          ai_share_landed: 0.7,
          fingerprint: await fingerprint(p.id),
          files: [
            {
              path: "a",
              lines: [{ line: 1, kind: "ai", session_key: "s_unowned", agent: "claude_code", model: "m" }],
            },
          ],
        }),
      ),
    );
    expect(await linesOf(w.alice, w, p.id)).toMatchObject([HIDDEN_LINE]);
    expect(await linesOf(w.admin, w, p.id)).toMatchObject([
      { session_key: "s_unowned", agent: "claude_code" },
    ]);
  });

  it("resolves_the_owners_of_many_sessions_with_one_person_emails_query", async () => {
    // no N+1: sessions without received events are resolved through their note author in one batched query
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { author: w.alice.id });
    const sha = await landed(w, r, p.id, "tracked");
    const authors = [w.alice, w.bob, w.admin];
    for (let i = 0; i < 12; i += 1) {
      const who = authors[i % authors.length];
      await noteSession(w, p.id, sha, `s_many_${String(i)}`, who?.email ?? null);
    }
    const spy = vi.spyOn(pg.Client.prototype, "query");
    try {
      const countOwnerQueries = async (url: string): Promise<number> => {
        spy.mockClear();
        expect((await get(w.admin, w, url)).statusCode).toBe(200);
        return spy.mock.calls.filter((c) => typeof c[0] === "string" && c[0].includes('"person_emails"'))
          .length;
      };
      expect(await countOwnerQueries(`/v1/prs/${p.id}`)).toBe(1);
      const sessions = z.array(anyObject).parse(body(await get(w.alice, w, `/v1/prs/${p.id}`)).sessions);
      expect(sessions).toHaveLength(12);
      expect(sessions.filter((s) => s.agent !== null)).toHaveLength(4); // alice's own sessions on her own PR
    } finally {
      spy.mockRestore();
    }
  });

  it("skips_the_owner_lookup_when_nothing_needs_it", async () => {
    const w = await world();
    const c = await linesPr(w, w.bob.id, [w.bob.id]);
    const queries = async (who: Person, url: string): Promise<number> => {
      const spy = vi.spyOn(scratch.stores.ch, "query");
      try {
        expect((await get(who, w, url)).statusCode).toBe(200);
        return spy.mock.calls.filter((a) => a[0].query.includes("fact_session_events")).length;
      } finally {
        spy.mockRestore();
      }
    };
    const url = `/v1/prs/${c.p.id}/attribution`;
    expect(await queries(w.admin, url)).toBe(0); // sees everyone and no cost block
    expect(await queries(w.alice, url)).toBe(1); // needs the owners
    await setting(w, true);
    expect(await queries(w.alice, url)).toBe(0); // revealed and no cost block
  });

  it("is_scoped_to_the_org_whichever_org_has_the_setting_on", async () => {
    const a = await world();
    const b = await world();
    const inA = await linesPr(a, a.bob.id, [a.bob.id]);
    const inB = await linesPr(b, b.bob.id, [b.bob.id]);
    await setting(a, true);
    await setting(b, false);
    expect(await linesOf(a.alice, a, inA.p.id)).toMatchObject([{ agent: "claude_code" }]);
    expect(await linesOf(b.alice, b, inB.p.id)).toMatchObject([HIDDEN_LINE]);
    await setting(a, false);
    await setting(b, true);
    expect(await linesOf(a.alice, a, inA.p.id)).toMatchObject([HIDDEN_LINE]);
    expect(await linesOf(b.alice, b, inB.p.id)).toMatchObject([{ agent: "claude_code" }]);
    // the other org's PR is not reachable either way, and the other org's setting reveals nothing in this one
    expect((await get(b.admin, b, `/v1/prs/${inA.p.id}/attribution`)).statusCode).toBe(404);
    expect((await get(a.admin, a, `/v1/prs/${inB.p.id}/attribution`)).statusCode).toBe(404);
  });
});

describe("pr list", () => {
  it("lists_prs_newest_first_with_cost_agents_and_cursor_paging", async () => {
    // DSH-029, DSH-030, G40 item 5
    const w = await world();
    const r1 = await repo(w, "alpha");
    const r2 = await repo(w, "beta");
    // T36F1: alice writes all three, so the cost fields are visible to her
    const a = await pr(w, r1, { opened: "2026-11-01T09:00:00Z", title: "old", author: w.alice.id });
    const b = await pr(w, r1, {
      opened: "2026-11-05T09:00:00Z",
      title: "mid",
      state: "open",
      author: w.alice.id,
    });
    const c = await pr(w, r2, { opened: "2026-11-09T09:00:00Z", title: "new", author: w.alice.id });
    const sha = await landed(w, r1, a.id, "tracked");
    await noteSession(w, a.id, sha, "s_1");
    await sessionOwner(w, "s_1", w.alice.id); // T36F1: alice also owns the session
    await ch.insertRows(scratch.stores, "fact_commit_cost", [
      {
        org_id: w.id,
        repo_id: r1,
        commit_sha: sha,
        pr_id: a.id,
        session_key: "s_1",
        model: "m",
        share: 1,
        cost_usd: 3.25,
        tokens: 4200,
        landed: 1,
        computed_at: "2026-11-11T10:00:00.000Z",
      },
    ]);
    const page1 = body(await get(w.alice, w, "/v1/prs?limit=2"));
    const items1 = z.array(anyObject).parse(page1.prs);
    expect(items1.map((i) => i.title)).toEqual(["new", "mid"]);
    expect(typeof page1.next_cursor).toBe("string");
    const page2 = body(
      await get(w.alice, w, `/v1/prs?limit=2&cursor=${encodeURIComponent(String(page1.next_cursor))}`),
    );
    const items2 = z.array(anyObject).parse(page2.prs);
    expect(items2.map((i) => i.title)).toEqual(["old"]);
    expect(page2.next_cursor).toBeNull();
    expect(items2[0]).toMatchObject({
      pr_id: a.id,
      repo_id: r1,
      number: a.number,
      state: "merged",
      merged_at: "2026-11-11T09:00:00.000Z",
      cost_usd: 3.25,
      tokens: 4200,
      agents: ["claude_code"],
      models: ["claude-sonnet-4-5"],
    });
    expect(items1[1]).toMatchObject({ pr_id: b.id, cost_usd: null, tokens: null, agents: [], models: [] });
    expect(items1[0]?.pr_id).toBe(c.id);

    const byRepo = z.array(anyObject).parse(body(await get(w.alice, w, `/v1/prs?repo_id=${r2}`)).prs);
    expect(byRepo.map((i) => i.pr_id)).toEqual([c.id]);
    const open = z.array(anyObject).parse(body(await get(w.alice, w, "/v1/prs?state=open")).prs);
    expect(open.map((i) => i.pr_id)).toEqual([b.id]);
    const window = z
      .array(anyObject)
      .parse(body(await get(w.alice, w, "/v1/prs?from=2026-11-03T00:00:00Z&to=2026-11-07T00:00:00Z")).prs);
    expect(window.map((i) => i.pr_id)).toEqual([b.id]);
    expect((await get(w.alice, w, "/v1/prs?cursor=%25%25")).statusCode).toBe(400);
  });

  it("shows_the_author_only_to_callers_who_may_see_that_person_and_audits_it", async () => {
    // DSH-030, PRV-005, D63: members see their own authorship, admins everyone's (audited), nobody else's
    const w = await world();
    const r = await repo(w, "alpha");
    const mine = await pr(w, r, { author: w.alice.id, opened: "2026-11-02T09:00:00Z" });
    const theirs = await pr(w, r, { author: w.bob.id, opened: "2026-11-03T09:00:00Z" });
    const asAlice = z.array(anyObject).parse(body(await get(w.alice, w, "/v1/prs")).prs);
    expect(asAlice.find((i) => i.pr_id === mine.id)?.author_person_id).toBe(w.alice.id);
    expect(asAlice.find((i) => i.pr_id === theirs.id)).not.toHaveProperty("author_person_id");
    expect(
      await rows("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'prs.authors_read'", [w.id]),
    ).toHaveLength(0);
    const asAdmin = z.array(anyObject).parse(body(await get(w.admin, w, "/v1/prs")).prs);
    expect(asAdmin.find((i) => i.pr_id === theirs.id)?.author_person_id).toBe(w.bob.id);
    expect(
      await rows("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'prs.authors_read'", [w.id]),
    ).toHaveLength(1);
  });
});

// ---- no person fields ----------------------------------------------------------------------------------------------

const PERSON_KEYS = [
  "person_id",
  "author_person_id",
  "owner_person_id",
  "email",
  "author",
  "login",
  "display_name",
];

function keysOf(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) {
    v.forEach((x) => keysOf(x, out));
  } else if (typeof v === "object" && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      keysOf(x, out);
    }
  }
  return out;
}

describe("person fields", () => {
  it("no_endpoint_but_me_session_returns_a_person_field", async () => {
    // PRV-013, DSH-018, FUN-013, D41
    const w = await world();
    const r = await repo(w, "alpha");
    const p = await pr(w, r, { author: w.bob.id });
    const sha = await landed(w, r, p.id, "tracked");
    await noteSession(w, p.id, sha, "s_1", `Bob <${w.bob.email}>`);
    await scratch.stores.blobContainer("cache").put(
      `pr-attribution/${w.id}/${p.id}/${p.merge}.json`,
      Buffer.from(
        JSON.stringify({
          pr_id: p.id,
          repo_id: r,
          number: p.number,
          title: "t",
          merge_method: null,
          state: "merged",
          ai_share_landed: null,
          fingerprint: await fingerprint(p.id),
          files: [],
        }),
      ),
    );
    for (const url of ["/v1/repos", "/v1/teams", `/v1/prs/${p.id}`, `/v1/prs/${p.id}/attribution`]) {
      const found = keysOf(json(await get(w.alice, w, url)));
      for (const k of PERSON_KEYS) {
        expect(found, `${url} has ${k}`).not.toContain(k);
      }
    }
    // the list: a caller who may not see the author gets none
    expect(keysOf(json(await get(w.alice, w, "/v1/prs")))).not.toContain("author_person_id");
  });
});

// ---- /v1/me --------------------------------------------------------------------------------------------------------

describe("me", () => {
  function cubeAnswers(values: Record<string, number | null>): void {
    vi.mocked(load).mockImplementation((_stores, _caller, query) => {
      const q = z.object({ measures: z.array(z.string()) }).parse(query);
      const row: Record<string, JsonValue> = {};
      for (const m of q.measures) {
        const v = values[m];
        row[m] = v === undefined || v === null ? null : String(v);
      }
      return Promise.resolve({ data: [row], query: {}, annotation: {} });
    });
  }

  it("returns_the_callers_own_summary_in_both_flag_states_and_asks_cube_for_own_rows_only", async () => {
    // DSH-022, PRV-006: per_person_views off, then on
    const w = await world({ low_coverage_threshold: 0.75 });
    cubeAnswers({
      "Commits.landed_ai_lines": 1234,
      "Commits.ai_share_landed": 0.41,
      "Commits.coverage_commits": 0.93,
      "Sessions.session_count": 18,
      "Cost.api_equivalent_cost": 42.1,
    });
    for (const flag of [false, true]) {
      await rows(
        "INSERT INTO settings (org_id, key, value) VALUES ($1, 'per_person_views', $2::jsonb) ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
        [w.id, JSON.stringify(flag)],
      );
      const res = body(await get(w.alice, w, "/v1/me"));
      expect(res.summary).toEqual({
        landed_ai_lines_30d: 1234,
        ai_share_landed_30d: 0.41,
        coverage_30d: 0.93,
        sessions_30d: 18,
        api_equivalent_cost_30d: 42.1,
      });
      expect(res.display).toEqual({ low_coverage_threshold: 0.75 });
      expect(res.session).toMatchObject({ person_id: w.alice.id, email: w.alice.email });
    }
    const queries = vi.mocked(load).mock.calls.map((c) => JSON.stringify(c[2]));
    expect(queries.length).toBeGreaterThanOrEqual(6);
    for (const q of queries) {
      expect(q).toContain(w.alice.id);
      expect(q).not.toContain(w.bob.id);
    }
    expect(queries.some((q) => q.includes("Commits.author_person_id"))).toBe(true);
    expect(queries.some((q) => q.includes("Sessions.person_id"))).toBe(true);
    expect(queries.some((q) => q.includes("Cost.person_id"))).toBe(true);
    const principal = vi.mocked(load).mock.calls[0]?.[1];
    expect(principal?.principal).toMatchObject({ kind: "user", person_id: w.alice.id });
  });

  it("gives_null_ratios_and_zero_counts_when_there_is_no_data", async () => {
    // DSH-022
    const w = await world();
    vi.mocked(load).mockImplementation(() => Promise.resolve({ data: [], query: {}, annotation: {} }));
    const res = body(await get(w.alice, w, "/v1/me"));
    expect(res.summary).toEqual({
      landed_ai_lines_30d: 0,
      ai_share_landed_30d: null,
      coverage_30d: null,
      sessions_30d: 0,
      api_equivalent_cost_30d: 0,
    });
    expect(res.display).toEqual({ low_coverage_threshold: 0.8 });
  });

  it("maps_a_cube_timeout_to_504_and_other_cube_failures_through_cubeAppError", async () => {
    // task file TypeScript notes
    const w = await world();
    vi.mocked(load).mockImplementation(() =>
      Promise.reject(new CubeError("timeout", "Cube did not answer in time")),
    );
    const timeout = await get(w.alice, w, "/v1/me");
    expect(timeout.statusCode).toBe(504);
    expect(errorCode(timeout)).toBe("internal");
    vi.mocked(load).mockImplementation(() => Promise.reject(new CubeError("http", "Cube answered 502")));
    const other = await get(w.alice, w, "/v1/me");
    expect(other.statusCode).toBe(503);
    expect(other.body).not.toContain("502");
    vi.mocked(load).mockImplementation(() =>
      Promise.reject(new CubeError("cube", "Cube: table gitai.secret")),
    );
    const rejected = await get(w.alice, w, "/v1/me");
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).not.toContain("secret");
    expect(AppError).toBeDefined();
  });
});

// ---- export --------------------------------------------------------------------------------------------------------

describe("export", () => {
  it("streams_the_prs_dataset_to_an_admin_with_person_columns_and_audits_it", async () => {
    // DSH-032, G40 item 6, PRV-005
    const w = await world();
    const r = await repo(w, "alpha");
    await pr(w, r, { author: w.alice.id, title: '=HYPERLINK("http://evil")' });
    await pr(w, r, { title: 'plain, with "quotes"', opened: "2026-11-12T09:00:00Z" });
    const res = await get(w.admin, w, "/v1/export/prs.csv");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain("prs.csv");
    expect(res.headers["x-export-limit"]).toBe(String(exportCsv.EXPORT_ROW_CAP));
    const lines = res.body.trim().split("\r\n");
    expect(lines[0]).toContain("pr_id");
    expect(lines[0]).toContain("author_person_id");
    expect(lines).toHaveLength(3);
    // CSV injection: a cell that starts with = is neutralised, quotes are doubled
    expect(res.body).toContain("'=HYPERLINK");
    expect(res.body).toContain('"plain, with ""quotes"""');
    expect(res.body).toContain(w.alice.id);
    const audit = await rows<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'export.csv'",
      [w.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ dataset: "prs", person_columns: true });
    const done = await rows<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'export.csv.done'",
      [w.id],
    );
    expect(done[0]?.details).toEqual({ rows: 2, truncated: false, error: false });
  });

  it("applies_the_from_to_repo_and_team_filters_to_every_dataset", async () => {
    // DSH-032: the ClickHouse datasets alias columns to their own names; a filter must still hit the column
    const w = await world();
    const r1 = await repo(w, "alpha");
    const r2 = await repo(w, "beta");
    const inTeam = w.alice.id;
    const team = newId();
    await rows("INSERT INTO teams (id, org_id, name) VALUES ($1, $2, 'Core')", [team, w.id]);
    await rows("INSERT INTO team_members (org_id, team_id, person_id) VALUES ($1, $2, $3)", [
      w.id,
      team,
      inTeam,
    ]);
    const old = await pr(w, r1, { author: inTeam, opened: "2026-10-01T09:00:00Z", title: "old one" });
    const recent = await pr(w, r2, { author: inTeam, opened: "2026-11-09T09:00:00Z", title: "recent one" });
    await pr(w, r2, { author: w.bob.id, opened: "2026-11-09T10:00:00Z", title: "bobs one" });
    const sha1 = await landed(w, r1, old.id, "tracked");
    const sha2 = await landed(w, r2, recent.id, "tracked");
    const sha3 = await landed(w, r2, recent.id, "untracked");
    const attribution = (sha: string, repo_id: Uuid, at: string, person: Uuid) => ({
      org_id: w.id,
      repo_id,
      commit_sha: sha,
      landed_at: at,
      commit_class: "tracked",
      origin_kind: "ai",
      session_key: "s",
      agent: "a",
      model: "m",
      lines: 3,
      sloc: 3,
      author_person_id: person,
      computed_at: at,
    });
    await ch.insertRows(scratch.stores, "fact_landed_attribution", [
      attribution(sha1, r1, "2026-10-01T09:00:00.000Z", inTeam),
      attribution(sha2, r2, "2026-11-09T09:00:00.000Z", inTeam),
      attribution(sha3, r2, "2026-11-09T09:00:00.000Z", w.bob.id),
    ]);
    const cost = (key: string, person: Uuid, at: string) => ({
      org_id: w.id,
      session_key: key,
      external_session_id: "",
      person_id: person,
      tool: "claude_code",
      model: "m",
      cost_usd: 1,
      input_tokens: 1,
      output_tokens: 1,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      first_ts: at,
      last_ts: at,
      computed_at: at,
    });
    await ch.insertRows(scratch.stores, "fact_session_cost", [
      cost("c-old", inTeam, "2026-10-01T09:00:00.000Z"),
      cost("c-new", inTeam, "2026-11-09T09:00:00.000Z"),
      cost("c-bob", w.bob.id, "2026-11-09T09:00:00.000Z"),
    ]);
    await ch.insertRows(scratch.stores, "fact_commit_cost", [
      {
        org_id: w.id,
        repo_id: r2,
        commit_sha: sha2,
        pr_id: recent.id,
        session_key: "c-new",
        model: "m",
        share: 1,
        cost_usd: 1,
        tokens: 2,
        landed: 1,
        computed_at: "2026-11-09T09:00:00.000Z",
      },
    ]);
    await sessionOwner(w, "sess-team", inTeam);
    await sessionOwner(w, "sess-bob", w.bob.id);
    const text = async (url: string): Promise<string> => {
      const res = await get(w.admin, w, url);
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
      return res.body;
    };
    const window = "from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z";
    expect(await text(`/v1/export/prs.csv?${window}`)).not.toContain("old one");
    expect(await text(`/v1/export/prs.csv?${window}&team_id=${team}`)).not.toContain("bobs one");
    expect(await text(`/v1/export/prs.csv?${window}&team_id=${team}`)).toContain("recent one");
    expect(await text(`/v1/export/prs.csv?repo_id=${r1}`)).not.toContain("recent one");
    const commits = await text(`/v1/export/commits.csv?${window}&team_id=${team}&repo_id=${r2}`);
    expect(commits).toContain(sha2);
    expect(commits).not.toContain(sha1);
    expect(commits).not.toContain(sha3);
    const costs = await text(`/v1/export/costs.csv?${window}&team_id=${team}`);
    expect(costs).toContain("c-new");
    expect(costs).not.toContain("c-old");
    expect(costs).not.toContain("c-bob");
    const byRepo = await text(`/v1/export/costs.csv?repo_id=${r2}`);
    expect(byRepo).toContain("c-new");
    expect(byRepo).not.toContain("c-old");
    const sessions = await text(`/v1/export/sessions.csv?team_id=${team}&${window}`);
    expect(sessions).toContain("sess-team");
    expect(sessions).not.toContain("sess-bob");
    const coverage = await text(`/v1/export/coverage.csv?repo_id=${r1}`);
    expect(coverage).toContain("acme/alpha");
    expect(coverage).not.toContain("acme/beta");
  });

  it("stops_a_stream_at_the_row_cap_and_ends_with_a_marker_line", async () => {
    // G40 item 6: at most 1,000,000 data rows, and a file that stopped there says so
    const many = (extra: number): exportCsv.Source => ({
      columns: ["n"],
      // eslint-disable-next-line @typescript-eslint/require-await
      async *rows() {
        for (let n = 0; n < exportCsv.EXPORT_ROW_CAP + extra; n += 1) {
          yield { n };
        }
      },
    });
    const run = async (extra: number) => {
      let done: exportCsv.ExportDone | null = null;
      let lines = 0;
      let last = "";
      for await (const line of exportCsv.csv(many(extra), (d) => {
        done = d;
      })) {
        lines += 1;
        last = line;
      }
      return { done, lines, last };
    };
    const over = await run(10);
    expect(over.done).toEqual({ rows: exportCsv.EXPORT_ROW_CAP, truncated: true, error: false });
    expect(over.lines).toBe(exportCsv.EXPORT_ROW_CAP + 2);
    expect(over.last.startsWith(exportCsv.TRUNCATED_MARKER)).toBe(true);
    // exactly the cap is a complete file: no marker
    const exact = await run(0);
    expect(exact.done).toEqual({ rows: exportCsv.EXPORT_ROW_CAP, truncated: false, error: false });
    expect(exact.lines).toBe(exportCsv.EXPORT_ROW_CAP + 1);
    expect(exact.last.startsWith(exportCsv.TRUNCATED_MARKER)).toBe(false);
  });

  it("aborts_the_transfer_when_the_source_fails_mid_stream_and_audits_the_error", async () => {
    // G40 item 6: a client must see an aborted transfer, not a valid short CSV
    const failing: exportCsv.Source = {
      columns: ["n"],
      // eslint-disable-next-line @typescript-eslint/require-await
      async *rows() {
        yield { n: 1 };
        throw AppError.internal("ClickHouse went away");
      },
    };
    let done: exportCsv.ExportDone | null = null;
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const line of exportCsv.csv(failing, (d) => {
          done = d;
        })) {
          seen.push(line);
        }
      })(),
    ).rejects.toThrow("internal error");
    expect(seen).toHaveLength(2);
    expect(done).toEqual({ rows: 1, truncated: false, error: true });

    // through the real route: the source fails after the first row; the body read must reject, not end as a short file
    const w = await world();
    const failing2 = await createApp(createAppState(scratch.stores));
    exportCsv.routes(failing2, undefined, () => Promise.resolve(failing));
    await failing2.listen({ port: 0, host: "127.0.0.1" });
    try {
      const address = failing2.server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const res = await fetch(`http://127.0.0.1:${String(port)}/v1/export/costs.csv`, {
        headers: { cookie: `gitai_session=${w.admin.cookie}`, "x-gitai-org": w.slug, ...CSRF },
      });
      expect(res.status).toBe(200);
      await expect(res.text()).rejects.toThrow();
    } finally {
      await failing2.close();
    }
    const log = await eventually(async () => {
      const found = await rows<{ details: Record<string, unknown> }>(
        "SELECT details FROM audit_log WHERE org_id = $1 AND action = 'export.csv.done'",
        [w.id],
      );
      return found.length > 0 ? found : null;
    });
    expect(log[0]?.details).toEqual({ rows: 1, truncated: false, error: true });
  });

  it("refuses_members_and_unknown_datasets_and_bad_filters", async () => {
    // DSH-032, PRV-005
    const w = await world();
    const member = await get(w.alice, w, "/v1/export/prs.csv");
    expect(member.statusCode).toBe(403);
    expect(errorCode(member)).toBe("forbidden");
    expect((await get(w.admin, w, "/v1/export/people.csv")).statusCode).toBe(400);
    expect((await get(w.admin, w, "/v1/export/prs.csv?repo_id=nope")).statusCode).toBe(400);
    expect((await get(w.admin, w, "/v1/export/prs.csv?from=yesterday")).statusCode).toBe(400);
  });

  it("exports_every_dataset_with_a_header_and_never_another_orgs_rows", async () => {
    // DSH-032: prs, commits, sessions, costs, coverage; never transcript text
    const a = await world();
    const b = await world();
    const ra = await repo(a, "alpha");
    const rb = await repo(b, "secret");
    const pa = await pr(a, ra);
    await pr(b, rb, { title: "other org" });
    const sha = await landed(a, ra, pa.id, "tracked");
    await ch.insertRows(scratch.stores, "repo_commits", [
      {
        org_id: a.id,
        repo_id: ra,
        commit_sha: sha,
        author_person_id: a.alice.id,
        parent_count: 1,
        landed: 1,
        landed_at: "2026-11-11T09:00:00.000Z",
        tracking: "tracked",
        updated_at: "2026-11-11T09:00:00.000Z",
        is_deleted: 0,
      },
    ]);
    await ch.insertRows(scratch.stores, "fact_landed_attribution", [
      {
        org_id: a.id,
        repo_id: ra,
        commit_sha: sha,
        landed_at: "2026-11-11T09:00:00.000Z",
        commit_class: "tracked",
        origin_kind: "ai",
        session_key: "s_1",
        agent: "claude_code",
        model: "m",
        lines: 7,
        sloc: 7,
        author_person_id: a.alice.id,
        computed_at: "2026-11-11T09:00:00.000Z",
      },
    ]);
    await ch.insertRows(scratch.stores, "fact_session_cost", [
      {
        org_id: a.id,
        session_key: "s_1",
        external_session_id: "",
        person_id: a.alice.id,
        tool: "claude_code",
        model: "m",
        cost_usd: 2.5,
        input_tokens: 10,
        output_tokens: 20,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        first_ts: "2026-11-10T09:00:00.000Z",
        last_ts: "2026-11-10T10:00:00.000Z",
        computed_at: "2026-11-10T10:00:00.000Z",
      },
    ]);
    await sessionOwner(a, "s_1", a.alice.id);
    const texts: Record<string, string> = {};
    for (const dataset of ["prs", "commits", "sessions", "costs", "coverage"]) {
      const res = await get(a.admin, a, `/v1/export/${dataset}.csv`);
      expect(res.statusCode, `${dataset}: ${res.body}`).toBe(200);
      expect(res.body.split("\r\n")[0]?.length).toBeGreaterThan(5);
      expect(res.body).not.toContain("other org");
      texts[dataset] = res.body;
    }
    expect(texts.commits).toContain(sha);
    expect(texts.costs).toContain("2.5");
    expect(texts.sessions).toContain("s_1");
    expect(texts.coverage).toContain("acme/alpha");
    expect(texts.coverage).not.toContain("acme/secret");
    // the raw event body of the session is never exported
    expect(Object.values(texts).join("")).not.toContain("raw_json");
  });
});
