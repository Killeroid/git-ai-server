# I5 — Integration checkpoint: analytics and admin

> Incorporates 09 §10 amendments: B2, C5, D1, E1, E2, E4, E5, E6, F1, G29, G30, G31, G34, G35, G36, G37, G39, G40, G47, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 exit (plus T41 from M8) |
| Runs after | I4 passed; T35–T41, T47 and T48 merged (wave 13 complete) |
| Blocks | I6 |
| Verifies | MET-047, MET-048, MET-049, MET-050, MET-051, MET-052, DSH-029, DSH-030, DSH-031, DSH-032, DSH-033, CST-011, CST-012, IDN-045, IDN-046, IDN-047, ORG-017, ORG-018, ORG-019, ORG-020, ORG-021, ORG-022, ORG-023, ORG-024, ORG-001, ORG-002, ORG-003, ORG-004, ORG-005, ORG-006, ORG-007, ORG-008, ORG-009, ORG-010, ORG-011, ORG-012, ORG-013, ORG-015, IDN-040, IDN-041, MET-008, MET-009, MET-010, MET-011, MET-012, MET-014, MET-015, MET-017, MET-018, MET-021, MET-025, MET-026, MET-027, MET-028, MET-029, MET-030, MET-031, MET-032, MET-035, MET-036, MET-037, MET-045, DSH-003, DSH-005, DSH-009, DSH-010, DSH-012, DSH-013, DSH-018, DSH-020, DSH-022, PRV-001, PRV-002, PRV-003, PRV-004, PRV-005, PRV-006, PRV-007, PRV-008, PRV-009, PRV-013, NFR-027, ADM-002, ADM-003, ADM-004, ADM-007, PRD-004, PRD-011, CST-001, CST-003, RET-003, RET-005, RET-007, RET-008, RET-009, RET-012, TRN-004, TRN-013, CMP-012 |
| Size | L |
| Branch | `integration/I5` |

