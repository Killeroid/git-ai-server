// T19 unit tests for key handling and claims (docs/tasks/T19-otel-user-tokens.md tests 1 to 3).
// OTL-003 (the token's `email` claim), OTL-004 (kid, one-hour lifetime), OTL-005 (RS256 signature checked with the served JWKS).
import { resolve } from "node:path";
import { loadConfig, newId } from "@gitai/core";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { buildClaims, jwksDocument, loadOtelKey, OTEL_AUDIENCE } from "./otel-jwt.js";

const KEYS = resolve(import.meta.dirname, "../../../../tests/fixtures/otel-jwt");
const KEY = resolve(KEYS, "test-key.pem");
const OTHER = resolve(KEYS, "other-key.pem");
const NOW = new Date("2030-01-01T00:00:00.000Z");
const config = loadConfig({
  APP_ENV: "test",
  PUBLIC_BASE_URL: "https://gitai.example.test/",
  ORG_ID: "01920000-0000-7000-8000-000000000001",
  ORG_NAME: "Acme",
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  DATABASE_URL: "postgres://u:p@localhost/db",
  MIGRATE_DATABASE_URL: "postgres://owner:p@localhost/db",
  CLICKHOUSE_URL: "http://localhost:8123",
  CLICKHOUSE_USER: "u",
  CLICKHOUSE_PASSWORD: "p",
  CLICKHOUSE_PG_USER: "u",
  CLICKHOUSE_PG_PASSWORD: "p",
  BLOB_CONNECTION_STRING: "UseDevelopmentStorage=true",
  OTEL_PROXY_TOKEN: "x".repeat(32),
  OAUTH_TOKEN_SIGNING_SECRET: "test-oauth-signing-secret-0000000000000000",
});

describe("otel-jwt", () => {
  it("claims_have_required_fields (OTL-003, OTL-004)", async () => {
    const key = await loadOtelKey(KEY);
    const person = newId();
    const org = newId();
    const token = await key.sign(
      buildClaims(config, { sub: person, email: "Alice@Example.com", org_id: org }, NOW, 3600),
    );
    const c = decodeJwt(token);
    expect(c.iss).toBe("https://gitai.example.test"); // no trailing slash
    expect(c.aud).toBe(OTEL_AUDIENCE);
    expect(c.sub).toBe(person);
    expect(c.email).toBe("alice@example.com");
    expect(c.org_id).toBe(org);
    expect((c.exp ?? 0) - (c.iat ?? 0)).toBe(3600);
    expect(c.nbf).toBe((c.iat ?? 0) - 30);
    expect(c.jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(c.pending).toBeUndefined();
    expect(decodeProtectedHeader(token)).toEqual({ alg: "RS256", typ: "JWT", kid: key.kid });
  });

  it("jwks_matches_signing_key (OTL-005)", async () => {
    const key = await loadOtelKey(KEY);
    const token = await key.sign(buildClaims(config, { sub: newId(), email: "a@b.test" }, NOW, 3600));
    const doc = jwksDocument([{ kid: key.kid, public_jwk: key.jwk, retired_at: null }]);
    expect(doc.keys).toEqual([
      { kty: "RSA", use: "sig", alg: "RS256", kid: key.kid, n: key.jwk.n, e: "AQAB" },
    ]);
    const verified = await jwtVerify(token, createLocalJWKSet({ keys: doc.keys }), {
      issuer: "https://gitai.example.test",
      audience: OTEL_AUDIENCE,
      currentDate: NOW,
    });
    expect(verified.payload.email).toBe("a@b.test");
    // a key that did not sign the token does not verify it
    const other = await loadOtelKey(OTHER);
    const wrong = jwksDocument([{ kid: key.kid, public_jwk: other.jwk, retired_at: null }]);
    await expect(
      jwtVerify(token, createLocalJWKSet({ keys: wrong.keys }), { currentDate: NOW }),
    ).rejects.toThrow();
  });

  it("kid_is_stable (OTL-004)", async () => {
    const a = await loadOtelKey(KEY);
    const b = await loadOtelKey(KEY);
    const other = await loadOtelKey(OTHER);
    expect(a.kid).toBe(b.kid);
    expect(a.kid).toMatch(/^[A-Za-z0-9_-]{22}$/); // 16 bytes, base64url, no padding
    expect(other.kid).not.toBe(a.kid);
  });

  it("shared_claims_and_pending_flag (OTL-003)", async () => {
    const key = await loadOtelKey(KEY);
    const shared = decodeJwt(
      await key.sign(buildClaims(config, { sub: "shared", email: "shared" }, NOW, 86400)),
    );
    expect(shared.sub).toBe("shared");
    expect(shared.email).toBe("shared");
    expect(shared.org_id).toBeUndefined();
    const pending = decodeJwt(
      await key.sign(
        buildClaims(config, { sub: newId(), email: "p@b.test", org_id: newId(), pending: true }, NOW, 60),
      ),
    );
    expect(pending.pending).toBe(true);
  });
});
