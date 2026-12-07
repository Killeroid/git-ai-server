# I3 — Integration checkpoint: GitHub

> Incorporates 09 §10 amendments: D1, D2, D3, D4, D5, D6, D7, E3, F6, G34, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 exit |
| Runs after | I2 passed; T22–T31 merged (wave 8 complete except T33, T40, T41 and T43, which later checkpoints cover) |
| Blocks | I4 |
| Verifies | GH-003, GH-004, GH-005, GH-006, GH-007, GH-009, GH-010, GH-012, GH-013, GH-014, GH-015, GH-017, GH-019, GH-020, GH-022, GH-023, GH-024, GH-025, GH-026, GH-034, GH-035, GH-042, GH-043, ATT-001, ATT-003, ATT-004, ATT-005, ATT-006, ATT-007, ATT-008, ATT-010, ATT-011, ATT-012, ATT-013, ATT-015, ATT-016, ATT-017, ATT-019, ATT-022, ATT-023, ATT-025, ATT-027, ATT-028, ATT-029, ATT-030, PRD-003, PRD-009, FCT-001, FCT-002, FCT-004, FCT-008, MET-010, CMP-012 |
| Size | L |
| Branch | `integration/I3` |

**Goal:** Prove the GitHub side end to end against the mock GitHub and local bare remotes: webhooks become rows, backfill equals webhooks, the landed scan uses full ancestry, commit classes and `fact_landed_attribution` are right, identities link, comments are attributed, production marking works, facts reach ClickHouse, and coverage is correct.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k "I1 or I2 or I3"` passes 3 runs in a row on a clean stack, no job of a kind owned by T22–T31 failed with "not implemented", and `docs/integration/I3-report.md` lists zero blocking defects.

## Goal
Prove the GitHub side end to end against the mock GitHub and local bare remotes: webhooks become rows, backfill produces the same rows as webhooks, the landed scan uses full ancestry, commit classes and `fact_landed_attribution` are right on merge-commit, squash and rebase repos, agent/bot commits count as AI, automation commits are excluded, identity links resolve, review comments are attributed, production marking works, facts reach ClickHouse, and coverage is correct.

## Read first
- SPECS.md §10 (GH), §11 (ATT), §14 (PRD-003, PRD-009), §15 (FCT) for every ID in "Verifies"; §16 MET-010 (M03 coverage).
- 09 §5.5–§5.8, §6.2–§6.3, §8.3–§8.4, §10 D1–D7, E3, F6; 06 M4 acceptance list (all bullets).
- 07 §1 and §2.1; 02 D30, D31, D36–D38, D43, D45, D46, D49, D53.
- Task files T22–T31 "Hand-off notes"; I2 report.

## Context
- Fixture repos (09 §8.4): `acme/alpha` merges with merge commits, `acme/beta` squashes, `acme/gamma` rebases. The harness creates them as bare remotes and the mock GitHub serves their API.
- Squash and rebase attribution depends on reconciliation (T33), which is not part of this checkpoint. Here, check that squash/rebase commits are classified correctly and become `tracked` once a server note exists; the full squash/rebase attribution checks are in I4.
- Commit classes (07 §1.1, SPECS §11): `repo_commits.tracking` is one of `tracked`, `bot`, `pending`, `untracked`, `merge`, `automation`. A clean merge commit has no note and class `merge`; a merge commit with conflict-resolution lines has a note and is classed `tracked` (09 §10 D3). `fact_landed_attribution.commit_class` is only `tracked`, `bot` or `untracked`; merge (clean) and automation commits have no fact rows.
- `Co-authored-by` trailers count only for GitHub bot accounts, never for `noreply@anthropic.com` or `noreply@openai.com` trailers that local agents add to human-driven commits (09 §10 D2).
- The grace period before `pending` becomes `untracked` is `untracked_grace_hours` (default 24, ATT-011); the `sweep` runs every 900 s.
- Coverage by environment groups by `client_installs.os` (09 §10 F6).
- Task-runner targets come from T01: `task stack:test`, `task stack:down`, `task test:e2e -- <pytest args>`.

## You own
`tests/e2e/test_I3_*.py`, `docs/integration/I3-report.md`, minimal integration fixes (listed in the report).

## Interfaces you consume
Routes and job kinds in 09 §4.2 and §6.2 owned by T22–T31; fixtures in 09 §8.2–§8.4 (`github_webhook`, `mock_github`, `bare_remote`, `fake_agent`, `clock`, `wait_for`, `pg_query`, `ch_query`).

## Steps
1. `task stack:down && task stack:test`; re-run `task test:e2e -- -k "I1 or I2"`.
2. Route audit for T22, T27 and T31 routes (`tests/e2e/tools/route_audit.py`); job audit: after the scenarios, `SELECT kind, count(*) FROM jobs WHERE status = 'failed' AND last_error LIKE '%not implemented%' GROUP BY kind` returns no kinds owned by T22–T31.
3. Automate the scenarios below.
4. Check that the T32 benchmark harness starts (prerequisites only); the benchmark itself runs in I4.
5. Write the report, including the UNVERIFIED items from 05 that were exercised and their outcome (CMP-012).

## Scenarios (`tests/e2e/test_I3_scenarios.py`)
| Test | Steps | Expected |
|---|---|---|
| `test_I3_install_creates_repos` | replay `installation.created` for `acme/alpha`, `acme/beta` and `acme/gamma` | 3 `repos` rows; `repo_sync` ran; mirrors exist under `MIRROR_ROOT` |
| `test_I3_webhook_bad_signature` | post a webhook with a wrong HMAC | 401; no `webhook_deliveries` row (GH-004) |
| `test_I3_webhook_redelivery_idempotent` | post the same delivery id twice | one `webhook_deliveries` row; jobs enqueued once (GH-005) |
| `test_I3_pr_lifecycle_rows` | open, push to, review, comment on, and merge a PR on `acme/alpha` (fixtures plus real pushes) | rows in `pull_requests`, `pr_commits`, `pr_events`, `pr_reviews`, `pr_review_comments`, `pushes` |
| `test_I3_merge_commit_landed_full_ancestry` | PR with 3 AI-assisted commits merged with a merge commit on `acme/alpha` | all 3 commits `landed=true`, class `tracked`; the clean merge commit has `tracking = merge` and no `fact_landed_attribution` rows; fact AI lines = sum over the 3 commits; coverage for the repo not reduced (ATT-022) |
| `test_I3_conflicted_merge_counts_combined_diff` | local merge with a conflict resolved by the agent, pushed to `acme/alpha` | the merge commit has a note and class `tracked`; only its combined-diff lines are counted (ATT-005, ATT-015) |
| `test_I3_human_only_tracked` | human-only commit pushed | class `tracked`, 0 AI lines |
| `test_I3_untracked_after_grace` | commit made with git-ai not running (no note), push; advance `clock` 25 h; run `sweep` | class `untracked`; excluded from M01, counted in M03's denominator as not covered |
| `test_I3_bot_commit` | commit authored by the `copilot-swe-agent[bot]` email, no note | class `bot`; all lines AI with agent = that identity; a later note flips it to `tracked` (ATT-013) |
| `test_I3_automation_commit` | commit authored by `dependabot[bot]`, no note | class `automation`; no fact rows; excluded from both M01 and the M03 denominator (09 §10 D1) |
| `test_I3_local_agent_trailer_not_bot` | human-driven commit with `Co-authored-by: Claude <noreply@anthropic.com>`, no note | class `pending`, then `untracked` after the grace period; never `bot` (09 §10 D2) |
| `test_I3_force_push_unlands` | force-push `main` dropping a commit | that commit `landed=false`; its fact rows deleted |
| `test_I3_backfill_equals_webhooks` | for the same 2 PRs, compare rows from webhook replay vs a fresh backfill: snapshot the PR rows, then, without restarting the stack (that would stop the e2e runner), delete those two PRs' rows and their child rows with SQL through the migrate login (09 §10 G39 item 6) and run only `github_backfill` for the same installation (it maps to exactly one org, 09 §10 G34) | identical rows except ids and ingestion timestamps |
| `test_I3_identity_saml` | mock GraphQL `samlIdentityProvider` returns alice | `github_accounts` link source `saml`; her reviews resolve to her person |
| `test_I3_identity_enterprise_fallback` | org-level query empty, enterprise-level returns alice | link source `saml` via the enterprise path |
| `test_I3_comment_on_ai_line` | review comment on an AI-written line and one on a human line | `comment_attribution` rows (keyed by the GitHub comment id, 09 §10 D4) with `target_kind` `ai` and the session, and `human` |
| `test_I3_production_mark` | `deployment_status` success in `production` | `in_production_at` set on reachable landed commits; a `fact_deployment` row |
| `test_I3_facts_sync` | after the above, wait one `facts_sync` cycle | ClickHouse `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_push`, `fact_check_run`, `fact_deployment`, and copies of `repo_commits`, `note_sessions`, `note_ranges` match Postgres counts |
| `test_I3_fork_alias` | git-ai events with `repo_url` of a personal fork of `acme/alpha` | resolved to `acme/alpha` via `repo_aliases` |
| `test_I3_coverage_api` | `GET /v1/coverage` | `CoverageRow`s whose counts match the scenario totals (automation excluded); no person rows for a member or manager session while `per_person_views=false` |
| `test_I3_clients_by_os` | `GET /v1/clients` | client health grouped by `os`; no person identifiers in grouped results for a member or manager session while `per_person_views=false` (ATT-030) |

## Rules and edge cases
As in I1.

## Definition of done
- [ ] All tests listed in "Scenarios" exist.
- [ ] `task test:e2e -- -k "I1 or I2 or I3"` passes 3 runs in a row, each on a clean stack.
- [ ] The job audit query returns no kinds owned by T22–T31.
- [ ] `docs/integration/I3-report.md` committed with zero blocking defects; it lists the IDs in "Verifies" with pass or fail.

## Out of scope
Squash/rebase reconciliation correctness (I4), dashboards (I5).

## Hand-off notes
Record job queue latency (enqueue → done) per kind, and mirror disk use per fixture repo.
