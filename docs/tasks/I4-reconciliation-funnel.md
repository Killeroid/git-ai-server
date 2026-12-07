# I4 — Integration checkpoint: reconciliation and funnel

> Incorporates 09 §10 amendments: B2, D3, D5, F5, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M5 + M6 exit |
| Runs after | I3 passed; T32, T33, T34 merged |
| Blocks | I5 |
| Verifies | REC-001, REC-003, REC-004, REC-005, REC-006, REC-007, REC-009, REC-010, REC-011, REC-012, REC-014, REC-015, REC-016, REC-017, REC-018, REC-020, REC-021, FUN-001, FUN-002, FUN-004, FUN-005, FUN-006, FUN-007, FUN-008, FUN-010, MET-018, MET-021, ATT-031, NFR-004, CMP-012 |
| Size | M |
| Branch | `integration/I4` |

**Goal:** Prove that attribution survives every GitHub merge strategy, that reconciliation handles late notes, and that the funnel numbers match a scripted scenario exactly; record the performance benchmark.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k "I1 or I2 or I3 or I4"` passes 3 runs in a row on a clean stack, the benchmark is in the report and in 02, and `docs/integration/I4-report.md` lists zero blocking defects.

## Goal
Prove that attribution survives every GitHub merge strategy, that reconciliation handles late notes, and that the funnel numbers match a scripted scenario exactly. Record the performance benchmark.

## Read first
- SPECS.md §12 (REC), §13 (FUN), §11 ATT-031, §22 NFR-004, §16 MET-018 and MET-021 for every ID in "Verifies".
- 03 §3.4, §3.6; 05 Findings §3 and §0 F7; 06 M5, M6; 07 §2.2.
- 02 D7, D9, D27, D36–D39; 09 §10 B2, D3, D5, F5.
- Task files T32–T34 "Hand-off notes"; I3 report.

## Context
- Server notes written by reconciliation are uploaded with the worker's service key (scope `notes:reconcile`) and stored with `note_versions.source = 'server_reconcile'` (09 §10 B2); for commits the platform created, the server version stays current (D9, REC-011).
- `pull_requests.merge_method` is set by T33 (09 §10 D5).
- A clean merge commit has `repo_commits.tracking = merge` and no `fact_landed_attribution` rows (09 §10 D3).
- Per 09 §10 F5, T32 writes the benchmark to its report path; the integrator copies p50/p95 into `docs/02-decisions.md`.
- Task-runner targets come from T01: `task stack:test`, `task stack:down`, `task test:e2e -- <pytest args>`.

## You own
- `tests/e2e/test_I4_*.py`
- `docs/integration/I4-report.md`
- The benchmark line in `docs/02-decisions.md` (09 §10 F5)
- Minimal integration fixes, listed in the report.

## Interfaces you consume
Job kinds `reconcile_merge`, `reconcile_sync`, `pr_snapshot`, `pr_final` (09 §6.2); fixtures in 09 §8.2; T32's benchmark harness and report.

## Steps
1. `task stack:down && task stack:test`; re-run `task test:e2e -- -k "I1 or I2 or I3"`.
2. Automate the scenarios below.
3. Run the T32 benchmark against the largest available repo mirror (or the largest public mirror agreed in T32 if the organisation's repos aren't reachable from the test environment). Record p50/p95 in the report and copy them into 02.
4. Write the report, including the UNVERIFIED items from 05 that were exercised and their outcome (CMP-012).

## Scenarios (`tests/e2e/test_I4_scenarios.py`)
For each strategy, alice's PR has 2 commits: commit 1 has 40 AI lines and 10 human lines; commit 2 removes 5 of the AI lines and adds 5 human lines.

| Test | Strategy / repo | Expected after merge |
|---|---|---|
| `test_I4_merge_commit` | merge commit, `acme/alpha` | `git-ai blame` on `main` (fresh clone, notes from the server) attributes 35 AI lines to alice's session; `fact_landed_attribution` AI = 35; the merge commit has `tracking = merge` and no fact rows |
| `test_I4_squash` | squash, `acme/beta` | the squash commit has a server note (`note_versions.source = 'server_reconcile'`), class `tracked`, AI = 35; blame matches the PR head; `merge_method` set |
| `test_I4_rebase` | rebase, `acme/gamma` | each rebased commit has a server note; AI total = 35 |
| `test_I4_late_note` | squash merge happens before commit 2's note uploads (hold the daemon) | `reconcile_merge` parks on `note:<sha>`; after the note uploads it wakes and the result equals `test_I4_squash` |
| `test_I4_untracked_pr` | PR whose commits never get notes | after the deadline, result classes are `untracked`, never human |
| `test_I4_platform_precedence` | after squash, upload a conflicting client note for the squash SHA | the current note remains the server version (D9) |
| `test_I4_reconcile_idempotent` | run `reconcile_merge` for the squash PR a second time | no new `note_versions` row; facts unchanged (REC-020) |
| `test_I4_funnel_scripted` | agent writes 100 lines in the PR, human deletes 30 in a later commit, merge | `fact_pr_final`: peak 100, landed 70, rejected 30 (07 M14) |
| `test_I4_closed_unmerged` | PR with 50 AI lines closed without merge | landed 0, rejected 50 |
| `test_I4_stage1_is_churn` | agent rewrites one file 5 times before committing 20 lines | M11 (gross output) ≥ 5× M02 for that session; M14 unaffected |
| `test_I4_synchronize` | force-push a rebased PR branch | `reconcile_sync` runs; a new `pr_snapshot` for the new head; peak unchanged |

## Rules and edge cases
As in I1.

## Definition of done
- [ ] All tests listed in "Scenarios" exist.
- [ ] `task test:e2e -- -k "I1 or I2 or I3 or I4"` passes 3 runs in a row, each on a clean stack.
- [ ] Benchmark recorded in the report and in 02; if `pr_snapshot` p95 > 5 minutes (NFR-004), a blocking defect is filed against T34 or T07.
- [ ] `docs/integration/I4-report.md` committed with zero blocking defects; it lists the IDs in "Verifies" with pass or fail.

## Out of scope
Dashboards and admin (I5).

## Hand-off notes
Record reconciliation duration per strategy and the sandbox's peak disk and memory.
