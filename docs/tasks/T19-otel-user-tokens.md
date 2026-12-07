# T19 — Per-user OTel tokens, JWKS, `otel-helper`

> Incorporates 09 §10 amendments: A1, B1, B5, F1, F2, G27, G33, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 6 |
| Size | L |
| Depends on | T11, T18 |
| Blocks | T45, T48 |
| Implements | ORG-021 (partly: OTLP), ORG-014 (partly: the proxy header), OTL-019 (partly: the publish script; the route is T20), OTL-002 (partly: token validity and expiry; collector side is T18), OTL-003 (partly: the token's `email` claim), OTL-004, OTL-005, OTL-006, OTL-020, OTL-021 (partly: the api side), PRV-019 (partly) |
| Branch | `task/T19-otel-user-tokens` |

**Goal:** the api mints short-lived RS256 OTel JWTs for signed-in people (`POST /v1/otel/token`) and publishes the discovery document and JWKS; fronts `/v1/otlp/*` with the OTLP ingest proxy (default mode), which validates those tokens and passes identity and org to the collector; the `gitai-otel-helper` binary (Rust, see TypeScript notes) signs a developer in once and prints the `Authorization` header Claude Code's `otelHeadersHelper` needs.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/api exec vitest run otel-jwt`, `cargo test --manifest-path tools/otel-helper/Cargo.toml` and `task test:e2e -- -k T19` exit 0.

## Goal
Every OTel record from Claude Code carries an identity the server issued, not one the client asserts (D51). The api mints short-lived RS256 JWTs for signed-in people (`POST /v1/otel/token`) and publishes the keys the collector validates them with. A small helper binary, `gitai-otel-helper`, signs the developer in once (reusing our OAuth device flow), keeps a refresh token in the OS keychain, and prints an `Authorization` header whenever Claude Code runs it through the `otelHeadersHelper` setting. A second, long-lived "shared" token covers the pilot until the helper is rolled out.

## Read first
- SPECS.md §8 (OTL-002 to OTL-006), §18 PRV-019.
- 09 §2, §4.1, §4.2 (row `/v1/otel/token`), §5.1, §5.2, §7 (`OTEL_JWT_PRIVATE_KEY_PATH`, `OTEL_TOKEN_TTL_SECONDS`, `OTEL_SHARED_TOKEN`), §9
- 05 §2.1–2.3 (device flow and token grants: bodies, error codes, polling rules)
- 02 D51, D28; 03 §3.9 (telemetry diagram), §4 (auth principals)
- `tasks/T18-otel-pipeline.md` "Hand-off notes" (what the collector expects)

## Context
- In `proxy` mode (default, 09 §10 G33, G36 item 15) the api validates the token itself and forwards to the collector with `OTEL_PROXY_TOKEN`, `X-Gitai-Subject` and `X-Gitai-Org-Id`; with more than one org it rejects the shared token (401 `shared_token_single_org`). In `oidc` mode (one org only) the collector (T18) uses the contrib `oidc` extension with `issuer_url = PUBLIC_BASE_URL`, `audience = gitai-otel`, `username_claim = email`. That extension downloads `{issuer}/.well-known/openid-configuration` at startup, then the `jwks_uri` it names, and validates RS256 signatures, `iss`, `aud` and `exp`.
- The collector copies the identity (the proxy's `X-Gitai-Subject`, or the token's `email` in `oidc` mode) onto every data point as `gitai.auth.subject` and overwrites `user.email` with it, unless the email is `shared`. So the pilot token is just a JWT whose `email` claim is `shared`.
- Our OAuth device flow (T11) is the one the git-ai CLI uses: `POST /worker/oauth/device/code` with body `{}`, then poll `POST /worker/oauth/token` with `{"grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_code":"…","client_id":"…"}`; errors `authorization_pending`, `slow_down` (+5 s), `access_denied`, `expired_token`. Refresh: `{"grant_type":"refresh_token","refresh_token":"…","client_id":"…"}`. Success body: `{access_token, token_type, expires_in, refresh_token, refresh_expires_in}`. The helper uses `client_id = "gitai-otel-helper"`.
- Claude Code runs the command in the `otelHeadersHelper` setting at startup and periodically, and uses the JSON object it prints on stdout as extra OTLP headers. The refresh period is controlled by env `CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS` ⚠ (verify the name and default in the Claude Code settings docs). We set it to `1500000` (25 min), below the 60-min token lifetime.
- Developers may be on macOS, Windows, Linux, WSL or a remote box without a keychain daemon, so the helper needs a file fallback.
- The helper is **Rust**, one static binary per platform: no runtime to install on laptops (Python or Node aren't guaranteed), (the server is TypeScript, so this is a deliberate exception, see TypeScript notes question 1), and the `keyring` crate covers macOS Keychain, Windows Credential Manager and Secret Service. It is a standalone Cargo project so it doesn't touch the server workspace.

**Multiple orgs (09 §10 G34, D63).** The proxy adds `X-Gitai-Org-Id: <home org>` alongside `X-Gitai-Subject` (and strips any client-sent value). For the shared token, which has no person, the proxy sends the default org while only one org exists, and refuses the token once there are more (09 §10 G39 item 8). Tests that need a second org use T09's `org` fixture, which deletes the org on teardown, so the shared-token tests (13, 14) still see a single org. OTel JWTs carry `org_id` = home org. Implements ORG-014 (partly). Test `test_proxy_stamps_home_org` (two orgs).

**Onboarding without directory sync (09 §10 G35, D64).** OTel tokens are issued to pending people (with `pending: true`); the proxy sends their OTLP to `pending::hold` (kinds `otlp_*`, with content type and encoding) instead of the collector (ORG-021).

## You own
- `server/packages/api/src/routes/otlp_proxy.ts` (replace T08's stub; OTLP ingest proxy, 09 §10 G33; `rawBody: true`, `errorShape: "api"`)
- In `otlp_proxy.ts`, an exported forwarder `forward(person_email, org, kind, bytes, content_type, content_encoding)` (namespace `otlpProxy`) used by the proxy and by T15's internal release route for held OTLP batches (09 §10 G36 item 10)
- `tools/otel-helper/scripts/publish.sh` (09 §10 G27)
- `server/packages/api/src/routes/otel_token.ts` (replace T08's stub)
- `server/packages/api/src/otel-jwt.ts` (signing and key handling), `server/packages/api/src/bin/mint-otel-token.ts` (run as `node server/packages/api/dist/bin/mint-otel-token.js`, dev `pnpm --filter @gitai/api exec tsx src/bin/mint-otel-token.ts`; no `package.json` edit, see TypeScript notes question 2)
- `server/packages/api/src/otel-jwt.test.ts`, `server/packages/api/test/t19_otlp_proxy.int.test.ts`
- `tools/otel-helper/` (whole directory: `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` copied from the repo root, `src/`, `README.md`)
- `tests/e2e/test_T19_otel_tokens.py`

## Interfaces you provide
- `GET /.well-known/openid-configuration` → 200
  ```json
  {"issuer":"<PUBLIC_BASE_URL>","jwks_uri":"<PUBLIC_BASE_URL>/.well-known/jwks.json",
   "token_endpoint":"<PUBLIC_BASE_URL>/v1/otel/token","authorization_endpoint":"<PUBLIC_BASE_URL>/device",
   "response_types_supported":["token"],"subject_types_supported":["public"],
   "id_token_signing_alg_values_supported":["RS256"]}
  ```
  09 §10 F1 adds this route; serve it from `routes/otel_token.ts` next to the JWKS route. If T08's router has no line for it, add one registration line (09 §10 A4).
- `GET /.well-known/jwks.json` → `{"keys":[{"kty":"RSA","use":"sig","alg":"RS256","kid":"…","n":"…","e":"AQAB"}]}`: all rows in `signing_keys` with `retired_at` null or within the last 2 h. `Cache-Control: public, max-age=300`.
- `POST /v1/otel/token` (auth: `Authorization: Bearer <git-ai OAuth access token>`, i.e. a `user` principal from `resolveCli` (`@gitai/core` `auth`); the access token is itself an HS256 JWT but is validated by hash lookup, 09 §10 B1; no credentials → 401 `unauthenticated`; API keys → 403 `forbidden`) → 200 `{"token":"<jwt>","expires_at":"<rfc3339>"}`.
  JWT header `{"alg":"RS256","typ":"JWT","kid":"<kid>"}`; claims:
  `iss` = `PUBLIC_BASE_URL` (no trailing slash), `aud` = `"gitai-otel"`, `sub` = person UUID, `email` = person's `primary_email` lowercased, `org_id`, `iat`, `nbf` = iat − 30, `exp` = iat + `OTEL_TOKEN_TTL_SECONDS` (default 3600), `jti` = UUID v7.
- `mint-otel-token` command (a Node script): `mint-otel-token --shared --days 120` prints a JWT with `sub` = `"shared"`, `email` = `"shared"`, same `iss`/`aud`; `mint-otel-token --email alice@example.com --minutes 60` prints a personal token (for tests; the `org_id` claim is the person's home org, or `--org <slug>`); `--expires-in-seconds <i64>` (may be negative) overrides the lifetime so tests can mint an already-expired token. Reads `loadConfig()`.
- Helper CLI `gitai-otel-helper`:
  - `login [--base-url URL]`: device flow; prints the verification URL and code to stderr, plus a machine-readable line `GITAI_USER_CODE=<code>`; tries to open the browser; stores credentials.
  - `headers`: prints exactly one JSON object on stdout and exits 0, always.
  - `status`: prints signed-in email (from the cached OTel token claims) and expiry, exit 0 if signed in, 1 if not.
  - `logout`: deletes stored credentials and cache.
  - Base URL resolution: `--base-url`, else env `GITAI_OTEL_HELPER_BASE_URL`, else `api_base_url` in `~/.git-ai/config.json`, else error.

## Interfaces you consume
- `resolveCli` (T12) → `{ kind: "user", person_id, .. }` through `cliPrincipal` and `allowPending`; `people` table for `primary_email`.
- `@gitai/core`: `Stores`, `Clock`, `audit.record`, `db.withPlatform`, `Secret`.
- T11's `/worker/oauth/device/code` and `/worker/oauth/token`, which accept `client_id = "gitai-otel-helper"` (09 §10 B5). If T11 rejects it, report it; don't change T11.
- T18's collector for the end-to-end test.

## OTLP ingest proxy (09 §10 G33, D62)
On by default (`OTEL_AUTHENTICATOR=proxy`). It exists so that nobody can send OTel data as someone else.
- Routes `POST /v1/otlp/v1/metrics`, `/v1/otlp/v1/logs`, `/v1/otlp/v1/traces`. While `config.otel_authenticator != Proxy`, return 404.
- Auth: `Authorization: Bearer <OTel JWT>` verified with `otel-jwt.ts` (RS256, `iss`, `aud = gitai-otel`, `exp`, `nbf`, `kid` in `signing_keys` and not retired more than 2 h ago). Anything else, including a git-ai OAuth access token or an API key, → 401 `unauthenticated`.
- Remove every request header whose name starts with `x-gitai-`. Forward the body as received (no decoding), with `Content-Type` and `Content-Encoding`, to `{OTEL_COLLECTOR_URL}/v1/{signal}` using the built-in `fetch` (one shared undici dispatcher); set `Authorization: Bearer <OTEL_PROXY_TOKEN>` and, unless the email claim is `shared`, `X-Gitai-Subject: <email>`.
- Return the collector's status, `Content-Type` and body unchanged. Connection error or 10 s timeout (`AbortSignal.timeout(10_000)`) → 503 with `Retry-After: 5`. Body over 16 MB → 413 (route `bodyLimit`). Because `fetch` transparently decodes a compressed response, drop the collector's `content-encoding` and `content-length` headers from the reply (the collector's replies are small).
- Log at `debug` per request (`log.debug({ org_id, request_id, person_id, signal, bytes, status }, "otlp proxy")`) and count requests by status in an in-process counter; never log the token or payload.
- Verify the JWT locally (no database call per request): cache the `signing_keys` rows for 60 s.
- If T18 records that the collector can't copy `X-Gitai-Subject` onto records (its step 2 check c), rewrite `user.email` in the api instead (09 §10 G33 item 5) and record it in hand-off notes.

## Steps
1. **Key handling (`otel-jwt.ts`)**:
   - On api startup, read the PEM private key at `OTEL_JWT_PRIVATE_KEY_PATH` (PKCS#8 RSA, 2048 or 3072 bits) in every environment; a missing or unreadable file fails startup with a message naming the variable. Dev and test use the key T02's `make-certs.sh` generates at `/certs/otel-jwt.pem`; tests that need their own key use a fixture under `tests/fixtures/otel-jwt/` (new folder, owned by this task; `tests/fixtures/otel/` belongs to T18). Load it with `node:crypto` (`createPrivateKey`, then `createPublicKey`) and `jose` (`importPKCS8`); take the JWKS `n` and `e` from `publicKey.export({ format: "jwk" })`. No extra package is needed (09 §10 A7: `rsa`/`pkcs8`/`ring` map to `node:crypto` plus `jose`).
   - Compute `kid` = base64url (no padding) of the SHA-256 of the DER (SPKI) public key, first 16 bytes.
   - Upsert `signing_keys(kid, alg 'RS256', public_jwk, created_at)` (deployment-level, no `org_id`, 09 §10 G34 item 2; `created_at` from `stores.clock.now()`). Don't store the private key anywhere else.
   - Expose `sign(claims: OtelClaims): Promise<string>` using `jose` `SignJWT` with protected header `{ alg: "RS256", typ: "JWT", kid }`; failures throw `AppError.internal`.
   - Key rotation: a new PEM produces a new kid; old rows stay in JWKS for 2 h after you set `retired_at`. Rotation is manual, yearly and on suspected compromise (D56); T43's runbook `rotate-otel-signing-key.md` describes it.
2. **Routes (`routes/otel_token.ts`)**: implement the three handlers (token, discovery document, JWKS) with `defineRoute`.
   - `/v1/otel/token`: resolve principal with `allowPending(cliPrincipal)` (09 §10 G35 item 7); accept `user` and `pending` (a pending person's token carries `pending: true` and `org_id` = the requested org, so the proxy holds their OTLP); reject keys with 403; load person (must be `active`), else 403; sign; `audit::record(…, "otel_token.issued", person_id, {jti, exp})` is **not** required for every call (too noisy) — instead increment an in-process counter and log at debug. Rate limit: max 120 tokens per person per hour (in-memory per api pod is fine); above it return 429 with `Retry-After: 60`.
3. **`mint-otel-token` command** (`src/bin/mint-otel-token.ts`): parse flags with `commander` (09 §1), load config and the key with the same code as the api (`otel-jwt.ts`), print the token only (no trailing text).
4. **Helper project** `tools/otel-helper/`:
   - `Cargo.toml`: binary `gitai-otel-helper`; deps `clap 4`, `reqwest 0.12` (`blocking`, `rustls-tls`, `json`), `serde`, `serde_json`, `keyring 3` (`apple-native`, `windows-native`, `sync-secret-service`), `dirs 5`, `base64 0.22`, `chrono 0.4`. No async runtime (blocking client keeps the binary small and fast).
   - Storage: credentials `{base_url, access_token, access_expires_at, refresh_token, refresh_expires_at}` in keyring service `gitai-otel-helper`, account = base URL. If keyring access fails (no Secret Service, WSL, SSH box), fall back to `<config_dir>/gitai-otel-helper/credentials.json` created with mode 0600 (on Windows rely on the user profile ACL). OTel token cache: `<cache_dir>/gitai-otel-helper/otel-token.json` (mode 0600) `{token, expires_at}`. Log file: `<cache_dir>/gitai-otel-helper/helper.log` (append, rotate at 1 MB, never log tokens).
   - `login`: implement 05 §2.2 polling exactly (sleep `interval` first; `slow_down` adds 5 s; stop at `expires_in`). Open the browser with `open` (macOS), `xdg-open` (Linux), `cmd /c start` (Windows); ignore failures. On success store credentials and immediately run the `headers` logic once to prove it works; print "Signed in as <email>" to stderr.
   - `headers` algorithm (total budget 5 s; every HTTP call has a 3 s timeout):
     1. If the cached OTel token expires more than 300 s from now → print `{"Authorization":"Bearer <token>"}`.
     2. Else load credentials. If none → print `{}`, log "not signed in", exit 0.
     3. If the access token expires within 300 s → refresh it (refresh grant). On `invalid_grant` or any 4xx → delete credentials, print `{}`, log "sign-in expired; run gitai-otel-helper login". On network error → print `{}` (or the old OTel token if it hasn't expired yet).
     4. `POST {base}/v1/otel/token` with the access token → cache → print the header JSON.
     - Never print anything else on stdout. Never exit non-zero from `headers`.
   - `README.md`: install, `login`, how to wire it into Claude Code (see step 5), troubleshooting (log path, `status`).
5. **Claude Code wiring** (document in the helper README; T20 puts it in the managed-settings template):
   ```json
   { "otelHeadersHelper": "/usr/local/bin/gitai-otel-helper headers",
     "env": { "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "1500000" } }
   ```
   With the helper in place, managed settings must **not** also set `OTEL_EXPORTER_OTLP_HEADERS` (that is the pilot shared-token variant). Windows path: `C:\\Program Files\\gitai\\gitai-otel-helper.exe headers`.
6. **Release build**: add a `tools/otel-helper/build.sh` that runs `cargo build --release --target <t>` for `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `x86_64-pc-windows-msvc`, and writes `SHA256SUMS`. Cross-compiling every target isn't required in CI; build the host target in CI and document the rest.

## Rules and edge cases
- Tokens are never logged by the api or the helper. Log the `jti` and person id only.
- An inactive or deleted person gets 403 from `/v1/otel/token`; their cached helper token keeps working until it expires (≤ 1 h). Acceptable; note it.
- Clock skew: `nbf` is 30 s in the past; the helper renews 300 s before expiry.
- `PUBLIC_BASE_URL` must be identical (scheme, host, no trailing slash) in the `iss` claim, the discovery `issuer`, and the collector's `issuer_url`; a mismatch makes every token fail. Normalize by trimming a trailing `/` in one place (`Config`).
- The shared token is a secret. It is printed once by `mint-otel-token` and stored by ops in Key Vault (T42); never commit it.

## Tests to write
Write these before the code they test.

Unit tests (`server/packages/api/src/otel-jwt.test.ts`; `pnpm --filter @gitai/api exec vitest run otel-jwt`):
1. `claims_have_required_fields` — signing for a test person yields a JWT whose decoded claims have `iss`, `aud = "gitai-otel"`, `sub`, `email` (lowercase), `org_id`, `exp − iat = 3600`.
2. `jwks_matches_signing_key` — a token signed by `sign` verifies with the JWK served by the JWKS handler (use `jose` `importJWK` or `createLocalJWKSet`).
3. `kid_is_stable` — same PEM → same kid on two loads.

Helper unit tests (`cargo test` in `tools/otel-helper`), against a `mockito` (or `httpmock`) server:
4. `headers_uses_cache` — cache with exp in 1 h → prints the cached header, makes 0 HTTP calls.
5. `headers_refreshes` — expired access token → one refresh call, one `/v1/otel/token` call → header printed and cache written.
6. `headers_not_signed_in` — no credentials → stdout exactly `{}`, exit code 0.
7. `headers_refresh_rejected` — refresh returns 400 `invalid_grant` → `{}`, credentials deleted.
8. `login_handles_slow_down` — token endpoint returns `slow_down` once then success → interval grows by 5 s (inject the sleep function), credentials stored.

E2E (`tests/e2e/test_T19_otel_tokens.py`):
9. `test_token_for_logged_in_user` — `dev_user("alice@example.com")`; read the access token from Alice's `~/.git-ai/internal/credentials`; `POST /v1/otel/token` → 200; verify signature with keys from `/.well-known/jwks.json`; `email == "alice@example.com"`.
10. `test_api_key_rejected` — call with `X-API-Key` of a personal key → 403; call with no credentials → 401.
11. `test_discovery_document` — `issuer == PUBLIC_BASE_URL`, `jwks_uri` reachable.
12. `test_helper_end_to_end` — build the helper; run `gitai-otel-helper login --base-url <base>` in Alice's HOME; parse `GITAI_USER_CODE=` from stderr; approve via `POST /v1/device/{code}/approve` with Alice's web session; then `gitai-otel-helper headers` prints an `Authorization` header; POST the fixture `tests/fixtures/otel/claude-code-session.jsonl` with that header to `/v1/otlp/v1/metrics` → 200, and (if T18 recorded identity stamping as working) `user.email` in `gitai.otel_metrics_sum` is `alice@example.com`.
13. `test_shared_token_accepted` — `mint-otel-token --shared --days 1` → accepted (by the api proxy in `proxy` mode, by the collector in `oidc` mode) while only one org exists; stored `user.email` keeps the payload's value.
14. `test_expired_token_rejected` — `mint-otel-token --email alice@example.com --expires-in-seconds -120` → 401 for a metrics post (from the api proxy, or the collector in `oidc` mode) and no rows (OTL-002).
15. `test_token_lifetime_and_kid` — the token from test 9 has `exp - iat = 3600` and its header `kid` is in the JWKS (OTL-004).
16. `test_proxy_overwrites_identity` (OTL-020) — alice's OTel token, fixture payload rewritten so `user.email = bob@example.com`, posted to `/v1/otlp/v1/metrics` → 2xx; `wait_for` rows in `gitai.otel_metrics_sum` with `user.email = alice@example.com` and none with bob's.
17. `test_proxy_strips_client_identity_header` (OTL-020) — same with header `X-Gitai-Subject: bob@example.com` → rows carry alice.
18. `test_proxy_rejects_bad_tokens` (OTL-020) — no token, an expired token, alice's git-ai access token → 401 each; no rows.
19. `test_collector_requires_proxy_token` (OTL-020) — from the `e2e-runner` container, POST directly to `http://otel-collector:4318/v1/metrics` with alice's OTel token → 401.
19a. `test_proxy_stamps_home_org` (ORG-014, `proxy` mode, two orgs) — erin (home Globex) posts the fixture → rows carry Globex's `gitai.org_id`; a client-sent `X-Gitai-Org-Id` is ignored.
19b. `test_shared_token_refused_with_two_orgs` (OTL-020) — with a second org, the shared token → 401 `shared_token_single_org`.
19c. `test_pending_otlp_held` (ORG-021) — a pending person's token: OTLP post → 2xx, rows only under `raw/pending/{person}`, none in `otel_*`.
20. `test_proxy_collector_down` (OTL-020) — vitest integration test (`server/packages/api/test/t19_otlp_proxy.int.test.ts`) with `OTEL_COLLECTOR_URL` pointing at a closed port → 503 with `Retry-After`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `curl -fsS $BASE/.well-known/openid-configuration` and `curl -fsS $BASE/.well-known/jwks.json` return the documents above.
- [ ] In the default `proxy` run, tests 9–20 (including 19a–19c) pass. In a second run with `OTEL_AUTHENTICATOR=oidc` in `.env.test` (single org), tests 12–14 pass against T18's `oidc` collector, or, if T18 recorded `oidc` as not working, this is stated in hand-off notes; proxy-only and two-org tests are skipped in that run (09 §10 G36 item 15; I6 step 5a).
- [ ] `pnpm --filter @gitai/api exec vitest run otel-jwt` exits 0.
- [ ] `pnpm --filter @gitai/api exec vitest run test/t19_otlp_proxy.int.test.ts` exits 0 (test 20 and an idempotency check: minting two tokens for one person upserts one `signing_keys` row).
- [ ] `cargo test --manifest-path tools/otel-helper/Cargo.toml` exits 0.
- [ ] `task test:e2e -- -k T19` exits 0 (tests 16–19 run in the default `proxy` mode).
- [ ] `gitai-otel-helper headers` with no credentials prints `{}` and exits 0 (test 6).
- [ ] Helper README explains install, login, Claude Code wiring and troubleshooting.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`).
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
- Collector configuration (T18). Packaging and MDM distribution of the helper (T45). Managed-settings template (T20). Key Vault storage of the key, the shared token and the proxy token (T42). Automatic key rotation.

## Hand-off notes
- New command `mint-otel-token` (the discovery route is listed in 09 §10 F1).
- No new npm packages: signing uses `jose` and `node:crypto`. The helper is a standalone Rust project outside the pnpm workspace, with its own dependency list.
- Publishing (OTL-019, 09 §10 G27): `tools/otel-helper/scripts/publish.sh <version> <dir>` writes `SHA256SUMS` for the binaries in `<dir>` and uploads both to Blob container `downloads` under `gitai-otel-helper/<version>/` with `az storage blob upload-batch` (operator runs it after `az login`). Tell T45 the URL form `{PUBLIC_BASE_URL}/downloads/gitai-otel-helper/<version>/<file>`.
- The 120-tokens-per-hour rate limit with `429` is confirmed by the owner (D56).
- For T20: managed-settings has two variants — helper (`otelHeadersHelper` + debounce env) and pilot (`OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <shared JWT>`).
- For T42: secrets `otel-jwt-private-key` (PEM), `otel-shared-token` and `otel-proxy-token` (`OTEL_PROXY_TOKEN`, api and collector) in Key Vault; api mounts the PEM at `OTEL_JWT_PRIVATE_KEY_PATH`.
- For T45: ship `gitai-otel-helper` to `/usr/local/bin` (macOS/Linux) or `C:\Program Files\gitai\` (Windows); users run `gitai-otel-helper login` once.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **The helper stays Rust (flag, not changed).** The original text makes `gitai-otel-helper` a standalone Rust project (`tools/otel-helper/`, `clap`, blocking `reqwest`, `keyring`) so laptops need no runtime. This edition keeps it as written. 09 §1 says Rust (1.90) is used "for the native addon only" and 09 §2 says the only Rust that remains is `server/packages/native`; the helper is a second Rust location. Why it matters: CI needs `cargo` for it (`cargo test --manifest-path tools/otel-helper/Cargo.toml`), and `task fmt` and `task lint` (09 §9 item 1) must also run `cargo fmt --check` and `cargo clippy` on it. Suggested default: keep Rust, add the helper's checks to T01's Taskfile through a registration line, and confirm with the owner. The alternative (a Node single-executable build) would need a runtime-free binary per platform and a keychain package outside 09 §1, so it is not proposed.
2. **`mint-otel-token` entry point.** Rust discovered `src/bin/*` automatically. In the pnpm workspace there is no such discovery; running the compiled script by path works without editing T08's `package.json`. If a `bin` entry is wanted, that is a `package.json` edit owned by T08 (ask first, TS7). Default: no `bin` entry; docs and e2e tests call `node server/packages/api/dist/bin/mint-otel-token.js`.
3. **Fastify and compressed or protobuf request bodies.** The proxy needs the exact request bytes (OTLP is `application/x-protobuf` or JSON, possibly gzip). `rawBody: true` (09 §5.9) must give a `Buffer` for these content types without decoding; T08 owns that behaviour. If `defineRoute` only registers a raw parser for JSON, report it as a T08 gap.
4. **Rate limit state.** The 120 tokens per person per hour limit is an in-memory map keyed by `person_id`, with the time taken from `stores.clock.now()`.
