// In-process fake Entra authority, generic OIDC provider and Microsoft Graph for the T10 tests (plain http on
// 127.0.0.1, so the OIDC client runs with allowInsecureRequests, which the app enables only in dev and test).
// T09's `tests/mock-entra/` serves the same endpoints to the e2e stack; this one lives in the test process so the
// integration tests can inspect and break it. Fake keys and secrets only.
import { createHash, randomBytes } from "node:crypto";
import { AppError } from "@gitai/core";
import Fastify, { type FastifyInstance } from "fastify";
import { SignJWT, exportJWK, generateKeyPair, type JWK, type CryptoKey } from "jose";

export const TENANT = "tenant-1";
export const ENTRA_CLIENT_ID = "entra-client-1";
export const ENTRA_SECRET = "entra-secret-not-real";
export const OIDC_CLIENT_ID = "oidc-client-1";
export const OIDC_SECRET = "oidc-secret-not-real";
const KID = "test-key-1";

export interface MockUser {
  id: string;
  mail: string | null;
  userPrincipalName: string;
  displayName: string;
  accountEnabled: boolean;
}

export interface MockGroup {
  id: string;
  displayName: string;
  /** user object ids that are direct members */
  users: string[];
  /** group ids that are direct members (nested groups) */
  groups: string[];
  /** user object ids that own the group */
  owners: string[];
}

export interface IssuedClaims {
  oid?: string | undefined;
  sub?: string | undefined;
  email?: string | undefined;
  preferred_username?: string | undefined;
  name?: string | undefined;
  email_verified?: boolean | undefined;
}

interface CodeRecord {
  claims: IssuedClaims;
  nonce: string;
  challenge: string | null;
  issuer: "entra" | "oidc";
  /** sign the token with a different key (a bad signature) */
  bad_signature: boolean;
  /** replace the audience (a wrong audience) */
  audience: string | null;
  /** sign with HS256 and the client secret instead of RS256 */
  hs256: boolean;
}

export class MockEntra {
  readonly users = new Map<string, MockUser>();
  readonly groups = new Map<string, MockGroup>();
  /** counts of Graph requests, by kind of call */
  graph_calls = 0;
  token_calls = { code: 0, client_credentials: 0 };
  /** when set, every Graph request answers with this status and `Retry-After: 0` */
  graph_fail: number | null = null;
  page_size = 999;
  consistency_headers: (string | undefined)[] = [];
  /** token endpoint answers 400 `invalid_grant` for the code exchange */
  token_error = false;

  #app!: FastifyInstance;
  #base = "";
  #private!: CryptoKey;
  #other!: CryptoKey;
  #public!: JWK;
  readonly #codes = new Map<string, CodeRecord>();

  get base(): string {
    return this.#base;
  }

  /** `ENTRA_AUTHORITY_URL`: the whole issuer URL. */
  get entra_issuer(): string {
    return `${this.#base}/${TENANT}/v2.0`;
  }

  get oidc_issuer(): string {
    return `${this.#base}/oidc`;
  }

  get graph_url(): string {
    return `${this.#base}/graph/v1.0`;
  }

