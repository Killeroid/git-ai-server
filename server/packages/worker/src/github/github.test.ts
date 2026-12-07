// Unit tests of the GitHub client pieces that need no network (T22): Link parsing, error to job outcome (GH-027),
// the App JWT (GH-028 inputs) and the not-configured client (GH-029).
import { generateKeyPairSync } from "node:crypto";
import { jobs, loadConfig, TestClock } from "@gitai/core";
import { jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { GithubClient, nextLink } from "./client.js";
import { GhError } from "./error.js";
import { appJwt, loadPrivateKey } from "./jwt.js";

describe("nextLink", () => {
  it("returns the rel=next URL", () => {
    const h = '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=9>; rel="last"';
    expect(nextLink(h)).toBe("https://api.github.com/x?page=2");
  });
  it("is null on the last page or without a header", () => {
    expect(
      nextLink('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x>; rel="first"'),
    ).toBeNull();
    expect(nextLink(null)).toBeNull();
  });
  it("parses a URL that contains a comma", () => {
    const h = '<https://a/x?labels=a,b&page=1>; rel="prev", <https://a/x?labels=a,b&page=3>; rel="next"';
    expect(nextLink(h)).toBe("https://a/x?labels=a,b&page=3");
    expect(nextLink('<https://a/x?q=1,2>; rel="last"')).toBeNull();
  });
  it("finds next when it is not the first entry", () => {
    expect(nextLink('<https://a/p1>; rel="prev", <https://a/p3>; rel="next"')).toBe("https://a/p3");
  });
});

describe("GhError.intoOutcome (GH-027, 09 section 10 G3)", () => {
  const now = new Date("2026-12-02T10:00:00Z");
  it("rate_limited retries at the reset time", () => {
    const e = new GhError("rate_limited", "x", { status: 403, retry_at: new Date(now.getTime() + 120_000) });
    expect(e.intoOutcome(now, 0)).toEqual({ kind: "retry", after_ms: 120_000, reason: "github rate limit" });
  });
  it("rate_limited waits at least 5 s, also for a reset in the past", () => {
    const past = new GhError("rate_limited", "x", { retry_at: new Date(now.getTime() - 1000) });
    expect(past.intoOutcome(now, 0)).toMatchObject({ kind: "retry", after_ms: 5000 });
    const none = new GhError("rate_limited", "x");
    expect(none.intoOutcome(now, 0)).toMatchObject({ kind: "retry", after_ms: 5000 });
  });
  it("not_found and not_configured fail the job", () => {
    expect(new GhError("not_found", "gone", { status: 404 }).intoOutcome(now, 3)).toEqual({
      kind: "fail",
      reason: "gone",
    });
    expect(new GhError("not_configured", "no app").intoOutcome(now, 0).kind).toBe("fail");
  });
  it("everything else retries with the default backoff", () => {
    for (const kind of ["forbidden", "unauthorized", "server", "other"] as const) {
      const out = new GhError(kind, "m").intoOutcome(now, 2);
      expect(out).toMatchObject({ kind: "retry", after_ms: jobs.defaultBackoffMs(2) });
    }
  });
});

describe("app JWT", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  it("has iss = app id, iat = now - 60 and exp = now + 540, RS256 (jwt_claims)", async () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const jwt = await appJwt(privateKey, "12345", now);
    const { payload, protectedHeader } = await jwtVerify(jwt, publicKey, {
      issuer: "12345",
      currentDate: now,
    });
    const seconds = now.getTime() / 1000;
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload.iat).toBe(seconds - 60);
    expect(payload.exp).toBe(seconds + 540);
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(600);
  });

  it("accepts a PKCS#1 key (what GitHub downloads) and a PKCS#8 key", () => {
    const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(pkcs1).toContain("BEGIN RSA PRIVATE KEY");
    expect(loadPrivateKey(pkcs1).asymmetricKeyType).toBe("rsa");
    expect(loadPrivateKey(pkcs8).asymmetricKeyType).toBe("rsa");
  });

  it("rejects garbage as not_configured without echoing it", () => {
    expect(() => loadPrivateKey("not a pem SECRET-MARKER")).toThrowError(GhError);
    try {
      loadPrivateKey("not a pem SECRET-MARKER");
    } catch (e) {
      expect(
        e instanceof GhError && e.kind === "not_configured" && !e.message.includes("SECRET-MARKER"),
      ).toBe(true);
    }
  });
});

describe("not configured (GH-029)", () => {
  it("fromConfig without an App returns a client whose calls throw not_configured", async () => {
    const config = loadConfig({
      APP_ENV: "dev",
      PUBLIC_BASE_URL: "https://gitai.localtest.me",
      ORG_ID: "01920000-0000-7000-8000-000000000001",
      ORG_NAME: "Acme",
      SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      MIGRATE_DATABASE_URL: "postgres://owner:p2@localhost:5432/db",
      CLICKHOUSE_URL: "http://localhost:8123",
      CLICKHOUSE_USER: "u",
      CLICKHOUSE_PASSWORD: "p",
      CLICKHOUSE_PG_USER: "u",
      CLICKHOUSE_PG_PASSWORD: "p",
      BLOB_CONNECTION_STRING: "UseDevelopmentStorage=true",
    });
    const client = GithubClient.fromConfig(config, new TestClock());
    await expect(client.get(1, "/repos/acme/alpha")).rejects.toMatchObject({ kind: "not_configured" });
    await expect(client.installationToken(1)).rejects.toBeInstanceOf(GhError);
  });
});

describe("cloneUrl (GH-029)", () => {
  it("fills {token} and {full_name} and keeps $ in tokens literal", () => {
    const c = new GithubClient({
      app_id: "",
      private_key_pem: "",
      api_base_url: "http://x",
      graphql_url: "http://x/graphql",
      git_url_template: "https://x-access-token:{token}@github.com/{full_name}.git",
    });
    expect(c.cloneUrl("acme/alpha", "t$&k")).toBe("https://x-access-token:t$&k@github.com/acme/alpha.git");
  });
});
