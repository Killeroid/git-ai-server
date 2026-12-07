// T27 tests of the GitHub OAuth link routes (GH-037) against a real Postgres and an in-process fake GitHub (plain
// http on 127.0.0.1; the real GitHub is never reached). The app is T08's `createApp` plus this route module.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createLogger, Secret, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import * as github_link from "../src/routes/github_link.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";
import { signIn, uniqueEmail, type Person } from "./t12_helpers.js";

const NOW = new Date("2026-12-02T10:00:00Z");
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

interface Seen {
  method: string;
  path: string;
  authorization: string;
  form: Record<string, string>;
}

class FakeGithub {
  seen: Seen[] = [];
  /** code -> the GitHub user it logs in; "denied" answers the OAuth error; "no_user" fails the /user call */
  codes: Record<string, { id: number; login: string } | "denied" | "no_user"> = {};
  #server: Server;
  base = "";

  constructor() {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
        const authorization = req.headers.authorization ?? "";
        this.seen.push({ method: req.method ?? "", path, authorization, form });
        const json = (status: number, body: unknown): void => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (req.method === "POST" && path === "/login/oauth/access_token") {
          const entry = this.codes[form.code ?? ""];
          if (entry === undefined || entry === "denied") {
            json(200, { error: "bad_verification_code" });
          } else {
            json(200, { access_token: `gho_secret_${form.code ?? ""}`, token_type: "bearer" });
          }
          return;
        }
        if (req.method === "GET" && path === "/user") {
          const code = authorization.replace("Bearer gho_secret_", "");
          const entry = this.codes[code];
          if (entry === undefined || entry === "denied" || entry === "no_user") {
            json(401, { message: "Bad credentials" });
          } else {
            json(200, { id: entry.id, login: entry.login, type: "User" });
          }
          return;
        }
        json(404, { message: "Not Found" });
      });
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
}

const fake = new FakeGithub();
const logLines: string[] = [];
let scratch: Scratch;
let app: FastifyInstance;
let unconfigured: FastifyInstance;
let orgA: Uuid;
let slugA = "";

const cookie = (p: Person): Record<string, string> => ({ cookie: `gitai_session=${p.cookie}` });

function get(url: string, p: Person | null, headers: Record<string, string> = {}, target = app) {
  return target.inject({ method: "GET", url, headers: { ...(p === null ? {} : cookie(p)), ...headers } });
}

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}

function member(slug: string): Promise<Person> {
  return signIn(scratch.stores, { email: uniqueEmail("gl"), orgs: [{ slug, role: "member" }] });
}

/** Starts a flow and returns the state GitHub would hand back. */
async function start(p: Person): Promise<string> {
  const res = await get("/v1/github/link/start", p);
  expect(res.statusCode, res.body).toBe(302);
  const state = new URL(String(res.headers.location)).searchParams.get("state");
  expect(state).not.toBeNull();
  return state ?? "";
}

function callback(p: Person | null, query: string, headers: Record<string, string> = {}) {
  return get(`/v1/github/link/callback?${query}`, p, headers);
}

async function account(id: number) {
  return (
    await rows<{ person_id: string | null; link_source: string | null; login: string; updated_at: Date }>(
      "SELECT person_id, link_source, login, updated_at FROM github_accounts WHERE github_user_id = $1",
      [id],
    )
  )[0];
}

beforeAll(async () => {
  await fake.start();
  scratch = await createScratch({
    GITHUB_OAUTH_CLIENT_ID: "client-x",
    GITHUB_OAUTH_CLIENT_SECRET: "client-secret-x",
    GITHUB_OAUTH_BASE_URL: fake.base,
    GITHUB_API_URL: fake.base,
  });
  orgA = scratch.config.default_org_id;
  await scratch.insertOrg("globex-t27");
  slugA = (await rows<{ slug: string }>("SELECT slug FROM orgs WHERE id = $1", [orgA]))[0]?.slug ?? "";
  const log = createLogger("gitai", "debug", {
    write(chunk: string): void {
      logLines.push(chunk);
    },
  });
  const make = async (stores: typeof scratch.stores): Promise<FastifyInstance> => {
    const built = await createApp(createAppState({ ...stores, log }));
    github_link.routes(built);
    await built.ready();
    return built;
  };
  app = await make(scratch.stores);
  unconfigured = await make({
    ...scratch.stores,
    config: { ...scratch.config, github_oauth_client_id: null, github_oauth_client_secret: new Secret("x") },
  });
});

afterAll(async () => {
  await app.close();
  await unconfigured.close();
  await fake.stop();
  await scratch.drop();
});

