# ADM1-q2: contract items for the 09 amendment (orchestrator writes it)

ADM1 adds, and 09 does not yet list:

1. **Env var** `PLATFORM_EMAIL_CODE_DISABLED` (`1` or `true`, case-insensitive; default false) in section 7; `Config.platform_email_code_disabled`.
2. **Settings keys** (section 5.1 list and the T40 validation table): `auth.email_code_enabled` (boolean, default true) and `github.identity_pat_enabled` (boolean, default true). Registry order is after `unlanded_settle_days`.
3. **Routes** (section 4.2): `GET /v1/admin/retention/transcripts/preview?days=` (org admin, T40's file) returning `{days, cutoff, events}`; `GET` and `PUT /v1/platform/auth/email-code` (superuser or operator, T47's file), body `{enabled}`, answer `{enabled, env_disabled, effective}`.
4. **Storage:** the platform switch is the `deployment_settings` row `auth.email_code_platform` (boolean value), deliberately not a registry key. No migration.
5. **Audit actions:** `retention.transcripts_purged` (org, details `retention_days`, `cutoff`, `events`; written by `retention_enforce` only when it deleted rows), `auth.email_code_platform` (org NULL, old and new), plus the existing `settings.<key>` rows for the two new settings.
6. **Behaviour:** `POST /auth/discover` may answer `{methods: []}` (org with the setting off with no OIDC provider, or the kill switch); the login page then shows a notice. SAML lookups of `identity_sync` skip orgs with `github.identity_pat_enabled = false`.
7. **Token meaning:** "the org-owner PAT" is `GITHUB_SAML_TOKEN` (deployment-wide); 09 section 7 and G28 should say that it is optional and what it needs (classic token, `read:org`, plus `read:enterprise` with `GITHUB_ENTERPRISE_SLUG`; see docs/handoffs/ADM1.md).