**Goal:** Prove that every number on the dashboards and through `git-ai analyze` matches the metrics dictionary (07), that the per-person policy holds on every path, that admin functions work, and that retention and erasure behave as specified.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k "I1 or I2 or I3 or I4 or I5"` passes 3 runs in a row on a clean stack, `pnpm -C web test:e2e tests/I5` passes, and `docs/integration/I5-report.md` lists zero blocking defects.

## Goal
Prove that every number on the dashboards and through `git-ai analyze` matches the metrics dictionary (07), that the per-person policy (D14, D22, D41) holds on every path, that admin functions work, and that retention and erasure behave as specified.

## Read first
- SPECS.md §16 (MET), §17 (DSH), §18 (PRV), §19 (ADM), §20 (CST), §21 (RET) for every ID in "Verifies".
- 07 (all); 09 §4.2–§4.4, §10; 06 M7; 01 F10, F11.
- 02 D14, D22, D26, D33, D40–D48.
- Task files T35–T41, T47 and T48 "Hand-off notes"; I4 report.

## Context
- Build one reference dataset by running the I3 and I4 scenarios into a clean stack (`tests/e2e/datasets/reference.py`, which you write). Every metric check below compares the dashboard, API or Cube value with a value computed independently in the test from Postgres or ClickHouse rows using the 07 formula.
- The reference dataset must include at least one commit of each class (`tracked`, `bot`, `pending`, `untracked`, `merge`, `automation`), so the inclusion and exclusion rules of M01 and M03 are exercised (MET-008, MET-010).
- Small teams (below `min_team_size`) merge into their parent team whatever the value of `per_person_views` (D47, PRV-009).
- Personal analyze keys carry scope `analyze:read` (09 §10 B2). `public_v1_normalized_events` is readable only by the owner, org admins and platform superusers (09 §10 C5, G34 item 10). Managers' teams come from `team_managers`: seed carol's with dev-login `orgs: [{slug, role: "manager", manages: ["payments"]}]` (09 §10 G36 item 3).
- Task-runner targets come from T01: `task stack:test`, `task stack:down`, `task test:e2e -- <pytest args>`. Playwright runs with T13's `test:e2e` script: `pnpm -C web test:e2e tests/I5` against the running stack.

## You own
`tests/e2e/test_I5_*.py`, `tests/e2e/datasets/reference.py`, Playwright specs `web/tests/I5-*.spec.ts`, `docs/integration/I5-report.md`, minimal integration fixes (listed in the report).

## Interfaces you consume
Routes in 09 §4.2 owned by T35–T41, T47 and T48 and §10 F1; Cube models (T35); fixtures in 09 §8.2.

## Steps
1. `task stack:down && task stack:test`; load the reference dataset; re-run `task test:e2e -- -k "I1 or I2 or I3 or I4"`.
2. Metrics conformance (`tests/e2e/test_I5_metrics.py`): for M01, M02, M03, M04, M05, M10, M11, M14, M20–M26, M30 and M31 compute the expected value in Python from fact tables and compare with `POST /v1/cube/load` (session) and `POST /api/cube/load` (personal key). Tolerance: exact for counts, 1e-9 for ratios. A zero denominator must return null, never 0.
3. Policy matrix (below).
4. Admin and erasure scenarios (below).
5. UI checks with Playwright (below).
6. `git-ai analyze query` and `git-ai analyze sessions pull` / `next` against the stack with alice's personal key (DSH-009).
7. Write the report, including the UNVERIFIED items from 05 that were exercised and their outcome (CMP-012).

## Policy matrix (`tests/e2e/test_I5_policy.py`)
Run each row with `per_person_views=false`, then `true`.

| Caller | Request | Flag off | Flag on |
|---|---|---|---|
| admin | Cube query grouped by `Commits.author_person_id` | 200 with every person in the org, one `audit_log` row (D63) | same |
| member alice | team summary | 200, no person dimension | same |
| member alice | Cube query grouped by `Commits.author_person_id` (a person-level dimension, T35) | 403 `per_person_disabled` | 403 (members never see others) |
| member alice | `/v1/me` | 200 own data | 200 own data |
| manager carol | Cube query grouped by `Commits.author_person_id` | 403 | 200 with only people in the teams carol manages (`team_managers`) and their sub-teams, one `audit_log` row |
| manager carol | per-person view of a person outside the teams she manages | 403 | 403 |
| manager carol, a member but not a manager of team Y | per-person view of a person in Y | 403 | 403 |
| admin | transcript of alice's session | 200, one `audit_log` row | 200, one `audit_log` row |
| member bob | transcript of alice's session | 403 | 403 |
| member bob | `public_v1_normalized_events` for alice's session via `/api/cube/load` with bob's key | no rows | no rows |
| alice personal key | `public_v1_sessions` with `user_id` | only alice's rows | only alice's rows |
| admin | `PUT /v1/admin/settings/per_person_views` | 200, one `audit_log` row with old and new value | same |
| manager carol | `PUT /v1/admin/settings/per_person_views` | 403, value unchanged | same |
| any | team smaller than `min_team_size` | merged into parent team | same |
| any | PR attribution page | per-line kinds, no person fields | same |

## Two orgs (`tests/e2e/test_I5_orgs.py`, 09 §10 G34)
Create `globex` with T09's `org` fixture; map `acme/gamma`'s installation to it; erin's home org is Acme and she is also a Globex member; frank is a member of Globex only; an analyst limited to Acme; an operator.

| Test | Expected |
|---|---|
| `test_I5_no_cross_org_reads` | for every `/v1/*` GET route in 09 §4.2 and every cube, alice (Acme) with `X-Gitai-Org: globex` → 403; with `acme` → no Globex row (ORG-003, ORG-008) |
| `test_I5_rls` | as the runtime login, `SET LOCAL app.org_id` = Acme; every org-owned table returns no Globex row (ORG-007) |
| `test_I5_routing` | erin's metrics events for a Globex repo land in Globex; events without a repo in Acme (ORG-004) |
| `test_I5_note_across_orgs` | erin's note for a commit in `acme/gamma` (now Globex) is used by Globex's attribution and readable by frank; an Initech member can't read it (ORG-005) |
| `test_I5_external_contributor` | Globex's org overview shows erin's lines with team `External (Acme)` (ORG-006) |
| `test_I5_platform_roles` | operator: maps installations, 403 on dashboards; analyst: Acme person view 200 with audit row, Globex 403, transcripts 403; superuser: any transcript 200 with audit row in that org's log (ORG-009) |
| `test_I5_platform_data_access_none` | restart with `PLATFORM_DATA_ACCESS=none`: superuser's Acme overview → 403, installation mapping → 200 (ORG-010) |
| `test_I5_settings_layering` | the three ORG-011 criteria |
| `test_I5_platform_overview` | `/v1/platform/overview` lists both orgs for a superuser, only Acme for the Acme analyst (ORG-012) |
| `test_I5_org_remap` | the two ORG-013 criteria |
| `test_I5_manager_overrides` | IDN-040 and IDN-041 criteria |
| `test_I5_home_org` | ORG-002 criteria |

## Onboarding without directory sync (`tests/e2e/test_I5_onboarding.py`, 09 §10 G35)
A `manual` org `initech` with email codes on, allowed domain `initech.test`, admin `ian@initech.test` (invited), and the `mailbox` fixture.

| Test | Expected |
|---|---|
| `test_I5_email_code_login` | IDN-045 criteria, codes read from Mailpit |
| `test_I5_email_code_refused_for_admin` | with `email_code_for_admins = false`, ian gets no code and `discover` offers only `oidc` (IDN-046) |
| `test_I5_csv_invite` | ORG-017 criteria |
| `test_I5_join_request_flow` | `pat@initech.test` signs in → pending request, ian gets an email (ORG-018, IDN-047); pat sees only `/pending` and gets 403 `pending_approval` on `/v1/me`, dashboards and `/api/cube/load` (ORG-020); pat's stock CLI logs in, commits and uploads; held under `raw/pending/` with nothing ingested (ORG-021); ian approves → `pending_release` makes the note, events and OTel rows appear in Initech (ORG-022) and pat gets an email |
| `test_I5_join_request_reject` | rejection purges the held data, writes the audit row, and a new request is refused for 30 days (ORG-019, ORG-023) |
| `test_I5_join_request_expiry` | ORG-023 criterion with the test clock |
| `test_I5_pending_quota` | with `pending_upload_quota_mb = 1`, the upload that crosses it gets 429 (ORG-021) |
| `test_I5_manual_teams` | ORG-024 criteria |

## Cost accounting, budgets and export (`tests/e2e/test_I5_cost.py`, 09 §10 G40)
| Test | Expected |
|---|---|
| `test_I5_cost_per_commit_and_pr` | MET-047 and MET-048 criteria on the reference dataset; the PR page and `GET /v1/prs` show the same totals |
| `test_I5_merged_pr_averages` | MET-049 criterion; null with no merged PRs |
| `test_I5_unlanded_spend` | MET-050 criteria with the test clock |
| `test_I5_gen_prod_ratio` | MET-051 criterion, and the "landed" label for a repo without a production provider |
| `test_I5_budgets` | CST-011 criteria; M44 matches; CST-012 sends one email per recipient and threshold (Mailpit) |
| `test_I5_pr_list_privacy` | DSH-029: no author for a member, author plus audit row for an admin; CSV download matches the view (DSH-031) |
| `test_I5_bulk_export` | DSH-032 criteria |
| `test_I5_cube_sql_api` | DSH-033 AC1 with `psql` against port 15432; also run once from the host through `host-ports` (`127.0.0.1:15432`) and record it in the report (09 §10 G47 item 2) |

## Admin and erasure (`tests/e2e/test_I5_admin.py`)
| Test | Setup | Expected |
|---|---|---|
| `test_I5_agent_identity_added` | add a bot identity via `POST /v1/admin/agent-identities` | matching `untracked` commits become `bot` on the next `sweep` |
| `test_I5_automation_identity_added` | add an identity with `agent = 'automation'` | matching commits become `automation` and leave the M01 and M03 denominators |
| `test_I5_repo_alias_added` | add an alias URL for `acme/alpha` via `POST /v1/admin/repo-aliases` | events from the alias URL resolve to the repo |
| `test_I5_production_provider_release_tag` | `PUT /v1/admin/production-config` with `release_tag` pattern `v*` on `acme/alpha`; push tag `v1.0.0` | `in_production_at` set; M27 shows a value; an unconfigured repo shows "not configured", never 0 (PRD-011) |
| `test_I5_seat_costs` | set the seat price to 100 per month; licence group has 3 members in team X | M31 for team X = 300 (MET-037) |
| `test_I5_retention` | set `retention_days.transcripts=1`, advance `clock` 2 days, run `retention_enforce` | old transcript rows gone; newer ones kept |
| `test_I5_erasure_leaver` | `POST /v1/admin/erasure {"person_id": <dave>, "mode": "leaver"}` | 2xx; the job completes; dave's credentials are revoked and nothing else changed (RET-007) |
| `test_I5_auto_leaver` | `leaver_processing_days = 30`; erin (home org Acme, an `entra` org) first signs in through `oidc_login` against `mock-entra`, so she has an `entra-default` identity (09 §10 G36 item 8); then deactivate her in `mock-entra` (`accountEnabled = false`), run the directory sync, advance `clock` 31 days, run `retention_enforce` | an `auto` `leaver` request for erin completes; `GET /v1/admin/erasure/pending` no longer lists her (RET-012) |
| `test_I5_erasure_full` | bob, home org Acme and member of no other org: an Acme admin posts `POST /v1/admin/erasure {"person_id": <bob>, "mode": "erasure", "scope": "org"}` | 2xx with an id; the `person_erasure` job completes; `GET /v1/admin/erasure/{id}` lists rows touched per store; bob's Acme transcripts and OTel rows removed or pseudonymised as T41 specifies; no ClickHouse row outside the note-derived copies (`note_sessions`, `note_ranges`, which follow notes under RET-008) still carries bob's email; notes content untouched (RET-008); one `audit_log` row |
| `test_I5_membership_removal` | an admin of Globex (not bob's home org) calls `DELETE /v1/admin/memberships/<bob>` | an org-scoped `leaver` request completes: bob's Globex membership, team and team-manager rows are gone; his Acme membership and credentials remain; after his last membership is removed, his credentials are revoked (09 §10 G39 item 9) |
| `test_I5_erasure_not_home_org` | a Globex admin posts `POST /v1/admin/erasure` for bob (home org Acme) | 403; no request is created (09 §10 G37 item 6) |
| `test_I5_erasure_org_scope` | bob (home Acme, member of Globex): an Acme admin erases with scope `org` | Acme rows gone or pseudonymised; Globex rows, `people` row and identities unchanged (RET-007 AC4) |
| `test_I5_erasure_all_via_platform` | an Acme admin requests scope `all` | `awaiting_platform`; a superuser approves; deployment-wide erasure completes (RET-007 AC5) |
| `test_I5_settings_by_key` | org key with `admin:settings` changes `min_team_size`; the same key on a locked key → 409; a key without the scope → 403 | audit rows name the key (IDN-029) |
| `test_I5_erasure_idempotent` | run the same erasure again | completes; no further changes (RET-009) |
| `test_I5_erasure_bad_mode` | `mode: "delete-all"` | 400 `invalid_request` |

## UI checks (Playwright, `web/tests/I5-*.spec.ts`)
- The org overview shows % AI with the coverage badge; at coverage < 80 % the "low coverage" marker appears (MET-014, MET-015).
- Cost tiles from M30 are labelled "API-equivalent" (MET-036).
- The Q1 impact view carries the "associations, not causes" note (MET-045). Q2–Q5 are Phase 2 and have no view yet; check that no Q2–Q5 view is present.
- With the flag off, member and manager sessions see no per-person filter, column or link; an org admin session sees them (DOM check, PRV-008).

## Definition of done
- [ ] All tests listed above exist.
- [ ] `task test:e2e -- -k "I1 or I2 or I3 or I4 or I5"` passes 3 runs in a row, each on a clean stack.
- [ ] `pnpm -C web test:e2e tests/I5` passes against the running stack.
- [ ] Metrics conformance: every listed metric matches.
- [ ] Policy matrix: every cell matches in both flag states.
- [ ] `git-ai analyze` works with a personal key.
- [ ] `docs/integration/I5-report.md` committed with zero blocking defects; it lists the IDs in "Verifies" with pass or fail.

## Out of scope
Azure deployment (I6).

## Hand-off notes
Record dashboard p95 latency for the org overview and PR detail pages on the reference dataset and check it against NFR-027 (org overview ≤ 3 s, cached PR detail ≤ 2 s); a miss is a defect against T35 or T36.