beforeEach(async () => {
  scratch.stores.test_clock?.set(NOW);
  fake.seen = [];
  fake.codes = {};
  await scratch.owner.query("DELETE FROM oauth_link_states");
  await scratch.owner.query("DELETE FROM github_accounts");
  await scratch.owner.query("DELETE FROM audit_log");
});

describe("start", () => {
  it("link_flow_happy_path start (GH-037): a hashed single-use state bound to the person, 302 to GitHub", async () => {
    const alice = await member(slugA);
    const res = await get("/v1/github/link/start", alice);
    expect(res.statusCode).toBe(302);
    const to = new URL(String(res.headers.location));
    expect(`${to.origin}${to.pathname}`).toBe(`${fake.base}/login/oauth/authorize`);
    expect(to.searchParams.get("client_id")).toBe("client-x");
    expect(to.searchParams.get("redirect_uri")).toBe("https://gitai.localtest.me/v1/github/link/callback");
    const state = to.searchParams.get("state") ?? "";
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await rows<{ state_hash: string; person_id: string; provider: string; expires_at: Date }>(
      "SELECT * FROM oauth_link_states",
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.state_hash).toBe(sha256(state));
    expect(stored[0]?.state_hash).not.toBe(state);
    expect(stored[0]?.person_id).toBe(alice.id);
    expect(stored[0]?.provider).toBe("github");
    expect(stored[0]?.expires_at.getTime()).toBe(NOW.getTime() + 10 * 60_000);
  });

  it("each start gets a fresh state, and expired states are dropped", async () => {
    const alice = await member(slugA);
    const a = await start(alice);
    const b = await start(alice);
    expect(a).not.toBe(b);
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 11 * 60_000));
    await start(alice);
    expect(await rows("SELECT 1 FROM oauth_link_states")).toHaveLength(1);
  });

  it("needs a session, refuses a pending person, and a deployment without OAuth settings answers 409", async () => {
    const res = await get("/v1/github/link/start", null);
    expect(res.statusCode).toBe(401);
    const pending = await signIn(scratch.stores, {
      email: uniqueEmail("pend"),
      orgs: [],
      pending_org: slugA,
    });
    const p = await get("/v1/github/link/start", pending);
    expect(p.statusCode).toBe(403);
    expect(p.json<{ error: { code: string } }>().error.code).toBe("pending_approval");
    const alice = await member(slugA);
    const off = await get("/v1/github/link/start", alice, {}, unconfigured);
    expect(off.statusCode).toBe(409);
    expect(await rows("SELECT 1 FROM oauth_link_states")).toHaveLength(0);
  });

  it("works for a person of two orgs whichever org the page is in: the link is deployment-wide", async () => {
    const alice = await signIn(scratch.stores, {
      email: uniqueEmail("two"),
      orgs: [
        { slug: slugA, role: "member" },
        { slug: "globex-t27", role: "member" },
      ],
    });
    for (const slug of [slugA, "globex-t27"]) {
      const res = await get("/v1/github/link/start", alice, { "x-gitai-org": slug });
      expect(res.statusCode, slug).toBe(302);
    }
  });
});

