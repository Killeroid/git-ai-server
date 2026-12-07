// T22 tests of the GitHub client against an in-process fake GitHub (plain http on 127.0.0.1, no Docker needed except
// for `installationForRepo`). Implements GH-027 (rate limits), GH-028 (installation token caching) and GH-029
// (configurable endpoints).
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { AppError, newId, TestClock } from "@gitai/core";
import { jwtVerify } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GithubClient, GhError, installationForRepo } from "../src/github/index.js";
import { createTestEnv, type TestEnv } from "./support.js";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Sent as is instead of JSON. */
  raw?: string;
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const NOW = new Date("2026-12-02T10:00:00Z");
const INSTALLATION = 7001;
const TOKEN_PATH = `/app/installations/${String(INSTALLATION)}/access_tokens`;

class FakeGithub {
  readonly seen: Seen[] = [];
  /** Answers every request that is not a token request. */
  rest: (req: Seen) => Reply = () => ({ status: 200, body: {} });
  /** Seconds the issued token lives (from the clock). */
  token_ttl_s = 3600;
  tokens_issued = 0;
  readonly #server: Server;
  base = "";

  constructor(private readonly clock: TestClock) {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const seen: Seen = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        this.seen.push(seen);
        let reply: Reply;
        if (seen.method === "POST" && seen.url === TOKEN_PATH) {
          this.tokens_issued += 1;
          const expires = new Date(this.clock.now().getTime() + this.token_ttl_s * 1000);
          reply = {
            status: 201,
            body: { token: `ghs_test${String(this.tokens_issued)}`, expires_at: expires.toISOString() },
          };
        } else {
          reply = this.rest(seen);
        }
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
        res.end(reply.raw ?? (reply.body === undefined ? "" : JSON.stringify(reply.body)));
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
  tokenRequests(): Seen[] {
    return this.seen.filter((s) => s.method === "POST" && s.url === TOKEN_PATH);
  }
}

const clock = new TestClock();
const fake = new FakeGithub(clock);

function newClient(key: string = PEM): GithubClient {
  return new GithubClient({
    app_id: "4242",
    private_key_pem: key,
    api_base_url: fake.base,
    graphql_url: `${fake.base}/graphql`,
    git_url_template: "file:///remotes/{full_name}.git",
    clock,
  });
}

beforeAll(async () => {
  clock.set(NOW);
  await fake.start();
});
afterAll(async () => {
  await fake.stop();
});
afterEach(() => {
  clock.set(NOW);
  fake.seen.length = 0;
  fake.tokens_issued = 0;
  fake.token_ttl_s = 3600;
  fake.rest = () => ({ status: 200, body: {} });
});
function fresh(): GithubClient {
  return newClient();
}

async function failure(p: Promise<unknown>): Promise<GhError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GhError) {
      return e;
    }
    throw e;
  }
  throw AppError.internal("expected the call to fail");
}

