// T35 unit tests: the "Continue wait" loop against a fake Cube (a local node:http server standing in for CUBE_URL), the
// JWT the api signs, the CubeError to AppError mapping, the audit decision, and Cube's own `queryRewrite`
// (deploy/cube/cube.js) as a table of the policy rules. DSH-006, NFR-006, PRV-003 to PRV-007, PRV-009, TRN-013, ORG-008.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { AppError, Secret, TestClock, type JsonValue, type Principal } from "@gitai/core";
import { jwtVerify } from "jose";
import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import { cliErrorBody } from "./errors.js";
import {
  CubeError,
  cubeAppError,
  loadWithContext,
  queryCubes,
  transcriptSessionIds,
  queryMembers,
  readsOthers,
  rowCount,
  type CubeSecurityContext,
  type CubeStores,
} from "./cube-client.js";

const SECRET = "unit-test-cube-secret-0123456789abcdef";
const ORG = "11111111-1111-1111-1111-111111111111";
const P1 = "aaaaaaaa-0000-0000-0000-000000000001";
const P2 = "aaaaaaaa-0000-0000-0000-000000000002";

const context: CubeSecurityContext = {
  org_ids: [ORG],
  principal: "user",
  person_id: P1,
  role: "member",
  platform_role: null,
  viewable_person_ids: [P1],
  can_read_transcripts: false,
  per_person_views: false,
  min_team_size: 5,
  unlanded_settle_days: 14,
  scope_min_team_size: 5,
  scopes: ["analyze:read"],
};

interface Fake {
  server: Server;
  url: string;
  calls: { authorization: string | undefined; body: string }[];
}

let running: Server[] = [];