describe("callback", () => {
  it("link_flow_happy_path (GH-037): user 77 is linked as user_oauth, the state is spent, the token is not kept", async () => {
    const alice = await member(slugA);
    fake.codes.c77 = { id: 77, login: "alice-gh" };
    const state = await start(alice);
    const res = await callback(alice, `code=c77&state=${state}`);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/me?github=linked");
    const a = await account(77);
    expect(a?.person_id).toBe(alice.id);
    expect(a?.link_source).toBe("user_oauth");
    expect(a?.login).toBe("alice-gh");
    expect(await rows("SELECT 1 FROM oauth_link_states")).toHaveLength(0);
    const exchange = fake.seen.find((s) => s.path === "/login/oauth/access_token");
    expect(exchange?.form).toEqual({
      client_id: "client-x",
      client_secret: "client-secret-x",
      code: "c77",
      redirect_uri: "https://gitai.localtest.me/v1/github/link/callback",
    });
    expect(fake.seen.find((s) => s.path === "/user")?.authorization).toBe("Bearer gho_secret_c77");
    const audits = await rows<{ action: string }>("SELECT action FROM audit_log");
    expect(audits.map((r) => r.action)).toEqual(["github_link"]);
    // no GitHub user token anywhere: not in the database, not in the log (DoD)
    const dump = JSON.stringify([
      await rows("SELECT * FROM github_accounts"),
      await rows("SELECT * FROM audit_log"),
      await rows("SELECT * FROM oauth_link_states"),
    ]);
    expect(dump).not.toContain("gho_");
    expect(logLines.join("\n")).not.toContain("gho_");
    expect(logLines.join("\n")).not.toContain("client-secret-x");
    expect(logLines.join("\n")).not.toContain(state);
  });

  it("link_flow_bad_state (GH-037): unknown, missing, replayed and expired states are 400 and link nothing", async () => {
    const alice = await member(slugA);
    fake.codes.c78 = { id: 78, login: "alice-gh" };
    let res = await callback(alice, `code=c78&state=${"x".repeat(43)}`);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe("invalid_request");
    res = await callback(alice, "code=c78");
    expect(res.statusCode).toBe(400);
    const spent = await start(alice);
    expect((await callback(alice, `code=c78&state=${spent}`)).statusCode).toBe(302);
    expect((await callback(alice, `code=c78&state=${spent}`)).statusCode).toBe(400);
    const late = await start(alice);
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 11 * 60_000));
    res = await callback(alice, `code=c78&state=${late}`);
    expect(res.statusCode).toBe(400);
    expect(await rows("SELECT 1 FROM github_accounts WHERE github_user_id = 79")).toHaveLength(0);
    expect(await rows("SELECT 1 FROM oauth_link_states")).toHaveLength(0);
  });

  it("an expired state links nothing and never calls GitHub", async () => {
    const alice = await member(slugA);
    fake.codes.c79 = { id: 79, login: "alice-gh" };
    const state = await start(alice);
    scratch.stores.test_clock?.set(new Date(NOW.getTime() + 10 * 60_000));
    expect((await callback(alice, `code=c79&state=${state}`)).statusCode).toBe(400);
    expect(await account(79)).toBeUndefined();
    expect(fake.seen).toHaveLength(0);
  });

  it("a state started by another person is refused (login CSRF) and is spent", async () => {
    const alice = await member(slugA);
    const mallory = await member(slugA);
    fake.codes.c80 = { id: 80, login: "mallory-gh" };
    const theirs = await start(mallory);
    const res = await callback(alice, `code=c80&state=${theirs}`);
    expect(res.statusCode).toBe(400);
    expect(await account(80)).toBeUndefined();
    expect((await callback(mallory, `code=c80&state=${theirs}`)).statusCode).toBe(400);
    expect(fake.seen).toHaveLength(0);
  });

  it("needs the session: no cookie is 401, a pending person 403, a deactivated person is refused", async () => {
    const alice = await member(slugA);
    fake.codes.c81 = { id: 81, login: "alice-gh" };
    const state = await start(alice);
    expect((await callback(null, `code=c81&state=${state}`)).statusCode).toBe(401);
    const pending = await signIn(scratch.stores, {
      email: uniqueEmail("pend"),
      orgs: [],
      pending_org: slugA,
    });
    expect((await callback(pending, `code=c81&state=${state}`)).statusCode).toBe(403);
    await scratch.owner.query("UPDATE people SET active = false WHERE id = $1", [alice.id]);
    const res = await callback(alice, `code=c81&state=${state}`);
    expect(res.statusCode).toBe(401);
    expect(await account(81)).toBeUndefined();
  });

  it("link_flow_conflict: an account linked by SAML or an admin to someone else is not taken (reason=conflict)", async () => {
    const alice = await member(slugA);
    const carol = await member(slugA);
    for (const [id, source] of [
      [90, "saml"],
      [91, "manual"],
      [92, "user_oauth"],
    ] as const) {
      await scratch.owner.query(
        "INSERT INTO github_accounts (github_user_id, login, person_id, link_source, linked_at) VALUES ($1, $2, $3, $4, now())",
        [id, `acct-${String(id)}`, carol.id, source],
      );
      fake.codes[`c${String(id)}`] = { id, login: `acct-${String(id)}` };
      const state = await start(alice);
      const res = await callback(alice, `code=c${String(id)}&state=${state}`);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location, source).toBe("/me?github=error&reason=conflict");
      const a = await account(id);
      expect(a?.person_id).toBe(carol.id);
      expect(a?.link_source).toBe(source);
    }
    const conflicts = await rows<{ target: string }>(
      "SELECT target FROM audit_log WHERE action = 'identity_conflict'",
    );
    expect(conflicts.map((r) => r.target).sort()).toEqual(["90", "91", "92"]);
  });

  it("a stronger source for the same person is kept, and a weaker link to someone else is replaced", async () => {
    const alice = await member(slugA);
    const carol = await member(slugA);
    await scratch.owner.query(
      "INSERT INTO github_accounts (github_user_id, login, person_id, link_source, linked_at) VALUES (93, 'mine', $1, 'saml', now()), (94, 'weak', $2, 'commit_email', now())",
      [alice.id, carol.id],
    );
    fake.codes.c93 = { id: 93, login: "mine" };
    fake.codes.c94 = { id: 94, login: "weak" };
    for (const code of ["c93", "c94"]) {
      const res = await callback(alice, `code=${code}&state=${await start(alice)}`);
      expect(res.headers.location, code).toBe("/me?github=linked");
    }
    expect((await account(93))?.link_source).toBe("saml");
    const replaced = await account(94);
    expect(replaced?.person_id).toBe(alice.id);
    expect(replaced?.link_source).toBe("user_oauth");
    expect(await rows("SELECT 1 FROM audit_log WHERE action = 'identity_relink'")).toHaveLength(1);
  });

  it("github_errors: a refused code, a failing /user call, a denial and a bot all end at reason=github and link nothing", async () => {
    const alice = await member(slugA);
    fake.codes.bad = "denied";
    fake.codes.nouser = "no_user";
    fake.codes.bot = { id: 95, login: "dependabot[bot]" };
    for (const code of ["bad", "nouser", "bot"]) {
      const res = await callback(alice, `code=${code}&state=${await start(alice)}`);
      expect(res.headers.location, code).toBe("/me?github=error&reason=github");
    }
    const denied = await callback(alice, `error=access_denied&state=${await start(alice)}`);
    expect(denied.headers.location).toBe("/me?github=error&reason=github");
    expect(await rows("SELECT 1 FROM github_accounts")).toHaveLength(0);
    expect(await rows("SELECT 1 FROM oauth_link_states")).toHaveLength(0);
  });

  it("idempotent: linking the same account twice changes no row the second time", async () => {
    const alice = await member(slugA);
    fake.codes.c96 = { id: 96, login: "alice-gh" };
    await callback(alice, `code=c96&state=${await start(alice)}`);
    const first = await account(96);
    await callback(alice, `code=c96&state=${await start(alice)}`);
    const second = await account(96);
    expect(second).toEqual(first);
    expect(await rows("SELECT 1 FROM github_accounts")).toHaveLength(1);
  });

  it("a rename on GitHub updates the login of a link and keeps its source", async () => {
    const alice = await member(slugA);
    await scratch.owner.query(
      "INSERT INTO github_accounts (github_user_id, login, person_id, link_source, linked_at) VALUES (97, 'old', $1, 'saml', now())",
      [alice.id],
    );
    fake.codes.c97 = { id: 97, login: "new" };
    await callback(alice, `code=c97&state=${await start(alice)}`);
    const a = await account(97);
    expect(a?.login).toBe("new");
    expect(a?.link_source).toBe("saml");
  });
});

