# T50 — Cost accounting and budgets

> Incorporates 09 §10 amendments: A4, A6, A8, G34, G36, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 10 |
| Size | M |
| Depends on | T13, T18, T24, T30, T34 |
| Blocks | T36, T37, T39, I5 |
| Implements | MET-047, MET-048, MET-050, MET-052, CST-011, CST-012 |
| Branch | `task/T50-cost-accounting` |

**Goal:** know what every session, commit and PR cost (API-equivalent), how much spend never landed, and how spend compares with budgets, with alerts when budgets are crossed (D67).

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run test/t50_cost_allocation.int.test.ts test/t50_budget_check.int.test.ts`, `pnpm --filter @gitai/api exec vitest run test/t50_budgets.int.test.ts` and `task test:e2e -- -k T50` pass.

## Read first
- SPECS.md §16 (MET-047 to MET-052), §20 (CST-011, CST-012), §8 OTL-015 and OTL-017.
- 07 §2.4 (M30, M34–M39, M44); 09 §10 G40 (all), G34 items 10–11, G36 item 5, G39.
- T18 (`fact_cc_cost`), T16 (`fact_token_usage`), T24 (`fact_landed_attribution`, `note_ranges` copies), T30 (copies), T34 (PR facts).

## Context
- Session cost (09 §10 G40 item 1): Claude Code from `fact_cc_cost`, joined to git-ai sessions by OTL-017's keys (VQ1 fallback: person, repo and time window); other agents from `fact_token_usage`. Never both for one agent (OTL-015).
- Allocation (item 2): by each session's AI lines per commit note. PR membership from T34's PR facts and `repo_commits`.
- All costs are API-equivalent and labelled so.

## You own
- `server/migrations/clickhouse/5001_cost_facts.sql` (`fact_session_cost`, `fact_commit_cost`), `server/migrations/postgres/5001_budgets.sql` (`budgets`, `budget_alerts`, RLS policies)
- `server/packages/worker/src/jobs/cost_allocation.ts`, `server/packages/worker/src/jobs/budget_check.ts` (replace T05's stubs; each exports `handler: JobHandler`, 09 §5.9)
- `server/packages/api/src/routes/budgets.ts` (replace T08's stub; keep `routes` and `onStartup` exported)
- `web/src/app/o/[slug]/admin/budgets/**`
- `tests/e2e/test_T50_*.py`, `server/packages/worker/test/t50_*.int.test.ts` and `server/packages/api/test/t50_*.int.test.ts` (vitest, integration project)

## Interfaces you provide
- Tables and columns in 09 §10 G40 items 1, 2 and 4, for T35's cubes and T36's routes.
- Routes in G40 item 4. `GET /v1/budgets/status?month=YYYY-MM` → `{month, rows: [{scope_kind, scope_id, name, budget_usd, spent_usd, ratio, by_model: [{model, spent_usd}]}]}`.
- Jobs `cost_allocation {}` and `budget_check {}` (per org, 3600 s; dedupe keys in G40).

## Interfaces you consume
- `email.send` from `@gitai/core` (placeholder until T48; budget emails are logged until then), `policy.viewablePeople`, `settings.value`, `db.withOrg` (all from `@gitai/core`, 09 §5.0).

## Steps
1. Tests first (below).
2. Migrations (`IF NOT EXISTS`; RLS on the Postgres tables).
3. `cost_allocation`: build `fact_session_cost` for the window, then `fact_commit_cost` by AI-line share; recompute the last `cost_allocation_days`; write with `ReplacingMergeTree` versions so reruns replace rows.
4. Budgets routes and admin page (list, add, edit, delete; thresholds).
5. `budget_check`: month-to-date M30 per budget scope; for each threshold first crossed, insert `budget_alerts` and email the recipients in G40 item 4.

## Tests to write
| Test | Command | Expected |
|---|---|---|
| `allocation_by_ai_lines` (MET-047) | `pnpm --filter @gitai/worker exec vitest run test/t50_cost_allocation.int.test.ts` | 7.50 and 2.50 USD split; rerun changes nothing |
| `no_lines_no_allocation` (MET-047) | same | no rows |
| `pr_cost_sums_sessions` (MET-048) | same | 11.80 USD with three sessions |
| `unlanded_sessions` (MET-050) | same | the 40 USD session counted after 14 days |
| `budget_crud_and_status` (CST-011) | `pnpm --filter @gitai/api exec vitest run test/t50_budgets.int.test.ts` | admin can set; member 403; status rows follow the person-level rule |
| `budget_alert_once` (CST-012, MET-052) | `pnpm --filter @gitai/worker exec vitest run test/t50_budget_check.int.test.ts` | one alert per recipient, month and threshold; manager never gets a person's alert |
| `test_T50_budget_page` | e2e | the admin page sets a team budget and the team status shows it |

## Definition of done
- [ ] All tests above exist and pass with the commands in "Done when".
- [ ] 09 §9 checks pass; hand-off notes filled in; PR description lists the Implements IDs and the PR's Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Cube models (T35), PR list and export routes (T36), dashboard pages (T37, T39).

## Hand-off notes
- Record the share of Claude Code cost that joined to a git-ai session (VQ1) on the reference dataset.
