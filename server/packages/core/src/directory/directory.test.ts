// T10 unit tests (no Docker): return_to handling, state hashing, the token error mapping, the role rule, the parent
// rule and the Graph client over a fake `fetch`.
import { createHash } from "node:crypto";
import * as client from "openid-client";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { AppError } from "../error.js";
import { GraphClient } from "./graph.js";
import { allowedAlgorithms, classifyGrantError, hashState, sanitizeReturnTo } from "./oidc.js";
import { computeParents, roleOf, withLock } from "./sync.js";

describe("return_to (IDN-001)", () => {
  it("accepts only same-origin paths", () => {
    expect(sanitizeReturnTo("/repos")).toBe("/repos");
    expect(sanitizeReturnTo("/o/acme/repos?x=1#y")).toBe("/o/acme/repos?x=1#y");
    for (const bad of [
      "//evil.com",
      "/\\evil.com",
      "https://evil.com",
      "evil",
      "",
      "/a\nb",
      "/a\u0000b",
      undefined,
      null,
    ]) {
      expect(sanitizeReturnTo(bad)).toBe("/");
    }
    expect(sanitizeReturnTo(`/${"a".repeat(3000)}`)).toBe("/");
  });
});

describe("login state (IDN-001)", () => {
  it("stores the sha256 hex of the state value", () => {
    expect(hashState("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
    expect(hashState("abc")).toMatch(/^[0-9a-f]{64}$/);
  });
});

function clientError(code?: string): client.ClientError {
  const e = new client.ClientError("x");
  if (code !== undefined) {
    e.code = code;
  }
  return e;
}

describe("token error mapping (IDN-001)", () => {
  it("maps claim, signature and response-shape errors to id_token_invalid and the rest to token_exchange_failed", () => {
    for (const code of [
      "OAUTH_JWT_CLAIM_COMPARISON_FAILED",
      "OAUTH_JWT_TIMESTAMP_CHECK_FAILED",
      "OAUTH_KEY_SELECTION_FAILED",
      "OAUTH_INVALID_RESPONSE",
    ]) {
      expect(classifyGrantError(clientError(code))).toBe("id_token_invalid");
    }
    expect(classifyGrantError(clientError("OAUTH_RESPONSE_BODY_ERROR"))).toBe("token_exchange_failed");
    expect(classifyGrantError(clientError())).toBe("token_exchange_failed");
    expect(classifyGrantError(new TypeError("fetch failed"))).toBe("token_exchange_failed");
  });
});

describe("role rule (IDN-004)", () => {
  it("is admin, else manager, else member, over transitive group ids", () => {
    expect(roleOf(new Set(["a", "m"]), "a", "m")).toBe("admin");
    expect(roleOf(new Set(["m"]), "a", "m")).toBe("manager");
    expect(roleOf(new Set(["x"]), "a", "m")).toBe("member");
    expect(roleOf(new Set(["a"]), null, null)).toBe("member");
  });
});

describe("team parents (IDN-005)", () => {
  const t = (id: string, name = id): { id: string; name: string } => ({ id, name });

  it("picks the lowest name and reports several parents", () => {
    const r = computeParents({
      teams: [t("c", "child"), t("z", "zeta"), t("b", "beta")],
      candidates: new Map([["c", ["z", "b"]]]),
      fixed: new Map(),
    });
    expect(r.parents.get("c")).toBe("b");
    expect(r.multiple).toEqual(["c"]);
    expect(r.parents.get("z")).toBeNull();
  });

  it("drops the edge that closes a cycle", () => {
    const r = computeParents({
      teams: [t("a"), t("b")],
      candidates: new Map([
        ["a", ["b"]],
        ["b", ["a"]],
      ]),
      fixed: new Map(),
    });
    expect(r.parents.get("a")).toBe("b");
    expect(r.parents.get("b")).toBeNull();
    expect(r.cycle).toEqual(["b"]);
  });

  it("detects longer cycles and ignores a self edge", () => {
    const r = computeParents({
      teams: [t("a"), t("b"), t("c")],
      candidates: new Map([
        ["a", ["c"]],
        ["b", ["a"]],
        ["c", ["b", "c"]],
      ]),
      fixed: new Map(),
    });
    expect([...r.parents.values()].filter((p) => p === null)).toHaveLength(1);
  });

  it("treats a fixed (admin) parent as an edge and never recomputes it", () => {
    const r = computeParents({
      teams: [t("a"), t("b")],
      candidates: new Map([
        ["a", ["b"]],
        ["b", ["a"]],
      ]),
      fixed: new Map([
        ["a", null],
        ["b", null],
      ]),
    });
    expect(r.parents.size).toBe(0);
    // b is fixed under a: a's candidate b would close a cycle
    const r2 = computeParents({
      teams: [t("a"), t("b")],
      candidates: new Map([["a", ["b"]]]),
      fixed: new Map([["b", "a"]]),
    });
    expect(r2.parents.get("a")).toBeNull();
    expect(r2.cycle).toEqual(["a"]);
  });
});

function fakeFetch(handler: (url: string, init: RequestInit | undefined) => Response): {
  fetch: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    fetch: (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      return Promise.resolve(handler(url, init));
    },
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function graphWith(handler: (url: string, init: RequestInit | undefined) => Response): {
  g: GraphClient;
  calls: string[];
  slept: number[];
} {
  const slept: number[] = [];
  const f = fakeFetch((url, init) => {
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({ token_endpoint: "https://login.example/token" });
    }
    if (url === "https://login.example/token") {
      return json({ access_token: "tok", expires_in: 3600 });
    }
    return handler(url, init);
  });
  const g = new GraphClient({
    base_url: "https://graph.example/v1.0",
    authority: "https://login.example/t/v2.0",
    client_id: "c",
    secret: "s",
    fetch: f.fetch,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
  return { g, calls: f.calls, slept };
}

describe("GraphClient (IDN-006)", () => {
  it("is null without ENTRA_* and built from the config with it", () => {
    const base = {
      APP_ENV: "dev",
      PUBLIC_BASE_URL: "https://gitai.localtest.me",
      ORG_ID: "01920000-0000-7000-8000-000000000001",
      ORG_NAME: "Acme",
      DATABASE_URL: "postgres://u:p@localhost/db",
      CLICKHOUSE_URL: "http://localhost:8123",
      CLICKHOUSE_USER: "u",
      CLICKHOUSE_PASSWORD: "p",
      CLICKHOUSE_PG_USER: "u",
      CLICKHOUSE_PG_PASSWORD: "p",
      BLOB_CONNECTION_STRING: "UseDevelopmentStorage=true",
      SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(GraphClient.fromConfig(loadConfig(base))).toBeNull();
    const withEntra = loadConfig({
      ...base,
      ENTRA_TENANT_ID: "t",
      ENTRA_CLIENT_ID: "c",
      ENTRA_CLIENT_SECRET: "s",
    });
    expect(GraphClient.fromConfig(withEntra)).toBeInstanceOf(GraphClient);
  });

  it("caches the app token and sends it as a bearer", async () => {
    let seen: string | null = null;
    const { g, calls } = graphWith((_url, init) => {
      seen = new Headers(init?.headers).get("authorization");
      return json({ value: [] });
    });
    await g.transitiveGroupIds("o1");
    await g.transitiveGroupIds("o2");
    expect(seen).toBe("Bearer tok");
    expect(calls.filter((c) => c === "https://login.example/token")).toHaveLength(1);
  });

  it("follows nextLink pages and refuses a link to another origin", async () => {
    const { g } = graphWith((url) =>
      url.includes("page=2")
        ? json({ value: [{ id: "g2" }] })
        : json({ value: [{ id: "g1" }], "@odata.nextLink": "https://graph.example/v1.0/next?page=2" }),
    );
    expect(await g.transitiveGroupIds("o1")).toEqual(["g1", "g2"]);
    const evil = graphWith(() => json({ value: [], "@odata.nextLink": "https://evil.example/steal" }));
    await expect(evil.g.transitiveGroupIds("o1")).rejects.toBeInstanceOf(AppError);
  });

  it("retries 429 and 503 with Retry-After (default 10 s) at most three times", async () => {
    let n = 0;
    const ok = graphWith(() => {
      n += 1;
      return n < 3 ? json({}, 429, { "retry-after": "2" }) : json({ value: [{ id: "g" }] });
    });
    expect(await ok.g.transitiveGroupIds("o")).toEqual(["g"]);
    expect(ok.slept).toEqual([2000, 2000]);
    const down = graphWith(() => json({}, 503));
    await expect(down.g.transitiveGroupIds("o")).rejects.toBeInstanceOf(AppError);
    expect(down.slept).toEqual([10_000, 10_000, 10_000]);
  });

  it("reads users, treats 404 as not found, and filters groups by prefix with ConsistencyLevel", async () => {
    let level: string | null = null;
    const { g } = graphWith((url, init) => {
      if (url.includes("/users/gone")) {
        return json({}, 404);
      }
      if (url.includes("/users/o1")) {
        return json({
          id: "o1",
          mail: null,
          userPrincipalName: "Ada@Example.com",
          displayName: "Ada",
          accountEnabled: false,
        });
      }
      level = new Headers(init?.headers).get("consistencylevel");
      return json({
        value: [
          { id: "a", displayName: "eng-team-a" },
          { id: "b", displayName: "other" },
        ],
      });
    });
    expect(await g.user("o1")).toEqual({
      oid: "o1",
      email: "ada@example.com",
      display_name: "Ada",
      account_enabled: false,
    });
    await expect(g.user("gone")).rejects.toMatchObject({ kind: "not_found" });
    expect(await g.groupsWithPrefix("eng-team-")).toEqual([{ id: "a", display_name: "eng-team-a" }]);
    expect(level).toBe("eventual");
  });
});

describe("id token algorithms (T10-R5)", () => {
  it("intersects the provider's list with the asymmetric allow-list and never allows HS256 or none", () => {
    expect(allowedAlgorithms(["RS256", "HS256", "none", "ES384"])).toEqual(["RS256"]);
    expect(allowedAlgorithms(["ES256", "PS256"]).sort()).toEqual(["ES256", "PS256"]);
    expect(allowedAlgorithms(undefined)).toEqual(["RS256", "PS256", "ES256"]);
    expect(allowedAlgorithms(["HS256"])).toEqual(["RS256", "PS256", "ES256"]);
  });
});

describe("sync lock (T10-R6)", () => {
  function fakePool(opts: { got: boolean; unlock_fails: boolean }): {
    pool: Parameters<typeof withLock>[0];
    released: (Error | boolean | undefined)[];
  } {
    const released: (Error | boolean | undefined)[] = [];
    const pool = {
      connect: () =>
        Promise.resolve({
          query: (sql: string): Promise<{ rows: { ok: boolean }[] }> =>
            sql.includes("unlock") && opts.unlock_fails
              ? Promise.reject(new Error("unlock failed"))
              : Promise.resolve({ rows: [{ ok: opts.got }] }),
          release: (err?: Error | boolean) => {
            released.push(err);
          },
        }),
    };
    return { pool, released };
  }

  it("destroys the connection when the unlock fails, keeps it otherwise", async () => {
    const bad = fakePool({ got: true, unlock_fails: true });
    expect(await withLock(bad.pool, () => Promise.resolve("ran"))).toBe("ran");
    expect(bad.released).toHaveLength(1);
    expect(bad.released[0]).toBeTruthy();
    const good = fakePool({ got: true, unlock_fails: false });
    expect(await withLock(good.pool, () => Promise.resolve("ran"))).toBe("ran");
    expect(good.released[0]).toBeFalsy();
    const busy = fakePool({ got: false, unlock_fails: false });
    expect(await withLock(busy.pool, () => Promise.resolve("ran"))).toBeNull();
    expect(busy.released[0]).toBeFalsy();
  });
});