describe("installation tokens (GH-028)", () => {
  it("installation_token_cached: two calls, one POST to /access_tokens", async () => {
    const c = fresh();
    await c.get(INSTALLATION, "/repos/acme/alpha");
    clock.set(new Date(NOW.getTime() + 60_000));
    await c.get(INSTALLATION, "/repos/acme/alpha");
    expect(fake.tokenRequests()).toHaveLength(1);
    const rest = fake.seen.filter((s) => s.method === "GET");
    expect(rest).toHaveLength(2);
    expect(rest[0]?.headers.authorization).toBe("token ghs_test1");
  });

  it("sends an App JWT (RS256, iss = app id, iat now-60, exp now+540) and the GitHub headers", async () => {
    const c = fresh();
    await c.get(INSTALLATION, "/repos/acme/alpha");
    const req = fake.tokenRequests()[0];
    const auth = req?.headers.authorization ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    const { payload } = await jwtVerify(auth.slice("Bearer ".length), publicKey, {
      issuer: "4242",
      currentDate: NOW,
    });
    expect(payload.iat).toBe(NOW.getTime() / 1000 - 60);
    expect(payload.exp).toBe(NOW.getTime() / 1000 + 540);
    expect(req?.headers.accept).toBe("application/vnd.github+json");
    expect(req?.headers["x-github-api-version"]).toBe("2022-11-28");
    expect(req?.headers["user-agent"]).toBe("gitai-teams");
  });

  it("installation_token_refreshed_near_expiry: a token that expires in 4 minutes is replaced", async () => {
    fake.token_ttl_s = 4 * 60;
    const c = fresh();
    await c.get(INSTALLATION, "/repos/acme/alpha");
    await c.get(INSTALLATION, "/repos/acme/alpha");
    expect(fake.tokenRequests()).toHaveLength(2);
  });

  it("a token is reused until 5 minutes before it expires, then replaced (injected clock)", async () => {
    const c = fresh(); // lives 60 min
    await c.get(INSTALLATION, "/repos/acme/alpha");
    clock.set(new Date(NOW.getTime() + 54 * 60_000));
    await c.get(INSTALLATION, "/repos/acme/alpha");
    expect(fake.tokenRequests()).toHaveLength(1);
    clock.set(new Date(NOW.getTime() + 56 * 60_000));
    await c.get(INSTALLATION, "/repos/acme/alpha");
    expect(fake.tokenRequests()).toHaveLength(2);
  });

  it("concurrent callers for one installation share one token request", async () => {
    const c = fresh();
    const tokens = await Promise.all([1, 2, 3, 4].map(() => c.installationToken(INSTALLATION)));
    expect(new Set(tokens).size).toBe(1);
    expect(fake.tokenRequests()).toHaveLength(1);
  });

  it("a 401 on a call drops the cached token", async () => {
    const c = fresh();
    fake.rest = () => ({ status: 401, body: { message: "Bad credentials" } });
    expect((await failure(c.get(INSTALLATION, "/repos/acme/alpha"))).kind).toBe("unauthorized");
    fake.rest = () => ({ status: 200, body: {} });
    await c.get(INSTALLATION, "/repos/acme/alpha");
    expect(fake.tokenRequests()).toHaveLength(2);
  });

  it("an unknown installation is not_found", async () => {
    const c = fresh();
    fake.rest = () => ({ status: 404, body: { message: "Not Found" } });
    const e = await failure(c.get(9999, "/repos/acme/alpha"));
    expect(e.kind).toBe("not_found");
  });
});

describe("pagination", () => {
  function pages(sizes: number[]): void {
    fake.rest = (req) => {
      const url = new URL(req.url, fake.base);
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = sizes[page - 1] ?? 0;
      const items = Array.from({ length: size }, (_, i) => ({ n: (page - 1) * 100 + i }));
      const next =
        page < sizes.length
          ? `<${fake.base}${url.pathname}?per_page=100&page=${String(page + 1)}>; rel="next"`
          : "";
      return {
        status: 200,
        headers: next === "" ? {} : { link: `${next}, <${fake.base}/x?page=9>; rel="last"` },
        body: items,
      };
    };
  }

  it("paginate_follows_link_header: 100 + 100 + 7 items give 207", async () => {
    pages([100, 100, 7]);
    const c = fresh();
    const all = await c.paginate(INSTALLATION, "/repos/acme/alpha/pulls");
    expect(all).toHaveLength(207);
    const gets = fake.seen.filter((s) => s.method === "GET");
    expect(gets).toHaveLength(3);
    expect(gets[0]?.url).toBe("/repos/acme/alpha/pulls?per_page=100");
  });

  it("adds per_page=100 with & after an existing query and keeps a given per_page", async () => {
    const c = fresh();
    await c.getPage(INSTALLATION, "/repos/acme/alpha/pulls?state=all");
    await c.getPage(INSTALLATION, "/repos/acme/alpha/pulls?per_page=30");
    const gets = fake.seen.filter((s) => s.method === "GET").map((s) => s.url);
    expect(gets).toEqual([
      "/repos/acme/alpha/pulls?state=all&per_page=100",
      "/repos/acme/alpha/pulls?per_page=30",
    ]);
  });

  it("get_page_returns_next_and_rate", async () => {
    fake.rest = () => ({
      status: 200,
      headers: {
        link: `<${fake.base}/p?page=2>; rel="next"`,
        "x-ratelimit-remaining": "42",
        "x-ratelimit-reset": String(NOW.getTime() / 1000 + 600),
      },
      body: [1, 2],
    });
    const c = fresh();
    const page = await c.getPage(INSTALLATION, "/p");
    expect(page.body).toEqual([1, 2]);
    expect(page.next).toBe(`${fake.base}/p?page=2`);
    expect(page.rate_remaining).toBe(42);
    expect(page.rate_reset).toEqual(new Date(NOW.getTime() + 600_000));
  });

  it("never sends the token to a Link on another host", async () => {
    fake.rest = () => ({
      status: 200,
      headers: { link: '<https://evil.example/steal>; rel="next"' },
      body: [1],
    });
    const c = fresh();
    const e = await failure(c.paginate(INSTALLATION, "/p"));
    expect(e.kind).toBe("other");
    expect(fake.seen.every((s) => !s.url.includes("evil"))).toBe(true);
  });

  it("a page that is not an array is an error for paginate", async () => {
    fake.rest = () => ({ status: 200, body: { total_count: 0, check_runs: [] } });
    const c = fresh();
    expect((await failure(c.paginate(INSTALLATION, "/runs"))).kind).toBe("other");
  });
});

