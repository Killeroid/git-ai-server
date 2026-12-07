# T41 — Retention enforcement and `person_erasure`

> Incorporates 09 §10 amendments: A3, F1, G31, G34, G35, G36, G37, G39, G50, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 |
| Wave | 8 |
| Size | M |
| Depends on | T05, T16, T17 |
| Blocks | – (checkpoints I5, I6) |
| Implements | GH-030, TRN-007 (enforcement job; the setting is T03/T40), RET-002 (`webhook_deliveries` daily delete), RET-003, RET-004, RET-005, RET-006, RET-007, RET-008, RET-009, RET-010, RET-012, PRV-018 (erasure runs audited), ADM-016 (`/admin/erasure` page) |
| Branch | `task/T41-retention-erasure` |

**Goal:** A daily `retention_enforce` job that deletes data older than each `retention_days.*` setting (and `webhook_deliveries` after 14 days), and an admin-requested `person_erasure` job that removes or pseudonymises one person's data across Postgres, ClickHouse and Blob, leaves notes untouched, and writes a report.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` (including `packages/worker/test/person_erasure.int.test.ts`), `task test:e2e -- -k T41` and `pnpm -C web exec playwright test tests/erasure` pass.

## Goal
Make every store respect its retention setting, and give admins a way to remove or pseudonymise one person's data when they leave or ask for erasure (D42). Two jobs: `retention_enforce` (daily) deletes data older than each `retention_days.*` setting, and `person_erasure` processes an erasure request across Postgres, ClickHouse and Blob, then writes a report. The periods themselves are OPEN; the mechanism works for any value, including `null` (keep).

## Read first
- SPECS.md §21 (RET-001 to RET-010), §18 PRV-018, §19 ADM-016.
- `docs/09-build-contracts.md` §3.2 (`erasure_requests`, `raw_batches`), §3.4 (ClickHouse tables), §3.6 (Blob keys), §4.1, §4.2 (`routes/erasure.ts`), §4.3 (`/admin/erasure`), §5.1 (retention settings and defaults), §6.2 (`person_erasure`, `retention_enforce`), §6.4 (schedule), §9, §10 (A3, F1).
- `docs/04-data-model.md` §1 (Postgres tables with person columns), §2 (object store), §3 (ClickHouse tables and TTLs).
- `docs/tasks/T04-schemas-migrations.md` (exact column names: `pr_review_comments.github_created_at`, `person_emails` primary key `email`, deployment-level per 09 §10 G34 item 2).
- `docs/02-decisions.md` D23, D34, D41, D42, D52.

## Context
**Retention settings (09 §5.1)** and what each governs:

