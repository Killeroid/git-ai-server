# T10 — Web login (Entra OIDC + dev login), sessions, people and teams sync

> Incorporates 09 §10 amendments: B3, B4, F2, G13, G17, G25, G31, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

**Final consistency resolutions (09 §10 G39 item 4).** `POST /auth/discover` returns `{methods, provider_id?, provider_name?}`; `provider_id` is the id T13's login page puts in `/auth/oidc/{provider_id}/login`. `syncOrg(org_id)` syncs one `entra` org and `syncAll` loops over them (test `sync_org_only_touches_that_org`: two `entra` orgs mapped to different groups; `syncOrg(A)` changes no row of B).

## Task card
| Field | Value |
|---|---|
| Milestone | M1 |
| Wave | 4 |
| Size | M |
| Depends on | T08 |
| Blocks | T11, T12, T13, T27, T39, T47, T48 |
| Implements | IDN-042 (partly: sign-in), IDN-043, IDN-044, ORG-016 (partly: the sync skip), ORG-018 (partly: creating requests), ORG-025 (partly: the grant), ORG-002, IDN-041 (partly: the Entra sync), IDN-001, IDN-002, IDN-003 (partly: emails from Entra; git and OTel emails are linked by T16, T18 and T27), IDN-004, IDN-005, IDN-006, IDN-007, IDN-008, IDN-009, IDN-011, IDN-012, IDN-039 (partly: the revocation; the key flag is T12 and T13), PRV-001 (partly: `SessionInfo.per_person_views`) |
| Branch | `task/T10-web-login-identity` |

**Goal:** Browser users sign in with Microsoft Entra ID (or dev login in `dev`/`test`), get a server-side session cookie, and exist as `people` rows with their role and teams (including the team hierarchy) kept in sync with Entra.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0 including `t10_auth.int.test.ts`; `task test:e2e -- -k T10` exits 0; `APP_ENV=prod DEV_AUTH=1 node server/packages/api/dist/main.js serve` exits non-zero.

## Goal
People can sign in to the web app with Microsoft Entra ID (OIDC authorization code + PKCE), get a server-side session cookie, and are created or updated as `people` rows with their teams and role. Teams come from Entra groups, including a parent team from nested groups (D47). In `dev` and `test`, a dev-login endpoint replaces Entra so the e2e suite can log in without Microsoft. Every later task that needs "who is this browser user" builds on this.

## Read first
- `SPECS.md` §4 (requirements IDN-001 to IDN-012), §24 PLT-020 (audit).
- `09-build-contracts.md` §1 (packages: `openid-client 6`, `jose 6`, built-in `fetch`), §5.0 and §5.9 (TypeScript spelling, `defineRoute`, resolvers), §3.2 (`web_sessions`), §4.1–4.2 (routes `/auth/*`, `/v1/session`), §4.4 `SessionInfo`, §5.1 (`Stores`, `settings`, `audit`), §7 (`ENTRA_*`, `DEV_AUTH`), §9, §10 B3, B4, F2.
- `04-data-model.md` §1.1 (people, person_emails, teams, team_members).
- `02-decisions.md` D14, D31 (Entra email is canonical for `entra` orgs), D47 (team hierarchy), D63 (multiple orgs, replaces D15), D64 (onboarding without directory sync).
- `01-features.md` F1.

