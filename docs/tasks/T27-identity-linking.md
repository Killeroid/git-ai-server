# T27 — GitHub login ↔ person linking (SAML org/enterprise, EMU, commits, OAuth link)

> Incorporates 09 §10 amendments: A2, A8, F2, G28, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 5 |
| Size | M |
| Depends on | T10, T22 |
| Blocks | T40 |
| Implements | GH-034, GH-035, GH-042, GH-036, GH-037, GH-038 (partly: the queue view and the link rules; the admin endpoints are T40), GH-039 (partly: the job; the daily schedule is T05 and the webhook trigger is T22), GH-031 (partly: refreshes `pull_requests.author_person_id` after links change), IDN-003 (partly: links commit emails through commit correlation) |
| Branch | `task/T27-identity-linking` |

**Goal:** Resolve every GitHub account active in any org to a person (a deployment-wide identity; for `entra` orgs, the Entra identity) through SAML, commit correlation or the user's own OAuth link, and list the rest for admins.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` and `task test:e2e -- -k T27` exit 0, and `v_identity_queue` lists only carol and no bots after the fixtures.

## Goal
Every GitHub account active in any org resolves to a person (a deployment-wide identity; for `entra` orgs, the Entra identity) so that reviews, comments, pushes and PRs count for the right team. Links come, in priority order, from IdP external identities (the GitHub org uses Entra SSO; org-level SAML first, then enterprise-level SAML, then Enterprise Managed Users through the enterprise OIDC provider; D31, D49, D57), from commit correlation (a PR commit's author email), and from a one-time "Connect GitHub" in the dashboard. Accounts that can't be resolved are listed for admins.

## Read first
- SPECS.md §10 (GH-031, GH-034 to GH-039, GH-042); §26.2 VQ8
- 02 D31, D49; 01 F1; 03 §3.3 "Login → person mapping"
- 04 §1.1 (`people`, `person_emails`, `github_accounts`); T04's DDL for `github_accounts` and `oauth_link_states`
- 09 §4.2 (`/v1/github/link/*`), §5.0, §5.9 (`defineRoute`, resolvers, job handler pattern), §6.2 (`identity_sync`), §7 (`GITHUB_SAML_TOKEN`, `GITHUB_ORG_LOGIN`, `GITHUB_ENTERPRISE_SLUG`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`), §10 A2, A8, F2 (`GITHUB_OAUTH_BASE_URL`), G28, TS1 to TS9
- T03 task file (`Config` fields for the GitHub OAuth settings), T05 (`identity_sync` payload), T08 (`webPrincipal`, `defineRoute`), T22 (`GithubClient`)

## Context
- The person's primary email is the canonical key: the Entra email for `entra` orgs (GitHub emails equal Entra emails, D31), the verified sign-in email otherwise (D64). `people.primary_email` and `person_emails.email` are lowercase. `people`, `person_emails` and `github_accounts` are deployment-level tables with no `org_id` (09 §10 G34 item 2); read and write them with `db.withPlatform`.
- `github_accounts(github_user_id, login, person_id NULL, link_source NULL, linked_at NULL)` with `link_source` one of `saml`, `commit_email`, `user_oauth`, `manual`. A row with `person_id IS NULL` is an unresolved login and has `link_source = NULL`.
- Strength ranking for conflicts: `manual` 4 > `saml` 3 > `user_oauth` 2 > `commit_email` 1. A weaker source never overwrites a stronger link. Equal or lower strength with a different person → keep the existing link and write `audit_log` action `identity_conflict`.
- SAML and EMU queries need `GITHUB_SAML_TOKEN`: a classic PAT of a dedicated GitHub machine account (not a person), which is an **org owner** (org level) or **enterprise owner** (enterprise level and EMU), with scopes `read:org` and `read:enterprise` (09 §10 G28). T42 stores it in Key Vault with a one-year expiry. The App installation token cannot read external identities.
- The owner decided to support all three setups so the build doesn't depend on which one the organisation uses (D57): the job tries org-level SAML, then enterprise-level SAML, then the enterprise OIDC provider used by Enterprise Managed Users (EMU) with Entra OIDC. Under EMU, logins look like `alice_acme` and identities carry `scimIdentity` (an EMU enterprise using SAML is covered by the enterprise SAML query, which also selects `scimIdentity`). The OIDC field names follow GitHub's public GraphQL schema; check them before you build (SPECS VQ8) and record what you found in hand-off notes.
- After any link change, person ids on activity rows are refreshed: `pull_requests.author_person_id` here; ClickHouse facts are refreshed by T30 (it watches `github_accounts.updated_at`).
- The user OAuth exchange (step 8) is the one GitHub call that does not go through `GithubClient`: it uses the user's own OAuth token against `GITHUB_OAUTH_BASE_URL` and `GITHUB_API_URL`, with the built-in `fetch` (09 §1).

**Multiple orgs (09 §10 G34, D63).** The SAML and EMU lookups run per installation, using the installation's account login (and `GITHUB_ENTERPRISE_SLUG` when set); `github_accounts` is deployment-level, so a GitHub user links to one global person.

## You own
- `server/packages/worker/src/jobs/identity_sync.ts` (replace the T05 stub; keep `export const handler: JobHandler`)
- `server/packages/api/src/routes/github_link.ts` (replace the T08 stub)
- `server/migrations/postgres/2701_identity_queue_view.sql`
- `server/packages/worker/test/identity_sync.int.test.ts`, `server/packages/api/test/github_link.int.test.ts`, `tests/e2e/test_T27_*.py`, `tests/mock-github/routes/t27_*.json`

## Interfaces you provide
- Job `identity_sync {scope}` with `scope` one of `saml`, `commit_correlation`, `all` (09 §6.2; dedupe `identity:{scope}`).
- Routes `GET /v1/github/link/start` (302 to GitHub) and `GET /v1/github/link/callback` (302 to `/me?github=linked`, or `/me?github=error&reason=<code>`, or 400 for a bad state; step 8).
- View for T40's admin queue (`GET /v1/admin/identity-queue`):
  ```sql
  CREATE OR REPLACE VIEW v_identity_queue WITH (security_invoker = true) AS
  SELECT DISTINCT 'github_login' AS kind, a.org_id, ga.github_user_id::text AS key, ga.login AS label,
         ga.updated_at AS seen_at
    FROM github_accounts ga
    JOIN (SELECT org_id, author_github_user_id AS uid FROM pull_requests
          UNION SELECT org_id, reviewer_github_user_id FROM pr_reviews
          UNION SELECT org_id, author_github_user_id FROM pr_review_comments
          UNION SELECT org_id, pusher_github_user_id FROM pushes) a ON a.uid = ga.github_user_id
   WHERE ga.person_id IS NULL AND ga.login NOT LIKE '%[bot]'
  UNION ALL
  SELECT DISTINCT 'email', c.org_id, pe.email, pe.email, pe.updated_at
    FROM person_emails pe
    JOIN (SELECT org_id, author_email AS email FROM repo_commits
          UNION SELECT org_id, committer_email FROM repo_commits) c ON c.email = pe.email
   WHERE pe.person_id IS NULL;
  ```
  The view lists each unlinked login or email once per org whose data contains it (09 §10 G36 item 12). The view is created `WITH (security_invoker = true)` (09 §10 G39 item 5), so row-level security on the joined org tables applies to the caller: queried inside `db.withOrg` as the runtime login, it is limited to the request org. Without `security_invoker` the view would run as its owner (the migrate login) and bypass RLS. A login or email with no activity in any org appears only to platform superusers, who query the base tables.
- Function (worker, `jobs/identity_sync.ts`, exported): `linkAccount(tx: Tx, github_user_id: number, login: string, person_id: Uuid | null, source: "saml" | "commit_email" | "user_oauth" | "manual" | null, now: Date): Promise<LinkResult>` implementing the ranking, with `type LinkResult = { kind: "linked" } | { kind: "unchanged" } | { kind: "conflict"; existing: Uuid }`. T40's manual resolve (api package) runs the same SQL with `source = 'manual'`, and may only link to a person with a membership in the request org (platform superusers: any person; 09 §10 G36 item 12); it is written out in step 2 so T40 can copy it.

## Interfaces you consume
- `GithubClient.graphql`, `paginate`, `installationToken`, `installationForRepo`, `GhError.intoOutcome` (T22).
- `webPrincipal`, `defineRoute`, `AppState` (T08, resolution by T12); the config values for `GITHUB_OAUTH_BASE_URL`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` and `GITHUB_API_URL` (T03 `Config`).
- `audit.record` (T03); a zod schema for the job payload.

## Steps
1. **Migration `2701_identity_queue_view.sql`:** the view above (`CREATE OR REPLACE VIEW`, 09 §10 A8). T04 already indexes `github_accounts (person_id)`.
2. **`linkAccount` SQL** (single statement; `rank(x)` is the SQL `CASE x WHEN 'manual' THEN 4 WHEN 'saml' THEN 3 WHEN 'user_oauth' THEN 2 WHEN 'commit_email' THEN 1 ELSE 0 END`):
   ```sql
   INSERT INTO github_accounts (github_user_id, login, person_id, link_source, linked_at)
   VALUES ($1, $2, $3, $4, CASE WHEN $3 IS NULL THEN NULL ELSE $5 END)
   ON CONFLICT (github_user_id) DO UPDATE SET
     login = EXCLUDED.login,
     person_id   = CASE WHEN EXCLUDED.person_id IS NOT NULL AND (github_accounts.person_id IS NULL
                          OR rank(EXCLUDED.link_source) > rank(github_accounts.link_source))
                        THEN EXCLUDED.person_id ELSE github_accounts.person_id END,
     link_source = CASE WHEN EXCLUDED.person_id IS NOT NULL AND (github_accounts.person_id IS NULL
                          OR rank(EXCLUDED.link_source) > rank(github_accounts.link_source))
                        THEN EXCLUDED.link_source ELSE github_accounts.link_source END,
     linked_at   = CASE WHEN EXCLUDED.person_id IS NOT NULL AND (github_accounts.person_id IS NULL
                          OR rank(EXCLUDED.link_source) > rank(github_accounts.link_source))
                        THEN EXCLUDED.linked_at ELSE github_accounts.linked_at END
   WHERE github_accounts.login IS DISTINCT FROM EXCLUDED.login
      OR (EXCLUDED.person_id IS NOT NULL AND (github_accounts.person_id IS NULL
          OR rank(EXCLUDED.link_source) > rank(github_accounts.link_source)))
   RETURNING person_id, link_source;
   ```
   Call it with a person only when you have evidence; call it with `person_id = null, source = null` to register an unresolved login (never overwrites a link). Before the upsert, read the existing row in TypeScript: if it has a different person and the new source's rank is not higher, return `{ kind: "conflict", existing }` and write `audit.record(tx, null, null, "identity_conflict", String(github_user_id), {existing, proposed, source})` instead of updating.
3. **Person lookup by email** (`fn person_for_email`, deployment-wide): `SELECT id FROM people WHERE lower(primary_email) = lower($1) UNION SELECT person_id FROM person_emails WHERE email = lower($1) AND person_id IS NOT NULL LIMIT 1`.
4. **Write the tests** in "Tests to write" and watch them fail.
5. **Members** (all scopes): for every active organization installation (`git_installations` with `suspended_at IS NULL`, across all orgs via `db.withPlatform`; skip installations on user accounts), `paginate(installation, "/orgs/{account_login}/members")` with the installation's own account login (09 §10 G34 item 15) → `linkAccount(tx, id, login, null, null, now)` for each, registering logins as unresolved without touching existing links.
6. **SAML** (scope `saml` or `all`), with `GITHUB_SAML_TOKEN`, once per active organization installation with `$org` = that installation's account login (09 §10 G34 item 15; `GITHUB_ORG_LOGIN` is only the fallback for the default org's first installation). The token must be authorised for every mapped GitHub organization:
   - Org level:
     ```graphql
     query($org: String!, $cursor: String) {
       organization(login: $org) {
         samlIdentityProvider {
           externalIdentities(first: 100, after: $cursor) {
             pageInfo { hasNextPage endCursor }
             nodes {
               samlIdentity { nameId emails { value } }
               scimIdentity { username emails { value } }
               user { login databaseId }
             }
           }
         }
       }
     }
     ```
   - If `organization.samlIdentityProvider` is `null` and `GITHUB_ENTERPRISE_SLUG` is set, enterprise level:
     ```graphql
     query($slug: String!, $cursor: String) {
       enterprise(slug: $slug) {
         ownerInfo {
           samlIdentityProvider {
             externalIdentities(first: 100, after: $cursor) {
               pageInfo { hasNextPage endCursor }
               nodes {
                 samlIdentity { nameId emails { value } }
                 scimIdentity { username emails { value } }
                 user { login databaseId }
               }
             }
           }
         }
       }
     }
     ```
   - If the enterprise `samlIdentityProvider` is also `null` (EMU with OIDC; GH-042):
     ```graphql
     query($slug: String!, $cursor: String) {
       enterprise(slug: $slug) {
         ownerInfo {
           oidcProvider {
             externalIdentities(first: 100, after: $cursor) {
               pageInfo { hasNextPage endCursor }
               nodes {
                 scimIdentity { username emails { value } }
                 user { login databaseId }
               }
             }
           }
         }
       }
     }
     ```
   - For each node with `user != null`: candidate emails = `samlIdentity.nameId` (Entra UPN, usually the email), then `samlIdentity.emails[].value`, then `scimIdentity.username` (the Entra UPN under EMU), then `scimIdentity.emails[].value`, lowercased. The first email that resolves to a person → `linkAccount(tx, user.databaseId, user.login, person, "saml", now)`. No match → `linkAccount(..., null, null)` and insert the first email into `person_emails (email, person_id NULL, source 'idp')` (deployment-level, no `org_id`; 09 §10 G34 item 2) `ON CONFLICT DO NOTHING` (it then appears in the admin queue).
   - All three return no provider: write `audit_log` action `saml_unavailable` at most once per day and continue with commit correlation. `GITHUB_ENTERPRISE_SLUG` unset at that point: complete without error (GH-035). `GITHUB_SAML_TOKEN` unset: skip SAML (log at info).
7. **Commit correlation** (scope `commit_correlation` or `all`): for each unresolved `github_accounts` row (`person_id IS NULL`, login not ending in `[bot]`), find up to 3 PRs it authored (`pull_requests.author_github_user_id`), most recent first. For each, `paginate(installation, "/repos/{full_name}/pulls/{number}/commits")`; for commits whose `author.id == github_user_id`, take `commit.author.email` (lowercased) and skip `*@users.noreply.github.com`. If it resolves to a person → `linkAccount(tx, ..., person, "commit_email", now)` and stop for this account. Cap: 200 accounts per run.
8. **Refresh activity person ids** (end of every run, inside `db.withPlatform` so every org's PRs are covered):
   ```sql
   UPDATE pull_requests pr SET author_person_id = ga.person_id
     FROM github_accounts ga
    WHERE pr.author_github_user_id = ga.github_user_id
      AND ga.person_id IS NOT NULL AND pr.author_person_id IS DISTINCT FROM ga.person_id;
   ```
9. **OAuth link routes** (`routes/github_link.ts`, both declare the `webPrincipal` resolver and use `errorShape: "api"`):
   - `GET /v1/github/link/start`: random 32-byte state (base64url); store `oauth_link_states (state_hash = sha256(state) hex, person_id = session person, provider = 'github', created_at = now, expires_at = now + 10 min)`; 302 to `{GITHUB_OAUTH_BASE_URL}/login/oauth/authorize?client_id={GITHUB_OAUTH_CLIENT_ID}&redirect_uri={PUBLIC_BASE_URL}/v1/github/link/callback&state={state}` (GitHub App user authorization; no scope needed to read the user's id and login).
   - `GET /v1/github/link/callback?code&state`: delete and return the state row (`DELETE ... WHERE state_hash = $1 RETURNING person_id, expires_at`). Unknown, already used, expired, or `person_id` ≠ session person → **400** `invalid_request` and nothing linked (GH-037). Then `POST {GITHUB_OAUTH_BASE_URL}/login/oauth/access_token` (form `client_id`, `client_secret`, `code`, `redirect_uri`; header `Accept: application/json`) → `access_token`; `GET {GITHUB_API_URL}/user` with `Authorization: Bearer <access_token>` → `id`, `login`. Discard the token (never store or log it). GitHub errors → 302 `/me?github=error&reason=github`. `linkAccount(id, login, Some(session_person), Some("user_oauth"))`: `Conflict` (already linked to someone else by `saml` or `manual`) → 302 `/me?github=error&reason=conflict` (audited by `linkAccount`); success → `audit::record(..., "github_link", ...)` and 302 `/me?github=linked`.
10. **Mock routes** (`t27_*.json`, e2e stack): `/orgs/acme/members` (alice 501, bob 502, carol 503, `copilot-swe-agent[bot]` 900); GraphQL responses for the org query (alice with nameId `alice@acme.example`), the enterprise SAML query and the enterprise OIDC query (user `alice_acme` with `scimIdentity.username = alice@acme.example`); `/login/oauth/access_token` and `/user` for the link flow.

## Rules and edge cases
- Never link by login-name similarity. Evidence is SAML, a commit email, the user's own OAuth consent, or an admin.
- `nameId` may be a UPN that differs from the email; that's why all SAML emails are tried.
- Bot accounts (`type == "Bot"` or a login ending in `[bot]`) are never linked to people; they are registered unresolved and the view excludes them.
- GraphQL errors (`FORBIDDEN`, missing scopes) → log once with the message, skip SAML, continue.
- Idempotent: a second run with the same data changes no row (the `WHERE` clause in step 2 and the `IS DISTINCT FROM` guard in step 8 prevent no-op updates).
- Use `ctx.stores.clock.now()` (worker) and `ctx.stores.clock.now()` of the `RequestCtx` (api) for timestamps. The 32-byte state comes from `node:crypto` `randomBytes`; compare nothing secret with `===` (state lookup is by hash). Never log the OAuth code, access token or `GITHUB_SAML_TOKEN`.

## Tests to write
Worker integration tests (`server/packages/worker/test/identity_sync.int.test.ts`, integration Postgres; GitHub stubbed by an in-process `node:http` server on `127.0.0.1:0`):
- `saml_org_level_links` (GH-034): the org query returns alice (`nameId alice@acme.example`, databaseId 501) and person alice exists → `github_accounts(501).person_id = alice`, `link_source = 'saml'`.
- `saml_enterprise_fallback` (GH-035): org returns `samlIdentityProvider: null`, enterprise returns alice → linked `saml`.
- `saml_no_enterprise_slug` (GH-035): org returns null and `GITHUB_ENTERPRISE_SLUG` is unset → job outcome `done`, nothing linked through SAML.
- `emu_oidc_fallback` (GH-042): org and enterprise SAML providers null, enterprise `oidcProvider` returns user `alice_acme` (databaseId 501) with `scimIdentity.username = alice@acme.example` → linked to alice with `link_source = 'saml'`.
- `emu_saml_scim_emails` (GH-042): enterprise SAML node with no matching SAML email but `scimIdentity.emails = [alice@acme.example]` → linked `saml`.
- `saml_unavailable_audited` (GH-042): all three null → audit row `saml_unavailable`; commit correlation still runs.
- `commit_correlation_links_unresolved` (GH-036): bob unresolved, authored PR 7 whose commit has `author.id 502`, email `bob@acme.example` → linked `commit_email`.
- `weaker_source_does_not_overwrite` (GH-036): alice linked `saml`; commit correlation suggests another person → unchanged and an `identity_conflict` audit row.
- `manual_wins`: a manual link overrides `saml`.
- `members_registered_unresolved`: members list with carol (no evidence) → row with `person_id` NULL and `link_source` NULL.
- `pr_author_person_refreshed` (GH-031): after linking, `pull_requests.author_person_id` is updated.
- `bots_not_in_queue` (GH-038): `copilot-swe-agent[bot]` registered, absent from `v_identity_queue`.
- `saml_per_installation` (GH-034, 09 §10 G34 item 15): two organization installations `acme` (default org) and `globex` (a second org, inserted with SQL); the stub answers the org query for each login → the job queries both logins and links people from both; `GITHUB_ORG_LOGIN` is not used for `globex`.
- `identity_queue_scoped_to_org` (09 §10 G36 item 12): an unlinked login that reviewed a PR only in `globex` appears in `v_identity_queue` inside `db.withOrg(globex)` and not inside `db.withOrg(acme)`.
- `second_run_changes_nothing`: run twice → `updated_at` of every `github_accounts` row unchanged by the second run.

API integration tests (`server/packages/api/test/github_link.int.test.ts`, app built with T08's app factory and called with `app.inject`, GitHub stubbed in-process):
- `link_flow_happy_path` (GH-037): start → state stored and 302 to the authorize URL; callback with the stub's code → link `user_oauth`, state deleted, 302 `/me?github=linked`.
- `link_flow_bad_state` (GH-037): unknown state → 400 `invalid_request`, nothing linked; expired state (test clock +11 min) → 400.
- `link_flow_conflict`: account already `saml`-linked to someone else → 302 with `reason=conflict`.

E2E (`tests/e2e/test_T27_identity.py`):
- `test_T27_review_resolves_to_person` (GH-034): alice's Entra email equals her SAML nameId; run `identity_sync`, then replay a review by user 501 → `SELECT p.primary_email FROM pr_reviews r JOIN github_accounts g ON g.github_user_id = r.reviewer_github_user_id JOIN people p ON p.id = g.person_id` returns `alice@acme.example`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs both integration test files above).
- [ ] `task test:e2e -- -k T27` exits 0.
- [ ] `SELECT label FROM v_identity_queue WHERE kind = 'github_login'` after the e2e fixtures returns only `carol` (no bots).
- [ ] No GitHub user access token appears in logs or the database: `grep -r "gho_" <e2e log directory>` prints nothing.
- [ ] `task fmt` and `task lint` exit 0; 09 §9 checklist.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
The admin queue UI and the manual resolve endpoint (T40; it uses `v_identity_queue` and the `linkAccount` SQL), Entra group sync (T10), SCIM provisioning (Phase 2).

## Hand-off notes
- The build supports all three SSO setups (D57). Before the pilot, the GitHub admin confirms which one the organisation uses and creates the machine account and its token (`GITHUB_SAML_TOKEN`, plus `GITHUB_ENTERPRISE_SLUG` for enterprise level or EMU); see OPS-016.
- Record the result of the VQ8 check (OIDC field names and token scopes) here.
- Unresolved logins have `link_source = NULL`.
- T30 must re-sync rows that reference a `github_user_id` whose `github_accounts.updated_at` moved.
- The callback returns 400 for a bad state (SPECS GH-037); other failures redirect to `/me` with a `reason`.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Integer ids.** GitHub user ids (`databaseId`, `github_user_id`) fit in 2^53, so they are `number`s in code and bound as such; Postgres `bigint` columns are read as strings and converted with `toSafeInt` (09 §5.0).
- **`GITHUB_OAUTH_BASE_URL`** comes from 09 §10 F2 (config), and is not in the §7 list; it is read from `Config` as T03 defines it. If T03's `Config` names it differently, use that name.
- **`AppState.http`.** The Rust task used a shared HTTP client on `AppState`. 09 has no such field; this edition uses built-in `fetch` directly (injectable in tests through the stand-in server's URL, since the base URLs are config values).
- **App factory name** in the api tests is T08's to define (suggested `buildApp(state)`).
