# ADM1 hand-off

Three owner decisions of 2026-12-06: editable transcript retention, email-code sign-in safeguards, and an optional GitHub machine token.

## Built

### 1. Transcript retention
- Default unchanged: `retention_days.transcripts` is `null` (keep forever). It was already editable through `PUT /v1/admin/settings/retention_days.transcripts` (`positiveInt` or `null`); the registry, `validateSetting` and the audit row needed no change.
- New dry run `GET /v1/admin/retention/transcripts/preview?days=N` (`requireOrgAdmin`, N 1 to 36500) in `routes/admin.ts`: `{days, cutoff, events}`, the number of `fact_session_events` rows of the request org older than the cutoff. It changes nothing and is not audited (counts only).
- `core/src/retention.ts` (new, `retention` namespace): `countTranscriptsOlderThan`, `cutoffFor`, `chTime`, `TRANSCRIPT_WHERE`. The retention job and the dry run share the selection, so the confirmed number is the number the next run deletes.
- `worker/src/jobs/retention_enforce.ts`: the transcript step uses the shared helpers and now writes one `retention.transcripts_purged` audit row per org and run when it deleted something (`retention_days`, `cutoff`, `events`; counts only). A second run finds nothing and writes nothing. Per org behaviour was already there (the setting is read with `settings.value` for the job's org).
- Web (`components/admin/Settings.tsx`): the transcripts card is a "Keep forever" or "Delete transcripts older than N days" choice with a plain explanation (permanent, daily job, this org only, audited, attribution and costs are not deleted). Saving a finite number first calls the dry run and shows a dialog with the count and cutoff; Confirm saves, Cancel does not. Keep forever saves at once.
- Platform-level default: the registry already supports it. `PUT /v1/platform/settings/retention_days.transcripts {value, locked}` writes `deployment_settings`, and `settings.get` layers org over deployment over built-in (lock wins). Nothing new was built.

### 2. Email-code safeguards
- Org setting `auth.email_code_enabled` (boolean, default true) in the registry and `validateSetting`; it appears on the admin settings page as a switch. An org admin turns it off with `PUT /v1/admin/settings/auth.email_code_enabled {value:false}` (audited as `settings.auth.email_code_enabled`, old and new).
- Platform kill switch: env `PLATFORM_EMAIL_CODE_DISABLED` (`1` or `true`, case-insensitive, default false; `Config.platform_email_code_disabled`) and the deployment row `auth.email_code_platform` in `deployment_settings` (not a registry key, so org admins never see it and `GET /v1/platform/settings` does not list it). Routes (`routes/platform.ts`, superuser or operator): `GET /v1/platform/auth/email-code` and `PUT /v1/platform/auth/email-code {enabled}` both answer `{enabled, env_disabled, effective}`; `effective = enabled and not env_disabled`. A change writes one audit row with `org_id` NULL (`auth.email_code_platform`, old and new); the same value again writes nothing.
- `core/src/email_code.ts` (new, `emailCode` namespace): `platformSwitch`, `orgsWithCodesOff`, `PLATFORM_KEY`. `settings.orgsWhere(tx, key, expected)` (new) resolves a boolean key for every org at once with the normal layering.
- Effect: `mayUseCode` in `routes/auth_email.ts` returns false when the kill switch is effective, and treats an org whose setting is off like an org with `email_code_enabled = false` (members, pending requests, domain claims; the admin and platform-role rules are unchanged). A refused request keeps the existing behaviour: 202 with a spent decoy row, no mail; verify answers 400 `code_invalid`. `directory.discover` (`POST /auth/discover`) leaves `email_code` out for a member or domain of an org with the setting off, and for everybody under the kill switch; when no method is left it answers `{methods: []}` (before, an org with no method got the generic `["email_code"]`). The login page shows "Signing in by emailed code is turned off here" for an empty list.
- Review round (orchestrator and owner, 2026-12-06): `auth.email_code_enabled` is the ONLY switch for an org's members. The `orgs.email_code_enabled` column (default false, merged migration) is left in place but gates nothing (follow-up: drop it in a later migration). `mayUseCode` and `discover` no longer read it; `email_code_for_admins` (IDN-046) stays a separate admin rule. A new org (`POST /v1/platform/orgs`) uses codes with no extra step. `PATCH /v1/admin/org {email_code_enabled}` now writes the setting (audited by `settings.update`; 409 `setting_locked` when the deployment locks it; the 409 `email_not_configured` now applies only to turning on `email_code_for_admins`). `/v1/platform/orgs` POST and PATCH accept `email_code_enabled` for compatibility and ignore it, and org responses report it from the setting. `checkEmailCodes` was removed.

### 3. GitHub machine token optional
- The "org-owner PAT" is `GITHUB_SAML_TOKEN` (`Config.github_saml_token`, optional, deployment-wide). The only code that uses it is `identity_sync` `syncSaml` (org SAML, enterprise SAML, enterprise OIDC GraphQL lookups). Repo sync, backfill, webhooks, comments and everything else use the GitHub App installation tokens.
- Without the variable the job already logged once per run and skipped SAML (`GITHUB_SAML_TOKEN is not set: SAML lookups skipped`), then still registered members, ran commit-email correlation and refreshed activity, and returned `done`. A forbidden or unauthorized GraphQL answer is skipped per installation (`skipsSaml`); a rate limit retries at the reset time. No path retries forever for a missing token. Tests now pin this.
- New org setting `github.identity_pat_enabled` (boolean, default true; registry, `validateSetting`, settings page switch). When false, `syncSaml` skips that org's installations (one info log per installation per run, no GraphQL call for them); the enterprise lookups are made only for orgs that have it on. The commit-email, user OAuth link and admin queue paths do not look at it.
- Minimum permissions for the token (read-only), for the runbook owner:
  - Classic personal access token of an owner of the GitHub organization: `read:org` (SAML and SCIM external identities of an organization are readable by organization owners only). For an enterprise slug (`GITHUB_ENTERPRISE_SLUG`: enterprise SAML or Enterprise Managed Users OIDC lookups) also `read:enterprise`, and the token's user must be an enterprise owner.
  - Fine-grained tokens cannot read external identities of an organization, so use a classic token. Authorize it for SAML SSO of the organization if the organization enforces SSO.
  - No `repo` scope, no write scope, no `admin:org`. If the token is missing or lacks these rights the job skips the SAML lookup and nothing else changes.
  - The variable is not needed for any other feature. Leave `GITHUB_SAML_TOKEN` unset to run every org without it, or set `github.identity_pat_enabled = false` for single orgs.

## Tested how
- New tests: `server/packages/api/test/adm1_admin.int.test.ts` (5: two-org setting off, setting validation, kill switch route with roles and audit, env kill switch, dry run count and admin only), `server/packages/worker/test/adm1_retention.int.test.ts` (3: default keeps, per-org purge with audit and idempotency, shared count), `identity_sync.int.test.ts` (2 added: no token with scope `all` links by commit email and repeats; the per-org switch skips only that org), unit tests in `routes/admin.test.ts` and `core/src/config.test.ts`, Playwright `web/tests/admin/transcript-retention.spec.ts` (2).
- Real output of the gate is in the final report of the run.

## Deviations
1. Tests were written together with the code, not strictly before it; the first run of the env kill switch test failed for a test-harness reason (the config override must be on the stores) and was fixed in the test.
2. Files outside an obvious ADM1 ownership, each a small change: `core/src/config.ts` (T03: the one env var), `core/src/settings.ts` (T03: two defaults and `orgsWhere`), `core/src/index.ts` (two export lines), `core/src/directory/people.ts` (T10: `discover`), `api/src/routes/auth_email.ts` (T48), `api/src/routes/platform.ts` (T47: two routes appended), `api/src/routes/admin.ts` (T40: two schemas and the preview route), `worker/src/jobs/retention_enforce.ts` (T41), `worker/src/jobs/identity_sync.ts` (T27), `web/src/components/admin/Settings.tsx`, `web/src/app/login/LoginForm.tsx`, `web/tests/admin/helpers.ts`. Registration lines proper: the two `index.ts` exports.
3. Two count assertions were updated for the two new registry keys (not weakened): `core/src/settings.test.ts` (20 to 22 known keys, plus the two defaults) and `tests/e2e/test_T40_admin.py` (settings list length 20 to 22; the e2e suite was not run here).
4. No migration: the platform switch uses an existing `deployment_settings` row, so no `db:types` was needed.
5. `deploy/compose/.env.example` and the 09 section 7 variable list do not mention `PLATFORM_EMAIL_CODE_DISABLED` yet (not owned).

## Review round
- Discover: owner decision (2026-12-06): `POST /auth/discover` keeps hiding `email_code` for a known address in an org with the setting off (`[]` when no other method) and keeps offering it for unknown addresses. The small membership signal is an accepted trade-off. Answer to ADM1-q1: owner accepted, 2026-12-06.
- Retention audit: `retention_enforce` writes the `retention.transcripts_purged` row first (details `retention_days`, `cutoff`, `events_found`, the count before the delete), then deletes. A retry after a failed delete records the remainder again. `PUT /v1/admin/settings/retention_days.transcripts` with a finite value adds `dry_run_events` (the dry-run count at save time) to its `settings.retention_days.transcripts` audit row.
- Platform switch parsing is strict: a stored `true` enables, `false` disables, anything else (malformed row) fails closed to codes off and logs once per process. (Interpretation of "fail closed": for a kill switch the safe side is off.)
- `identity_sync` logs the opt-out once per run (org ids). Limitation: the enterprise-wide SAML and OIDC lookups run for any org that has the switch on and return every identity of the enterprise, and `applyIdentity` links by email deployment-wide, so a person of an opted-out org can still be linked through another org's lookup. Filtering by org in `applyIdentity` is not small (identities are deployment-wide, G34 item 2): recorded as docs/questions/ADM1-q3.md.
- `PLATFORM_EMAIL_CODE_DISABLED` added to `deploy/compose/.env.example`; the in-place mutation in `auth_email.ts` is gone.
- Existing tests changed because the switch moved (same assertions, new switch): `t48_auth_email` and `t48_domain_claims` helpers set the setting instead of the column; `t48_directory_admin` PATCH tests read and write the setting (the SMTP 409 test uses `email_code_for_admins`); `t10_auth` discover of a default-org member now includes `email_code` (codes are on by default).

## Contract gaps and questions
- docs/questions/ADM1-q1.md (answered by the owner 2026-12-06).
- docs/questions/ADM1-q3.md (identity_sync enterprise lookups and opted-out orgs).
- docs/questions/ADM1-q2.md (09 amendment items: env var, routes, settings keys, audit actions).

## Follow-ups
- Orchestrator: 09 amendment (see ADM1-q2); add `PLATFORM_EMAIL_CODE_DISABLED` to `deploy/compose/.env.example` and the section 7 list.
- T43: runbook line for the token permissions above and for the kill switch.
- T47: a platform page toggle for the kill switch could call `PUT /v1/platform/auth/email-code`; none was built.
- tests/e2e/tools/route_audit.py may need the three new routes.

## Notes for the integrator
- The org admin sign-in page (`/o/{slug}/admin/sign-in`) still shows the older `email_code_enabled` column switches; the new setting is on the settings page. Both must be on for codes.
- A person who is locked out by an org that turned codes off still has every other sign-in method of the org.