## Context
- Multiple orgs per deployment (D63): rows carry the org being synced or signed in to (see "Multiple orgs" below).
- **Person key** is `person_identities(provider, subject)` (09 §10 G35 item 3, G36 item 7): for Entra, provider `entra-default` and subject the object id (`oid` claim); for other OIDC providers, their provider id and `sub`; for dev login, provider `dev` and the email. The person's email (claim `email`, falling back to `preferred_username`), lowercased, is `people.primary_email` and also a `person_emails` row with `source='idp'`.
- D31: any `person_emails` row whose `email` equals (case-insensitively) the person's Entra email and has `person_id IS NULL` is auto-linked to the person when the person is created or updated.
- Roles are per org membership (`org_memberships.role`; there is no `people.role`), and only for `entra` orgs: member of the org's admin group (`orgs.entra_admin_group_id`, else `ENTRA_ADMIN_GROUP_ID` for the default org) → `admin`; else of its manager group → `manager`; else `member`; rows with `role_source = manual` are never changed (IDN-040). Membership is **transitive** (nested groups count). When `ENTRA_TENANT_ID` is unset there is no Entra provider and the sync never runs (09 §10 G35 item 1).
- Teams: every Entra group whose `displayName` starts with `ENTRA_TEAM_GROUP_PREFIX` (for example `eng-team-`) is a team. `teams.name` = display name with the prefix removed. `teams.idp_group_id` = group id. If team group A is a member of team group B, then `A.parent_team_id = B.id` (D47). If a group has several team parents, pick the one with the lowest `displayName` (deterministic) and log a warning. If following parent links would form a cycle (A → B → A), drop the edge that closes the cycle (that team's `parent_team_id` stays NULL) and log a warning (SPECS IDN-005).
- Seats are **not** synced here. T39's `seat_sync` job owns `seat_assignments` and reuses this task's `GraphClient` (09 §10 B4), so `GraphClient` and its methods must be `pub`.
- Microsoft Graph is called with an **app-only** token (client credentials, scope `https://graph.microsoft.com/.default`). Required application permissions: `User.Read.All`, `GroupMember.Read.All`. Graph base URL: `https://graph.microsoft.com/v1.0` (env `GRAPH_API_URL`, 09 §10 F2; default the public URL; tests point it at a mock).
- Sessions are server-side: cookie `gitai_session` holds 32 random bytes, base64url without padding. The database stores only `sha256` hex of the cookie value in `web_sessions.id_hash`. Lifetime 12 hours absolute. Cookie attributes: `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`.
- There is no job kind for directory sync in 09 §6.2. This task runs the full sync **inside the api process** (09 §10 B4): `onStartup` in `routes/web_auth.ts` (the per-module startup hook T08 provides) starts a background loop (a `setTimeout` chain whose timer is `unref()`ed and cleared on shutdown) that runs `syncAll` once at startup and then every hour (D54), guarded by a Postgres advisory lock so only one api replica runs it at a time. A login also syncs that one user immediately.

**Multiple orgs (09 §10 G34, D63).** The directory sync runs per org (09 §10 G34 item 4): memberships from `org_entra_groups` (and the default org for people with no other), roles from the org's admin and manager groups (`role_source = manual` untouched), home org by group priority (`home_source = manual` untouched), teams from the org's `team_group_prefix`, and `team_managers` from each team group's owners (Graph `GET /groups/{id}/owners`; `source = manual` untouched). Platform grants with `source = entra` from the three platform groups. Sign-in without a membership → 403 `no_org`. Implements ORG-002, IDN-041 (partly: the sync).

**Onboarding without directory sync (09 §10 G35, D64).** Generalise the login to any OIDC provider (09 §10 G35 items 2–4): load the provider by id from `oidc_providers` (`entra-default` uses `ENTRA_CLIENT_SECRET`; others decrypt `client_secret_enc` with `crypto.open`), PKCE, `state` row naming the provider, one callback for all. `POST /auth/discover`. Person resolution through `person_identities` (IDN-044). After sign-in: memberships for `entra` orgs as in G34 item 4; for a person with no membership whose email domain is in `org_email_domains`, create a pending `org_join_requests` row (unless a recent rejection exists) and call `email.send` to the org's admins (ORG-018); grant `superuser` (`source = env`) to `PLATFORM_SUPERUSER_EMAILS`. The directory sync skips `manual` orgs and `manual` teams. Tests: `oidc_login_with_second_provider`, `discover_unknown_email_is_generic`, `identity_linked_by_trusted_email`, `domain_signin_creates_join_request`, `sync_skips_manual_org`.

## You own
- `server/packages/api/src/routes/web_auth.ts` (replace the T08 stubs)
- `server/packages/core/src/directory/` (new module: `index.ts`, `graph.ts`, `sync.ts`, `sessions.ts`, `oidc.ts`; exported from `@gitai/core` as the `directory` namespace)
- `server/migrations/postgres/1001_oidc_login_states.sql`
- `server/packages/api/test/t10_*.int.test.ts` (and unit tests as `src/**/*.test.ts` where no database is needed), `tests/e2e/test_T10_*.py`

## Interfaces you provide
Routes (exact):

| Route | Behaviour |
|---|---|
| `GET /auth/login?return_to=/path` | Starts OIDC: creates state, nonce, PKCE verifier; stores them in `oidc_login_states`; 302 to the Entra authorize URL. `return_to` must start with `/` and not `//`; otherwise use `/`. |
| `GET /auth/callback?code=…&state=…` | Validates state (exists, not expired, single use), exchanges code with PKCE, validates the ID token (issuer, audience, nonce, signature via JWKS), upserts the person (Steps, step 6), syncs that user's groups, creates a session, sets the cookie, 302 to `return_to`. On any failure: 302 to `/login?error=<code>` with codes `state_invalid`, `token_exchange_failed`, `id_token_invalid`, `account_disabled`. |
| `POST /auth/logout` | Sets `web_sessions.revoked_at = now()` for the cookie's session, clears the cookie (`Max-Age=0`), returns `204`. Requires header `X-Requested-With: gitai-web`. |
| `POST /auth/dev-login` | Only when `DEV_AUTH=1` and `APP_ENV` ∈ {`dev`,`test`}; otherwise `404`. Body `{"email": "a@x.test", "name": "Ada", "role": "member"\|"manager"\|"admin", "teams": ["alpha", "beta"], "parent_teams": {"alpha": "platform"}}` (`name`, `role`, `teams`, `parent_teams` optional; default role `member`). Upserts the person with identity `person_identities('dev', lowercase(email))` (09 §10 G36 item 3; the body also takes `orgs`, `home`, `platform_role` and `pending_org`), creates teams by name (`idp_group_id = "dev:" + name`), sets membership and parents exactly as given (replacing previous dev memberships), creates a session, sets the cookie, returns `200` with `SessionInfo`. |
| `GET /v1/session` | `200` `SessionInfo` (09 §4.4) for the session cookie; `401 unauthenticated` if none or expired. `per_person_views` comes from `settings.get(tx, org, "per_person_views")`. |

Library functions (in `@gitai/core`, namespace `directory`):
```ts
export interface DirectoryUser { oid: string; email: string; display_name: string; account_enabled: boolean }
export function upsertPerson(stores: Stores, org: Uuid, u: DirectoryUser): Promise<Uuid>;   // returns people.id
export function syncUserGroups(stores: Stores, graph: GraphClient, person_id: Uuid, oid: string): Promise<void>;
export function syncOrg(stores: Stores, graph: GraphClient, org_id: Uuid): Promise<SyncReport>;   // one `entra` org; T47 calls it after a mapping change (09 §10 G36 item 5, G39 item 4)
export function syncAll(stores: Stores, graph: GraphClient): Promise<SyncReport>;                // loops over every `entra` org calling syncOrg, then platform grants
export interface SyncReport { people: number; teams: number; memberships: number; deactivated: number }

// @gitai/core directory/graph.ts: exported so T39 (seat_sync) can reuse it (09 §10 B4)
export class GraphClient {   // fetch-based; holds base_url, tenant, client_id, secret, cached app token
  static fromConfig(cfg: Config): GraphClient | null;   // null when ENTRA_* are not set
  user(oid: string): Promise<DirectoryUser>;
  transitiveGroupIds(oid: string): Promise<string[]>;
  groupsWithPrefix(prefix: string): Promise<Group[]>;
  groupMemberUsers(group_id: string): Promise<DirectoryUser[]>;
  groupMemberGroups(group_id: string): Promise<string[]>;
}
export interface Group { id: string; display_name: string }

export function createSession(stores: Stores, org: Uuid, person_id: Uuid, user_agent: string | null, now: Date): Promise<string /*cookie value*/>;
export function sessionPerson(stores: Stores, cookie_value: string, now: Date): Promise<Uuid | null>;
export function revokeSession(stores: Stores, cookie_value: string, now: Date): Promise<void>;
```
T12 calls `sessionPerson` from `resolve_web`. Until T12 lands, `/v1/session` may call `sessionPerson` directly.

## Interfaces you consume
- T08: router, `defineRoute`, the `AppError` → HTTP mapping, `Stores` in `AppState`, the `webPrincipal` resolver type (T12 fills it; do not depend on it here).
- T03: `Config` (optional `ENTRA_*`, `DEV_AUTH`, `APP_ENV`, `PUBLIC_BASE_URL`, `default_org_id`), `settings`, `audit`, `Clock`, `db.withOrg` and `db.withPlatform`.
- Microsoft Entra / Graph over HTTPS. In tests, start small local mock servers built with Fastify (already pinned in 09 §1; do not add other mock libraries) on `127.0.0.1:0` for the discovery document, token endpoint, JWKS and Graph, and point `ENTRA_AUTHORITY_URL` and `GRAPH_API_URL` at them. Sign test ID tokens with `jose` (`SignJWT`, RS256) using a key pair from `generateKeyPair` created once per test file; serve the matching public key from the mock JWKS. Because the mocks are plain `http://`, the OIDC client uses `openid-client`'s `allowInsecureRequests` execute option, and only when `APP_ENV` is `test` or `dev`.

## Steps
1. **Migration** `server/migrations/postgres/1001_oidc_login_states.sql` (09 §10 A8: `IF NOT EXISTS`). After the migration, regenerate the Kysely types with `task db:types` and commit `core/src/db/schema.generated.ts` (09 §10.8 TS3):
   ```sql
   CREATE TABLE IF NOT EXISTS oidc_login_states (
     state_hash    text PRIMARY KEY,           -- sha256 hex of the state value
     provider_id   text NOT NULL,              -- oidc_providers.id; deployment-level table, no org_id (09 §10 G36 item 7)
     nonce         text NOT NULL,
     pkce_verifier text NOT NULL,
     return_to     text NOT NULL DEFAULT '/',
     created_at    timestamptz NOT NULL DEFAULT now(),
     expires_at    timestamptz NOT NULL,
     updated_at    timestamptz NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS oidc_login_states_expires_idx ON oidc_login_states (expires_at);
   CREATE OR REPLACE TRIGGER oidc_login_states_set_updated_at BEFORE UPDATE ON oidc_login_states
     FOR EACH ROW EXECUTE FUNCTION set_updated_at();
   -- 09 §10 G13: who set a team's parent. T40's admin route sets 'admin'; the sync never overwrites those.
   ALTER TABLE teams ADD COLUMN IF NOT EXISTS parent_source text NOT NULL DEFAULT 'entra'
     CHECK (parent_source IN ('entra','admin'));
   ```
   States expire after 10 minutes. Delete expired rows at the start of each `/auth/login`.
2. **OIDC client** (`directory/oidc.ts`): use `openid-client 6` (`discovery`, `buildAuthorizationUrl`, `authorizationCodeGrant`, `randomPKCECodeVerifier`, `calculatePKCECodeChallenge`) with discovery at `https://login.microsoftonline.com/{ENTRA_TENANT_ID}/v2.0/.well-known/openid-configuration` (override with env `ENTRA_AUTHORITY_URL`, 09 §10 F2). Scopes: `openid profile email`. Redirect URI: `{PUBLIC_BASE_URL}/auth/callback`. Cache the discovered `Configuration` for 1 hour. `authorizationCodeGrant` validates the ID token (issuer, audience, nonce, signature via JWKS) and the state; pass it the stored PKCE verifier, the stored nonce and the state from the query.
3. **`GET /auth/login`**: generate `state` (32 random bytes, base64url), `nonce` (same), PKCE S256 challenge; insert `oidc_login_states` with `state_hash = sha256(state)`; 302 to the authorize URL.
4. **`GET /auth/callback`**: `DELETE … WHERE state_hash = $1 RETURNING *` (single use; Kysely `deleteFrom(...).returningAll()`); reject if missing or `expires_at < now`. Exchange the code with the stored PKCE verifier. Validate the ID token with the stored nonce. Read claims `oid` (required), `email` or `preferred_username` (required), `name`.
5. **Graph client** (`directory/graph.ts`): `GraphClient` (holds `base_url`, `tenant`, `client_id`, `secret`; uses built-in `fetch`), all methods exported (see Interfaces you provide), with:
   - `appToken(): Promise<string>` (client credentials; cache until 5 min before expiry),
   - `user(oid): Promise<DirectoryUser>` (`GET /users/{oid}?$select=id,mail,userPrincipalName,displayName,accountEnabled`),
   - `transitiveGroupIds(oid): Promise<string[]>` (`GET /users/{oid}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`, follow `@odata.nextLink`),
   - `groupsWithPrefix(prefix): Promise<Group[]>` (`GET /groups?$filter=startswith(displayName,'{prefix}')&$select=id,displayName&$top=999`; send header `ConsistencyLevel: eventual`),
   - `groupMemberUsers(group_id): Promise<DirectoryUser[]>` (`/groups/{id}/transitiveMembers/microsoft.graph.user?$select=id,mail,userPrincipalName,displayName,accountEnabled`),
   - `groupMemberGroups(group_id): Promise<string[]>` (`/groups/{id}/members/microsoft.graph.group?$select=id`, direct members only).
   On HTTP 429 or 503, wait `Retry-After` seconds (default 10) and retry up to 3 times.
6. **`upsertPerson`** (one transaction, through `db.withPlatform` because `people` and `person_identities` are deployment-level):
   ```sql
   -- 1. find the person by identity; else (provider trust_email, email_verified not false) by primary email; else insert
   SELECT person_id FROM person_identities WHERE provider = $provider AND subject = $subject;
   SELECT id FROM people WHERE lower(primary_email) = lower($email);          -- only when the provider trusts emails
   INSERT INTO people (id, display_name, primary_email, active, created_at)    -- deployment-level: no org_id, no role
   VALUES ($1, $3, lower($4), $6, now());
   INSERT INTO person_identities (provider, subject, person_id, created_at) VALUES ($provider, $subject, $person, now())
     ON CONFLICT (provider, subject) DO NOTHING;
   UPDATE people SET display_name = $3, primary_email = lower($4), active = $6,
     deactivated_at = CASE WHEN $6 THEN NULL ELSE deactivated_at END WHERE id = $person;
   INSERT INTO person_emails (email, person_id, source) VALUES (lower($email), $person, 'idp')
     ON CONFLICT (email) DO UPDATE SET person_id = EXCLUDED.person_id
     WHERE person_emails.person_id IS NULL OR person_emails.person_id = EXCLUDED.person_id;
   ```
   If the email row already belongs to a **different** person, do not overwrite it; write an `audit_log` row `action='identity.email_conflict'` and continue.
   The role is not set here; `syncUserGroups` sets it.
7. **`syncUserGroups`**: fetch transitive group ids for the user; for every `entra` org, upsert or remove the person's `org_memberships` row from the org's `org_entra_groups`, set its role per the role rule in Context (skip `role_source = manual`), and set the home org (G34 item 4); replace this person's `team_members` rows with the teams (by `idp_group_id`) whose group is in the list. Teams that don't exist yet are created on the next `syncAll`; a login doesn't create teams.
8. **`syncAll`** (called from the `onStartup` loop: at startup and every hour (D54); take `pg_try_advisory_lock(hashtext('directory_sync'))` on a dedicated connection checked out from `stores.pool` (a session-level lock needs the same connection for lock and unlock), skip the run if not acquired, release it at the end in a `finally`):
   1. Load groups with the prefix; upsert `teams` by `idp_group_id` (name = displayName minus prefix).
   2. For each team group, list direct member groups; compute `parent_team_id` per the team rule in Context (lowest `displayName` wins; drop cycle-closing edges); update only rows with `parent_source = 'entra'` (`UPDATE teams SET parent_team_id = $1 WHERE id = $2 AND parent_source = 'entra'`). Never change `parent_team_id` or `parent_source` on a row with `parent_source = 'admin'` (09 §10 G13); when checking for cycles, treat admin-set parents as fixed edges.
   3. For each team group, list transitive member users; upsert each person (`upsertPerson`); collect memberships; replace `team_members` for that team in one statement set (delete rows not in the list, insert missing).
   4. Roles: per `entra` org, list transitive members of its admin and manager groups; set `org_memberships.role` (skip `role_source = manual`); every other member → `member`. `manual` orgs and `manual` teams are skipped entirely (09 §10 G35 items 1, 11).
   5. Deactivate (09 §10 G36 item 8): people who have an `entra-default` row in `person_identities`, whose Graph user has `accountEnabled=false` or is missing, and who have no membership in a `manual` org → `active=false`; their memberships in `entra` orgs are removed. Dev-login, email-code and other-provider people are never deactivated by the sync. For those deactivated, set `deactivated_at = COALESCE(deactivated_at, now)` (09 §10 G31; T41 starts leaver processing from it). In the same transaction set `revoked_at = now` (where NULL) on their `web_sessions`, `oauth_tokens` and personal `api_keys`, and write one `audit_log` row `action='person.deactivated'`, `target=<person_id>`, `details={"sessions":n,"oauth_tokens":n,"personal_keys":n}` (IDN-039, 09 §10 G25). Re-enabling a person later sets `active=true` but never clears `revoked_at`.
   6. Teams whose group no longer exists: keep the row (history), remove all members.
   7. `audit.record(tx, org, null, "directory.sync", "org", <SyncReport as JSON>)`.
9. **Sessions**: implement `createSession` (insert `web_sessions` with `expires_at = now + 12h`; the cookie is set through `@fastify/cookie` with `httpOnly`, `secure`, `sameSite: "lax"`, `path: "/"`, `maxAge: 43200`; the value is `randomBytes(32)` from `node:crypto`, stored as its `sha256` hex), `sessionPerson` (join `people` where `active`, `revoked_at IS NULL`, `expires_at > now`), `revokeSession`.
10. **Dev login** exactly as in Interfaces you provide, with the 09 §10 G36 item 3 body (`orgs`, `home`, `platform_role`, `pending_org`; identity `person_identities('dev', <email>)`; `manages` writes `team_managers` rows with `source = manual`). Teams created by dev login have `idp_group_id = 'dev:' || name`. Startup check (SPECS IDN-012, 09 §10.8 TS9): in `onStartup`, if `APP_ENV=prod` and `DEV_AUTH=1`, throw an error whose message names `DEV_AUTH`; T08's startup runner then fails startup and the process exits non-zero. (If T03's `loadConfig` already refuses this combination, keep the check anyway; it is cheap.)
11. **`GET /v1/session`**: build the 09 §10 G36 item 2 `SessionInfo` (`pending`, `home_org_slug`, `orgs`, `platform_roles`, `platform_data_access`, and `org` for the `X-Gitai-Org` org or the home org with its role, teams, managed teams, `per_person_views`, `can_view_people` and `can_read_transcripts`). Available to pending people (`allowPending(webPrincipal)`).