async function fakeCube(answer: (call: number) => { status: number; body: JsonValue }): Promise<Fake> {
  const calls: Fake["calls"] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      calls.push({ authorization: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
      const a = answer(calls.length);
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((ok) => {
    server.listen(0, "127.0.0.1", ok);
  });
  running.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw AppError.internal("the fake Cube has no port");
  }
  return { server, url: `http://127.0.0.1:${String(address.port)}`, calls };
}

function storesFor(url: string | null, clock = new TestClock()): CubeStores {
  return { config: { cube_url: url, cube_api_secret: new Secret(SECRET) }, clock };
}

afterEach(async () => {
  await Promise.all(
    running.map(
      (s) =>
        new Promise<void>((ok) => {
          s.close(() => {
            ok();
          });
        }),
    ),
  );
  running = [];
});

describe("load against a fake Cube", () => {
  it("continue_wait_loop: repeats the request while Cube answers Continue wait (DSH-006)", async () => {
    const cube = await fakeCube((n) =>
      n <= 2
        ? { status: 200, body: { error: "Continue wait" } }
        : { status: 200, body: { query: {}, data: [{ "Commits.landed_ai_lines": "100" }], annotation: {} } },
    );
    const body = await loadWithContext(
      storesFor(cube.url),
      context,
      { measures: ["Commits.landed_ai_lines"] },
      20_000,
    );
    expect(body).toMatchObject({ data: [{ "Commits.landed_ai_lines": "100" }] });
    expect(rowCount(body)).toBe(1);
    expect(cube.calls).toHaveLength(3);
    expect(new Set(cube.calls.map((c) => c.body)).size).toBe(1); // the same request every time
  });

  it("continue_wait_timeout: a CubeError of kind timeout, which the handler maps to 504 with a string error (DSH-006, NFR-006)", async () => {
    const cube = await fakeCube(() => ({ status: 200, body: { error: "Continue wait" } }));
    const started = performance.now();
    const failure = await loadWithContext(storesFor(cube.url), context, {}, 2000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(CubeError);
    if (!(failure instanceof CubeError)) {
      throw failure;
    }
    expect(failure.kind).toBe("timeout");
    expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
    const mapped = cubeAppError(failure);
    expect(mapped.status).toBe(504);
    const body = cliErrorBody(mapped);
    expect(typeof body.error).toBe("string");
    expect(body.error).toBe("Query timed out after 2 s");
  });

  it("signs an HS256 JWT with the security context, five minutes from the injected clock (PRV-007)", async () => {
    const cube = await fakeCube(() => ({ status: 200, body: { data: [] } }));
    const clock = new TestClock();
    clock.set(new Date("2026-12-05T10:00:00.000Z"));
    await loadWithContext(storesFor(cube.url, clock), context, {}, 5000);
    const token = cube.calls[0]?.authorization;
    expect(token).toBeDefined();
    const verified = await jwtVerify(token ?? "", new TextEncoder().encode(SECRET), {
      algorithms: ["HS256"],
      currentDate: clock.now(),
    });
    expect(verified.payload).toMatchObject({
      org_ids: [ORG],
      principal: "user",
      person_id: P1,
      role: "member",
      viewable_person_ids: [P1],
      can_read_transcripts: false,
      per_person_views: false,
      min_team_size: 5,
      unlanded_settle_days: 14,
      scopes: ["analyze:read"],
    });
    expect(verified.payload.exp).toBe(Math.floor(clock.now().getTime() / 1000) + 300);
  });

  it("an empty result is a body with an empty data array, never a results wrapper", async () => {
    const cube = await fakeCube(() => ({ status: 200, body: { query: {}, data: [], annotation: {} } }));
    const body = await loadWithContext(storesFor(cube.url), context, {}, 5000);
    expect(body).toMatchObject({ data: [] });
    expect(body).not.toHaveProperty("results");
  });

  it("maps Cube's per_person_disabled error to 403 and any other Cube error to 400 with Cube's message (PRV-003)", async () => {
    const denied = await fakeCube(() => ({ status: 500, body: { error: "Error: per_person_disabled" } }));
    const e1 = await loadWithContext(storesFor(denied.url), context, {}, 5000).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(CubeError);
    if (!(e1 instanceof CubeError)) {
      throw e1;
    }
    expect(e1.kind).toBe("per_person_disabled");
    expect(cubeAppError(e1)).toMatchObject({ status: 403, code: "per_person_disabled" });

    const bad = await fakeCube(() => ({ status: 400, body: { error: "Cube 'x' not found for path 'x.y'" } }));
    const e2 = await loadWithContext(storesFor(bad.url), context, {}, 5000).catch((e: unknown) => e);
    if (!(e2 instanceof CubeError)) {
      throw e2;
    }
    expect(e2.kind).toBe("cube");
    // M5: the client never sees Cube's text (table or member names), only a generic message
    expect(cubeAppError(e2)).toMatchObject({ status: 400, message: "the analytics query was rejected" });
  });

  it("an unreachable Cube is a CubeError of kind http", async () => {
    const failure = await loadWithContext(storesFor("http://127.0.0.1:1"), context, {}, 5000).catch(
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(CubeError);
    expect(failure).toMatchObject({ kind: "http" });
  });
});

describe("audit decision (PRV-005)", () => {
  const admin: Principal = { kind: "user", person_id: P2, org: null, platform: [] };
  const grouped: JsonValue = {
    measures: ["Commits.ai_share_landed"],
    dimensions: ["Commits.author_person_id"],
  };

  it("reads of other people are audited, own-scoped reads and aggregates are not", () => {
    expect(readsOthers(grouped, admin)).toBe(true);
    expect(
      readsOthers(
        {
          ...(grouped as object),
          filters: [{ member: "Commits.author_person_id", operator: "equals", values: [P2] }],
        },
        admin,
      ),
    ).toBe(false);
    expect(readsOthers({ measures: ["Commits.landed_ai_lines"] }, admin)).toBe(false);
    expect(readsOthers(grouped, { kind: "service", key_id: P1, org_id: ORG, scopes: ["analyze:read"] })).toBe(
      false,
    );
  });

  it("collects members from dimensions, measures, filters (and, or), time dimensions and order", () => {
    const q: JsonValue = {
      measures: ["A.m"],
      dimensions: ["A.d"],
      timeDimensions: [{ dimension: "A.t", dateRange: "last 30 days" }],
      filters: [
        {
          or: [
            { member: "B.x", operator: "equals", values: ["1"] },
            { and: [{ member: "C.y", operator: "set" }] },
          ],
        },
      ],
      order: [["D.o", "asc"]],
    };
    expect(queryMembers(q).sort()).toEqual(["A.d", "A.m", "A.t", "B.x", "C.y", "D.o"]);
    expect(queryCubes(q)).toEqual(["A", "B", "C", "D"]);
  });
});

// ---- deploy/cube/cube.js: the rewrite is the enforcement (PRV-003 to PRV-009, TRN-013, ORG-008) ---------------

interface RewriteFilter {
  member: string;
  operator: string;
  values?: string[];
}
type Rewrite = (
  query: Record<string, unknown>,
  ctx: { securityContext: Record<string, unknown> },
) => {
  filters: RewriteFilter[];
};
const cubeJsModule: unknown = createRequire(import.meta.url)(
  resolve(import.meta.dirname, "../../../../deploy/cube/cube.js"),
);
const cubeJs = z
  .object({
    checkSqlAuth: z.custom<(req: unknown, user: string, password: string) => Promise<unknown>>(
      (f) => typeof f === "function",
    ),
    queryRewrite: z.custom<Rewrite>((f) => typeof f === "function"),
    contextToAppId: z.custom<(c: { securityContext: Record<string, unknown> }) => string>(
      (f) => typeof f === "function",
    ),
  })
  .parse(cubeJsModule);

function rewrite(query: Record<string, unknown>, sc: Partial<CubeSecurityContext>): RewriteFilter[] {
  return cubeJs.queryRewrite(query, { securityContext: { ...context, ...sc } }).filters;
}

const byPerson = { measures: ["Commits.ai_share_landed"], dimensions: ["Commits.author_person_id"] };
const noTeam = { member: "Commits.first_team_row", operator: "equals", values: ["1"] };

describe("deploy/cube/cube.js queryRewrite", () => {
  it("ORG-008: filters every cube to the request's orgs and refuses a context without any", () => {
    const filters = rewrite({ measures: ["Commits.landed_ai_lines", "Cost.api_equivalent_cost"] }, {});
    expect(filters).toContainEqual({ member: "Commits.org_id", operator: "equals", values: [ORG] });
    expect(filters).toContainEqual({ member: "Cost.org_id", operator: "equals", values: [ORG] });
    expect(() => rewrite({ measures: ["Commits.landed_ai_lines"] }, { org_ids: [] })).toThrow();
  });

  it("contextToAppId is per org set", () => {
    expect(cubeJs.contextToAppId({ securityContext: { org_ids: ["b", "a"] } })).toBe("org_a_b");
  });

  it("PRV-003: a member grouping by person is refused, an own-scoped query is allowed (PRV-006)", () => {
    expect(() => rewrite(byPerson, { role: "member" })).toThrow("per_person_disabled");
    const own = rewrite(
      {
        measures: ["Commits.landed_ai_lines"],
        filters: [{ member: "Commits.author_person_id", operator: "equals", values: [P1] }],
      },
      { role: "member" },
    );
    expect(own).toContainEqual(noTeam);
  });

  it("PRV-003: a manager with the flag off and a service key are refused", () => {
    expect(() =>
      rewrite(byPerson, { role: "manager", viewable_person_ids: [P1, P2], per_person_views: false }),
    ).toThrow("per_person_disabled");
    expect(() =>
      rewrite(byPerson, { principal: "service", person_id: null, role: null, viewable_person_ids: [] }),
    ).toThrow("per_person_disabled");
  });

  it("PRV-005: with the flag on a member is still refused and a manager is limited to the viewable people", () => {
    expect(() => rewrite(byPerson, { role: "member", per_person_views: true })).toThrow(
      "per_person_disabled",
    );
    const filters = rewrite(byPerson, {
      role: "manager",
      viewable_person_ids: [P1, P2],
      per_person_views: true,
    });
    expect(filters).toContainEqual({
      member: "Commits.author_person_id",
      operator: "equals",
      values: [P1, P2],
    });
    // M4: an empty list denies explicitly instead of filtering to nothing
    expect(() =>
      rewrite(byPerson, { role: "manager", viewable_person_ids: [], per_person_views: true }),
    ).toThrow("per_person_disabled");
  });

  it("M4: only a null viewable_person_ids sees everyone; a missing one denies (PRV-005)", () => {
    const missing = { ...context, role: "admin" } as Record<string, unknown>;
    delete missing.viewable_person_ids;
    expect(() => cubeJs.queryRewrite(byPerson, { securityContext: missing })).toThrow("per_person_disabled");
  });

  it("M6: with the flag off, session_id on a session-grain public cube is person-level for a member and a service key (PRV-003)", () => {
    const bySession = {
      dimensions: ["public_v1_token_usage.session_id"],
      measures: ["public_v1_token_usage.total_cost"],
    };
    expect(() => rewrite(bySession, { role: "member" })).toThrow("per_person_disabled");
    expect(() =>
      rewrite(bySession, { principal: "service", person_id: null, role: null, viewable_person_ids: [] }),
    ).toThrow("per_person_disabled");
    // aggregates without the session id stay allowed
    expect(() =>
      rewrite({ measures: ["public_v1_token_usage.total_cost"] }, { role: "member" }),
    ).not.toThrow();
    // an admin is unaffected, a personal key stays own-scoped
    expect(() => rewrite(bySession, { role: "admin", viewable_person_ids: null })).not.toThrow();
    expect(rewrite(bySession, { principal: "personal" })).toContainEqual({
      member: "public_v1_token_usage.owner_person_id",
      operator: "equals",
      values: [P1],
    });
    // a member reading their own sessions (own member equals self) is allowed
    expect(() =>
      rewrite(
        {
          dimensions: ["public_v1_sessions.session_id"],
          filters: [{ member: "public_v1_sessions.user_id", operator: "equals", values: [P1] }],
        },
        { role: "member" },
      ),
    ).not.toThrow();
  });

  it("H1: a context without scope_min_team_size is refused (the SQL needs it)", () => {
    const bare = { ...context } as Record<string, unknown>;
    delete bare.scope_min_team_size;
    expect(() =>
      cubeJs.queryRewrite({ measures: ["Commits.landed_ai_lines"] }, { securityContext: bare }),
    ).toThrow();
  });

  it("PRV-005: an org admin or platform analyst (viewable_person_ids null) sees everyone in either flag state", () => {
    for (const flag of [false, true]) {
      const filters = rewrite(byPerson, { role: "admin", viewable_person_ids: null, per_person_views: flag });
      expect(filters.filter((f) => f.member === "Commits.author_person_id")).toEqual([]);
    }
    expect(() =>
      rewrite(byPerson, { role: null, platform_role: "analyst", viewable_person_ids: null }),
    ).not.toThrow();
  });

  it("PRV-004: a personal key only ever sees its own rows, with or without a person member", () => {
    const filters = rewrite(
      { measures: ["public_v1_sessions.total_generated_lines"], dimensions: ["public_v1_sessions.user_id"] },
      { principal: "personal", role: "admin", viewable_person_ids: [P1] },
    );
    expect(filters).toContainEqual({
      member: "public_v1_sessions.user_id",
      operator: "equals",
      values: [P1],
    });
    const tokens = rewrite({ measures: ["public_v1_token_usage.total_cost"] }, { principal: "personal" });
    expect(tokens).toContainEqual({
      member: "public_v1_token_usage.owner_person_id",
      operator: "equals",
      values: [P1],
    });
    // asking for someone else's rows still ends up with only the key's own (both filters apply)
    const other = rewrite(
      {
        measures: ["public_v1_sessions.total_events"],
        filters: [{ member: "public_v1_sessions.user_id", operator: "equals", values: [P2] }],
      },
      { principal: "personal" },
    );
    expect(other.filter((f) => f.member === "public_v1_sessions.user_id").map((f) => f.values)).toEqual([
      [P2],
      [P1],
    ]);
  });

  it("TRN-013: transcript events are the owner's, unless the caller is an org admin or platform superuser", () => {
    const q = { measures: ["public_v1_normalized_events.count"] };
    expect(rewrite(q, { role: "member", can_read_transcripts: false })).toContainEqual({
      member: "public_v1_normalized_events.owner_person_id",
      operator: "equals",
      values: [P1],
    });
    expect(
      rewrite(q, {
        role: null,
        platform_role: "analyst",
        viewable_person_ids: null,
        can_read_transcripts: false,
      }),
    ).toContainEqual({
      member: "public_v1_normalized_events.owner_person_id",
      operator: "equals",
      values: [P1],
    });
    expect(() => rewrite(q, { person_id: null, can_read_transcripts: false })).toThrow("per_person_disabled");
    const admin = rewrite(q, { role: "admin", viewable_person_ids: null, can_read_transcripts: true });
    expect(admin.filter((f) => f.member.endsWith("owner_person_id"))).toEqual([]);
  });

  it("PRV-009: a team dimension drops teams without a large-enough ancestor, other queries count each row once", () => {
    const team = rewrite(
      { measures: ["Commits.landed_ai_lines"], dimensions: ["Commits.effective_team_name"] },
      {},
    );
    expect(team).toContainEqual({ member: "Commits.effective_team_id", operator: "set" });
    expect(team).not.toContainEqual(noTeam);
    const org = rewrite({ measures: ["Commits.landed_ai_lines"] }, {});
    expect(org).toContainEqual(noTeam);
    expect(org.some((f) => f.operator === "set")).toBe(false);
    const teams = rewrite({ dimensions: ["Teams.team_id"] }, {});
    expect(teams).toContainEqual({ member: "Teams.effective_team_id", operator: "set" });
  });

  it("queries without person-level members are allowed for every principal (aggregate rows)", () => {
    for (const sc of [
      { principal: "service" as const, person_id: null, role: null, viewable_person_ids: [] },
      { role: "member" as const },
    ]) {
      expect(() =>
        rewrite({ measures: ["Commits.landed_ai_lines"], dimensions: ["Commits.repo_id"] }, sc),
      ).not.toThrow();
    }
  });
});

describe("deploy/cube/cube.js checkSqlAuth (M3)", () => {
  const original = process.env.GITAI_API_INTERNAL_URL;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.GITAI_API_INTERNAL_URL;
    } else {
      process.env.GITAI_API_INTERNAL_URL = original;
    }
  });

  it("an api answer of 401 is a wrong password, an api 5xx or an unreachable api is an unavailable error, a 200 is the context", async () => {
    const wrong = await fakeCube(() => ({ status: 401, body: { error: { code: "unauthenticated" } } }));
    process.env.GITAI_API_INTERNAL_URL = wrong.url;
    await expect(cubeJs.checkSqlAuth({}, "acme", "k")).rejects.toThrow("Incorrect user name or password");
    const down = await fakeCube(() => ({ status: 503, body: { error: { code: "internal" } } }));
    process.env.GITAI_API_INTERNAL_URL = down.url;
    await expect(cubeJs.checkSqlAuth({}, "acme", "k")).rejects.toThrow("temporarily unavailable");
    process.env.GITAI_API_INTERNAL_URL = "http://127.0.0.1:1";
    await expect(cubeJs.checkSqlAuth({}, "acme", "k")).rejects.toThrow("temporarily unavailable");
    const ok = await fakeCube(() => ({ status: 200, body: { org_ids: [ORG] } }));
    process.env.GITAI_API_INTERNAL_URL = ok.url;
    await expect(cubeJs.checkSqlAuth({}, "acme", "k")).resolves.toMatchObject({
      password: "k",
      securityContext: { org_ids: [ORG] },
    });
  });

  it("an api that never answers is cut off by a timeout, as unavailable", async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((ok) => {
      hang.listen(0, "127.0.0.1", ok);
    });
    running.push(hang);
    const address = hang.address();
    if (address === null || typeof address === "string") {
      throw AppError.internal("no port");
    }
    process.env.GITAI_API_INTERNAL_URL = `http://127.0.0.1:${String(address.port)}`;
    await expect(cubeJs.checkSqlAuth({}, "acme", "k")).rejects.toThrow("temporarily unavailable");
  }, 20_000);
});

