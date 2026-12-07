# T08 — `api` skeleton: router with every route stubbed, resolvers, error mapping, test clock

> Incorporates 09 §10 amendments: A1, A4, C4, F1, G10, G24, G33, G34, G35, G36, G37, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).
> TypeScript edition: read 09 §5.0 (mapping), §5.9 (`defineRoute` and the resolvers) and §10.0 first. The Rust-era "extractors" are typed **resolvers** that a route calls; behaviour is unchanged.

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 3 |
| Size | M |
| Depends on | T04 |
| Blocks | T09, T10, T20, T22 |
| Implements | ORG-003 (partly: the `org` resolver), PLT-010, PLT-011, PLT-012, IDN-010, IDN-035 (partly: the error mapping; codes come from T03's `AppError`), CMP-003 (partly: the default CLI error shape), IDN-031 (partly: the resolver; resolution is T12), IDN-033 (partly: `webPrincipal`), IDN-034 (partly: `requireOrgAdmin`), NOT-003 (partly: trailing-slash routes and doubled-slash collapsing), ING-018 (partly: doubled slash), NFR-020 (partly: request log fields), NFR-021 (partly: `/healthz`, `/readyz`), PLT-013 (partly: exiting non-zero on a config error), IDN-012 (partly: the api refuses to start when `loadConfig` rejects `DEV_AUTH` in prod) |
| Branch | `task/T08-api-skeleton` |

**Goal:** Build the `@gitai/api` package (a Fastify 5 app and the `gitai-api` command) so every HTTP route in 09 §4.2 and §10 F1 exists in its owner's module file answering `501 not_implemented`, with the shared plumbing every route needs: app state, `defineRoute`, two error serializers, auth resolvers, CSRF guard, request ids, structured request logs, body limit, slash normalization, health/readiness, the test clock and the `migrate` subcommand.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0 (includes `server/packages/api/test/skeleton.int.test.ts` and `resolvers.int.test.ts`), `task migrate` succeeds twice in a row, and `curl --cacert deploy/compose/certs/rootCA.pem https://gitai.localtest.me/healthz` prints `{"status":"ok"}`.

## Goal
Build the `@gitai/api` package (Fastify 5, ESM) and its command `gitai-api` so that every HTTP route in 09 §4.2 (plus the routes added by 09 §10 F1) already exists, each in the module file of the task that owns it, answering `501 not_implemented`. Provide the shared plumbing every route needs: app state, error-to-JSON mapping (two shapes: dashboard and CLI), authentication resolvers (types here; resolution by T12), CSRF guard, request ids, structured request logging, body limits, path normalization (the CLI sometimes sends `//worker/...`), health and readiness endpoints, the test clock endpoint (shared with the worker through Postgres), a per-module startup hook, and the `migrate` subcommand. After this, each owner edits only `src/routes/<module>.ts`.

## Read first
- SPECS.md §24 (PLT-010 to PLT-013), §4 (IDN-010, IDN-012, IDN-031, IDN-033 to IDN-035), §9 (CMP-003), §5 (NOT-003), §6 (ING-018), §22 (NFR-020, NFR-021).
- `docs/09-build-contracts.md` §4 (all), §5.0, §5.1 (`AppError`, `Stores`), §5.2 (principals, resolvers), §5.9 (`defineRoute`, resolvers, the CLI route pattern), §7, §9, §10 C4, F1, G10, TS1 to TS9.
- `docs/05-client-api-contract.md` §1.1 (URL joining: OAuth URLs are **not** trimmed, so `//worker/oauth/...` happens), §1.2 (headers), §1.3 (CLI error body `{"error": string, "details"?: any}`).
- `docs/03-architecture.md` §1 "Routing" and §2 "api".
- `docs/tasks/T03-core-library.md` (what `@gitai/core` gives you).

## Context
- Package `@gitai/api` (`server/packages/api`), command `gitai-api` (`package.json` `bin` → `dist/main.js`; 09 §10 A1, TS2). Compose runs `gitai-api serve` (port 8080) and `gitai-api migrate` (T02; the image must put the `bin` on the PATH). Caddy forwards `/worker/*`, `/api/*`, `/hooks/*`, `/v1/*`, `/auth/*`, `/internal/*` (in-cluster only), `/healthz`, `/readyz`, `/.well-known/*` to it. Commands run through pnpm from the repo root (09 §5.0).
- Two error shapes, chosen per route by `errorShape` (09 §10 C4, TS4):
  - `"api"` (`/v1/*`, `/auth/*`, `/hooks/*`, `/.well-known/*`, `/internal/*`): `{"error": {"code": "<snake_case>", "message": "<text>"}}` (09 §4.1, IDN-035).
  - `"cli"` (`/worker/*` and `/api/*`, stock CLI): `{"error": "<message>", "details": "<code>"}` (05 §1.3, 09 §10 C4, CMP-003). Route owners may return more specific CLI bodies (for example OAuth `{"error":"authorization_pending"}` or notes 404 `{"notes":{}}`) themselves.
  - A request that matches no route (404) or fails before a route is chosen (body too large, bad JSON) uses the shape implied by the URL prefix (`/worker` and `/api` → cli, everything else → api).
- Authentication: `resolveCli` (X-API-Key wins, else Bearer) and `resolveWeb` (session cookie) from `@gitai/core` `auth` (09 §5.2). T03 created them as placeholders that always throw `AppError.unauthenticated()`; T12 implements them. You define the resolvers that call them.
- CSRF: mutating browser requests (`POST`, `PUT`, `PATCH`, `DELETE`) to `/v1/*` must carry `X-Requested-With: gitai-web`; otherwise 403 `forbidden` (IDN-010). The check lives in `webPrincipal`, so CLI routes and `/hooks/github` (which don't use cookies or `webPrincipal`) are exempt.
- **Test clock** (PLT-010): only when `APP_ENV=test` (`stores.test_clock !== null`, 09 §5.1). `POST /v1/test/clock {"now": "<rfc3339>" | null}` sets `stores.test_clock` in the api **and** upserts the `deployment_settings` row `(key='test.clock_now', value=<the RFC 3339 string or JSON null>)` (09 §10 G36 item 4) so the worker (a separate process, T05) follows it before its next claim. `GET /v1/test/clock` returns the api's current time. Outside `APP_ENV=test` neither route is registered, so both answer 404.
- **Concurrency (TS8).** One Node process; handlers are async and never block the event loop. Nothing in the skeleton does CPU-heavy work.

**Multiple orgs (09 §10 G34, D63).** Add resolver `org` (09 §10 G34 item 5) returning `{ org_id, slug }` (the `OrgCtx` of the request, 09 §5.9): CLI and OTel tokens → home org; API keys → `api_keys.org_id`; web sessions → header `X-Gitai-Org` checked by T12's `policy.orgAccess` (the Rust-era `policy::org_access`); 403 `org_forbidden` otherwise. Add the 501 stub module `routes/platform.ts` (T47) with the routes in G34 item 8, and stubs for `PUT /v1/admin/people/:id/role`, `GET/POST/DELETE /v1/admin/teams/:id/managers` and `DELETE /v1/admin/settings/:key` in `admin.ts` (T40).

**Onboarding without directory sync (09 §10 G35, D64).** Add 501 stubs: `routes/auth_email.ts` (T48: `POST /auth/email-code/request`, `POST /auth/email-code/verify`), `routes/directory_admin.ts` (T48: the G35 item 5, 6 and 11 admin routes and `PATCH /v1/admin/org`), and in `web_auth.ts` `POST /auth/discover` and `GET /auth/oidc/:provider_id/login`. Add the platform OIDC provider routes to the `platform.ts` stub (T47).

**Consistency resolutions (09 §10 G36).** Every route in G33–G36 is in the route table below (item 13): T48's invites are `POST /v1/admin/invites` and `POST /v1/admin/invites/import`, so no path is split across modules; OTel source onboarding and deployment-wide agent identities are platform routes in `platform.ts` (item 12), and `admin.ts` no longer has `/v1/admin/otel-sources`. Resolvers (item 1): `org`, `requireOrgAdmin` (membership `admin` in the request org, or a platform superuser with data access), `requirePlatform(roles)` and `allowPending` (wraps `cliPrincipal`/`webPrincipal` for the G35 item 7 routes); every other resolver rejects a pending person (`Principal.kind === "pending"`) with 403 `pending_approval`. Map the new error codes (item 13): `org_forbidden`, `no_org`, `pending_approval`, `setting_locked`, `otel_proxy_required`, `code_invalid`, `email_not_configured`, `shared_token_single_org` (they are `AppError.coded(...)`, 09 §10 G39 item 3; the serializers just render `code`). The test clock is stored in `deployment_settings` key `test.clock_now` (item 4), not in the org `settings` table.

**Cost accounting, budgets and export (09 §10 G40, D67).** Add 501 stubs: `routes/budgets.ts` (T50: `GET/PUT /v1/admin/budgets`, `DELETE /v1/admin/budgets/:id`, `GET /v1/budgets/status`), `routes/export.ts` (T36: `GET /v1/export/:dataset.csv`), `GET /v1/prs` in T36's `dashboard.ts`, and `POST /internal/cube/sql-auth` in T35's `cube.ts`.

## You own
- `server/packages/api/package.json`, `tsconfig.json`, `vitest.config.ts` (if T01's workspace skeleton already created any of them, adopt and complete them), `src/main.ts`, `src/index.ts`, `src/app.ts`, `src/state.ts`, `src/errors.ts`, `src/route.ts`, `src/routes/index.ts`
- `src/routes/health.ts` and `src/routes/test_support.ts` (you implement these fully)
- **Create** every other `src/routes/<module>.ts` as a stub (route table below); after this task, each belongs to its owner.
- `server/packages/api/test/skeleton.int.test.ts`, `server/packages/api/test/resolvers.int.test.ts`

Later tasks may add single registration lines to `src/main.ts`, `src/index.ts` and `src/routes/index.ts` (09 §10 A4), for example T15's `replay-raw` subcommand registration or a route module line.

## Interfaces you provide
```ts
// src/state.ts
export interface AppState { stores: Stores; config: Config;
                            fetch: (input: string | URL, init?: RequestInit) => Promise<Response> }   // built-in fetch with a 30 s timeout (AbortSignal.timeout) unless the caller passes its own signal

// src/errors.ts (09 §10 C4, TS4)
export function registerErrorHandling(app: FastifyInstance): void;      // setErrorHandler + setNotFoundHandler; both serializers below
export function apiErrorBody(e: AppError): { error: { code: string; message: string } };   // status e.status; message e.publicMessage()
export function cliErrorBody(e: AppError): { error: string; details: string };             // {"error": publicMessage, "details": code}

// src/route.ts: exactly the types of 09 §5.9
export interface RequestCtx { req: FastifyRequest; state: AppState; stores: Stores; log: Logger; request_id: string }
export type Resolver<T> = (ctx: RequestCtx) => Promise<T>;
export const cliPrincipal: Resolver<Principal>;       // resolveCli(stores, req.headers); a "pending" principal → 403 pending_approval unless wrapped by allowPending
export const webPrincipal: Resolver<Principal>;       // CSRF check on mutating methods, then resolveWeb(stores, req.cookies); pending as above
export const org: Resolver<{ org_id: Uuid; slug: string }>;
export const requireOrgAdmin: Resolver<Principal>;
export function requirePlatform(roles: PlatformRole[]): Resolver<Principal>;
export function allowPending<T extends Principal>(inner: Resolver<T>): Resolver<T | Extract<Principal, { kind: "pending" }>>;
export interface HttpReply<R> { status: number; body: R | Buffer; headers?: Record<string, string> }   // supplement to 09 §5.9, which names HttpReply without defining it
export interface RouteDef<B, Q, P, R> { /* as in 09 §5.9 */ }
export function defineRoute<B, Q, P, R>(app: FastifyInstance, def: RouteDef<B, Q, P, R>): void;

// src/routes/<module>.ts: every module exports
export function routes(app: FastifyInstance, state: AppState): void;
export async function onStartup(state: AppState): Promise<void> { /* owners may add startup work (e.g. T12 bootstraps the service key) */ }

// src/app.ts
export function buildApp(state: AppState): Promise<FastifyInstance>;     // all modules registered + hooks; `inject`-able (not listening)
export function serve(config: Config): Promise<void>;                   // resolves after graceful shutdown
```
`defineRoute` behaviour (09 §5.9):
- Registers `def.method` and `def.url` and stores `errorShape` on the route's `config` so the error handler can pick the serializer. Trailing-slash variants are registered by the owner as two `defineRoute` calls where 05 requires both (the CLI depends on `/worker/notes/`).
- Parses `body`, `query` and `params` with the zod schemas in `def.schema` before calling the handler; a parse failure throws `AppError.invalidRequest(<message>)`. With `rawBody: true` the handler's `body` is the exact `Buffer` of bytes received and no schema or JSON parsing is applied (TS5). Implement it by registering such a route inside its own encapsulated Fastify scope (an `app.register` callback that is not wrapped in `fastify-plugin`) that calls `removeAllContentTypeParsers()` and adds one `"*"` parser with `parseAs: "buffer"`; this gives raw bytes even for `application/json`, with or without a `Content-Type` header, and with a `Content-Encoding: gzip` request (the bytes are delivered as sent; decompression, if a route needs it, is that route's job with `node:zlib`).
- On the other routes the app-level parsers are: `application/json` parsed with an empty body treated as `undefined` (so a stub `POST` without a body still answers 501, not 400) and invalid JSON → 400 `invalid_request`; every other content type is delivered as a `Buffer` (never 415).
- The handler returns `R` (sent as 200 JSON, validated against `schema.response` when given) or an `HttpReply<R>` (explicit status, optional headers; a `Buffer` body is sent as is).
- A resolver the route does not call is never run: **there is no global auth hook**, so a route that declares none is public.

`allowPending(inner)` implementation hint: keep a `WeakSet<FastifyRequest>`; `allowPending` adds `ctx.req`, awaits `inner(ctx)`, removes it in `finally`; `cliPrincipal` and `webPrincipal` skip the pending rejection while the request is in the set.

CLI: `gitai-api serve` (default when no subcommand), `gitai-api migrate` (calls `migrate.run(config)` from `@gitai/core`, T04) and `gitai-api reencrypt-secrets` (stub that writes `not implemented: reencrypt-secrets (owner T47)` to stderr and exits 1; T47 replaces it, 09 §10 G39 item 13). Use `commander` (09 §1).

### Route table (create exactly these; method + path, Fastify `:param` syntax; 09 §4.2 writes the same parameters as `{param}`)
| Module file (owner) | Routes |
|---|---|
| `health.ts` (T08) | `GET /healthz`, `GET /readyz` |
| `test_support.ts` (T08) | `GET /v1/test/clock`, `POST /v1/test/clock` — registered only if `stores.test_clock !== null` (`APP_ENV=test`) |
| `web_auth.ts` (T10) | `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`, `POST /auth/dev-login`, `GET /v1/session`, `POST /auth/discover`, `GET /auth/oidc/:provider_id/login` (09 §10 G35) |
| `auth_email.ts` (T48) | `POST /auth/email-code/request`, `POST /auth/email-code/verify` (09 §10 G35) |
| `oauth.ts` (T11) | `POST /worker/oauth/device/code`, `POST /worker/oauth/token`, `GET /v1/device/:user_code`, `POST /v1/device/:user_code/approve`, `POST /v1/device/:user_code/deny`, `POST /v1/install-nonce` |
| `api_keys.ts` (T12) | `GET /v1/api-keys`, `POST /v1/api-keys`, `DELETE /v1/api-keys/:id` |
| `notes.ts` (T14) | `POST /worker/notes/upload`, `GET /worker/notes/`, `GET /worker/notes` |
| `metrics.ts` (T16) | `POST /worker/metrics/upload`, `POST /worker/logs/upload` |
| `raw_replay.ts` (T15) | `POST /v1/admin/raw/replay`, `POST /internal/held-batches/:batch_id/release` (in-cluster only) |
| `transcripts.ts` (T17) | `GET /v1/sessions/:session_key/transcript` |
| `otel_token.ts` (T19) | `POST /v1/otel/token`, `GET /.well-known/jwks.json`, `GET /.well-known/openid-configuration` |
| `otlp_proxy.ts` (T19) | `POST /v1/otlp/v1/metrics`, `POST /v1/otlp/v1/logs`, `POST /v1/otlp/v1/traces` (09 §10 G33) |
| `releases.ts` (T20) | `GET /worker/releases`, `GET /worker/releases/:channel/download/:file` |
| `cas.ts` (T21) | `POST /worker/cas/upload`, `GET /worker/cas/`, `GET /worker/cas`, `POST /api/bundles` |
| `github_hooks.ts` (T22) | `POST /hooks/github` |
| `github_link.ts` (T27) | `GET /v1/github/link/start`, `GET /v1/github/link/callback` |
| `coverage.ts` (T31) | `GET /v1/coverage`, `GET /v1/clients` |
| `cube.ts` (T35) | `POST /api/cube/load`, `GET /api/cube/meta`, `POST /v1/cube/load`, `GET /v1/cube/meta`, `POST /internal/cube/sql-auth` (in-cluster only; 09 §10 G40 item 7) |
| `dashboard.ts` (T36) | `GET /v1/prs`, `GET /v1/prs/:id`, `GET /v1/prs/:id/attribution`, `GET /v1/repos`, `GET /v1/teams`, `GET /v1/me` (`GET /v1/prs`: 09 §10 G40 item 5) |
| `export.ts` (T36) | `GET /v1/export/:dataset.csv` (09 §10 G40 item 6) |
| `deployments.ts` (T38) | `POST /v1/deployments` |
| `admin.ts` (T40) | `GET /v1/admin/settings`, `GET /v1/admin/settings/:key`, `PUT /v1/admin/settings/:key`, `DELETE /v1/admin/settings/:key`, `GET /v1/admin/agent-identities`, `POST /v1/admin/agent-identities`, `DELETE /v1/admin/agent-identities/:id`, `GET /v1/admin/repo-aliases`, `POST /v1/admin/repo-aliases`, `DELETE /v1/admin/repo-aliases/:url_key`, `GET /v1/admin/identity-queue`, `POST /v1/admin/identity-queue/resolve`, `GET /v1/admin/audit-log`, `GET /v1/admin/production-config`, `PUT /v1/admin/production-config`, `GET /v1/admin/people`, `PUT /v1/admin/people/:id/role`, `GET /v1/admin/teams/:id/managers`, `POST /v1/admin/teams/:id/managers`, `DELETE /v1/admin/teams/:id/managers/:person_id` (09 §10 G34 items 9 and 10) |
| `budgets.ts` (T50) | `GET /v1/admin/budgets`, `PUT /v1/admin/budgets`, `DELETE /v1/admin/budgets/:id`, `GET /v1/budgets/status` (09 §10 G40 item 4) |
| `directory_admin.ts` (T48) | `POST /v1/admin/invites`, `POST /v1/admin/invites/import`, `DELETE /v1/admin/memberships/:person_id` (09 §10 G39 item 9; this replaces `/v1/admin/people/:id/membership`), `GET /v1/admin/email-domains`, `POST /v1/admin/email-domains`, `DELETE /v1/admin/email-domains/:domain`, `GET /v1/admin/join-requests`, `POST /v1/admin/join-requests/:id/approve`, `POST /v1/admin/join-requests/:id/reject`, `POST /v1/admin/teams`, `PATCH /v1/admin/teams/:id`, `DELETE /v1/admin/teams/:id`, `PUT /v1/admin/teams/:id/members`, `PATCH /v1/admin/org`, `PUT /v1/admin/seats/:product` (09 §10 G35, G36 items 12 and 13) |
| `erasure.ts` (T41) | `POST /v1/admin/erasure`, `GET /v1/admin/erasure`, `GET /v1/admin/erasure/pending`, `GET /v1/admin/erasure/:id` |
| `platform.ts` (T47) | `GET /v1/platform/orgs`, `POST /v1/platform/orgs`, `PATCH /v1/platform/orgs/:id`, `GET /v1/platform/orgs/:id/entra-groups/:group_id`, `PUT /v1/platform/orgs/:id/entra-groups/:group_id`, `DELETE /v1/platform/orgs/:id/entra-groups/:group_id`, `GET /v1/platform/installations`, `PUT /v1/platform/installations/:id`, `GET /v1/platform/settings`, `PUT /v1/platform/settings/:key`, `GET /v1/platform/roles`, `POST /v1/platform/roles`, `DELETE /v1/platform/roles/:id`, `PUT /v1/platform/people/:id/home-org`, `GET /v1/platform/overview`, `GET /v1/platform/health`, `GET /v1/platform/oidc-providers`, `POST /v1/platform/oidc-providers`, `PATCH /v1/platform/oidc-providers/:id`, `DELETE /v1/platform/oidc-providers/:id`, `GET /v1/platform/agent-identities`, `POST /v1/platform/agent-identities`, `DELETE /v1/platform/agent-identities/:id`, `GET /v1/platform/otel-sources`, `POST /v1/platform/otel-sources/:service_name/onboard`, `GET /v1/platform/erasure-requests`, `POST /v1/platform/erasure-requests/:id/approve`, `POST /v1/platform/erasure-requests/:id/reject`, `POST /v1/platform/erasure` (09 §10 G34 item 8, G35 item 2, G36 item 12, G37 item 6) |

The routes added by 09 §10 F1 are `GET /.well-known/openid-configuration` (T19), `GET /v1/admin/people` (T40, query `?q=`), `GET /v1/admin/erasure` (T41, list), `GET /v1/test/clock` (T08) and the no-trailing-slash forms `GET /worker/notes` and `GET /worker/cas`.

Stub template (each module file; owner and error shape vary; the route's `errorShape` is `"cli"` for `/worker/*` and `/api/*`, `"api"` for everything else):
```ts
// Stub. Owned by T14 (see 09 §4.2). Replace the handlers; keep `routes` and `onStartup` exported.
import type { FastifyInstance } from "fastify";
import { AppError } from "@gitai/core";
import { defineRoute } from "../route.js";
import type { AppState } from "../state.js";

export function routes(app: FastifyInstance, _state: AppState): void {
  const notImplemented = async (): Promise<never> => { throw AppError.notImplemented(); };
  defineRoute(app, { method: "POST", url: "/worker/notes/upload", errorShape: "cli", handler: notImplemented });
  defineRoute(app, { method: "GET", url: "/worker/notes/", errorShape: "cli", handler: notImplemented });
  defineRoute(app, { method: "GET", url: "/worker/notes", errorShape: "cli", handler: notImplemented });
}
export async function onStartup(_state: AppState): Promise<void> {}
```

## Interfaces you consume
- `@gitai/core`: `Config`, `ConfigError`, `loadConfig`, `Stores`, `connectStores`, `AppError`, `migrate.run`, `Principal`, `PlatformRole`, `resolveCli`, `resolveWeb`, `policy.orgAccess`, `isOrgAdmin`, `newId` (T03, T04, T12 placeholders; 09 §5.1, §5.2): `AppError` members `status`, `code`, `publicMessage()` and `AppError.coded(...)` (09 §10 G39 item 3), `isOrgAdmin` (09 §10 G39 item 2), `config` fields as T03 spells them (`APP_ENV`, `DEV_AUTH`, `DATABASE_URL`, log level; `config.default_org_id` is for seeding only, requests use the `org` resolver, 09 §10 G34), `stores.test_clock: TestClock | null` with `set(Date | null)`, `stores.log` (pino, with the TS9 redaction paths), `stores.blob` (the `cas` container), `stores.ch`, `stores.pg`.
- Table `deployment_settings` (T04) for the `test.clock_now` row.
- Seeded Rust-era artefacts: none for this task (`task migrate` and the compose services already call `gitai-api migrate` and `gitai-api serve`; the Dockerfile and compose adaptation to Node is T02's).

## Steps
1. `package.json`: name `@gitai/api`, `"type": "module"`, `bin { "gitai-api": "dist/main.js" }`, dependencies `@gitai/core` (workspace), `fastify`, `@fastify/cookie`, `fastify-plugin`, `zod`, `commander`; dev: `vitest`, `tsx`, `@types/node`. Only packages from 09 §1 (TS7). Scripts: `build` (`tsc -b`), `test` (`vitest run --project unit`), as in 09 §8.
2. Write `test/skeleton.int.test.ts` and `test/resolvers.int.test.ts` (tables in "Tests to write") against `buildApp(state)`; they fail until the code exists. Then implement steps 3–11.
3. `errors.ts`:
   - Fastify `setErrorHandler`: pick the serializer from the route's `errorShape` (or the URL prefix when there is no route). Map: `AppError` → its `status`; a zod error from `defineRoute` is already an `AppError.invalidRequest`; a Fastify error with a 4xx `statusCode` (for example `FST_ERR_CTP_BODY_TOO_LARGE`, 413, or invalid JSON, 400) → `AppError.coded(statusCode, "invalid_request", <short text>)`; anything else → 500 `internal` with no detail, logged at `error` level with the full error and the `request_id` (TS4). Never put internals in the response.
   - `setNotFoundHandler` → 404 `not_found` in the prefix-implied shape.
   - `apiErrorBody`: `{"error":{"code": e.code, "message": e.publicMessage()}}`. `cliErrorBody`: `{"error": e.publicMessage(), "details": e.code}`.
4. `route.ts`:
   - `cliPrincipal`: `resolveCli(ctx.stores, ctx.req.headers)`; errors propagate (they are `AppError`; the CLI serializer renders them).
   - `webPrincipal`: first, if the method is mutating and the header `X-Requested-With` isn't exactly `gitai-web` → `AppError.forbidden("missing X-Requested-With")`. Then `resolveWeb(ctx.stores, ctx.req.cookies)` (parsed by `@fastify/cookie`, registered once in `buildApp`).
   - `cliPrincipal` and `webPrincipal` reject `kind: "pending"` with `AppError.coded(403, "pending_approval", …)`; `allowPending(inner)` runs the inner resolution and accepts it (hint above).
   - `org`: resolve from the principal (CLI and OTel tokens: home org; API keys: `api_keys.org_id`; web: header `X-Gitai-Org`, checked with T12's `policy.orgAccess`), else 403 `org_forbidden`. Also store the resolved `org_id` on the request (a decorated property) so the request log line carries it.
   - `requireOrgAdmin`: `webPrincipal` + `org`, then org role `admin` or a platform superuser grant with data access (`isOrgAdmin`), else `AppError.forbidden("admin only")`; operators and analysts get 403. On the settings routes only (`GET /v1/admin/settings`, `GET`, `PUT` and `DELETE /v1/admin/settings/:key`) it also accepts a `cliPrincipal` org key (`service` or `ci`) holding `admin:settings`, with the key's org as the request org (09 §10 G37 item 2, G39 item 2).
   - `requirePlatform(roles)`: `webPrincipal`, then a platform grant whose role is in `roles`, else `AppError.forbidden("platform role required")`.
   - `defineRoute` as described above.
5. `app.ts` (`buildApp`): `Fastify({ ignoreDuplicateSlashes: true /* the CLI can send //worker/... (T11 double_slash_path) */, loggerInstance: stores.log, disableRequestLogging: true, genReqId: <x-request-id header value if present, else newId()>, requestIdHeader: "x-request-id", bodyLimit: 64 * 1024 * 1024, requestTimeout: 120_000, forceCloseConnections: "idle", rewriteUrl })`.
   - `rewriteUrl(req)`: if the path contains `//`, return the URL with runs of `/` collapsed to one, keeping the query (NOT-003, ING-018; 05 §1.1). Doing it in `rewriteUrl` applies it before route matching.
   - Hooks (registered before any route, so encapsulated raw-body scopes inherit them): `onRequest` sets the response header `x-request-id` to `req.id`; `onResponse` writes one structured line through `req.log` with `{ request_id, org_id (the resolved org or null), method, path (without the query string), status, duration_ms }` and **no** headers and no bodies (TS9). `req.log` is a pino child of `stores.log` that already carries `request_id`.
   - Register `@fastify/cookie`, the app-level content-type parsers (see `defineRoute`), `registerErrorHandling`.
6. `routes/index.ts`: `registerRoutes(app, state)` calling every module's `routes(app, state)` in table order; `onStartupAll(state)` awaiting every module's `onStartup` in table order, failing startup if any rejects. `test_support.routes` registers only when `state.stores.test_clock !== null`.
7. `health.ts`:
   - `GET /healthz` → `200 {"status":"ok"}` always (process only).
   - `GET /readyz` → run, concurrently (`Promise.allSettled`) and each with a 2 s timeout: `SELECT 1` on Postgres, `SELECT 1` on ClickHouse, and a Blob probe (`stores.blob.exists("_readyz")`: a boolean either way counts as reachable; a thrown error or the timeout counts as failed). All good → `200 {"status":"ready"}`; else `503 {"status":"not_ready","failed":[…]}` listing any of `"postgres"`, `"clickhouse"`, `"blob"` (NFR-021). Clear the timers so a slow probe never keeps the process alive.
8. `test_support.ts`:
   - `POST` body `{"now": string|null}` (zod: RFC 3339 string with offset, or null; anything else → 400 `invalid_request`) → upsert `INSERT INTO deployment_settings (key, value) VALUES ('test.clock_now', $json::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value` (09 §10 G36 item 4) → `stores.test_clock` (non-null when the route is registered; if it is somehow `null`, throw `AppError.internal(...)`, 500 `internal`) `.set(now === null ? null : new Date(now))` → `200 {"now": <stores.clock.now().toISOString()>}`.
   - `GET` → `200 {"now": <stores.clock.now().toISOString()>}`.
9. `serve(config)`: `connectStores(config)` (it refuses a privileged runtime DB login in `prod`, 09 §10 G24); build `AppState`; `buildApp`; `onStartupAll`; `app.listen({ host: "0.0.0.0", port: 8080 })`; on SIGTERM/SIGINT call `app.close()` (stops accepting, lets in-flight requests finish, closes idle keep-alive connections), then `stores.close()`, then resolve.
10. `main.ts` (`commander`): `serve` (default) → `serve(loadConfig())`; `migrate` → `migrate.run(loadConfig())`; `reencrypt-secrets` stub. On any error write the message to stderr (no secrets: `Config` redacts `Secret` values) and exit with status 1 (09 §10 G10; no `console.*`). A `ConfigError` names every missing or invalid variable (T03), so `DATABASE_URL` missing or `APP_ENV=prod` with `DEV_AUTH=1` stops startup with that name in the message.
11. Create every stub module from the table using the template; dashboard-style routes (`/v1`, `/auth`, `/hooks`, `/.well-known`, `/internal`) use `errorShape: "api"`, `/worker/*` and `/api/*` routes use `errorShape: "cli"`.
12. Run the tests until they pass.

## Rules and edge cases
- Don't implement any owner's logic, even partially. Stubs only.
- Don't add a global auth hook: each route declares the resolvers it needs (some routes are unauthenticated by contract, for example `/worker/oauth/*`, `/worker/releases`, `/hooks/github`).
- Route paths must be exactly as in the table (the CLI depends on `/worker/notes/` with the trailing slash; no trailing-slash tolerance is configured, so each form is its own `defineRoute` call).
- Never log request bodies, `Authorization`, `X-API-Key` or cookies.
- The `test.clock_now` row is written only by `POST /v1/test/clock`, which exists only in `APP_ENV=test`.
- Expected failures are `AppError`; no `throw new Error(...)` for them, no non-null assertions, no `any`, no floating promises, no `console.*`, no bare `new Date()` (09 §9 item 3).

## Tests to write
`server/packages/api/test/skeleton.int.test.ts` — build `buildApp(state)` with `Stores` connected to the compose stores (`task test:integration` runs `migrate` first; the test connects with the runtime `DATABASE_URL`, 09 §10 G24) and call it with `app.inject(...)`. Run by `task test:integration`; single file: `pnpm --filter @gitai/api exec vitest run test/skeleton.int.test.ts`. The two double-slash tests start the app with `app.listen({ port: 0 })` and call it with `fetch`, because an injected request URL starting with `//` can be mis-parsed as a protocol-relative URL.

| Test | Request | Expected | Covers |
|---|---|---|---|
| `every_route_is_stubbed` | each (method, path) in the route table except health and test clock, path params filled with dummy values | status 501; `/v1`, `/auth`, `/hooks`, `/.well-known` and `/internal` routes return `{"error":{"code":"not_implemented",…}}`; `/worker` and `/api` routes return `{"error":…,"details":"not_implemented"}`; none returns 404 | PLT-012, IDN-035, CMP-003 |
| `f1_routes_present` | `GET /.well-known/openid-configuration`, `GET /v1/admin/people?q=a`, `GET /v1/admin/erasure`, `GET /worker/cas` | 501 each | PLT-012 |
| `unknown_route_404` | `GET /nope` | 404 | PLT-012 |
| `double_slash_collapsed` | `POST //worker/oauth/token`, `POST //worker/metrics/upload` | 501 (route matched), not 404 | NOT-003, ING-018 |
| `notes_trailing_slash` | `GET /worker/notes/?commits=abc` and `GET /worker/notes?commits=abc` | 501 each | NOT-003 |
| `healthz_ok` | `GET /healthz` | 200 `{"status":"ok"}` | NFR-021 |
| `readyz_ready` | stores up | 200 `{"status":"ready"}` | NFR-021 |
| `readyz_not_ready` | `Stores` whose ClickHouse client points at `http://127.0.0.1:1` | 503, `failed` contains `clickhouse` | NFR-021 |
| `test_clock_roundtrip` | APP_ENV=test: POST `{"now":"2026-01-01T00:00:00Z"}`, then GET | both return `2026-01-01T00:00:00Z` (as `toISOString()`, `2026-01-01T00:00:00.000Z`); the `deployment_settings` row `test.clock_now` holds that string; POST `{"now":null}` → real time and the row holds JSON `null` | PLT-010 |
| `test_clock_bad_body` | APP_ENV=test: POST `{"now":"yesterday"}` | 400 `invalid_request` | PLT-010 |
| `test_clock_absent_outside_test` | APP_ENV=dev and APP_ENV=prod (config built in the test): POST and GET `/v1/test/clock` | 404 each | PLT-010 |
| `request_id_echoed` | any request with `x-request-id: abc` | response header `x-request-id: abc`; without it, a UUID is generated | NFR-020 |
| `request_log_fields` | capture the pino output with a test destination during one request (including an `authorization` header) | the request's log line is JSON with `org_id` and `request_id` and no `authorization` value | NFR-020 |
| `body_limit` | POST 65 MiB to `/worker/metrics/upload` | 413 (in the CLI shape for that path) | PLT-011 |
| `raw_body_exact_bytes` | a test-only route with `rawBody: true`; POST bytes that are valid JSON with odd whitespace and key order, then an arbitrary gzip-compressed buffer with `Content-Encoding: gzip`, then a body with no `Content-Type` | the handler's `body` is a `Buffer` byte-identical to what was sent each time | PLT-011 (TS5) |
| `stub_post_without_body` | `POST /v1/api-keys` with `Content-Type: application/json` and an empty body | 501, not 400 | PLT-012 |

`server/packages/api/test/resolvers.int.test.ts` — test-only routes defined with `defineRoute` on a fresh Fastify app with the same hooks and error handling (a small helper in the test builds it). The file mocks the T12-owned functions with `vi.mock("@gitai/core", …)` (keep the real module and replace `resolveCli`, `resolveWeb` and `policy.orgAccess` with `vi.fn()`), so it runs without T12.

| Test | Request | Expected | Covers |
|---|---|---|---|
| `csrf_required` | `POST /v1/t` whose route calls `webPrincipal`, no header | 403 `forbidden`; with `X-Requested-With: gitai-web` → 401 `unauthenticated` (stubbed resolver) | IDN-010 |
| `require_admin_rejects` | route with `requireOrgAdmin`; resolver stubbed to return a member, then a platform operator | 403 `forbidden` both times; a platform superuser passes | IDN-034 |
| `settings_key_accepted` | route `PUT /v1/admin/settings/:key` with `requireOrgAdmin`; resolver stubbed to return an org `ci` key with `admin:settings`, then the same key on a non-settings route, then a personal key | passes, then 403, then 403 (09 §10 G39 item 2) | IDN-029 |
| `pending_rejected_unless_allowed` | resolver stubbed to return `{ kind: "pending", … }`; one route with `webPrincipal`, one with `allowPending(webPrincipal)` | first 403 `pending_approval`, second 200 | ORG-020 |
| `cli_principal_rejects` | route with `cliPrincipal`, no headers | 401 with a JSON body whose `error` is a string | IDN-031, CMP-003 |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `task test:integration` exits 0.
- [ ] With the compose stack (T02) up (`task stack:up`), `curl --cacert deploy/compose/certs/rootCA.pem https://gitai.localtest.me/healthz` prints `{"status":"ok"}` and `curl --cacert deploy/compose/certs/rootCA.pem -o /dev/null -w '%{http_code}' https://gitai.localtest.me/readyz` prints `200`.
- [ ] `task migrate` (= `node server/packages/api/dist/main.js migrate`) exits 0 against the compose stores, twice in a row.
- [ ] `env -u DATABASE_URL pnpm --filter @gitai/api exec tsx src/main.ts serve` exits with status 1 and prints a message containing `DATABASE_URL`; with `APP_ENV=prod DEV_AUTH=1` it exits 1 and the message names `DEV_AUTH`.
- [ ] `ls server/packages/api/src/routes/*.ts | grep -v index.ts | wc -l` prints `26` (one per module in the route table: 24 of 09 §4.2 plus `budgets.ts` and `export.ts` from 09 §10 G40; with `index.ts` the directory holds 27 files, 09 §10 G36 item 13; see "TypeScript notes and open questions", item 1), and every stub file's first line names its owner.
- [ ] `task fmt` and `task lint` exit 0 (09 §9).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (not retyped or summarised).

## Out of scope
- Real handlers (owners in the table). Real authentication (T12). OpenAPI docs.
- Making the worker follow the test clock (T05 reads the `test.clock_now` row).

## Hand-off notes
- Owners: replace handlers in your module only; keep `routes` and `onStartup` exported. Use `cliPrincipal` on CLI routes, `webPrincipal` plus `org` or `requireOrgAdmin` on dashboard routes, `requirePlatform` on `/v1/platform/*`, `allowPending` only on the 09 §10 G35 item 7 routes, `rawBody: true` where the exact bytes matter (notes, metrics, logs, OTLP, CAS, webhooks; TS5), and `stores.clock.now()` for time.
- T12: implement `resolveCli`/`resolveWeb` and `policy.orgAccess` in `@gitai/core`; nothing in the api package needs to change.
- T09: `/v1/test/clock` exists only with `APP_ENV=test` (`.env.test`); after `POST` returns, the worker sees the new time from its next claim.
- T02: the compose commands `gitai-api serve` and `gitai-api migrate` are replaced by `node server/packages/api/dist/main.js serve` and `… migrate` (decided, 09 §10.8 TS13); the package `bin` entry is for local use only.
- The `test.clock_now` row (test only) lives in `deployment_settings` (09 §10 G36 item 4).
- No dependency added beyond 09 §1.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **Module count: 24 versus 26.** The Rust-era task counted 24 stub files ("one per row of the route table") but its own G40 paragraph also asks for `routes/budgets.ts` (T50) and `routes/export.ts` (T36), and 09 §4.2 lists neither (it says T08 creates "every route below"). Suggested default (applied): create 26 modules; the Definition of done checks 26. If the owner prefers 24, drop those two stubs and let T50 and T36 create their files with a registration line in `routes/index.ts`.
2. **Membership route path.** The Rust-era route table had `DELETE /v1/admin/people/{id}/membership`; 09 §4.2 and §10 G39 item 9 say `DELETE /v1/admin/memberships/{person_id}` (and that G39 replaces the older path). The table above follows 09.
3. **`HttpReply` and `rawBody` mechanics are not fully specified in 09 §5.9.** `HttpReply<R>` is named but not defined, and nothing says how `rawBody` is realised in Fastify. Suggested default (applied): the `HttpReply` shape and the encapsulated-scope parser above. Needs confirmation as a 09 clarification; owners rely on `body` being a `Buffer` with `rawBody: true`.
4. **Gzip request bodies.** The Rust-era task did not mention gzip, but the CLI may send compressed bodies. Suggested default (applied): raw-body routes receive the bytes exactly as sent (so the raw archive and HMAC checks see them, D52, TS5) and never reject a `Content-Encoding: gzip` request; a route that needs the decompressed text (notes, metrics) decompresses with `node:zlib` itself, after archiving. If 05 turns out to require server-side transparent decompression, record it as a question for T14 and T16.
5. **413 error code.** 09 §4.1 has no code for "payload too large". Suggested default (applied): status 413 with code `invalid_request` in the shape implied by the URL.
6. **`policy.orgAccess` name.** 09 §5.2 does not list the org-access check by name (G34 item 5 and the Rust-era text call it `policy::org_access`). The camelCase form is assumed; use T12's actual export and record the difference.