describe("status mapping and rate limits (GH-027)", () => {
  it("rate_limit_maps_to_retry: 403 with remaining 0 and a reset 120 s away", async () => {
    fake.rest = () => ({
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW.getTime() / 1000 + 120) },
      body: { message: "API rate limit exceeded" },
    });
    const c = fresh();
    const e = await failure(c.get(INSTALLATION, "/repos/acme/alpha"));
    expect(e.kind).toBe("rate_limited");
    expect(e.status).toBe(403);
    expect(e.retry_at).toEqual(new Date(NOW.getTime() + 120_000));
    expect(e.intoOutcome(NOW, 0)).toMatchObject({ kind: "retry", after_ms: 120_000 });
  });

  it("429 with retry-after 30 is rate_limited, retry 30 s later", async () => {
    fake.rest = () => ({ status: 429, headers: { "retry-after": "30" }, body: {} });
    const c = fresh();
    const e = await failure(c.get(INSTALLATION, "/repos/acme/alpha"));
    expect(e.kind).toBe("rate_limited");
    expect(e.retry_at).toEqual(new Date(NOW.getTime() + 30_000));
    expect(e.intoOutcome(NOW, 0)).toMatchObject({ kind: "retry", after_ms: 30_000 });
  });

  it("other statuses: 403 forbidden, 404 not_found, 500 server, 422 other", async () => {
    const c = fresh();
    const kinds: [number, string][] = [
      [403, "forbidden"],
      [404, "not_found"],
      [502, "server"],
      [422, "other"],
      [429, "other"],
    ];
    for (const [status, kind] of kinds) {
      fake.rest = () => ({ status, body: { message: "m" } });
      const e = await failure(c.get(INSTALLATION, "/x"));
      expect([status, e.kind, e.status]).toEqual([status, kind, status]);
    }
  });

  it("a reply that is not JSON is kind other with no status; an empty 200 body is null", async () => {
    const c = fresh();
    fake.rest = () => ({ status: 200, raw: "<html>nope</html>" });
    const e = await failure(c.get(INSTALLATION, "/x"));
    expect([e.kind, e.status]).toEqual(["other", null]);
    fake.rest = () => ({ status: 200 });
    expect(await c.get(INSTALLATION, "/x")).toBeNull();
  });

  it("a connection error is kind other with no status", async () => {
    const dead = new GithubClient({
      app_id: "4242",
      private_key_pem: PEM,
      api_base_url: "http://127.0.0.1:1",
      graphql_url: "http://127.0.0.1:1/graphql",
      git_url_template: "x",
      clock,
    });
    const e = await failure(dead.get(INSTALLATION, "/x"));
    expect([e.kind, e.status]).toEqual(["other", null]);
  });

  it("a bad private key is not_configured, and never echoed", async () => {
    // built from parts so the source holds no PEM-shaped literal for the secret scanner to flag
    const dashes = "-----";
    const c = newClient(
      `${dashes}BEGIN PRIVATE KEY${dashes}\nSECRET-MARKER\n${dashes}END PRIVATE KEY${dashes}`,
    );
    const e = await failure(c.installationToken(INSTALLATION));
    expect(e.kind).toBe("not_configured");
    expect(e.message).not.toContain("SECRET-MARKER");
  });
});