describe("scope_team_id is filter-only and restricted (review, PRV-009)", () => {
  const TEAM = "7b000000-0000-0000-0000-00000000000b";
  const scope = (operator: string, values?: string[]) => ({
    measures: ["Commits.ai_share_landed"],
    filters: [{ member: "Commits.scope_team_id", operator, ...(values === undefined ? {} : { values }) }],
  });

  it("a member may use one contains with one uuid and nothing else", () => {
    expect(() => rewrite(scope("contains", [TEAM]), { role: "member" })).not.toThrow();
    for (const q of [
      scope("notSet"),
      scope("set"),
      scope("equals", [""]),
      scope("equals", [TEAM]),
      scope("notContains", [TEAM]),
      scope("startsWith", [TEAM]),
      scope("endsWith", [TEAM]),
      scope("contains", [TEAM, TEAM.replace("b", "c")]),
      scope("contains", [""]),
      scope("contains", ["a"]),
      scope("contains", []),
    ]) {
      expect(() => rewrite(q, { role: "member" })).toThrow("per_person_disabled");
    }
  });

  it("the complement probe (contains plus notContains), an or branch, group-by, order and time use are denied", () => {
    const f = { member: "Commits.scope_team_id", operator: "contains", values: [TEAM] };
    expect(() =>
      rewrite(
        {
          measures: ["Commits.ai_share_landed"],
          filters: [f, { member: "Commits.scope_team_id", operator: "notContains", values: [TEAM] }],
        },
        { role: "member" },
      ),
    ).toThrow("per_person_disabled");
    expect(() =>
      rewrite(
        {
          measures: ["Commits.ai_share_landed"],
          filters: [{ or: [f, { member: "Commits.agent", operator: "set" }] }],
        },
        { role: "member" },
      ),
    ).toThrow("per_person_disabled");
    for (const q of [
      { measures: ["Commits.ai_share_landed"], dimensions: ["Commits.scope_team_id"] },
      { measures: ["Commits.ai_share_landed"], order: [["Commits.scope_team_id", "asc"]] },
      { measures: ["Commits.ai_share_landed"], timeDimensions: [{ dimension: "Commits.scope_team_id" }] },
      { measures: ["Commits.ai_share_landed"], segments: ["Commits.scope_team_id"] },
    ]) {
      expect(() => rewrite(q, { role: "member" })).toThrow("per_person_disabled");
      // filter-only for everyone, an admin too
      expect(() => rewrite(q, { role: "admin", viewable_person_ids: null, scope_min_team_size: 1 })).toThrow(
        "per_person_disabled",
      );
    }
  });

  it("an admin or analyst (scope_min_team_size 1) keeps the full operators in a filter", () => {
    for (const op of ["equals", "notContains", "set", "notSet"]) {
      expect(() =>
        rewrite(scope(op, op === "set" || op === "notSet" ? undefined : [TEAM]), {
          role: "admin",
          viewable_person_ids: null,
          scope_min_team_size: 1,
        }),
      ).not.toThrow();
    }
  });
});

