# SEC1 hand-off

## Built
- `server/migrations/postgres/0403_audit_log_append_only.sql`: `REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM gitai_app_rw` (idempotent). The 0401 default privileges only cover tables created later, so nothing re-grants it. The 0401 FK `audit_log.actor_person_id ... ON DELETE SET NULL` still works: referential actions run with the table owner's rights.
- Test `audit_log_is_append_only_for_runtime_login (PLT-020)` in `server/packages/core/test/migrate.int.test.ts`: as the runtime login INSERT and SELECT (within RLS) work; UPDATE, DELETE and TRUNCATE fail with 42501. It failed before the migration (`expected 'no error' to be '42501'`).
- Audit scan: no production code in `server/packages/*/src` updates or deletes `audit_log` (only `core/src/audit.ts` INSERT, SELECTs in `directory/people.ts` and `worker/src/jobs/identity_sync.ts`). Tests that clear audit rows (`github_link.int.test.ts` DELETE, `t10_auth.int.test.ts` and `identity_sync.int.test.ts` TRUNCATE, `t17_transcripts.int.test.ts` ALTER) already use the owner connection. e2e only SELECTs. No change needed there. No purge function built (nothing needs one).
- `quota_exceeded`: `core/src/auth/keys.ts` now throws `AppError.coded(403, "quota_exceeded", "too many active keys; revoke one first")` (same mechanism as `org_forbidden`; no new AppError code list exists in `core/src/error.ts`, `coded` takes any string). T12 test `key_caps` asserts the new code and message. Web: `ApiKeys.tsx` shows `ApiError.message` for any code, so no component change; unit test added in `web/tests/unit/api.test.ts`.

## Tested how
Gate and e2e output are in the final report. `task test:integration`: 36 files passed, 923 tests passed, 4 skipped (exit 0), STACK_ID=sec1.

## Deviations
None. The migration number 0403 was given in the task (0402 is unused in Postgres; the seeded 0402 is ClickHouse).

## Contract gaps and questions
- 09 section 4.1 code list needs `quota_exceeded` (403, key quota reached); the orchestrator records it. `docs/questions/T12-q4.md` still names `forbidden` as the implemented default: now superseded.
- `docs/handoffs/T12.md` mentions the old `forbidden` code for key caps, if at all: superseded by this change.

## Follow-ups
- T41: if it must anonymise or purge audit rows (retention, person erasure), it needs a dedicated SECURITY DEFINER function owned by the migration role, granted EXECUTE to `gitai_app_rw`; the runtime role can no longer UPDATE or DELETE `audit_log`. Person deletion still nulls `actor_person_id` through the FK.

## Notes for the integrator
Add `quota_exceeded` to 09 section 4.1 and TS16 item 4 note.

## Review notes
None.