| Setting | Default | Applies to |
|---|---|---|
| `retention_days.transcripts` | `null` (keep) | ClickHouse `fact_session_events` (by `event_ts`) |
| `retention_days.review_bodies` | `null` | Postgres `pr_reviews.body` (by `submitted_at`), `pr_review_comments.body` (by `github_created_at`): set to NULL, keep the row |
| `retention_days.raw_uploads` | 35 | Blob `raw` container objects and `raw_batches` rows (by `received_at`) |
| `retention_days.quarantine` | 90 | ClickHouse `otel_quarantine.*` (by each table's timestamp column) |

Fixed retention: `otel_*` 90 days, `gitai_events_raw` 400 days, `cli_logs` 30 days are ClickHouse TTLs (T04); `webhook_deliveries` 14 days is a daily delete in this job (RET-002). Notes, CAS and aggregates are kept (D23).

**Erasure modes (D42):**
- `leaver` (owner decision D60): the person has left. Revoke credentials only: `revoked_at` on `web_sessions`, `oauth_tokens` and personal `api_keys` not yet revoked, and delete `install_nonces` and `oauth_device_codes`. Nothing else changes: name, emails, GitHub link, transcripts, team memberships and activity stay as they are. Started by an admin, or automatically by `retention_enforce` `leaver_processing_days` after Entra deactivation (RET-012).
- `erasure`: an individual request. Revoke credentials, delete transcripts, replace personal identifiers (name, emails, logins) with a pseudonym so team-level aggregates stay usable, unlink GitHub accounts (keep their activity rows), and delete raw upload copies attributable to the person, the person's team memberships and seat rows.
- Notes and their ClickHouse copies are never modified in either mode (RET-008, D60). The report records that notes were left untouched and how many note sessions reference the person's emails.

**Pseudonym:** `pseudo_id = uuidv5("erased:" + person_id, "6f1c2a5e-7d3b-4f0a-9c8e-2b1d4a6e8f10")` (`v5` from the `uuid` package; the namespace is a fixed constant, the same in every deployment); pseudonymous email `erased-<first 8 hex of pseudo_id>@invalid`. Deterministic, so re-running is idempotent. The `people` row keeps its id (so team-level aggregates and dictionaries still work) but loses every identifier: `display_name = 'Former member'`, `primary_email` = the pseudonymous email, `active = false` (`people` has no `idp_subject`; the person's `person_identities` rows are deleted in step 2, 09 §10 G35 item 3). Only a scope-`all` erasure pseudonymises the `people` row.

**ClickHouse access:** deleting from `otel_quarantine.*` needs the worker's ClickHouse user `gitai_worker` to have `SELECT, INSERT, ALTER DELETE` on `otel_quarantine.*`; on Azure T42 grants these directly to the user, since an operator-defined user can't hold T04's role `gitai_quarantine_admin` (09 §10 G50 item 2). The api and Cube users have no access to quarantine (OTL-010).

**Multiple orgs (09 §10 G34, D63).** Retention and leaver settings resolve per org through settings layering; `retention_enforce` is scheduled per org. Erasure has a scope (09 §10 G37 item 6, G39 item 9): scope `org` runs in `db.withOrg(stores, request org, …)` and touches only that org; scope `all` runs in `db.withPlatform` and covers every org and the deployment-level rows.

**Onboarding without directory sync (09 §10 G35, D64).** Erasure also deletes the person's held uploads (`raw/pending/{person_id}/`), their `person_identities` and `email_login_codes`.

**Owner answers of 2026-10-30 (09 §10 G37, D65).** Erasure has a scope. `POST /v1/admin/erasure {person_id, mode, scope}`: only an admin of the person's home org; `scope: "org"` (default) runs `person_erasure` in that org only (rows with that `org_id`, that org's Blob objects and held uploads, membership, team, team-manager and join-request rows there); `scope: "all"` stores the request as `awaiting_platform` and emails platform superusers. The job runs the deployment-wide erasure (G36 item 8) for approved `all` requests. Add `erasure_requests.scope` and the `awaiting_platform` status to the job's handling, and tests `erasure_org_scope_leaves_other_orgs` and `erasure_all_requires_platform_approval`.

## You own
- `server/packages/worker/src/jobs/person_erasure.ts`, `server/packages/worker/src/jobs/retention_enforce.ts` (replace T05 stubs; each keeps `export const handler`)
- `server/packages/api/src/routes/erasure.ts` (replace T08 stubs; add the list route, 09 §10 F1; keep `routes` and `onStartup` exported)
- `web/src/app/o/[slug]/admin/erasure/page.tsx` (09 §10 G36 item 18)
- `server/packages/worker/test/person_erasure.int.test.ts`
- `tests/e2e/test_T41_retention_erasure.py`, `web/tests/erasure/erasure.spec.ts`

## Interfaces you provide
- `POST /v1/admin/erasure` `{"person_id": "uuid", "mode": "leaver" or "erasure", "scope": "org" or "all"}` (`scope` defaults to `org`; `requireOrgAdmin`; only an admin of the person's home org, otherwise 403, 09 §10 G37 item 6; `X-Requested-With` required). Scope `org` → `201 {"id": "uuid", "status": "queued"}`; inserts `erasure_requests` (`scope = 'org'`, `org_id` = the request org), enqueues `person_erasure {erasure_request_id}` (dedupe `erase:{id}`), audit `erasure.request`. Scope `all` → `201 {"id", "status": "awaiting_platform"}`; inserts the request with `scope = 'all'`, enqueues nothing, emails platform superusers (T48's `email.send` from `@gitai/core`), audit `erasure.request_all`; T47's platform routes approve (then enqueue `person_erasure`) or reject it. Invalid mode or scope → 400 `invalid_request`; unknown person → 404 `not_found`; non-admin → 403 `forbidden`.
- Leaver requests from membership removal (09 §10 G39 item 9): T48's `DELETE /v1/admin/memberships/{person_id}` calls `createOrgLeaver(tx, org, person_id, actor)`, an export of `routes/erasure.ts` (this task provides it; T48 imports it from `./erasure.js`, same package), which inserts a request with `mode = 'leaver'`, `scope = 'org'`, `trigger = 'admin'` and enqueues `person_erasure`.
- `GET /v1/admin/erasure/{id}` → `{"id","person_id","mode","status","created_at","completed_at","report"}`; unknown id → 404.
- `GET /v1/admin/erasure` → `{"items": [<same shape plus "trigger">]}`, newest first.
- `GET /v1/admin/erasure/pending` (admin, 09 §10 G31) → `{"items": [{"person_id", "display_name", "deactivated_at", "due_at"}]}`: people whose home org is the request org with `active = false`, `deactivated_at` set and no `erasure_requests` row, oldest first; `due_at = deactivated_at + leaver_processing_days`, NULL when the setting is `null`.
- Report JSON (`erasure_requests.report`):
```json
{ "mode": "leaver", "pseudo_id": "uuid",
  "postgres": { "web_sessions_revoked": 2, "oauth_tokens_revoked": 3, "api_keys_revoked": 1,
                "device_codes_deleted": 0, "install_nonces_deleted": 1, "person_emails_deleted": 2,
                "github_accounts_unlinked": 1, "repo_commits_emails_pseudonymised": 80,
                "seat_assignments_deleted": 0, "team_members_deleted": 0, "people_row": "pseudonymised" },
  "clickhouse": { "fact_session_events_deleted": 1234, "otel_raw_rows_deleted": 300,
                  "emails_pseudonymised": { "fact_checkpoint.author": 560, "fact_cc_cost.email": 40 } },
  "blob": { "raw_uploads": "expire_by_retention", "raw_batches_deleted": 0 },
  "notes_untouched": { "note_sessions_referencing_person": 42 },
  "error": null, "started_at": "…", "completed_at": "…" }
```
  `blob.raw_uploads` is `"deleted"` in `erasure` mode and `"not_touched"` in `leaver` mode, where only the `postgres` revocation counts are non-zero (RET-007). An automatic request for a person who is active again writes `"skipped": "person active"` and changes nothing.

## Interfaces you consume
- `jobs` (T05), `settings.get` (T03), `audit.record` (T03), `Stores` (`pg`, `ch`, `blobContainer("raw")`, `clock`; 09 §10 A3).
- `requireOrgAdmin` and `defineRoute` (T08, T12; 09 §5.9, §10 G36 item 1).
- ClickHouse lightweight deletes `DELETE FROM t WHERE …` and `ALTER TABLE t UPDATE … WHERE …` mutations (25.8 supports both), with `SETTINGS mutations_sync = 2` so the job waits.
- Web: `apiGet`, `apiSend`, `AuthGate requireAdmin` (T13); person search `GET /v1/admin/people?q=` (T40, wave 12; this task is wave 8, so until T40 is merged the Playwright tests mock it with `page.route`).

## Steps
1. Write the tests from "Tests to write"; run them and see them fail.
2. **`retention_enforce`** (payload `{}`; scheduled daily per org by T05, so `{org}` is the job's org; 09 §10 G36 item 5):
   1. For each setting in Context with a non-null value `d` (resolved for the job's org through settings layering), cutoff = `stores.clock.now() − d days`.
   2. Transcripts: `DELETE FROM gitai.fact_session_events WHERE org_id = {org} AND event_ts < {cutoff}`.
   3. Review bodies: `UPDATE pr_reviews SET body = NULL WHERE org_id = $1 AND submitted_at < $2 AND body IS NOT NULL`, and the same for `pr_review_comments` by `github_created_at`, in batches of 5,000.
   4. Raw uploads: select the org's `raw_batches` with `received_at < cutoff` and `held_for_person_id IS NULL` (held uploads are T48's) in batches of 1,000; delete each Blob object (ignore not-found), then delete the rows.
   5. Quarantine (deployment-level data, so only in the default org's run, using the deployment value of `retention_days.quarantine`): `DELETE FROM otel_quarantine.<table> WHERE <timestamp column> < cutoff` for each table in `otel_quarantine` (read the table list and timestamp column, `TimeUnix` or `Timestamp`, from `system.columns`).
   6. `webhook_deliveries`: delete rows with `received_at < stores.clock.now() − 14 days`.
   6a. **Automatic leaver processing** (RET-012, 09 §10 G31): if `leaver_processing_days` = `d` is not null, for each person whose home org is the job's org with `active = false AND deactivated_at < stores.clock.now() − d days` and no `erasure_requests` row (automatic processing runs only in the home org, 09 §10 G36 item 8): insert a request (`mode = 'leaver'`, `trigger = 'auto'`, `requested_by = NULL`), enqueue `person_erasure` (dedupe `erase:{id}`), audit `erasure.auto_request` (actor `system`).
   7. Log counts per store (no content). Return `{ kind: "done" }`.
3. **`person_erasure`** (payload `{erasure_request_id}`):
   1. Load the request. If `trigger = 'auto'` and the person is active again: write `report.skipped = "person active"`, set `status = 'done'`, return `{ kind: "done" }`. Otherwise set `status = 'running'`, `report.started_at`. Compute `pseudo_id` and the pseudonymous email. Collect the person's emails (`people.primary_email` plus `person_emails` rows) before changing anything.
   2. Postgres, one transaction, branching on `scope` (09 §10 G37 item 6, G39 item 9):
      - **`leaver`, scope `org`** (membership removal): in `db.withOrg(stores, request org, …)`, delete the person's `org_memberships`, `team_members` and `team_managers` rows in that org. Then, if the person has no membership left in any org (checked with `db.withPlatform`), revoke credentials as below. Stop and write the report (step 6).
      - **`leaver`, scope `all`** (and automatic leaver processing in the home org, which keeps G31's behaviour): set `revoked_at` on `web_sessions`, `oauth_tokens` and personal `api_keys` (only rows not already revoked); delete `install_nonces` and `oauth_device_codes` for the person. Stop and write the report (step 6).
      - **`erasure`, scope `org`**: in `db.withOrg(stores, request org, …)`, revoke nothing; delete the person's `org_memberships`, `team_members`, `team_managers`, `seat_assignments` and `org_join_requests` rows in that org and their held uploads for that org; set `repo_commits.author_email` and `committer_email` to the pseudonymous email in that org's rows where they match one of the person's emails. Leave `people`, `person_identities`, `person_emails`, `github_accounts`, platform grants and every other org untouched. Steps 3 and 4 then apply only to rows and Blob objects with that `org_id`.
      - **`erasure`, scope `all`** (approved by a platform superuser): in `db.withPlatform`, revoke credentials as above; delete the person's `person_emails` rows; set `github_accounts.person_id = NULL`, `link_source = 'manual'`; pseudonymise `repo_commits` emails in every org; pseudonymise the `people` row (Context); delete the person's `team_members`, `team_managers`, `seat_assignments`, `org_memberships`, `org_join_requests`, `platform_role_grants`, `person_identities` and `email_login_codes` rows in every org, and their held uploads under `raw/pending/{person_id}/` (09 §10 G36 item 8). Steps 3 and 4 cover every org.
   3. ClickHouse:
      1. Delete `fact_session_events` rows of every session owned by the person (`person_id` = the person, and sessions whose `fact_checkpoint.person_id` is the person).
      2. For every table in database `gitai` with a column named `email`, `author_email`, `committer_email` or `author`, except the note-derived copies `note_sessions` and `note_ranges`, run `ALTER TABLE … UPDATE <col> = '<pseudo email>' WHERE <col> matches one of the person's emails (case-insensitive substring) SETTINGS mutations_sync = 2`. Discover the tables from `system.columns`. Count matching rows with `SELECT count()` first and record them under `emails_pseudonymised` as `"table.column": n`.
      3. Delete raw `otel_logs` and `otel_metrics_*` rows whose resource or log attributes carry one of the person's emails (they expire in 90 days anyway).
   4. Blob: delete the `raw_batches` rows whose `principal_id` is one of the person's OAuth token ids or personal key ids, and their Blob objects.
   5. Notes: count Postgres `note_sessions` rows whose `human_author` contains one of the person's emails; record it; change nothing.
   6. Write the report, set `status = 'done'`, `completed_at`, audit `erasure.done` with the counts. On any error: set `status = 'failed'` and `report.error` (step and message), then return `{ kind: "retry", after_ms, reason }` (the job is idempotent, so a retry resumes; T05 stops after `max_attempts`).
4. **Admin page `/o/[slug]/admin/erasure`** (inside `<AuthGate requireAdmin>`): a "Waiting for leaver processing" table from `GET /v1/admin/erasure/pending` (name, deactivated, due date or "Never") with a "Run now" button per person that posts `{person_id, mode: "leaver"}` after a confirmation; person search (`GET /v1/admin/people?q=`), mode radio with an explanation of each mode ("Leaver: revoke credentials only", "Erasure: delete or pseudonymise this person's data"), a confirmation step requiring the person's email to be typed, a list of past requests with status and a report viewer.
5. Run the tests until they pass.

## Rules and edge cases
- `null` retention means never delete. 0 is invalid (T40 validates).
- Postgres is changed before ClickHouse (step 3.2 before 3.3), so `facts_sync` (T30) copies converge to the pseudonymised values.
- Re-running the same request produces the same end state and a report with zero new changes.
- Never log names, emails or transcript text; log ids and counts.

## Tests to write
| Test | Covers | Setup | Expected |
|---|---|---|---|
| `test_T41_transcripts_retention` | RET-003, TRN-007 | `retention_days.transcripts = 1`; events at now − 2 d and now − 12 h (`clock` fixture) | only the 12-hour-old event remains |
| `test_T41_null_keeps` | RET-003 | `retention_days.transcripts = null` | nothing deleted |
| `test_T41_retention_idempotent` | RET-003 | run `retention_enforce` twice | the second run deletes nothing |
| `test_T41_review_bodies` | RET-004 | setting 30; a review comment created 31 days ago | `body` NULL, row (path, line) kept |
| `test_T41_raw_uploads` | RET-003 | default 35; raw batches 36 and 34 days old | the 36-day Blob object and row gone; the other kept |
| `test_T41_quarantine` | RET-003 | default 90; quarantine rows at 100 and 10 days | 100-day row gone |
| `test_T41_webhook_deliveries` | RET-002, GH-030 | deliveries received 15 and 13 days ago | 15-day row gone, 13-day row kept |
| `test_T41_request_validation` | RET-005 | admin posts mode `delete-all`; unknown person id; member posts a valid body | 400 `invalid_request`; 404; 403 |
| `test_T41_leaver` | RET-005, RET-006, RET-007 | bob with sessions, transcripts, checkpoints, OTel rows, a personal key, a web session, notes; post mode `leaver` | 201 then `done`; key and session revoked; transcripts, `people` row, `person_emails`, `github_accounts` link and every ClickHouse row unchanged; report shows only revocation counts and `blob.raw_uploads = "not_touched"` |
| `test_T41_auto_leaver` | RET-012 | `leaver_processing_days = 30`; bob `active = false`, `deactivated_at` 31 days ago, carol 29 days ago (`clock`); run `retention_enforce` twice | one `auto` request for bob, none for carol, no second request; `GET /v1/admin/erasure/pending` lists carol with `due_at`; with the setting `null` no request is created; an auto request for a person re-enabled before it runs ends `done` with `skipped` |
| `test_T41_erasure_full` | RET-005, RET-006, RET-007, RET-008 | same setup; post mode `erasure` | 201 then `done`; key and session revoked; `fact_session_events` for bob's sessions = 0; a scan of every `gitai` table except `note_sessions` and `note_ranges` finds none of bob's emails; `people` shows "Former member"; Postgres `note_versions` content byte-identical (checksum); report lists counts per store and `notes_untouched` |
| `erasure_org_scope_leaves_other_orgs` | RET-007 | bob, home org Acme, also a member of Globex, with transcripts and commits in both; an Acme admin posts mode `erasure`, scope `org` | Acme's rows for bob removed or pseudonymised; Globex rows, `people` row, `person_identities` and `person_emails` unchanged; credentials not revoked |
| `erasure_all_requires_platform_approval` | RET-007 | an Acme admin posts scope `all`; then a superuser approves through T47's route | 201 with `awaiting_platform` and no job queued; superusers emailed (Mailpit); after approval the deployment-wide erasure runs and bob's `people` row is pseudonymised |
| `test_T41_membership_leaver` | RET-012 | Globex admin removes bob's Globex membership (T48 route or `createOrgLeaver` directly) | bob's Globex membership and team rows gone; credentials kept because the Acme membership remains; removing the Acme membership too revokes them |
| `test_T41_erasure_removes_raw` | RET-007 | bob uploaded a raw batch | batch row and Blob object deleted; `blob.raw_uploads = "deleted"` |
| `test_T41_list_and_status` | RET-006 | 2 requests | list returns both, newest first; `GET /v1/admin/erasure/{id}` shows `completed_at` and `report` |
| `test_T41_idempotent_and_audited` | RET-009, PRV-018 | run the same request twice | second report shows zero changes; status `done`; `audit_log` has `erasure.request` and `erasure.done` |
| `erasure_failure_sets_failed` (integration, `server/packages/worker/test/person_erasure.int.test.ts`) | RET-010 | ClickHouse URL pointing at a closed port | `status = 'failed'`, `report.error` names the ClickHouse step; outcome `{ kind: "retry" }` |
| `erasure.spec.ts` (Playwright) | ADM-016, RET-012 | admin page with one pending leaver; member opens the page | the pending table shows the person and due date, and "Run now" creates a `leaver` request after confirming; submit disabled until the email is typed; member sees "You need administrator access" |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs `server/packages/worker/test/person_erasure.int.test.ts`).
- [ ] `task test:e2e -- -k T41` exits 0.
- [ ] `pnpm -C web exec playwright test tests/erasure` exits 0.
- [ ] Both jobs are idempotent (tests above) and `retention_enforce` runs from T05's daily schedule.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Choosing retention periods (decided in D60; admins change them on T40's settings page).
- Pseudonymising backups: backups expire on their own schedule (T43 documents it).
- The retention policy UI (RET-011, Phase 2); admins edit `retention_days.*` through T40's settings page.

## Hand-off notes
- T43's runbook must say that a restore re-introduces erased data until the erasure requests completed after the backup are re-run.
- T42 must give the worker's ClickHouse user `gitai_worker` `SELECT, INSERT, ALTER DELETE` on `otel_quarantine.*` (09 §10 G50 item 2), or the quarantine step fails.
- Decided (owner, 2026-10-29, D60): the modes, notes and GitHub rows as in Context; automatic leaver processing (RET-012).
- SPECS conflict to raise: RET-007's acceptance criterion "no row in ClickHouse still carries bob's email" can't hold for the note-derived copies `note_sessions.human_author` while RET-008 keeps notes untouched; this task excludes those copies and reports them.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- ClickHouse mutations: use `stores.ch.command({ query, query_params })` from `@clickhouse/client` for `ALTER TABLE … UPDATE`, `ALTER TABLE … DELETE` and lightweight `DELETE FROM`, with `clickhouse_settings: { mutations_sync: "2" }` (the client takes settings as an option rather than a `SETTINGS` clause appended by hand); counts come back from `stores.ch.query({ format: "JSONEachRow" })` as strings for `UInt64` (09 §5.0 Integers), so compare and sum them with `toSafeInt` or as `bigint`, and write them into the report as numbers only when safe.
- "Case-insensitive substring" email matching in ClickHouse (step 3.2) uses `positionCaseInsensitive(col, {email:String}) > 0` with bound query parameters; never build the SQL by string concatenation with an email (09 §10.8 TS9 spirit; also avoids injection).
- Batches of 5,000 and 1,000 are plain loops with an `await` per batch so the event loop is not blocked (09 §10.8 TS8).
