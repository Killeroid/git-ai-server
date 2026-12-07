# T11 — OAuth device flow, token refresh, install nonce (CLI contract)

> Incorporates 09 §10 amendments: B1, B2, B5, F2, G25, G34, G35, G36, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M1 |
| Wave | 5 |
| Size | M |
| Depends on | T10 |
| Blocks | T13, T19 |
| Implements | IDN-013, IDN-014, IDN-015, IDN-016, IDN-017 (partly: hashed storage and `personForAccessToken`; T12 wires it into `resolveCli`), IDN-018, IDN-019, IDN-020, IDN-021, IDN-022, IDN-037 |
| Branch | `task/T11-device-flow` |

**Goal:** The stock `git-ai login`, `git-ai whoami`, token refresh and `git-ai exchange-nonce` work against this server exactly as the CLI expects.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0 including `t11_oauth.int.test.ts`; `task test:e2e -- -k T11` exits 0 (real `git-ai login` + `whoami`).

## Goal
The stock `git-ai login` completes against our server: the CLI gets a device code, the developer approves it in the browser at `/device`, and the CLI receives an access token and a refresh token it can refresh forever after (90-day refresh window). `git-ai whoami` shows the developer's name and email, and the install-nonce flow lets the web install page log a fresh install in without a browser round trip. The token endpoints must match the CLI's expectations byte for byte, because the CLI's response types are strict.

## Read first
- `SPECS.md` §4 (requirements IDN-013 to IDN-022, IDN-037, IDN-038) and §9 CMP-003 (CLI error bodies).
- `05-client-api-contract.md` §0 F1 (HTTPS caveat), §1.1 (URL joining; `//worker/...`), §1.2–1.4, **§2 entirely** (2.1–2.5).
- `09-build-contracts.md` §3.2 (`oauth_tokens`, token formats), §4.1–4.2 (routes), §5.1, §9, **§10 B1, B2, B5, F2** (B1 replaces the opaque access-token format in §3.2).
- `04-data-model.md` §1.1 (`oauth_device_codes`, `oauth_tokens`, `install_nonces`).
- Upstream source (pinned commit) if anything is unclear: `src/auth/client.rs:38-224`, `src/auth/types.rs:40-72`, `src/auth/identity.rs:1-60`, `src/commands/login.rs`, `src/commands/exchange_nonce.rs:17-54`, `src/api/client.rs:21-65`.

## Context
The wire contract below is copied from 05 §2.

**`POST /worker/oauth/device/code`**
- Request body is literally `{}` (no `client_id`, no scope). Headers: `User-Agent: git-ai/<version>`, `X-Distinct-ID`, `Content-Type: application/json`. No auth.
- `200` response (field types are strict; `verification_uri_complete` optional, all others required):
  ```json
  {"device_code":"…","user_code":"BCDF-GHJK","verification_uri":"https://gitai.localtest.me/device",
   "verification_uri_complete":"https://gitai.localtest.me/device?user_code=BCDF-GHJK","expires_in":900,"interval":5}
  ```
  `expires_in` and `interval` are unsigned integers (u32). Any non-200 makes `git-ai login` exit 1.

**`POST /worker/oauth/token`**, three grants, JSON bodies:
| Grant | Body |
|---|---|
| Device code | `{"grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_code":"…","client_id":"git-ai-cli"}` |
| Refresh | `{"grant_type":"refresh_token","refresh_token":"…","client_id":"git-ai-cli"}` |
| Install nonce | `{"grant_type":"install_nonce","install_nonce":"…","client_id":"git-ai-cli"}` |

- `200` response, **all fields required**: `{"access_token": string, "token_type": "Bearer", "expires_in": u64, "refresh_token": string, "refresh_expires_in": u64}`.
- Error response: non-200 with `{"error": string, "error_description"?: string}`. Use HTTP `400` for all OAuth errors.
- Device polling: the client sleeps `interval`, polls, and loops while elapsed < `expires_in`:
  | `error` | Client action |
  |---|---|
  | `authorization_pending` | keep polling |
  | `slow_down` | interval += 5 s, keep polling |
  | `access_denied` | fail "Authorization was denied" |
  | `expired_token` | fail "Device code expired" |
  | anything else | fail with `error_description` or `error` |