  async start(): Promise<void> {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const other = await generateKeyPair("RS256", { extractable: true });
    this.#private = pair.privateKey;
    this.#other = other.privateKey;
    this.#public = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };
    const app = Fastify({ logger: false });
    app.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(typeof body === "string" ? body : "")));
      },
    );
    this.#app = app;
    this.#routes();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw AppError.internal("mock entra did not bind");
    }
    this.#base = `http://127.0.0.1:${String(address.port)}`;
  }

  async stop(): Promise<void> {
    await this.#app.close();
  }

  addUser(oid: string, email: string, displayName = email, accountEnabled = true): MockUser {
    const u: MockUser = { id: oid, mail: email, userPrincipalName: email, displayName, accountEnabled };
    this.users.set(oid, u);
    return u;
  }

  addGroup(
    id: string,
    displayName: string,
    users: string[] = [],
    groups: string[] = [],
    owners: string[] = [],
  ): MockGroup {
    const g: MockGroup = { id, displayName, users, groups, owners };
    this.groups.set(id, g);
    return g;
  }

  /** What `GET /auth/login` put in the authorize URL becomes the code's expectations. Returns the code. */
  issueCode(
    claims: IssuedClaims,
    expect: {
      nonce: string;
      challenge?: string | null;
      issuer?: "entra" | "oidc";
      bad_signature?: boolean;
      audience?: string;
      hs256?: boolean;
    },
  ): string {
    const code = randomBytes(12).toString("hex");
    this.#codes.set(code, {
      claims,
      nonce: expect.nonce,
      challenge: expect.challenge ?? null,
      issuer: expect.issuer ?? "entra",
      bad_signature: expect.bad_signature ?? false,
      audience: expect.audience ?? null,
      hs256: expect.hs256 ?? false,
    });
    return code;
  }

  /** Group ids that contain `oid` directly or through nested groups. */
  transitiveGroupsOf(oid: string): MockGroup[] {
    return [...this.groups.values()].filter((g) => this.membersOf(g.id).has(oid));
  }

  membersOf(group_id: string, seen = new Set<string>()): Set<string> {
    const g = this.groups.get(group_id);
    const out = new Set<string>();
    if (g === undefined || seen.has(group_id)) {
      return out;
    }
    seen.add(group_id);
    for (const u of g.users) {
      out.add(u);
    }
    for (const child of g.groups) {
      for (const u of this.membersOf(child, seen)) {
        out.add(u);
      }
    }
    return out;
  }

  #page(items: object[], req: { query: Record<string, unknown>; url: string }): object {
    const skip = Number(new Map(Object.entries(req.query)).get("$skiptoken") ?? 0);
    const slice = items.slice(skip, skip + this.page_size);
    const out: Record<string, unknown> = { value: slice };
    if (skip + this.page_size < items.length) {
      const next = new URL(req.url, this.#base);
      next.searchParams.set("$skiptoken", String(skip + this.page_size));
      out["@odata.nextLink"] = next.toString();
    }
    return out;
  }

  #routes(): void {
    const app = this.#app;
    const metadata = (issuer: string, authorize: string, token: string, jwks: string): object => ({
      issuer,
      authorization_endpoint: `${this.#base}${authorize}`,
      token_endpoint: `${this.#base}${token}`,
      jwks_uri: `${this.#base}${jwks}`,
      response_types_supported: ["code"],
      subject_types_supported: ["pairwise"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    });
    app.get(`/${TENANT}/v2.0/.well-known/openid-configuration`, () =>
      metadata(
        this.entra_issuer,
        `/${TENANT}/oauth2/v2.0/authorize`,
        `/${TENANT}/oauth2/v2.0/token`,
        `/${TENANT}/discovery/v2.0/keys`,
      ),
    );
    app.get("/oidc/.well-known/openid-configuration", () =>
      metadata(this.oidc_issuer, "/oidc/authorize", "/oidc/token", "/oidc/keys"),
    );
    app.get(`/${TENANT}/discovery/v2.0/keys`, () => ({ keys: [this.#public] }));
    app.get("/oidc/keys", () => ({ keys: [this.#public] }));
    app.post(`/${TENANT}/oauth2/v2.0/token`, async (req, reply) => this.#token(req.body, "entra", reply));
    app.post("/oidc/token", async (req, reply) => this.#token(req.body, "oidc", reply));

    // ---- Microsoft Graph ----
    app.addHook("onRequest", async (req, reply) => {
      if (!req.url.startsWith("/graph/")) {
        return;
      }
      this.graph_calls += 1;
      this.consistency_headers.push(
        typeof req.headers.consistencylevel === "string" ? req.headers.consistencylevel : undefined,
      );
      if (this.graph_fail !== null) {
        await reply.status(this.graph_fail).header("retry-after", "0").send({ error: "down" });
        return;
      }
      if (req.headers.authorization !== "Bearer graph-app-token") {
        await reply.status(401).send({ error: "unauthorized" });
      }
    });
    const user = (u: MockUser): object => ({
      id: u.id,
      mail: u.mail,
      userPrincipalName: u.userPrincipalName,
      displayName: u.displayName,
      accountEnabled: u.accountEnabled,
    });
    const group = (g: MockGroup): object => ({ id: g.id, displayName: g.displayName });
    app.get<{ Params: { oid: string } }>("/graph/v1.0/users/:oid", async (req, reply) => {
      const u = this.users.get(req.params.oid);
      return u === undefined ? reply.status(404).send({ error: "not found" }) : user(u);
    });
    app.get<{ Params: { oid: string }; Querystring: Record<string, unknown> }>(
      "/graph/v1.0/users/:oid/transitiveMemberOf/microsoft.graph.group",
      (req) => this.#page(this.transitiveGroupsOf(req.params.oid).map(group), req),
    );
    app.get<{ Querystring: Record<string, unknown> }>("/graph/v1.0/groups", (req) => {
      const raw = new Map(Object.entries(req.query)).get("$filter");
      const filter = typeof raw === "string" ? raw : "";
      const m = /^startswith\(displayName,'(.*)'\)$/.exec(filter);
      const prefix = m?.[1] ?? "";
      const all = [...this.groups.values()].filter((g) => g.displayName.startsWith(prefix));
      return this.#page(all.map(group), req);
    });
    app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
      "/graph/v1.0/groups/:id/transitiveMembers/microsoft.graph.user",
      async (req, reply) => {
        if (!this.groups.has(req.params.id)) {
          return reply.status(404).send({ error: "not found" });
        }
        const users = [...this.membersOf(req.params.id)].flatMap((oid) => {
          const u = this.users.get(oid);
          return u === undefined ? [] : [user(u)];
        });
        return this.#page(users, req);
      },
    );
    app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
      "/graph/v1.0/groups/:id/members/microsoft.graph.group",
      async (req, reply) => {
        const g = this.groups.get(req.params.id);
        if (g === undefined) {
          return reply.status(404).send({ error: "not found" });
        }
        const children = g.groups.flatMap((id) => {
          const c = this.groups.get(id);
          return c === undefined ? [] : [{ id: c.id }];
        });
        return this.#page(children, req);
      },
    );
    app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
      "/graph/v1.0/groups/:id/owners/microsoft.graph.user",
      async (req, reply) => {
        const g = this.groups.get(req.params.id);
        if (g === undefined) {
          return reply.status(404).send({ error: "not found" });
        }
        const owners = g.owners.flatMap((oid) => {
          const u = this.users.get(oid);
          return u === undefined ? [] : [user(u)];
        });
        return this.#page(owners, req);
      },
    );
  }

  async #token(
    body: unknown,
    issuer: "entra" | "oidc",
    reply: { status(n: number): { send(b: unknown): unknown } },
  ): Promise<unknown> {
    const form = new Map<string, string>(
      typeof body === "object" && body !== null
        ? Object.entries(body).map(([k, v]): [string, string] => [k, String(v)])
        : [],
    );
    const secret = issuer === "entra" ? ENTRA_SECRET : OIDC_SECRET;
    const client_id = issuer === "entra" ? ENTRA_CLIENT_ID : OIDC_CLIENT_ID;
    if (form.get("client_secret") !== secret || form.get("client_id") !== client_id) {
      return reply.status(401).send({ error: "invalid_client" });
    }
    if (form.get("grant_type") === "client_credentials") {
      this.token_calls.client_credentials += 1;
      if (form.get("scope") !== "https://graph.microsoft.com/.default") {
        return reply.status(400).send({ error: "invalid_scope" });
      }
      return { access_token: "graph-app-token", token_type: "Bearer", expires_in: 3600 };
    }
    this.token_calls.code += 1;
    const rec = this.#codes.get(form.get("code") ?? "");
    if (this.token_error || rec?.issuer !== issuer) {
      return reply.status(400).send({ error: "invalid_grant" });
    }
    this.#codes.delete(form.get("code") ?? "");
    if (rec.challenge !== null) {
      const expected = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (expected !== rec.challenge) {
        return reply.status(400).send({ error: "invalid_grant", error_description: "pkce" });
      }
    }
    const iss = issuer === "entra" ? this.entra_issuer : this.oidc_issuer;
    const now = Math.floor((performance.timeOrigin + performance.now()) / 1000);
    const given = Object.fromEntries(Object.entries(rec.claims).filter(([, v]) => v !== undefined));
    const jwt = new SignJWT({
      sub: `sub-${rec.claims.oid ?? "x"}`,
      ...given,
      nonce: rec.nonce,
    })
      .setProtectedHeader({ alg: rec.hs256 ? "HS256" : "RS256", kid: KID })
      .setIssuer(iss)
      .setAudience(rec.audience ?? client_id)
      .setIssuedAt(now)
      .setExpirationTime(now + 600);
    const key = rec.hs256
      ? new TextEncoder().encode(secret)
      : rec.bad_signature
        ? this.#other
        : this.#private;
    const id_token = await jwt.sign(key);
    return { access_token: "user-access-token", token_type: "Bearer", expires_in: 3600, id_token };
  }
}