## Rules and edge cases
- Never log tokens, codes, cookie values or ID token contents. Log `person_id` only.
- Email comparison is always case-insensitive (store lowercase).
- A disabled person (`active=false`) cannot log in: callback redirects with `account_disabled`.
- `return_to` open-redirect guard: only same-origin paths.
- The Graph sync must be idempotent: running `syncAll` twice with the same directory produces no row changes the second time (compare `updated_at`).
- If `ENTRA_*` variables are missing, skip Graph sync entirely (log once at info); Entra is optional (09 §10 G35 item 1).
- If Graph is unreachable or returns errors after the retries, abort that `syncAll` run without changing any rows (do the Graph reads first, then write in one transaction) and log a warning (SPECS IDN-006 AC2).
- `parent_team_id` cycles: see Context. Parents set by an admin (`parent_source = 'admin'`, through T40's `PUT /v1/admin/teams/{id}/parent`) override Entra and are never touched by the sync (09 §10 G13).

## Tests to write
Name each test as below and put the SPECS ID it proves in a comment above it.

Integration (`server/packages/api/test/t10_auth.int.test.ts`, using local Fastify mock servers for Entra and Graph; each name below is the vitest test title):
1. `login_redirects_with_pkce` (IDN-001): `GET /auth/login?return_to=/repos` → 302; `Location` host is the mock authority; query has `code_challenge_method=S256`, `state`, `nonce`; one row in `oidc_login_states`.
2. `callback_creates_person_and_session` (IDN-001, IDN-002, IDN-004, IDN-007): mock token endpoint returns an ID token for `oid=o1, email=Ada@Example.com, name=Ada`; mock Graph returns groups [admin group, team group `eng-team-alpha`]. After callback: `people` has `primary_email='ada@example.com'`, `person_identities` has (`entra-default`, `o1`), and her default-org `org_memberships.role='admin'`; `Set-Cookie: gitai_session=…; HttpOnly; Secure; SameSite=Lax`; 302 to `/repos`.
3. `callback_rejects_reused_state` (IDN-001): second callback with the same state → 302 `/login?error=state_invalid`.
4. `return_to_open_redirect_blocked` (IDN-001): `return_to=//evil.com` → after callback, 302 to `/`.
5. `email_autolink` (IDN-003): pre-insert `person_emails('ada@example.com', person_id NULL, source 'git')`; after login it has the new person id.
6. `sync_all_builds_hierarchy` (IDN-005): Graph mock has groups `eng-team-platform`, `eng-team-alpha` (member of platform) and `other-group`; users u1 in alpha, u2 in platform. After `syncAll`: teams `platform` and `alpha` only (no team for `other-group`); `alpha.parent_team_id = platform.id`; memberships u1→alpha, u2→platform; `seat_assignments` is untouched (empty).
7. `sync_all_is_idempotent` (IDN-005): run twice; second run changes no `updated_at`.
8. `disabled_user_deactivated` (IDN-007, IDN-039, RET-012): give u1 an `oauth_tokens` row and a personal key first; Graph returns `accountEnabled=false` for u1 → `people.active=false`, `deactivated_at` set (and cleared again when Graph later returns `accountEnabled=true`), `revoked_at` set on u1's sessions, OAuth tokens and personal key, one `person.deactivated` audit row with counts 1/1/1; re-enable u1 in the mock and sync → `active=true`, all three still revoked; `GET /v1/session` with u1's cookie → 401.
9. `session_info_shape` (IDN-009): `GET /v1/session` returns exactly the keys of `SessionInfo`, `per_person_views=false` by default.
10. `logout_requires_csrf_header` (IDN-008): without `X-Requested-With` → 403; with it → 204 and the cookie no longer works.
11. `dev_login_disabled_in_prod_config` (IDN-011): with `APP_ENV=prod` and `DEV_AUTH=0`, `POST /auth/dev-login` → 404; with `APP_ENV=test` and `DEV_AUTH` unset → 404.
12. `prod_refuses_dev_auth` (IDN-012): `onStartup` with `APP_ENV=prod`, `DEV_AUTH=1` rejects with an error whose message contains `DEV_AUTH`.
13. `sync_all_single_replica` (IDN-006): hold `pg_advisory_lock(hashtext('directory_sync'))` on another connection, call `syncAll` → returns without calling the Graph mock (mock request count 0) and changes no rows.
14. `sync_all_graph_down_changes_nothing` (IDN-006): after a successful sync, make the Graph mock return 503 for every call; `syncAll` rejects and no row in `teams`, `team_members` or `people` has a newer `updated_at`.
15. `sync_all_breaks_parent_cycle` (IDN-005): groups A and B are each a member of the other → both teams exist, exactly one has `parent_team_id` NULL, no error.
16a. `sync_all_keeps_admin_parent` (IDN-005, ADM-014): after a sync where `alpha.parent_team_id = platform.id`, set `alpha.parent_team_id = NULL, parent_source = 'admin'` directly in SQL; sync again → `alpha.parent_team_id` is still NULL and `parent_source` is still `admin`; a team with `parent_source = 'entra'` is still updated from Entra.
16. `role_downgrade_on_sync` (IDN-004): u1 is in the manager group, sync, remove u1 from it in the mock, sync again → that person's `org_memberships.role` in the default org is `member`.

E2E (`tests/e2e/test_T10_login.py`):
17. `test_dev_login_session` (IDN-011, IDN-005): `POST /auth/dev-login {"email":"dev1@acme.test","role":"manager","teams":["alpha"],"parent_teams":{"alpha":"platform"}}` → 200; `GET /v1/session` returns role `manager`, teams `[{"name":"alpha",…}]`; `pg_query` shows `teams.alpha.parent_team_id` = platform id.

## Definition of done
- [ ] All tests listed in "Tests to write" exist with those names and pass.
- [ ] `task test:integration` exits 0, and its output shows `test/t10_auth.int.test.ts` passing with 0 failed, and the number passed equals the number of integration tests listed in "Tests to write" and the G35 and G39 paragraphs (count them when you write them).
- [ ] `task test:e2e -- -k T10` exits 0 (1 passed).
- [ ] Manual check on the dev stack (`task stack:up`): `curl -sk -X POST https://gitai.localtest.me/auth/dev-login -H 'content-type: application/json' -d '{"email":"a@acme.test"}' -c jar` then `curl -sk -b jar https://gitai.localtest.me/v1/session` prints a `SessionInfo` JSON with `"role":"member"`.
- [ ] `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env run --rm -e APP_ENV=prod -e DEV_AUTH=1 api serve` exits non-zero and its log names `DEV_AUTH`.
- [ ] `psql postgres://gitai:gitai@localhost:5432/gitai -c "select id_hash from web_sessions"` (after the e2e run, stores still up) shows only 64-character hex values.
- [ ] `task fmt`, `task lint` and `task test` exit 0 (09 §9 items 1–2), and the rest of 09 §9 holds.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
API keys and CLI principal resolution (T12), device-flow approval (T11), web pages (T13), GitHub account linking (T27), SCIM.

## Hand-off notes
- `GRAPH_API_URL` and `ENTRA_AUTHORITY_URL` are in 09 §10 F2; they exist so tests can point at mocks.
- Directory sync runs in the api process (advisory-locked loop started from `onStartup`), because 09 §6.2 has no directory job kind (09 §10 B4). If a `directory_sync` job kind is added later, move `syncAll` into a worker job without changing its signature.
- T12 must call `directory.sessionPerson` from `resolveWeb`.
- T39 owns `seat_assignments` (job `seat_sync`) and must reuse `directory.GraphClient` (`fromConfig`, `groupMemberUsers`); this task does not write seats.
- `teams.parent_source` is created by this task's migration `1001` (09 §10 G13); T40 owns the admin route that sets it to `admin`.
- Open question: SPECS IDN-001 says an invalid `state` returns 400; this task redirects to `/login?error=state_invalid` so the browser shows a message (T13 relies on these codes). Ask the spec owner to align IDN-001.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `openid-client 6` validates the ID token inside `authorizationCodeGrant` (issuer, audience, nonce, signature), so there is no separate validation step to write. Suggested default for the redirect codes: a failure of the token request maps to `token_exchange_failed`, and any error raised for the ID token claims or signature maps to `id_token_invalid`.
- Plain-HTTP mock authorities need `allowInsecureRequests`. Suggested default: enable it only when `APP_ENV` is `dev` or `test`, never in `prod`.
- The advisory lock needs one dedicated connection, so it uses `stores.pool`, while 09 §5.1 says the pool is "only for LISTEN or raw COPY". Suggested default: treat this as the same kind of exception and record it in the hand-off.