- Refresh: the client refreshes in every process when the access token has < 300 s left (an in-process mutex only, so **two processes may refresh concurrently with the same refresh token**). Any non-200 → the request proceeds unauthenticated.
- Install nonce: `git-ai exchange-nonce` reads env `INSTALL_NONCE` and `API_BASE` and posts to `{API_BASE}/worker/oauth/token`. Non-200 → exit 1 and the installer falls back to `git-ai login`.
- Stored by the client: `{access_token, refresh_token, access_token_expires_at, refresh_token_expires_at}` (now + `expires_in`, now + `refresh_expires_in`).

**`git-ai whoami` makes no HTTP call**: it base64url-decodes the access token's middle segment as JSON and reads optional claims `sub`, `email`, `name`, `personal_org_id`, `orgs: [{org_id, org_name, org_slug, role}]` (`src/auth/identity.rs:20-56`). A non-JWT token shows `<unavailable>`. M1 acceptance requires `whoami` to show the user, so **the access token must be a JWT** (09 §10 B1).

**URL joining**: OAuth URLs are built as `format!("{base}/worker/oauth/...")` without trimming, so `api_base_url = https://host/` produces `https://host//worker/oauth/token`. T08's router must treat `//worker/...` like `/worker/...`; verify this with a test here.

**HTTPS**: the CLI panics on non-HTTPS OAuth in release builds. Dev and test use `https://gitai.localtest.me` (Caddy + mkcert, T02).

**Multiple orgs (09 §10 G34, D63).** Token claims: `personal_org_id` = home org; `orgs` lists every membership with its slug and role, home first (IDN-016). Device codes and tokens are deployment-level (no `org_id`).

## You own
- `server/packages/api/src/routes/oauth.ts` (replace T08 stubs)
- `server/packages/core/src/oauth.ts` (token issuance and lookup helpers; exported from `@gitai/core` as the `oauth` namespace)
- `server/migrations/postgres/1101_device_code_polling.sql`
- `server/packages/api/test/t11_*.int.test.ts`, `tests/e2e/test_T11_*.py`

## Interfaces you provide
Routes: `POST /worker/oauth/device/code`, `POST /worker/oauth/token` (CLI, no auth), `GET /v1/device/{user_code}`, `POST /v1/device/{user_code}/approve`, `POST /v1/device/{user_code}/deny`, `POST /v1/install-nonce` (web session).

Web-facing shapes:
```ts
// GET /v1/device/{user_code}
type DeviceInfo = { user_code: string; status: "pending" | "approved" | "denied"; expires_at: string };   // unknown or expired code → 404 not_found
// POST approve / deny → 204. POST /v1/install-nonce → 201
type InstallNonce = { nonce: string; expires_at: string };
```
Library (`@gitai/core`, namespace `oauth`), used by T12 to validate bearers:
```ts
export interface IssuedTokens { access_token: string; refresh_token: string; expires_in: number; refresh_expires_in: number }
export function issueTokens(stores: Stores, cfg: Config, org: Uuid, person_id: Uuid, client_info: JsonValue, now: Date): Promise<IssuedTokens>;
export function personForAccessToken(stores: Stores, token: string, now: Date): Promise<Uuid | null>;   // looks up oauth_access_tokens (see Steps)
export function hashToken(token: string): string;   // sha256 lowercase hex
```

## Interfaces you consume
- T10: the `webPrincipal` resolver/session (for `/v1/device/*` and `/v1/install-nonce`; until T12 lands use `directory.sessionPerson`), `people` rows.
- T03: `Config`, `Clock`, `audit`, `db.withPlatform` (the token and device-code tables are deployment-level).
- Libraries (09 §1): `jose` (`SignJWT`, HS256) signs access tokens; `node:crypto` provides `randomBytes` and `createHash`.
- Config: `PUBLIC_BASE_URL` and **`OAUTH_TOKEN_SIGNING_SECRET`** (09 §10 F2; at least 32 bytes; refuse to start if shorter).

