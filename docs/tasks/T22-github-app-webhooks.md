# T22 — GitHub App, GitHub client, webhook endpoint and dispatch

> Incorporates 09 §10 amendments: A1, A2, A4, A5, A6, A8, G34, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 4 |
| Size | M |
| Depends on | T05, T08 |
| Blocks | T23, T25, T27, T47 |
| Implements | ORG-004 (partly: webhooks to the installation's org), GH-001, GH-002, GH-003, GH-004, GH-005, GH-006, GH-007, GH-008, GH-009, GH-013 (partly: redirect alias on rename), GH-027, GH-028, GH-029 (partly: client side; config parsing is T03), GH-039 (partly: webhook trigger) |
| Branch | `task/T22-github-app-webhooks` |

**Goal:** Install the server as a GitHub App, receive and verify every webhook, store each delivery exactly once, keep `git_installations` and `repos` current, enqueue the mapped job, and provide the one GitHub client every other task uses.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` and `task test:e2e -- -k T22` exit 0, and an unsigned `POST /hooks/github` returns 401 while a signed `ping` returns 202.

## Goal
The server can be installed as a GitHub App on one or more GitHub organizations (each installation belongs to one org, 09 §10 G34), receives every subscribed webhook, verifies and stores it exactly once, keeps `git_installations` and `repos` current, and turns each event into the right job. The worker has one GitHub client (app JWT, cached installation tokens, pagination, GraphQL, rate-limit handling) that every other GitHub task uses. After this task, no other code talks to GitHub's REST or GraphQL API except through `GithubClient` from `@gitai/worker` (the only exception is T27's user OAuth exchange, which uses a user token, not the App).

## Read first
- SPECS.md §10 (GH-001 to GH-009, GH-013, GH-027 to GH-029, GH-039)
- 09 §2 (ownership), §4.1–§4.2 (route `/hooks/github`), §5.0 (Rust-to-TypeScript mapping), §5.7 (client interface), §5.9 (`defineRoute`, `rawBody`, job handler pattern), §6.1–§6.3 (queue, job kinds, webhook → job mapping), §7 (config), §8.3–§8.4 (mock GitHub, fixtures), §9, §10 A1, A2, A4, A5, A6, A8, G3, TS1 to TS9
- T05 task file "Interfaces you provide" (`enqueue(db, org, job, now)`, `NewJob`, `JobCtx`, the placeholder `github` module in `@gitai/worker`)
- T08 task file "Interfaces you provide" (`AppState`, `defineRoute`, the route module template)
- 03 §3.3 (GitHub App configuration: permission table, webhook subscriptions)
- 04 §1.4 (`git_installations`, `repos`), §1.5 (`webhook_deliveries`); T04's DDL for these tables
- 02 D21, D30

## Context
- GitHub only (D21). Every row carries the installation's org (09 §10 G34, D63).
- The webhook endpoint answers fast (202 within 1 s) and **never calls GitHub**. All work happens in jobs.
- GitHub retries deliveries it thinks failed and sometimes delivers twice. Uniqueness is the `X-GitHub-Delivery` header (a GUID). A duplicate delivery returns 200 and does nothing.
- Signature: header `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256 of the **raw request body** with `GITHUB_WEBHOOK_SECRET`. The route declares `rawBody: true` (09 §5.9, TS5) so the handler receives the exact bytes as a `Buffer`; compute the HMAC with `node:crypto` (`createHmac`) and compare with `timingSafeEqual` (compare digests of equal length; a header of the wrong length or format is simply a mismatch). Missing or wrong → 401.
- App authentication: a JWT signed RS256 with the App's private key (`GITHUB_APP_PRIVATE_KEY_PATH`) using `jose`, claims `{"iat": now-60, "exp": now+540, "iss": "<GITHUB_APP_ID>"}`. GitHub's downloaded App keys are usually PKCS#1 (`BEGIN RSA PRIVATE KEY`); `jose`'s `importPKCS8` rejects that form, so create the key with `createPrivateKey(pem)` from `node:crypto` (accepts both) and pass the `KeyObject` to `SignJWT.sign`. Exchange the JWT for an installation token with `POST {GITHUB_API_URL}/app/installations/{installation_id}/access_tokens` (headers `Authorization: Bearer <jwt>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`). Response `{"token": "...", "expires_at": "<rfc3339>"}`. Tokens last 1 hour; cache until 5 minutes before `expires_at`.
- REST calls with an installation token use header `Authorization: token <installation_token>`.
- HTTP client: built-in `fetch` (09 §1). The constructor accepts an optional `fetch` so tests can substitute one.
- Pagination: GitHub returns a `Link` header with `rel="next"`; follow it until absent. Always request `per_page=100`.
- Rate limits: a 403 or 429 with `x-ratelimit-remaining: 0` means wait until `x-ratelimit-reset` (epoch seconds); a `retry-after` header (seconds) means a secondary rate limit. Both become `GhError` with `kind: "rate_limited"` and `retry_at` (09 §5.7).
- Event subscriptions (D30, 03 §3.3): `push`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `check_suite`, `check_run`, `workflow_run`, `deployment`, `deployment_status`, `installation_repositories`, `repository`, `organization`, `member`. GitHub always sends `installation` events to Apps (they are not listed in the manifest) and sends `ping` when the App is created.
- What T04 already created (do not re-create): `repos.full_name` (NOT NULL), `repos.url_key` (NOT NULL, lowercase), `repos.default_branch` (NOT NULL DEFAULT `'main'`), the deployment-wide unique constraints `repos (provider, external_id)` and `git_installations (provider, external_id)` (09 §10 G36 item 11), and `webhook_deliveries.action`. T04 also creates `repos.active` and `git_installations.suspended_at` (T05's `repo_sync` schedule needs them before this task exists), so this task has no migration; it only writes those columns.
- T05 created a placeholder `server/packages/worker/src/github/index.ts` exporting `GithubClient` (09 §10 A5). You replace the placeholder and keep the exported name. `JobCtx.github` is a `GithubClient` (09 §6.1).
- Job handlers in `@gitai/worker` use `JobCtx` and `JobHandler` (09 §10 A2). Queue functions take an explicit `now` (`stores.clock.now()`).

**Multiple orgs (09 §10 G34, D63).** Webhooks resolve the org through `git_installations.org_id`; `installation.created` for a new installation creates it in the default org (a platform admin maps it later, T47). Store and enqueue inside `db.withOrg(stores, installation.org_id, ...)`.

## You own
- `server/packages/api/src/routes/github_hooks.ts` (replace the T08 stub)
- `server/packages/worker/src/github/index.ts`, `client.ts`, `jwt.ts`, `error.ts` (replace T05's placeholder `index.ts`). `src/github/normalize.ts` is owned by T25, which adds the line `export * as normalize from "./normalize.js";` to your `index.ts` under the registration-line exception (09 §10 A4).
- `deploy/github-app/manifest.json`, `deploy/github-app/README.md` (09 §10 A6)
- `tests/fixtures/github/**` (you create the directory and the files in step 8; later tasks add files)
- `tests/mock-github/routes/t22_*.json`
- `tests/e2e/test_T22_*.py`
- Tests: `server/packages/worker/test/github_client.int.test.ts`, `server/packages/api/test/github_hooks.int.test.ts`, and unit tests next to the code (`server/packages/worker/src/github/*.test.ts`)

## Interfaces you provide
09 §5.7 plus the additions of 09 §10 G3, made concrete:
```ts
// @gitai/worker github
export class GithubClient {
  constructor(opts: { app_id: string; private_key_pem: string; api_base_url: string; graphql_url: string; git_url_template: string;
                      fetch?: typeof fetch; clock?: Clock });                      // clock defaults to SystemClock; the worker passes stores.clock, tests pass a TestClock (G3 with_clock)
  static fromConfig(config: Config, clock?: Clock): GithubClient;                  // G3 from_config + with_clock; never throws for a missing App (see below)
  installationToken(installation_id: number): Promise<string>;                     // cached until 5 min before expiry
  get(installation_id: number, path: string): Promise<JsonValue>;
  getPage(installation_id: number, path_or_url: string): Promise<GhPage>;          // G3
  paginate(installation_id: number, path: string): Promise<JsonValue[]>;           // follows Link headers
  graphql(token: string, query: string, vars: JsonValue): Promise<JsonValue>;
  cloneUrl(full_name: string, token: string): string;                              // from GITHUB_GIT_URL_TEMPLATE
}
export interface GhPage { body: JsonValue; next: string | null; rate_remaining: number | null; rate_reset: Date | null }
export class GhError extends Error {
  kind: "rate_limited" | "not_found" | "forbidden" | "unauthorized" | "server" | "other" | "not_configured";   // "not_configured" is the G3 NotConfigured variant
  status: number | null; retry_at: Date | null;
  intoOutcome(now: Date, attempt: number): JobOutcome;                              // G3 into_outcome; handlers return err.intoOutcome(ctx.stores.clock.now(), ctx.attempt)
}
  // rate_limited -> { kind: "retry", after_ms: max(retry_at - now, 5000), reason }, not_found -> { kind: "fail" }, not_configured -> { kind: "fail" },
  // everything else -> { kind: "retry", after_ms: defaultBackoffMs(attempt) } (T05: 30 s x 2^attempt capped at 1 h)

/** Installation external id (git_installations.external_id as a number) and repos.full_name for a repo. */
export function installationForRepo(stores: Pick<Stores, "pg">, org: Uuid, repo_id: Uuid): Promise<[number, string]>;   // throws AppError.notFound
```
- **Keep `createGithubClient(config, clock)`** (09 §10.8 TS17; T05's `worker/src/github/index.ts` exports it and T05's `main.ts` calls it, and T22 does not own `main.ts`): it must remain exported and return `GithubClient.fromConfig(config, clock)`. T38/T25 import `production` from `@gitai/worker` (T05 exports the namespace).
- `fromConfig(config, clock?)` is the TypeScript form of T05's `from_config` plus `with_clock`. The worker calls `GithubClient.fromConfig(config, stores.clock)`. If `GITHUB_APP_ID` or `GITHUB_APP_PRIVATE_KEY_PATH` is unset, `fromConfig` still returns a client and every method that needs the App throws `GhError{ kind: "not_configured" }`, so the worker starts in a dev stack without an App. (The raw constructor takes the §5.7 options and is used by tests.)
- `get` returns the parsed JSON body for 2xx. `getPage` returns one page plus its `next` link and rate-limit headers (T26 uses it to save progress between pages). `paginate` concatenates the array bodies of every page. Endpoints that return `{ "total_count", "<items>": [] }` (check runs) are paged by the caller with `getPage`; say so in a doc comment.
- `graphql` POSTs `{"query": ..., "variables": ...}` to `GITHUB_GRAPHQL_URL` with `Authorization: bearer <token>`; a non-empty `errors` array throws `GhError{ kind: "other", status: 200 }` whose message carries the errors JSON (never a token).
- `cloneUrl` substitutes `{token}` and `{full_name}` into `GITHUB_GIT_URL_TEMPLATE`.

Webhook endpoint: `POST /hooks/github` (09 §6.3), dispatch table in step 6.

## Interfaces you consume
- `jobs.enqueue(db, org, job, now)` and `NewJob` (T05, 09 §6.1): `Promise<Uuid | null>`. The payloads and dedupe keys are exactly those of 09 §6.2; if T05 ships builder helpers per kind, use them, but never change a payload or dedupe key.
- `Stores`, `Config`, `Clock`, `AppError`, `db.withOrg`, `db.withPlatform`, `newId` (T03); `normalizeRepoUrl`, `urlKey` from `@gitai/compat` (T06).
- `AppState`, `defineRoute` and the route module template (T08).
- If T05 is not merged yet, code against the signatures in T05's task file and use a test double.

## Steps
1. **Module layout.** Replace `server/packages/worker/src/github/index.ts` with re-exports of `GithubClient`, `GhPage`, `GhError` and `installationForRepo` from `client.ts` and `error.ts`. This is the only `index.ts` in the directory, so `export *` is allowed there. Do not touch `worker/src/index.ts` (T05 already exports the `github` module).
2. **No migration.** Check that T04's schema has `repos.active` and `git_installations.suspended_at`; if not, stop and report it (don't add them here).
3. **JWT (`jwt.ts`).** Read the PEM at construction into a `KeyObject` (`createPrivateKey`). `appJwt(now: Date): Promise<string>` signs with `jose` `SignJWT` (header alg RS256) and the claims in Context.
4. **Client (`client.ts`).** Common headers: `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: gitai-teams`. Timeout 30 s per request (`AbortSignal.timeout(30_000)`). Paths passed to `get`/`getPage`/`paginate` start with `/` and are appended to `GITHUB_API_URL`; absolute URLs (from `Link` headers) are used as given. In `paginate` and `getPage`, add `per_page=100` (`&` if the path already has `?`, otherwise `?`) unless the URL already has `per_page`. Parse `Link` with `nextLink(header: string): string | null` (split on `,`, find `rel="next"`, strip `<` `>`). Map statuses: 401 → `unauthorized`; 404 → `not_found`; 403 or 429 with `x-ratelimit-remaining: 0` (retry at `x-ratelimit-reset`) or with `retry-after` (retry at now + seconds) → `rate_limited`; other 403 → `forbidden`; 5xx → `server`; other non-2xx, connection errors, JSON decode errors and GraphQL `errors` → `other` (`status` null for connection and decode errors). Log every call at `debug` (pino child logger) with method, path without query string, status and `x-ratelimit-remaining`; never log tokens or the clone URL.
5. **Token cache.** `installationToken` returns the cached token if `expires_at - clock.now() > 5 min`; otherwise it POSTs for a new one and caches it (a `Map<number, { token: string; expires_at: Date }>`). Concurrent callers for the same installation share one in-flight request.
6. **Webhook endpoint (`routes/github_hooks.ts`).** `defineRoute` with `method: "POST"`, `url: "/hooks/github"`, `errorShape: "api"`, `rawBody: true`, a route-level body limit of 25 MiB (larger bodies get 413; see "TypeScript notes and open questions"). No resolver and no CSRF (09 §4.1; T08 exempts `/hooks/github`). Handler steps, all inside one Postgres transaction:
   1. Take the raw body (`Buffer`) and headers `X-GitHub-Event`, `X-GitHub-Delivery`, `X-Hub-Signature-256`. Missing event or delivery → 400 `invalid_request`.
   2. Verify the signature (`createHmac` + `timingSafeEqual`). Missing or wrong → 401 `unauthenticated`. Nothing is stored.
   3. Parse JSON from the raw body (zod-validated envelope: object). Failure → 400 `invalid_request`.
   3a. Find the org (09 §10 G34 item 5, G36 item 11): look up `git_installations` by `provider = 'github'` and `external_id = payload.installation.id` with `db.withPlatform`; use its `org_id`. If the payload has no installation (`ping`) or the installation is unknown (a new `installation.created`), use the default org. Run steps 4 to 7 inside `db.withOrg(stores, that org, ...)`.
   4. Insert, with `now = stores.clock.now()`:
      ```sql
      INSERT INTO webhook_deliveries (id, org_id, provider, delivery_id, event, action, payload, received_at)
      VALUES ($1, $2, 'github', $3, $4, $5, $6, $7)
      ON CONFLICT (delivery_id) DO NOTHING
      RETURNING id;
      ```
      `action` = `payload.action` as text, or NULL. No row returned → duplicate → commit and return **200** `{"status":"duplicate"}`.
   5. Dispatch by event (09 §6.3), enqueueing in the same transaction (`enqueue(tx, org, job, now)`) with the payload and dedupe key of 09 §6.2:
      | `X-GitHub-Event` | Action |
      |---|---|
      | `ping` | nothing |
      | `push` | `push_record` `{delivery_id}` (dedupe `delivery:{delivery_id}`) with `priority = 5` (landed data first) |
      | `pull_request` | `pr_upsert` `{delivery_id}` |
      | `pull_request_review` | `review_upsert` `{delivery_id}` |
      | `pull_request_review_comment`, `pull_request_review_thread` | `review_comment_upsert` `{delivery_id}` |
      | `check_suite`, `check_run`, `workflow_run` | `check_upsert` `{delivery_id}` |
      | `deployment`, `deployment_status` | `deployment_upsert` `{delivery_id}` |
      | `installation`, `installation_repositories`, `repository` | inline handling, step 7 |
      | `organization`, `member`, `membership` | `identity_sync` `{scope: "all"}` (dedupe `identity:all`) |
      | anything else | nothing (stored only) |
   6. Commit; return **202** `{"status":"accepted"}`.
7. **Inline installation handling** (same transaction; no GitHub calls):
   - `installation` actions `created`, `new_permissions_accepted`, `unsuspend`: upsert `git_installations (id = newId(), org_id, provider = 'github', external_id = payload.installation.id::text, account_login = payload.installation.account.login)` `ON CONFLICT (provider, external_id) DO UPDATE SET account_login = EXCLUDED.account_login, suspended_at = NULL` (never change `org_id` on conflict; only `org_remap` moves an installation, 09 §10 G36 item 11). For each item in `payload.repositories` (fields `id`, `name`, `full_name`, `private`): repo upsert (below).
   - `installation` actions `deleted`, `suspend`: set `suspended_at = now` and `UPDATE repos SET active = false WHERE installation_id = <row id>`.
   - `installation_repositories`: `repositories_added[]` → repo upsert; `repositories_removed[]` → `active = false`.
   - `repository` actions `created`, `renamed`, `transferred`, `archived`, `unarchived`, `privatized`, `publicized`, `edited`: repo upsert from `payload.repository` (has `id`, `full_name`, `private`, `archived`, `default_branch`). For `renamed`, also insert the **old** URL into `repo_aliases (org_id, url_key, repo_id, source = 'redirect')` `ON CONFLICT (url_key) DO NOTHING` (`url_key` is unique across the deployment, 09 §10 G36 item 11); the old full name is `payload.repository.owner.login + "/" + payload.changes.repository.name.from`. `deleted` → `active = false`.
   - **Lookup before every installation or repo upsert** (09 §10 G39 item 5, G36 item 11): first `SELECT id, org_id` by `(provider, external_id)` with `db.withPlatform`. If the row exists, run the update inside `db.withOrg(stores, <that row's org_id>, ...)`, keep its `id` and never change `org_id` (only `org_remap` does); if it doesn't, insert it in the installation's org. Under row-level security an `ON CONFLICT` against a row in another org would fail, which this lookup avoids. (Because the whole handler runs in one transaction per step 6, do the platform lookups before opening the org transaction, or run the update for an existing row in its own org transaction after the delivery row is committed; either way the delivery insert and the enqueue stay atomic.)
   - **Repo upsert** (`$url` = `normalizeRepoUrl("https://github.com/" + full_name)`, `$key` = `urlKey($url)`, `$branch` = the payload's `default_branch` or NULL when absent, as in installation payloads):
     ```sql
     INSERT INTO repos (id, org_id, installation_id, provider, external_id, full_name, url_normalized, url_key,
                        default_branch, private, archived, active)
     VALUES ($id, $org, $inst, 'github', $gh_id::text, $full_name, $url, $key,
             COALESCE($branch, 'main'), $private, COALESCE($archived, false), true)
     ON CONFLICT (provider, external_id) DO UPDATE SET   -- deployment-wide key; org_id is never updated here (G36 item 11)
       installation_id = EXCLUDED.installation_id, full_name = EXCLUDED.full_name,
       url_normalized = EXCLUDED.url_normalized, url_key = EXCLUDED.url_key,
       default_branch = COALESCE($branch, repos.default_branch),
       private = EXCLUDED.private, archived = COALESCE($archived, repos.archived), active = true
     RETURNING id;
     ```
     (`normalizeRepoUrl` returns `string | null`; a null result is an invalid payload: skip that repo and log it.) T23 reads the real `default_branch` from GitHub on its first `repo_sync`. After every repo upsert enqueue `repo_sync` `{repo_id}` (dedupe `repo_sync:{repo_id}`).
8. **Fixtures.** Create these files under `tests/fixtures/github/`, starting from GitHub's documented example payloads (docs.github.com "Webhook events and payloads") and editing them to use org `acme`, repos `acme/alpha` (id 1001), `acme/beta` (id 1002), `acme/gamma` (id 1003), installation id 7001, users `alice` (id 501), `bob` (id 502), `carol` (id 503). Keep SHAs as placeholders `"{{sha:<name>}}"`; the e2e helper (T09 `github_webhook(..., **overrides)`) replaces them with real SHAs from the bare remotes. Write `tests/fixtures/github/README.md` listing the placeholder names each fixture uses.
   - `ping/default.json`
   - `installation/created.json` (repositories: alpha, beta, gamma), `installation/deleted.json`
   - `installation_repositories/added.json`, `installation_repositories/removed.json`
   - `repository/renamed.json` (alpha renamed from `alpha-old`), `repository/archived.json`
   - `push/alpha_main.json`, `push/alpha_feature.json`, `push/alpha_main_forced.json`, `push/alpha_tag_v1.json`
   - `pull_request/{opened,edited,synchronize,ready_for_review,converted_to_draft,review_requested,labeled,reopened,closed_unmerged,closed_merged_alpha,closed_merged_beta,closed_merged_gamma}.json`
   - `pull_request_review/{approved,changes_requested,commented,dismissed}.json`
   - `pull_request_review_comment/{created,edited,reply}.json`
   - `pull_request_review_thread/{resolved,unresolved}.json`
   - `check_suite/completed.json`, `check_run/{completed_success,completed_failure,rerequested}.json`, `workflow_run/completed_attempt2.json`
   - `deployment/created_production.json`, `deployment_status/{success_production,failure_production,success_staging}.json`
   - `organization/member_added.json`, `member/added.json`
   - `star/created.json` (an unsubscribed event, for the "stored, no job" test)
9. **Mock GitHub route** (`tests/mock-github/routes/t22_access_token.json`): `POST /app/installations/7001/access_tokens` → 201 `{"token":"ghs_test7001","expires_at":"2099-01-01T00:00:00Z"}`.
10. **GitHub App manifest** (`deploy/github-app/manifest.json`), the JSON GitHub's "create App from manifest" flow accepts:
    ```json
    {
      "name": "git-ai Teams",
      "url": "https://<PUBLIC_BASE_URL host>",
      "hook_attributes": { "url": "https://<PUBLIC_BASE_URL host>/hooks/github", "active": true },
      "redirect_url": "https://<PUBLIC_BASE_URL host>/v1/github/link/callback",
      "callback_urls": ["https://<PUBLIC_BASE_URL host>/v1/github/link/callback"],
      "public": false,
      "default_permissions": {
        "metadata": "read", "contents": "read", "pull_requests": "read", "checks": "read",
        "actions": "read", "statuses": "read", "deployments": "read", "members": "read"
      },
      "default_events": ["push","pull_request","pull_request_review","pull_request_review_comment",
        "pull_request_review_thread","check_suite","check_run","workflow_run","deployment",
        "deployment_status","installation_repositories","repository","organization","member"]
    }
    ```
    `README.md` explains: create the App from the manifest in the organisation; download the private key into Key Vault; set `GITHUB_APP_ID`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` (from the App's OAuth settings, used by T27); install it on all repos; `installation` events are sent to every App without being listed; `checks: write` is a Phase 2 change (F12, GH-040).
11. **Tests.** Write the tests in "Tests to write" before or alongside steps 3–7; each must fail before the code exists.

## Rules and edge cases
- Tests that need an App private key use a throwaway RSA key generated once with `openssl genrsa 2048` and committed as `tests/fixtures/github/test-app-key.pem`. That path is allow-listed in T01's `.gitleaks.toml` (`tests/fixtures/`); a key anywhere else fails `task secrets:scan`. Never commit a real App key.
- The endpoint does only steps 6–7: no GitHub calls, no git, no normalization.
- The delivery insert and the enqueue are in one transaction: both happen or neither.
- An event for a repo id not in `repos` (the installation event was missed) is not the endpoint's problem: T25's handlers upsert the repo from `payload.repository` before using it.
- Store the full payload (including comment bodies) in `webhook_deliveries.payload`; the 14-day delete is T41's `retention_enforce`.
- The token cache is per process.
- Never log the webhook secret, tokens, JWTs or full payloads (pino redaction covers `body`, `authorization` and `*.token`, TS9).
- No non-null assertions, no `any`, no `console.*` (09 §9 item 3); parse every JSON payload with zod before use.

## Tests to write
API integration tests (`server/packages/api/test/github_hooks.int.test.ts`, against the integration Postgres; build the app with T08's app factory and call it with `app.inject`):
- `valid_signature_is_accepted` (GH-004): post `pull_request/opened.json` signed with the test secret → 202; one `webhook_deliveries` row with `action = 'opened'`; one `jobs` row kind `pr_upsert`, payload `{"delivery_id": "<id>"}`.
- `invalid_signature_is_rejected` (GH-004): same body, wrong secret → 401; zero `webhook_deliveries` rows and zero jobs. Missing header → 401.
- `duplicate_delivery_is_noop` (GH-005): post the same delivery id twice → second returns 200 `{"status":"duplicate"}`; still one delivery row and one job.
- `event_dispatch_table` (GH-007): for each fixture event in step 8, assert the job kind from the table in step 6 (parametrised with `it.each`); `pull_request_review_thread` → `review_comment_upsert`; `member/added.json` → `identity_sync` with payload `{"scope":"all"}`.
- `unknown_event_stored_without_job` (GH-008): `star/created.json` → 202, one delivery row, no job.
- `responds_without_calling_github` (GH-006): with `GITHUB_API_URL` pointing at a closed port, post `push/alpha_main.json` → 202 in under 1 s, and `pushes` is unchanged.
- `installation_created_upserts_repos` (GH-009): `installation/created.json` → 1 `git_installations` row, 3 `repos` rows with `full_name`, `url_key` and `default_branch = 'main'`, 3 `repo_sync` jobs.
- `installation_deleted_deactivates`: then `installation/deleted.json` → all 3 repos `active = false`, `suspended_at` set.
- `repository_archived_sets_flag` (GH-009): `repository/archived.json` → `repos.archived = true`.
- `repository_renamed_adds_alias` (GH-013): `repository/renamed.json` → `repos.full_name = 'acme/alpha'`, `repo_aliases` row with `urlKey(normalizeRepoUrl("https://github.com/acme/alpha-old"))`, `source = 'redirect'`.
- `ping_is_ok`: 202, no jobs.
- `body_too_large`: a 26 MB body → 413.

Worker tests (`server/packages/worker/test/github_client.int.test.ts`, plus unit tests next to the code where no database is needed). Stand in for GitHub with an in-process `node:http` server bound to `127.0.0.1:0` inside the test (no new packages; the mock-github container only runs in the e2e stack):
- `installation_token_cached` (GH-028): two calls → one POST to `/access_tokens`.
- `installation_token_refreshed_near_expiry` (GH-028): token expiring in 4 min (test clock) → new POST.
- `paginate_follows_link_header`: 3 pages of 100/100/7 items → 207 items.
- `get_page_returns_next_and_rate`: one page with `Link` and `x-ratelimit-remaining: 42` → `next` set, `rate_remaining = 42`.
- `rate_limit_maps_to_retry` (GH-027): 403 with `x-ratelimit-remaining: 0`, `x-ratelimit-reset: now+120` → `GhError{ kind: "rate_limited", retry_at ≈ now+120 }`; `intoOutcome(now, 0)` → `{ kind: "retry", after_ms ≈ 120000 }`. Same for 429 with `retry-after: 30`.
- `graphql_errors_are_errors`: 200 with `{"errors":[{"message":"x"}]}` → `GhError{ kind: "other", status: 200 }`.
- `jwt_claims`: verify the generated JWT with the public key (`jose` `jwtVerify`): `iss` = app id, `exp - iat = 600`.
- `not_configured_client`: `fromConfig` with no App id → returns a client; `get` rejects with `GhError{ kind: "not_configured" }`.

E2E (`tests/e2e/test_T22_webhooks.py`):
- `test_T22_install_and_dispatch`: replay `installation/created.json` then `pull_request/opened.json` through the `github_webhook` fixture → 3 repos; a `pr_upsert` job exists (its status may be `failed` with "not implemented" until T25 is merged; assert only that it exists).
- `test_T22_replay_is_idempotent` (GH-005): replay every fixture under `tests/fixtures/github/` twice → `webhook_deliveries` and `jobs` row counts equal those after the first replay.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs `server/packages/api/test/github_hooks.int.test.ts` and `server/packages/worker/test/github_client.int.test.ts`).
- [ ] `task test:e2e -- -k T22` exits 0.
- [ ] With `task stack:up` running: `curl -s -o /dev/null -w '%{http_code}' -X POST https://gitai.localtest.me/hooks/github -H 'X-GitHub-Event: ping' -H 'X-GitHub-Delivery: x1' -d '{}'` prints `401`; the same request signed with the dev `GITHUB_WEBHOOK_SECRET` prints `202`.
- [ ] `python3 -m json.tool deploy/github-app/manifest.json` exits 0, and the file lists exactly the 8 permissions (all `read`) and 14 events in step 10.
- [ ] `task fmt` and `task lint` exit 0; 09 §9 checklist.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Normalizing events into PR/review/check/deployment tables (T25), repo mirrors and the real `default_branch` (T23), identity (T27), backfill (T26), the GitHub OAuth user link (T27), deleting old `webhook_deliveries` (T41), `checks: write` (Phase 2, GH-040).

## Hand-off notes
- `repos.active` and `git_installations.suspended_at` come from T04; this task sets them. Downstream tasks use `repos.full_name` for API paths and `repos.active` to skip removed repos.
- `GithubClient.fromConfig(config, clock)` replaces T05's `from_config` placeholder: report to the integrator that T05's worker runtime must call it with `stores.clock` so token expiry follows the test clock (one line in T05's runtime).
- `GhError.kind = "not_configured"` exists so a stack without a GitHub App still starts.
- New repos get `default_branch = 'main'` until T23's first sync reads the real one.
- Fixture SHAs are placeholders `{{sha:<name>}}`; the names are listed in `tests/fixtures/github/README.md`.
- List any GitHub event that arrived in testing and isn't in the dispatch table.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Body limit.** 09 §5.9 `RouteDef` has no body-size option. The 25 MiB limit needs Fastify's per-route `bodyLimit`. Suggested default: T08's `defineRoute` passes an optional `bodyLimit` (bytes) through to Fastify; if T08 does not provide it, T22 reports the gap and the integrator adds the pass-through (a one-line change to T08's file, to be approved). The Fastify error handler must render the resulting 413 in the `api` error shape.
- **Contract wording gap in 09 §5.7.** The TypeScript listing of `GithubClient` and `GhError` omits the additions of §10 G3 (`getPage`, `GhPage`, `not_configured`, `intoOutcome`, injectable clock). This task implements §5.7 plus G3 as written above (G3 extends §5.7, it does not contradict it). The Rust `GhError` variants map to `kind` as follows: `RateLimited`, `NotFound`, `Unauthorized` map one to one; `NotConfigured` → `not_configured`; `Http` splits into `forbidden` (403), `server` (5xx) and `other`; `Network`, `Decode` and GraphQL errors → `other`. The raw HTTP body is not a field (09 §5.7 has none); it is truncated into `message`.
- **`defaultBackoffMs`.** `intoOutcome` needs T05's default backoff (30 s x 2^attempt, capped at 1 h, 09 §6.1). The TypeScript name and package are T05's to define; this task assumes `jobs.defaultBackoffMs(attempt): number` (milliseconds) in `@gitai/core`.
- **App factory name.** Integration tests call "T08's app factory"; the exact export name (`buildApp` in the suggested default) is T08's to define.
- **Job builders.** T05 may or may not ship per-kind builder helpers (Rust had `NewJob::pr_upsert(...)`). This task only requires that the payload and dedupe key equal 09 §6.2.
