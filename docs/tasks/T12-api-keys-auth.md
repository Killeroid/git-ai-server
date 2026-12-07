# T12 — API keys (org and personal), principal resolution, per-person policy

> Incorporates 09 §10 amendments: B1, B2, G25, G26, G30, G34, G35, G36, G37, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M1 |
| Wave | 5 |
| Size | M |
| Depends on | T10 |
| Blocks | T13, T14, T16, T21, T35, T47, T48 |
| Implements | ORG-020 (partly: enforcement), ORG-003 (partly: org access), ORG-009 (partly: policy), ORG-010, IDN-017 (partly: bearer validation in `resolveCli`), IDN-023, IDN-024, IDN-025, IDN-026, IDN-027, IDN-028, IDN-029, IDN-030, IDN-031, IDN-033, IDN-034, ING-018 (partly: both auth headers, `X-Author-Identity` decoding), IDN-039 (partly: `created_by_active`), PRV-005 and PRV-006 (partly: the `policy` functions; enforcement is in T17, T35, T36) |
| Branch | `task/T12-api-keys-auth` |

**Goal:** Every request becomes a `Principal` in one place (`resolveCli`, `resolveWeb`); admins create org keys, everyone creates personal analyze keys, and the per-person policy functions live here.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/core exec vitest run src/auth/t12_auth.test.ts` and `task test:integration` exit 0; `task test:e2e -- -k T12` exits 0.

## Goal
Every request is turned into a `Principal` in one place, with one set of rules: web routes by session cookie, CLI routes by `X-API-Key` or `Authorization: Bearer`. Admins can create org keys (service and CI); every person can create personal analyze keys (D48). The per-person policy functions (D14, D22, D41) live here so every task enforces the same rule.

## Read first
- `SPECS.md` §4 (requirements IDN-017, IDN-023 to IDN-031, IDN-033, IDN-034), §18 PRV-003 to PRV-006 (policy), §6 ING-018.
- `09-build-contracts.md` §3.2 (`api_keys`, key format), §4.1–4.2 (`/v1/api-keys`), §4.4 `ApiKey`, `ApiKeyCreated`, **§5.2 (Principal, resolution, policy) — implement exactly**, §5.1 settings (`personal_key_days`), §9, **§10 B1, B2** (B2 is the complete scope list).
- `05-client-api-contract.md` §1.2 (headers; both `X-API-Key` and `Bearer` may be present; `X-Author-Identity` percent-encoding), §1.4.
- `02-decisions.md` D14, D22, D28, D41, D48.

## Context
- **Key format:** `gai_` + 40 base62 characters (`[0-9A-Za-z]`) from the OS RNG. `key_prefix` = the first 8 characters after `gai_`. `key_hash` = sha256 lowercase hex of the **full** key string including `gai_`. The full key is shown once, in the `POST` response.
- **Principal types** (`api_keys.principal_type`): `service` (server components, e.g. the worker), `ci` (pipelines), `personal` (bound to `person_id`, D48).
- **Scopes** (the complete, closed list from 09 §10 B2; reject anything else with `400 invalid_request`):
  | Scope | Allows | Checked by |
  |---|---|---|
  | `notes:read` | `GET /worker/notes/` | T14 |
  | `notes:write` | `POST /worker/notes/upload` | T14 |
  | `notes:reconcile` | note versions uploaded by this key are stored as `server_reconcile` (worker key only) | T14 |
  | `notes:migrate` | note versions uploaded by this key are stored as `migration` (bulk imports by an admin; service keys only, 09 §10 G26) | T14 |
  | `metrics:write` | `POST /worker/metrics/upload` | T16 |
  | `logs:write` | `POST /worker/logs/upload` | T16 |
  | `cas:write` | `POST /worker/cas/upload`, `GET /worker/cas/`, `POST /api/bundles` | T21 |
  | `analyze:read` | `/api/cube/*` | T35 |
  | `deployments:write` | `POST /v1/deployments` | T38 |
  | `admin:replay` | `POST /v1/admin/raw/replay` with `X-API-Key` (restore drill, T43) | T15 |
  | `ingest:replay` | `POST /internal/held-batches/{id}/release` (bootstrap worker key only, 09 §10 G39 item 2) | T15 |
  | `admin:settings` | `GET /v1/admin/settings`, `GET`, `PUT` and `DELETE /v1/admin/settings/{key}` in the key's org (org keys of type `service` or `ci` only; never personal or bootstrap keys; 09 §10 G37 item 2, G39 item 2) | T40 |
  | `bi:read` | Cube SQL (BI tool) access: the `/internal/cube/sql-auth` check and the SQL API login; team-level data only, no person-level members (org keys of type `service` or `ci` only; never personal or bootstrap keys; 09 §10 G40) | T35 |
  Personal keys always have exactly `["analyze:read"]`. Service/CI keys: any non-empty subset chosen by the admin, except `ingest:replay` (bootstrap key only). That makes thirteen scopes in total (the twelve above plus `bi:read`).
- **User principals (web session or git-ai OAuth bearer)** pass `hasScope` for `notes:read`, `notes:write`, `metrics:write`, `logs:write` and `cas:write` (the CLI routes a logged-in developer uses), and fail it for `notes:reconcile`, `notes:migrate`, `analyze:read`, `deployments:write`, `admin:replay`, `ingest:replay` and `admin:settings`. **`Pending` principals** pass exactly the same five CLI scopes as `User`, so `requireScope` succeeds and the route then holds the upload or returns 404 for reads (09 §10 G39 item 1). A `Personal` principal passes only `analyze:read`.
- **Resolution order for CLI routes** (09 §5.2): a *valid* `X-API-Key` wins; else a *valid* Bearer; else `401`. An invalid `X-API-Key` together with a valid Bearer resolves to the Bearer user.
- **Bootstrap worker key (09 §10 B2):** if `GITAI_SERVICE_API_KEY` is set, api startup upserts it as `api_keys(name='worker', principal_type='service', org_id NULL, is_bootstrap true, scopes={notes:read,notes:write,notes:reconcile,ingest:replay})` keyed by its hash (exactly these four scopes; 09 §10 G36 item 7, G39 items 2 and 5).
- **Policy** (D14/D22/D41): `per_person_views` (setting, default false). A person may always see their own data. Seeing another person's data (09 §10 G34 item 10, D63): org admins and platform superusers and analysts with data access always (any flag state, audit-logged); managers only with the flag **on**, for people in the teams they manage (`team_managers`) and their sub-teams; members never. Transcripts: the session owner, org admins and platform superusers (not analysts), regardless of the flag; reads by others are audit-logged by the caller.

**Multiple orgs (09 §10 G34, D63).** `resolveCli` returns the person and their home org; `policy` gains `orgAccess(tx, person, org): Promise<Via | null>` (membership, or a platform grant covering the org with `PLATFORM_DATA_ACCESS=full`), `platformRole(tx, person)`, and the person-level rule in 09 §10 G34 item 10, which replaces G30 item 1: org admin or platform superuser/analyst with data access → `All`, audit-logged; manager with the flag on → own plus managed teams (`team_managers`) and sub-teams; else self. `canReadTranscript`: owner, org admins, platform superusers. Implements ORG-003 (partly), ORG-009 (partly), ORG-010.

**Onboarding without directory sync (09 §10 G35, D64).** the `{ kind: "pending", person_id, org_id }` principal for a signed-in person whose only org link is a pending join request (also from CLI and OTel tokens). Every resolver except the G35 item 7 allow-list (`allowPending`) rejects it with 403 `pending_approval`. Implements ORG-020 (partly: enforcement).

**Owner answers of 2026-10-30 (09 §10 G37, D65).** Add scope `admin:settings` to the closed scope set (org keys of type `service` or `ci` only; never on personal keys or the bootstrap key; 09 §10 G39 item 2). `requireOrgAdmin` also accepts an org key with `admin:settings` on the settings routes only.

**Cost accounting, budgets and export (09 §10 G40, D67).** Add scope `bi:read` (org keys of type `service` or `ci` only) to the closed set.

## You own
- `server/packages/core/src/auth/` (`index.ts`, `principal.ts`, `resolve.ts`, `policy.ts`, `keys.ts`; exported from `@gitai/core` as `auth` helpers plus the `policy` namespace, as in 09 §5.2)
- `server/packages/api/src/routes/api_keys.ts` (replace T08 stubs)
- The bodies of T08's resolvers `cliPrincipal`, `webPrincipal`, `org`, `requireOrgAdmin`, `requirePlatform`, `allowPending` (09 §5.9, 09 §10 G36 item 1) if T08 left them calling stub functions (edit only the call into `@gitai/core` `auth`)
- `server/packages/core/src/auth/*.test.ts` (unit tests, no stores), `server/packages/core/test/t12_*.int.test.ts` and `server/packages/api/test/t12_*.int.test.ts` (integration), `tests/e2e/test_T12_*.py`

## Interfaces you provide
Exactly 09 §5.2 (`Principal`, `isOrgAdmin`, `principalId`, `requireScope`, `resolveCli`, `resolveWeb`, `policy`), plus these helpers, exported as functions from `@gitai/core` `auth` (they replace the Rust `impl Principal` methods):
```ts
export function personId(p: Principal): Uuid | null;              // user and personal -> the person id; pending too; service -> null
export function isOrgAdmin(p: Principal): boolean;                // user whose request-org membership role is admin, or a platform superuser with data access (09 §10 G36 item 1); replaces is_admin (09 §10 G39 item 2)
export function isPending(p: Principal): boolean;                 // kind "pending" (09 §10 G35 item 7)
export function hasScope(p: Principal, scope: string): boolean;   // user and pending -> the five CLI scopes in Context; service and personal -> their `scopes` (09 §10 G39 items 1-2)
export function auditActor(p: Principal): Uuid | null;            // person id, or null for keys
export function principalId(p: Principal): Uuid;                  // person_id for user, key_id for keys (stored in raw_batches.principal_id, note_versions.uploaded_by_principal)
export function principalTypeStr(p: Principal): "user" | "personal" | "service";
export function requireScope(p: Principal, scope: string): void; // throws AppError.forbidden if missing
export function decodeAuthorIdentity(header: string): string;     // percent-decodes X-Author-Identity (%XX)

// keys.ts
export function generateKey(): { key: string; prefix: string; hash: string };   // full key, 8-char prefix, sha256 hex
export function createKey(stores: Stores, org: Uuid, req: CreateKey, creator: Principal, now: Date): Promise<ApiKeyCreated>;
export function ensureBootstrapServiceKey(stores: Stores, key: string): Promise<void>;   // api_keys.org_id NULL, bootstrap flag (09 §10 G36 item 7)
```
Routes:
| Route | Request | Response |
|---|---|---|
| `GET /v1/api-keys` | query `all=true` (admin only; else own personal keys) | `200 ApiKey[]`, newest first; each with `created_by_active` = the creator's `people.active`, or null when `created_by` is NULL (09 §10 G25) |
| `POST /v1/api-keys` | `{"name": "laptop analyze", "principal_type": "personal"\|"service"\|"ci", "scopes": [..]?, "expires_in_days": 90?}` | `201 ApiKeyCreated` |
| `DELETE /v1/api-keys/{id}` | – | `204`; sets `revoked_at` |

## Interfaces you consume
- T10: `directory.sessionPerson(stores, cookie, now)`; cookie name `gitai_session`.
- T11: `oauth.personForAccessToken(stores, token, now)`. If T11 isn't merged yet, write against the signature and test with a row inserted directly into `oauth_tokens`.
- T03: `settings.value(tx, org, "per_person_views", z.boolean())`, `settings.value(tx, org, "personal_key_days", z.number().int())` (09 §10 G36 item 14), `audit.record`, `Clock`, `db.withOrg` and `db.withPlatform`.
- Libraries (09 §1): `node:crypto` (`randomBytes`, `createHash`), `zod` for the request bodies.

## Steps
1. `principal.ts`: the `Principal` type is the one in 09 §5.2 (`{ kind: "user"; person_id; org: OrgCtx | null; platform: PlatformGrant[] }`, `{ kind: "pending"; person_id; org_id }`, `{ kind: "personal"; key_id; person_id; org_id; scopes }`, `{ kind: "service"; key_id; org_id: Uuid | null; scopes }`; no global role; `OrgCtx { org_id; via }` with `via` = `{ kind: "membership"; role }` or `{ kind: "platform"; role }`; 09 §10 G39 item 2) plus the helpers above. A `User`'s role comes from `org_memberships.role` in the request org; platform grants from `platform_role_grants`.
2. `resolve.ts` (reads deployment-level tables through `db.withPlatform`, 09 §5.2):
   - `resolveCli(stores, headers)` (header names are lower-cased by Node; use `stores.clock.now()` for "now"):
     1. If `X-API-Key` header present: `SELECT id, principal_type, person_id, scopes FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $now)`. For `personal`, also require the person to be `active`. On hit: update `last_used_at = now` **only if** it is NULL or older than 60 s; return `{ kind: "service", .. }` (for `service` and `ci`) or `{ kind: "personal", .. }`.
     2. Else if `Authorization: Bearer <t>`: `oauth.personForAccessToken`; load `active`, the home org membership and platform grants; return `{ kind: "user", .. }` with `org` = the home org, or `{ kind: "pending", .. }` when the person's only org link is a pending join request (09 §10 G35 item 7).
     3. Else throw `AppError.unauthenticated()`.
   - `resolveWeb(stores, cookies, headers?)`: cookie `gitai_session` → `directory.sessionPerson` → `{ kind: "user", person_id, org, platform }` with `org` from `X-Gitai-Org` (checked by `policy.orgAccess`, else 403 `org_forbidden`) or the home org; a pending principal as above; else `AppError.unauthenticated()`. (The optional `headers` parameter is listed under TypeScript notes.)
3. Wire T08's resolvers to these functions (09 §5.9, §10 G36 item 1): `org`, `requireOrgAdmin` (membership `admin` in the request org, or a platform superuser with data access; operators and analysts 403), `requirePlatform(roles)`, `allowPending`; every other resolver rejects a pending principal with 403 `pending_approval`.
4. `policy.ts` exactly as 09 §5.2 (all functions take a `tx` from `db.withOrg`):
   - `perPersonEnabled` → setting.
   - `viewablePeople(tx, org, p)` (09 §10 G34 item 10, replacing G30 item 1): org admin, or platform superuser or analyst with data access covering the org → `{ kind: "all" }` (any flag state); manager with the flag on → `{ kind: "only", person_ids }` = self plus members of every team in `team_managers` for this manager and all their sub-teams, computed with one recursive CTE seeded from `team_managers` then `team_members` and `teams.parent_team_id`; otherwise (member, manager with the flag off, `Personal`) → `{ kind: "only", person_ids: [self] }`; `service` and `pending` → `{ kind: "only", person_ids: [] }`.
   - `canViewPerson(tx, org, p, subject)`: `subject` is in `viewablePeople` (`all` contains everyone).
   - `canReadTranscript(p, owner)`: org admin or platform superuser → true; owner → true; analyst, manager, member, pending → false.
5. `keys.ts` + `routes/api_keys.ts` (request bodies parsed with zod through `defineRoute`):
   - Validation: `name` 1–100 chars. `principal_type=personal` → any session user; scopes forced to `["analyze:read"]`; `expires_in_days` default `personal_key_days` (90), max 365; `person_id = caller`. `service`/`ci` → admin only (`403 forbidden` otherwise); `scopes` required, non-empty, each in the catalogue and not `ingest:replay` (`400 invalid_request` otherwise); `expires_in_days` optional (null = no expiry); `person_id NULL`.
   - Insert with `key_hash`, `key_prefix`, `created_by = caller`. Audit `api_key.create` with `{id, principal_type, scopes}` (never the key).
   - `DELETE`: owner of a personal key or an admin; else `403`. Already revoked → `204` (idempotent). Audit `api_key.revoke`.
   - All mutating calls require `X-Requested-With: gitai-web`.
6. Startup: T08 gives every route module an `onStartup(state)` hook. In `routes/api_keys.ts` `onStartup`, call `ensureBootstrapServiceKey` when `GITAI_SERVICE_API_KEY` is set (no edit to `main.ts` needed).
7. `decodeAuthorIdentity`: replace each `%XX` (two hex digits) by the byte; invalid sequences are kept literally; the bytes are decoded as UTF-8 with replacement characters for invalid sequences (`new TextDecoder("utf-8")`, non-fatal). Do not use `decodeURIComponent`, which throws on invalid input.

## Rules and edge cases
- Constant-time comparison is not needed (lookup is by hash), but never log keys, tokens or cookie values. Log `key_id`/`person_id`.
- Revoked or expired keys → `401` on CLI routes (the CLI retries; that is fine).
- `last_used_at` writes are throttled (60 s) to avoid a write per request.
- `GET /v1/api-keys` never returns `key_hash` or the key.

## Tests to write
Name each test as below and put the SPECS ID it proves in a comment above it.

Unit and core tests (`server/packages/core/src/auth/t12_auth.test.ts`, no stores needed except where a case says it reads `team_managers`; those cases live in `server/packages/core/test/t12_policy.int.test.ts`):
1. `generate_key_format` (IDN-023): key matches `^gai_[0-9A-Za-z]{40}$`; prefix is chars 4..12; hash is 64 hex and equals sha256 of the key.
2. `decode_author_identity_cases` (ING-018): `"Ada L%C3%B6w <ada@x.test>"` → `"Ada Löw <ada@x.test>"`; `"100%25 <a@b>"` → `"100% <a@b>"`; `"bad %ZZ"` unchanged.
3. `policy_matrix` (PRV-005, PRV-006; table test): member/self → true; member/other → false; manager/other in a managed team, flag off → false; manager/other in a managed team, flag on → true; manager/other in a team they are only a member of (no `team_managers` row), flag on → false; admin/other flag off → true; admin/other flag on → true; superuser/other → true; analyst/other with `PLATFORM_DATA_ACCESS=full` → true; analyst/other with `none` → false; admin of org A / person only in org B → false; Service → false; Personal/self → true; Pending/other → false.
4. `transcript_policy` (D41, D63; used by T17): owner → true; org admin non-owner → true; superuser non-owner → true; analyst non-owner → false; member non-owner → false; Service → false.

4a. `scope_matrix` (IDN-029): `hasScope` for User, Personal and Service principals matches the rule in Context for all thirteen scopes (including `notes:migrate`, which only service keys may hold, `ingest:replay`, which only the bootstrap key holds, and `admin:settings`, refused on personal keys); `Pending` passes the same five CLI scopes as `User` (09 §10 G39 items 1–2).

Integration (`server/packages/api/test/t12_keys.int.test.ts`):
5. `cli_resolution_order` (IDN-031, IDN-017, IDN-026, IDN-027): valid key + valid bearer → `Service`; invalid key + valid bearer → `User`; neither → 401 whose body is JSON with a string `error` field (09 §10 C4); expired key (test clock advanced 91 days past a personal key's creation) → 401; revoked key → 401; a bearer whose `oauth_tokens` row is revoked → 401.
6. `personal_key_lifecycle` (IDN-025, IDN-023, IDN-026): member creates a personal key with `scopes:["notes:write"]` → the stored scopes are `["analyze:read"]`; `expires_at` ≈ now + 90 days; `GET /v1/api-keys` lists it with `key_prefix`, no key; delete → 204; using it → 401.
7. `member_cannot_create_service_key` (IDN-024): → 403; bob revoking alice's personal key → 403.
8. `admin_creates_service_key` (IDN-024, IDN-029, IDN-039): after the checks below, set the creating admin's `people.active=false` → `GET /v1/api-keys?all=true` shows the service key with `created_by_active=false` and the key still authenticates. Then: scopes `["notes:write","bogus"]` → 400; `["notes:write"]` → 201 with `key` in the body and one `audit_log` row `api_key.create`; a `ci` key with `["deployments:write"]` → 201, and `GET /v1/api-keys?all=true` shows it with `key_prefix` and no `key`.
9. `bootstrap_service_key` (IDN-030): run `onStartup` with `GITAI_SERVICE_API_KEY=gai_…` → row exists with name `worker`, `org_id` NULL, `is_bootstrap` true and exactly the scopes `notes:read`, `notes:write`, `notes:reconcile`, `ingest:replay`; run it again → still one row.
10. `last_used_throttle` (IDN-028): first request sets `last_used_at`; a second request within 60 s does not change it (check `updated_at`).
10a. `web_routes_cookie_only` (IDN-033): `GET /v1/session` with a valid bearer token and no cookie → 401.
10b. `admin_routes_need_admin` (IDN-034): a test-only route `GET /t` registered with `defineRoute` whose handler awaits `requireOrgAdmin` (same pattern as T08's `csrf_required` test): manager session → 403 with `error.code = "forbidden"`; admin session → 200; admin of org A with `X-Gitai-Org` set to org B → 403 `org_forbidden`; platform operator or analyst → 403; platform superuser → 200.
10c. `pending_rejected` (ORG-020): a pending person's session on a normal `webPrincipal` route → 403 `pending_approval`; on an `allowPending(webPrincipal)` route → 200.

E2E (`tests/e2e/test_T12_keys.py`):
11. `test_personal_key_only_analyze` (IDN-029): create a personal key via the API; call `POST /worker/notes/upload` with `X-API-Key: <it>` → 403 `{"error": …}`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist with those names and pass.
- [ ] `pnpm --filter @gitai/core exec vitest run src/auth/t12_auth.test.ts` exits 0 (no stores needed).
- [ ] `task test:integration` exits 0, and its output shows `test/t12_keys.int.test.ts` passing with 0 failed.
- [ ] `task test:e2e -- -k T12` exits 0 (1 passed).
- [ ] `resolveWeb` honours `X-Gitai-Org` (09 §10.8 TS17 item 3): a two-org test shows the right org for a member of both, `org_forbidden` (403) for an org the person has no access to, and the home org when the header is absent; a platform superuser whose grant covers the org is accepted (T08-R5).
- [ ] `grep -rniE "x-api-key|authorization" server/packages/api/src/routes --include=*.ts` finds no header parsing outside `api_keys.ts` (routes use the resolvers).
- [ ] `psql postgres://gitai:gitai@localhost:5432/gitai -c "select key_prefix, length(key_hash) from api_keys"` shows 8-character prefixes and `64`.
- [ ] `task fmt`, `task lint` and `task test` exit 0 (09 §9 items 1–2), and the rest of 09 §9 holds.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
The API keys web page (T13), Cube security context (T35), audit-log UI (T40).

## Hand-off notes
- The scope list is 09 §10 B2. Route owners call `requireScope` for non-`User` principals: T14 (`notes:read`/`notes:write`; `notes:reconcile` decides `source`), T16 (`metrics:write`, `logs:write`), T21 (`cas:write`), T35 (`analyze:read`), T38 (`deployments:write`), T15 (`admin:replay`).
- `principalId(p)` is what T14 and T16 store in `raw_batches.principal_id` and `note_versions.uploaded_by_principal`. Replay (T15) resolves it by checking `api_keys.id` first, then `people.id`.
- The bootstrap key is created from `routes/api_keys.ts` `onStartup`; no change to T08's `main.ts`.
- Observation for T33: the worker key has only the three notes scopes (09 §10 B2). If the reconciliation sandbox's git-ai daemon also uploads metrics with that key, those uploads get 403 and are retried by the client; T33 should disable metrics upload in the sandbox config or the scope list needs `metrics:write` (contract question).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- 09 §5.2 declares `resolveWeb(stores, cookies)` with no headers parameter, but this task (and Rust-era text) selects the request org from the `X-Gitai-Org` header inside web resolution. Suggested default: add an optional third parameter `headers?` to `resolveWeb` (backwards compatible), which T08's `webPrincipal` and `org` resolvers pass; record it in the hand-off.
- Scope count: RESOLVED (owner, 2026-12-02): the closed set has thirteen scopes; `bi:read` (09 §10 G40) is in the table above.
- The Rust `impl Principal` helpers become plain functions over the discriminated union (09 §5.0); `isOrgAdmin` appears once (the Rust text listed `is_org_admin` twice).
- `decodeAuthorIdentity` must not use `decodeURIComponent` (see Step 7); the `ING-018` test cases stay as listed.