## Steps
1. **Migration** `1101_device_code_polling.sql` (09 §10 A8: `IF NOT EXISTS`). `oauth_tokens.access_hash` holds one hash per row, but refresh is non-rotating and two CLI processes may refresh at the same moment; both new access tokens must work (SPECS IDN-018). So every issued access token gets its own row in a new table `oauth_access_tokens`:
   ```sql
   ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS last_polled_at timestamptz NULL;
   ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL;

   CREATE TABLE IF NOT EXISTS oauth_access_tokens (
     access_hash text PRIMARY KEY,                       -- sha256 hex of the access JWT string; deployment-level, no org_id (09 §10 G34 item 2)
     token_id    uuid NOT NULL REFERENCES oauth_tokens(id) ON DELETE CASCADE,
     expires_at  timestamptz NOT NULL,
     created_at  timestamptz NOT NULL DEFAULT now(),
     updated_at  timestamptz NOT NULL DEFAULT now());
   CREATE INDEX IF NOT EXISTS oauth_access_tokens_token ON oauth_access_tokens (token_id);
   CREATE OR REPLACE TRIGGER oauth_access_tokens_set_updated_at BEFORE UPDATE ON oauth_access_tokens
     FOR EACH ROW EXECUTE FUNCTION set_updated_at();
   ```
2. **Device code endpoint**: accept any JSON body (or empty). Generate:
   - `device_code`: 32 random bytes, base64url (no padding). Store `device_code_hash = sha256 hex`.
   - `user_code`: 8 characters from `BCDFGHJKLMNPQRSTVWXZ`, formatted `XXXX-XXXX`; retry on unique-constraint collision (max 5 tries).
   - Insert `oauth_device_codes(device_code_hash, user_code, person_id NULL, status 'pending', expires_at now+900s, interval_s 5, created_at)`.
   - Respond `200` with the JSON shown in Context (`verification_uri = PUBLIC_BASE_URL + "/device"`, `verification_uri_complete = PUBLIC_BASE_URL + "/device?user_code=" + user_code`).
