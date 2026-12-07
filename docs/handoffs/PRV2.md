# PRV2 hand-off

## Built
Owner decision 2026-12-06: an audited reason step for admin access to person-level data, on by default.

- Setting `privacy.admin_access_requires_reason` (boolean, default true): `core/src/settings.ts` default, `validateSetting` entry in `api/src/routes/admin.ts`, a switch on the admin settings page (`web/src/components/admin/Settings.tsx`).
- Migration `server/migrations/postgres/5101_person_access_windows.sql` (table `person_access_windows`, RLS `org_isolation`, FK-leading index) and `schema.generated.ts` regenerated with `task db:types`.
- `core/src/auth/access_windows.ts` (`personAccess.activeWindows`, `personAccess.forActor`); `resolve.ts` puts `OrgCtx.person_access {required, all, person_ids}` on the context of an org admin and of a platform superuser or analyst, using `stores.clock`.
- `core/src/auth/policy.ts`: `viewablePeople` returns `only [self, ...window people]` for such an actor without an all-people window (so the dashboards, budgets, PR authors and the Cube JWT `viewable_person_ids` are restricted automatically); `canReadTranscript` needs a covering window for an admin; new `reasonRequired`, `reasonRequiredError`, `denial`, `canOpenTranscript`, `transcriptDenial`.
- Routes `api/src/routes/person_access.ts`: `POST/GET /v1/admin/person-access`, `DELETE /v1/admin/person-access/:id` (audit `person_access.granted` and `person_access.ended`). 403 `person_access_reason_required` now comes from coverage (person scope, clients?person_id), export, the transcript route and `/v1/cube/load` (when Cube refuses an actor without a window). Cube guards in `deploy/cube/cube.js` are unchanged.
- Web: `PersonAccessDialog` (mounted in `o/[slug]/layout.tsx`), `api.ts` calls the registered prompt on that 403 and retries once.

## Review round (orchestrator review of eaae5e2)
- Item 1: `PUT` and `DELETE /v1/admin/settings/privacy.admin_access_requires_reason` need a signed-in person with an all-people access window (403 `person_access_reason_required`, the web dialog opens through `api.ts`); an org key (`admin:settings`) gets 403 `forbidden` for this key. A platform lock still answers 409 `setting_locked`. The audit row `settings.privacy.admin_access_requires_reason` keeps old and new. Tests in `prv2_person_access.int.test.ts`.
- Item 3: `AccessWindows` panel on the admin settings page (required flag, open windows with end time, open form with reason, duration and optional one person, End now), and `PersonAccessNotice` on the PR list, PR page and budgets page: it says person-level data is hidden because no access window is open and has a button that opens the dialog (then reloads). No API flag was added: the notice reads `GET /v1/admin/person-access` (403 for non-admins shows nothing), so no contract changed.
- Item 6: `person_erasure` (erasure mode, scope org and all) deletes the erased person's own windows and removes their id from other people's `person_ids` (`deleteOrgRows`, not in the fixed report keys). Test `erasure_scrubs_access_windows` (leaver changes nothing, second run changes nothing). `audit_log` rows are NOT scrubbed: T41 leaves `audit_log` (actor id, `view_person` and `budgets.person_status` ids) intact by design and the person row is pseudonymised, so the opaque id in `person_access.granted.details.person_ids` stays; recorded in PRV2-q1.
- Documented limits kept: named-people windows do not open Cube (2); PR list, attribution and budgets hide rather than refuse (4, now with the notice); not-gated routes (5).
- For I6: an admin without a window now gets `min_team_size` roll-up like a member (`scope_min_team_size`); re-check T39 `small_team_rolls_up` and similar e2e tests.

## Tested how
- Unit: `core/src/auth/prv2_access.test.ts`, `web/tests/unit/person-access.test.ts`.
- Integration `api/test/prv2_person_access.int.test.ts` (16 tests): no window gives 403 for admin, superuser, analyst (coverage, export); own data without a window; member keeps `per_person_disabled`; window grant plus audit rows; named-people window; expiry with the test clock; early end and idempotent end; same request twice audits once; validation; two-org leak and RLS; transcript policy; setting false restores old behaviour; settings route.
- Real gate output is in the final report; the run of the touched suites: `STACK_ID=prv2 task test:integration -- <prv2, t12_policy, t17, coverage, cube, t36, t50, migrate>`.
- E2E (python) files edited were not run (they need the full test stack): see Deviations.

## Deviations
Existing tests that read person data as admin or superuser, changed only by opening a window first (assertions unchanged; new assertions of the 403 added in a few):
- `api/test/t12_helpers.ts`: new `openWindow` helper. Used in `t12_policy.int.test.ts` (admin, superuser, analyst, admin of B), `t17_transcripts.int.test.ts` (admin, superuser, admin B; plus one new no-window test), `coverage.int.test.ts` (org admin, analyst), `cube.int.test.ts` (`person()` opens a window for admins unless `window: false`; one new no-window test), `t36_dashboard.int.test.ts` and `t50_budgets.int.test.ts` (world admin).
- `core/src/settings.test.ts`: known-key count 20 to 21 and the new default.
- `core/test/migrate.int.test.ts`: table list and count 64 to 65 for `person_access_windows`.
- E2E, not executed here: `test_I2_scenarios.py` (transcript read as admin and superuser), `test_T35_cube.py` (by-person and transcript queries as admin), `test_T35F1_cost_cubes.py` (`Tenant.admin()` opens a window), `test_T36F1_pr_cost_privacy.py` (admin PR cost), `test_T39_costs.py` (SeatCost by person). Other e2e tests where an admin reads aggregates are unaffected, except that an admin without a window now gets `min_team_size` roll-up like a member (`scope_min_team_size`); T39 `small_team_rolls_up` and similar should be re-checked by the integrator in I6.
- Files outside a narrow ownership: registration lines in `routes/index.ts`, `auth/index.ts`; small edits in `coverage.ts`, `export.ts`, `transcripts.ts`, `dashboard.ts` (`can_open_transcript`), `cube.ts`, `resolve.ts`, `api.ts`, `layout.tsx`, `Settings.tsx`, `policy.ts`, `principal.ts`.

## Contract gaps and questions
`docs/questions/PRV2-q1.md` (contract additions for the amendment; named-people windows and Cube; routes that hide instead of refuse).

## Follow-ups
- Orchestrator: write the 09 section 10 amendment and the SPECS and D63 item 5 text from PRV2-q1.
- Integrator (I6): run the e2e files listed above and the web Playwright admin specs; decide whether PR list and budgets should offer a window entry point.

## Notes for the integrator
`resolveWeb` and `resolveCli` read the window on every request for admins (one small query). Windows apply from the next request after the grant. A deployment lock on the setting overrides the org value.