describe("review fixes", () => {
  it("R7: a person holds at most 20 live states; the oldest is dropped first", async () => {
    const alice = await member(slugA);
    fake.codes.c100 = { id: 100, login: "alice-gh" };
    const states: string[] = [];
    for (let i = 0; i < 25; i++) {
      states.push(await start(alice));
    }
    const live = await rows<{ state_hash: string }>(
      "SELECT state_hash FROM oauth_link_states WHERE person_id = $1",
      [alice.id],
    );
    expect(live).toHaveLength(20);
    expect(live.map((r) => r.state_hash).sort()).toEqual(states.slice(5).map(sha256).sort());
    expect((await callback(alice, `code=c100&state=${states[0] ?? ""}`)).statusCode).toBe(400);
    expect((await callback(alice, `code=c100&state=${states[24] ?? ""}`)).headers.location).toBe(
      "/me?github=linked",
    );
  });

  it("R6: a successful link queues one identity_sync commit_correlation job, deduplicated", async () => {
    await scratch.owner.query("DELETE FROM jobs WHERE kind = 'identity_sync'");
    const alice = await member(slugA);
    fake.codes.c101 = { id: 101, login: "alice-gh" };
    fake.codes.c102 = { id: 102, login: "alice-2" };
    await callback(alice, `code=c101&state=${await start(alice)}`);
    await callback(alice, `code=c102&state=${await start(alice)}`);
    const queued = await rows<{ dedupe_key: string; org_id: string }>(
      "SELECT dedupe_key, org_id FROM jobs WHERE kind = 'identity_sync'",
    );
    expect(queued).toEqual([{ dedupe_key: "identity:commit_correlation", org_id: orgA }]);
    // no job for a refused link
    await scratch.owner.query("DELETE FROM jobs WHERE kind = 'identity_sync'");
    const carol = await member(slugA);
    await scratch.owner.query(
      "INSERT INTO github_accounts (github_user_id, login, person_id, link_source, linked_at) VALUES (103, 'held', $1, 'saml', now())",
      [carol.id],
    );
    fake.codes.c103 = { id: 103, login: "held" };
    await callback(alice, `code=c103&state=${await start(alice)}`);
    expect(await rows("SELECT 1 FROM jobs WHERE kind = 'identity_sync'")).toHaveLength(0);
  });
});