3. **`GET /v1/device/{user_code}`**: normalise input (uppercase, insert the dash if missing). Return `DeviceInfo`. `404 not_found` if the code is unknown, or if `expires_at < now` (SPECS IDN-014).
4. **Approve / deny**: require a web session (a pending person's session is allowed: use `allowPending(webPrincipal)`, 09 §10 G35 item 7, G36 item 1) and header `X-Requested-With: gitai-web`. Only `pending` and unexpired codes can change. Approve: `person_id = session person`, `status='approved'`, `approved_at=now`. Deny: `status='denied'`. Audit `device.approve` / `device.deny` with target = user_code. Return `204`; `409 conflict` if not pending.
5. **Token endpoint dispatcher**: parse JSON; malformed JSON → `400 {"error":"invalid_request"}`. `client_id` must be `git-ai-cli` (the CLI's value, 05 §2.2) or `gitai-otel-helper` (T19, 09 §10 B5); missing or any other value → `400 {"error":"invalid_client"}` (SPECS IDN-020). Then missing or unknown `grant_type` → `400 {"error":"unsupported_grant_type"}`.
6. **Device grant**: look up by `sha256(device_code)`.
   - unknown → `400 {"error":"invalid_grant"}`
   - `expires_at < now` or status `expired` → `400 {"error":"expired_token"}`
   - `denied` → `400 {"error":"access_denied"}`
   - `pending`: if `last_polled_at` is set and `now - last_polled_at < interval_s` seconds → `400 {"error":"slow_down"}`; else set `last_polled_at = now` and return `400 {"error":"authorization_pending"}`.
   - `approved`: in one transaction set `status='expired'` (single use) and `issueTokens` for `person_id`. Return `200`.
7. **`issueTokens`**:
   - Access token: JWT, header `{"alg":"HS256","typ":"JWT"}`, signed with `OAUTH_TOKEN_SIGNING_SECRET`, claims:
     ```json
     {"iss":"<PUBLIC_BASE_URL>","sub":"<person_id>","email":"<primary_email>","name":"<display_name>",
      "personal_org_id":"<home org id>",
      "orgs":[{"org_id":"<home org id>","org_name":"…","org_slug":"<slug>","role":"<member, manager or admin>"}, …other memberships],
      "iat":1730000000,"exp":1730003600,"jti":"<uuid v7>"}
     ```
   - Refresh token: `grt_` + 40 base62 characters from the OS RNG.
   - TTLs: access 3600 s; refresh 7 776 000 s (90 days).
   - Insert `oauth_tokens(id, person_id, access_hash = sha256(access JWT string), refresh_hash, access_expires_at, refresh_expires_at, client_info, revoked_at NULL, created_at)`. `client_info` = `{"user_agent": …, "distinct_id": …, "client_id": …}` from headers and body.
   - In the same transaction insert `oauth_access_tokens(access_hash, token_id = oauth_tokens.id, expires_at = access_expires_at)`.
8. **Refresh grant** (non-rotating, to survive concurrent refreshes from several processes):
   - Find the row by `refresh_hash`, `revoked_at IS NULL`, `refresh_expires_at > now`, person `active`. Otherwise `400 {"error":"invalid_grant"}`.
   - Mint a **new access token** (new JWT, new `jti`). Insert a new `oauth_access_tokens` row for it (`token_id` = this row) and set `oauth_tokens.access_expires_at` to its expiry. Do not change `access_hash`, `refresh_hash` or `refresh_expires_at` on `oauth_tokens`.
   - Earlier access tokens of the same row keep working until their own `expires_at`, so two processes refreshing concurrently both end up with working tokens (SPECS IDN-018 AC1).
   - Respond with the new access token, `expires_in: 3600`, **the same refresh token string the client sent**, and `refresh_expires_in = refresh_expires_at - now` in whole seconds (minimum 1).
9. **Install-nonce grant**: look up `install_nonces` by `sha256(nonce)`, `used_at IS NULL`, `expires_at > now`. In one transaction set `used_at = now` and `issueTokens`. Otherwise `400 {"error":"invalid_grant"}`.
10. **`POST /v1/install-nonce`**: web session + CSRF header. Nonce = 32 random bytes base64url; store hash; TTL 1 hour; respond `201 {"nonce": …, "expires_at": …}`. Audit `install_nonce.create`.
11. **`personForAccessToken`**: the hash lookup is the authority (09 §10 B1); do not verify the JWT signature here. T12 uses this.
    ```sql
    SELECT t.person_id FROM oauth_access_tokens a
      JOIN oauth_tokens t ON t.id = a.token_id
      JOIN people p ON p.id = t.person_id
     WHERE a.access_hash = $1 AND a.expires_at > $now AND t.revoked_at IS NULL AND p.active;
    ```
    A token whose `oauth_tokens` row is revoked, or a correctly signed JWT that was never issued (no row), returns `None` (SPECS IDN-017).
12. Delete device codes older than 1 day, used/expired nonces older than 7 days and `oauth_access_tokens` rows expired for more than 1 day, opportunistically (once per hour, inside the device-code handler, guarded by a module-level timestamp read from `stores.clock.now()`).

## Rules and edge cases
- Never log `device_code`, tokens or nonces. Log `user_code` only when approving.
- All OAuth error responses use status `400` and `Content-Type: application/json`.
- Uppercase/lowercase in `user_code` input is tolerated; storage is uppercase with dash.
- Responses must contain exactly the required fields with the right JSON types: integers, not strings.
- A person deactivated by T10 must get `invalid_grant` on refresh, and `personForAccessToken` returns `None`.
- There is no server endpoint for CLI logout: `git-ai logout` only deletes local credentials (05 §2.3, SPECS IDN-038). Do not add one.
- There is no user-info endpoint: `git-ai whoami` reads the JWT claims only (SPECS IDN-037).

## Tests to write
Name each test as below and put the SPECS ID it proves in a comment above it.

Integration (`server/packages/api/test/t11_oauth.int.test.ts`; each name below is the vitest test title):
1. `device_code_shape` (IDN-013): `POST /worker/oauth/device/code` with body `{}` → 200; JSON has `device_code` (string), `user_code` matching `^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$`, `verification_uri` ending `/device`, `expires_in == 900`, `interval == 5` (numbers).
2. `double_slash_path` (IDN-013, ING-018): `POST //worker/oauth/device/code` → 200.
3. `poll_pending_then_slow_down` (IDN-015): poll once → 400 `authorization_pending`; poll again immediately → 400 `slow_down`; advance test clock 6 s, poll → `authorization_pending`.
4. `approve_then_token` (IDN-014, IDN-015, IDN-016, IDN-019): approve via `/v1/device/{code}/approve` with a dev session → `oauth_device_codes.person_id` = that person, `status='approved'` → poll → 200 with the five fields, `expires_in == 3600`, `refresh_expires_in == 7776000`; `access_token` has three dot-separated segments; the base64url-decoded payload has `sub` = person id, `email`, `name`, `iat`, `exp` and `orgs[0].role`.
5. `device_code_single_use` (IDN-015): poll again after success → 400 `expired_token`.
6. `deny` (IDN-014, IDN-015): deny → poll → `access_denied`.
7. `expired` (IDN-014, IDN-015): advance clock 901 s → poll → `expired_token`; `GET /v1/device/{code}` → 404.
8. `refresh_non_rotating` (IDN-018): refresh with R → 200, `refresh_token == R`, new access token differs; the old access token **still** resolves through `personForAccessToken` until its expiry; refresh again with R → 200.
8a. `refresh_concurrent` (IDN-018): two refreshes with R issued concurrently (`Promise.all`) → both 200; both returned access tokens resolve to the person.
8b. `revoked_token_rejected` (IDN-017): set `oauth_tokens.revoked_at` → `personForAccessToken` returns `None` for every access token of that row; a JWT signed with `OAUTH_TOKEN_SIGNING_SECRET` but never issued → `None`.
8c. `token_stored_hashed` (IDN-017): after issuing, `oauth_tokens.access_hash`, `refresh_hash` and `oauth_access_tokens.access_hash` are 64-hex strings and no column contains the token text.
9. `refresh_invalid` (IDN-018): unknown refresh token → 400 `invalid_grant`; deactivate person → refresh → 400 `invalid_grant`.
10. `install_nonce_once` (IDN-021, IDN-022): create nonce via `/v1/install-nonce` → 201, `install_nonces` row has `nonce_hash` = sha256 of the nonce and `used_at` NULL; token grant → 200 and `used_at` set; same nonce again → 400 `invalid_grant`.
11. `unsupported_grant` (IDN-015): `{"grant_type":"password","client_id":"git-ai-cli"}` → 400 `unsupported_grant_type`.
11a. `client_id_checked` (IDN-020): `client_id: "other"` or no `client_id` → 400 `invalid_client`; `client_id: "gitai-otel-helper"` with a valid refresh token → 200.
11b. `pending_person_can_approve_device` (ORG-020): a pending person's session (dev-login with `pending_org`) approves a device code → 204, and the poll returns tokens whose `orgs` list is empty (09 §10 G35 item 7).
11c. `token_claims_list_orgs` (IDN-016): a person with memberships in two orgs → `personal_org_id` is the home org, `orgs[0]` is the home org with its slug, `orgs[1]` the other org.

E2E (`tests/e2e/test_T11_cli_login.py`, uses T09 fixtures):
12. `test_git_ai_login_and_whoami` (IDN-015, IDN-016, IDN-037): run `git-ai login` in an isolated `HOME` (stdout captured); parse the user code; approve through `POST /v1/device/{code}/approve` with a dev-login session for `dev1@acme.test`; `git-ai login` exits 0; `git-ai whoami` output contains `dev1@acme.test`.
13. `test_refresh_after_expiry` (IDN-018): the CLI decides to refresh from its **own** stored expiry, not the server clock. Edit the developer's credentials file (`$HOME/.git-ai/internal/credentials`, JSON) and set `access_token_expires_at` to the current unix time minus 10; make a commit in a repo with a remote so the daemon uploads; assert `oauth_tokens.access_expires_at` for that person moved forward and the note arrived (`GET /worker/notes/?commits=<sha>` returns it).
14. `test_install_nonce_exchange` (IDN-022): create a nonce; run `INSTALL_NONCE=<n> API_BASE=https://gitai.localtest.me git-ai exchange-nonce` → exit 0; `git-ai whoami` shows the user.

## Definition of done
- [ ] All tests listed in "Tests to write" exist with those names and pass.
- [ ] `task test:integration` exits 0, and its output shows `test/t11_oauth.int.test.ts` with every test in the list passed and 0 failed.
- [ ] `task test:e2e -- -k T11` exits 0 (3 passed).
- [ ] Manual check on the dev stack (`task stack:up`, with T13's `/device` page or a `curl` approve): `git-ai login` completes after approving at `https://gitai.localtest.me/device?user_code=…`, and `git-ai whoami` prints your email.
- [ ] `psql postgres://gitai:gitai@localhost:5432/gitai -c "select access_hash, refresh_hash from oauth_tokens limit 1"` shows 64-hex hashes, never token text.
- [ ] `task fmt`, `task lint` and `task test` exit 0 (09 §9 items 1–2), and the rest of 09 §9 holds.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
The `/device` and `/install` web pages (T13), API keys and `resolveCli` (T12), the OTel token endpoint (T19), token revocation UI.

## Hand-off notes
- Access tokens are HS256 JWTs signed with `OAUTH_TOKEN_SIGNING_SECRET` (09 §10 B1, F2); T02 puts a dev value in `deploy/compose/.env.example`, T42 puts the production value in Key Vault. Validation is by sha256 hash lookup in `oauth_access_tokens`.
- New table `oauth_access_tokens` (migration `1101`): one row per issued access token, so concurrent non-rotating refreshes all yield working tokens. Revocation stays per `oauth_tokens` row (`revoked_at`) and covers every access token of that row. T41 (erasure) must delete or revoke a person's `oauth_tokens`; the cascade removes `oauth_access_tokens`.
- Refresh tokens are **not rotated** (concurrent CLI processes share one refresh token).
- T12's `resolveCli` must call `oauth.personForAccessToken` for `Authorization: Bearer`. T19 accepts the same access tokens on `POST /v1/otel/token`.
- T13 builds `/device` (reads `?user_code=`, calls `GET /v1/device/{code}`, treats 404 as "not found or expired", then approve/deny) and `/install` (calls `POST /v1/install-nonce`).
- Values decided by the owner (D54, SPECS §26.7): device code lifetime 900 s, polling interval 5 s, `user_code` = 8 characters from `BCDFGHJKLMNPQRSTVWXZ` as `XXXX-XXXX`, install nonce valid 1 h; the JWT also carries `iss`, `jti` and the `orgs` claim (09 §10 B1, G25).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `//worker/...` handling (Context, "URL joining"): in Fastify this is the router option `ignoreDuplicateSlashes: true`, which belongs to T08's `buildApp`. If T08 did not set it, this task reports it as a defect against T08 and the `double_slash_path` test stays enabled (do not add a request-rewrite hook of your own).
- The access-token `expires_in` and `refresh_expires_in` must serialise as JSON integers, which JavaScript numbers do; no `u64` handling is needed because 7 776 000 is far below 2^53.
- The upstream `u32`/`u64` mentions above describe the CLI's strict response types (upstream Rust); the server only has to emit whole numbers.