describe("Funnel.session_id (review, PRV-003)", () => {
  const q = { measures: ["Funnel.gross_agent_output"], dimensions: ["Funnel.session_id"] };

  it("is refused for everyone who cannot see everyone, allowed for an admin", () => {
    expect(() => rewrite(q, { role: "member" })).toThrow("per_person_disabled");
    expect(() => rewrite(q, { principal: "personal" })).toThrow("per_person_disabled");
    expect(() =>
      rewrite(q, { principal: "service", person_id: null, role: null, viewable_person_ids: [] }),
    ).toThrow("per_person_disabled");
    expect(() => rewrite(q, { role: "admin", viewable_person_ids: null })).not.toThrow();
    expect(() => rewrite({ measures: ["Funnel.gross_agent_output"] }, { role: "member" })).not.toThrow();
  });
});

describe("transcriptSessionIds (review, D41)", () => {
  const m = "public_v1_normalized_events.session_id";

  it("reads equals ids from and, or and non-equals filters, and says when the target is not a list of ids", () => {
    expect(
      transcriptSessionIds({ filters: [{ member: m, operator: "equals", values: ["s1", "s2"] }] }),
    ).toEqual({
      session_ids: ["s1", "s2"],
      complete: true,
    });
    expect(
      transcriptSessionIds({
        filters: [
          {
            or: [
              { member: m, operator: "equals", values: ["s1"] },
              { member: m, operator: "equals", values: ["s3"] },
            ],
          },
        ],
      }),
    ).toEqual({ session_ids: ["s1", "s3"], complete: true });
    expect(transcriptSessionIds({ filters: [{ member: m, operator: "notEquals", values: ["s1"] }] })).toEqual(
      {
        session_ids: ["s1"],
        complete: false,
      },
    );
    expect(transcriptSessionIds({ measures: ["public_v1_normalized_events.count"] })).toEqual({
      session_ids: [],
      complete: false,
    });
  });
});