describe("graphql", () => {
  it("graphql_errors_are_errors: 200 with an errors array is GhError other, status 200", async () => {
    fake.rest = () => ({ status: 200, body: { errors: [{ message: "x" }] } });
    const c = fresh();
    const e = await failure(c.graphql("ghs_tok", "query { viewer { login } }", {}));
    expect([e.kind, e.status]).toEqual(["other", 200]);
    expect(e.message).toContain('"message":"x"');
    expect(e.message).not.toContain("ghs_tok");
  });

  it("posts query and variables with a bearer token and returns data", async () => {
    fake.rest = () => ({ status: 200, body: { data: { viewer: { login: "bot" } } } });
    const c = fresh();
    const data = await c.graphql("ghs_tok", "query($a: Int) { viewer { login } }", { a: 1 });
    expect(data).toEqual({ viewer: { login: "bot" } });
    const req = fake.seen[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/graphql");
    expect(req?.headers.authorization).toBe("bearer ghs_tok");
    expect(JSON.parse(req?.body ?? "")).toEqual({
      query: "query($a: Int) { viewer { login } }",
      variables: { a: 1 },
    });
  });
});

describe("malformed input", () => {
  it("a malformed path or URL is GhError other, not a TypeError", async () => {
    const c = fresh();
    for (const bad of ["repos/acme/alpha", "http://[bad", "not a url"]) {
      const e = await failure(c.get(INSTALLATION, bad));
      expect(e.kind, bad).toBe("other");
    }
    const e = await failure(c.getPage(INSTALLATION, "http://[bad"));
    expect(e.kind).toBe("other");
  });

  it("a graphql reply that is not a JSON object is GhError other", async () => {
    const c = fresh();
    for (const raw of ["[1]", '"text"', "", "42"]) {
      fake.rest = () => ({ status: 200, raw });
      const e = await failure(c.graphql("ghs_tok", "query { x }", {}));
      expect([e.kind, e.status], raw).toEqual(["other", 200]);
    }
  });
});

describe("cloneUrl and endpoints (GH-029)", () => {
  it("uses the configured template and API base", () => {
    expect(fresh().cloneUrl("acme/alpha", "tok")).toBe("file:///remotes/acme/alpha.git");
  });
});

describe("installationForRepo (needs Postgres)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
  });
  afterAll(async () => {
    await env.drop();
  });

  it("returns the installation id and full name, scoped to the org, and not_found otherwise", async () => {
    const orgA = newId();
    const orgB = newId();
    for (const [id, slug] of [
      [orgA, "ifr-a"],
      [orgB, "ifr-b"],
    ] as const) {
      await env.owner.insertInto("orgs").values({ id, name: slug, slug }).execute();
    }
    const inst = newId();
    const repo = newId();
    await env.owner
      .insertInto("git_installations")
      .values({ id: inst, org_id: orgA, provider: "github", external_id: "7001", account_login: "acme" })
      .execute();
    await env.owner
      .insertInto("repos")
      .values({
        id: repo,
        org_id: orgA,
        installation_id: inst,
        provider: "github",
        external_id: "1001",
        full_name: "acme/alpha",
        url_normalized: "https://github.com/acme/alpha",
        url_key: "https://github.com/acme/alpha",
      })
      .execute();
    expect(await installationForRepo(env.stores, orgA, repo)).toEqual([7001, "acme/alpha"]);
    await expect(installationForRepo(env.stores, orgB, repo)).rejects.toMatchObject({ kind: "not_found" });
    await expect(installationForRepo(env.stores, orgA, newId())).rejects.toBeInstanceOf(AppError);
  });
});
