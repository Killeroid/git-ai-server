# T39 — Seat costs and cost views

> Incorporates 09 §10 amendments: A4, A8, B4, E1, E5, E6, F2, G34, G35, G36, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 11 |
| Size | S |
| Depends on | T10, T35, T50 |
| Blocks | T37, T40 |
| Implements | MET-050 (partly: views), MET-052 (partly: views), CST-001 (validator), CST-002, CST-003, CST-005 (data half), MET-037, MET-038 (empty until P2), MET-039 |
| Branch | `task/T39-cost-views` |

**Goal:** Show what the organisation actually pays for Claude, separately from API-equivalent estimates: a daily `seat_sync` job, `fact_seat_cost`, the `seat_costs` validator, and the `SeatCost` (M31) and `Spend` (M32, M33) cubes.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/core exec vitest run src/seat-costs.test.ts`, `uv run deploy/cube/test/check_metric_ids.py` and `task test:e2e -- -k T39` pass.

## Goal
Show what the organisation actually pays for Claude, separately from the API-equivalent estimates. Seat cost is allocated to teams from the Claude licence group in Entra (D44); Foundry spend is modelled now and filled in Phase 2 (F17). When this is done, Cube exposes M31 (seat cost), M32 (Foundry spend, empty until P2) and M33 (cost per landed AI line), and the API-equivalent measure (M30, T35's `Cost` cube) is never presented as spend.

## Read first
- SPECS.md §20 (CST-001 to CST-006), §16 (MET-037, MET-038, MET-039).
- `docs/09-build-contracts.md` §3.2 (`seat_assignments`), §3.3 (migration numbering: yours start at `3901`), §5.1 (setting `seat_costs`), §6 (jobs), §7 (`ENTRA_CLAUDE_LICENCE_GROUP_ID`), §9, §10 (A4, A8, B4, E1, E5, E6, F2 `GRAPH_API_URL`).
- `docs/07-metrics.md` §2.4 (M30–M33) and Q5.
- `docs/02-decisions.md` D11, D44. `docs/01-features.md` F17.
- `docs/tasks/T35-cube-models.md` step 4 (cube rules: hidden `org_id`, `meta.metric_id`, ClickHouse only) and `v_effective_team`.
- `docs/tasks/T10-web-login-identity.md` step 5 (the shared `GraphClient`) and its seat handling.

## Context
- Claude Code is licensed per seat (confirmed by the owner). OTel and git-ai token costs are API-equivalent estimates (M30), not spend.
- Setting `seat_costs` (JSON, default `[]`), edited by admins through T40's settings API: an array of `{"product": "claude_code", "monthly_price": 30.00, "currency": "USD", "licence_group_id": "<entra group id>"}`. `currency` is optional (default `"USD"`); `licence_group_id` is optional. T40 calls your validator before saving.
- `seat_assignments(org_id, product, person_id, source)` lists seat holders. Source `entra_group` rows come from Entra group membership; `manual` rows are admin-entered.
- This task's `seat_sync` is the only writer of `entra_group` rows in `seat_assignments` (T10's directory sync does not touch seats); `manual` rows are written by T48's `PUT /v1/admin/seats/{product}` (09 §10 G36 item 12). `seat_sync` maintains `entra_group` rows for every product in `seat_costs`, only for `entra` orgs and only when Entra is configured; for `claude_code` without a `licence_group_id` it uses `ENTRA_CLAUDE_LICENCE_GROUP_ID`, in the default org only. `manual` orgs make no Graph calls and use `manual` rows only (09 §10 G35 item 1).
- Allocation: a person's monthly seat cost is split equally across the teams they belong to (SPECS §20.4 lists the allocation rule as an open question; equal split is this task's default). A seat holder with no team is allocated to no team and counts only in the org total. Allocate to the real team; Cube rolls small teams up through `v_effective_team`, and a small team with no large-enough ancestor counts only in the org total (09 §10 G39 item 11).
- Foundry (F17) is Phase 2. `fact_foundry_cost` exists (T04) but stays empty. M32 returns no rows (not 0) until rows exist, so the UI can say "Foundry spend not connected".
- Job `seat_sync {}` (dedupe `seat_sync`, daily, 09 §10 E1). T05 already registers the kind, creates the stub file and seeds the daily schedule (86,400 s); you replace only the stub's body. Don't add a schedule entry or migration.

**Multiple orgs (09 §10 G34, D63).** Seat prices and the licence group resolve through settings layering (deployment default, org override); seats are charged to the person's home org.

**Cost accounting, budgets and export (09 §10 G40, D67).** The cost page adds spend trends by model (M30), average cost and tokens per merged PR (M36, M37), unlanded spend (M38), the generated : production ratio (M39) by repo and team, and budget status (M44). Implements MET-049 (partly: views), MET-050 (partly: views), MET-051 (partly: views).

## You own
- `server/packages/worker/src/jobs/seat_sync.ts` (replace T05's stub; keep `export const handler`)
- `server/packages/core/src/seat-costs.ts` and `seat-costs.test.ts`, plus the registration line `export * as seatCosts from "./seat-costs.js";` in `core/src/index.ts` (09 §10 A4)
- `server/migrations/clickhouse/3901_fact_seat_cost.sql`
- `deploy/cube/model/cubes/SeatCost.yml`, `deploy/cube/model/cubes/Spend.yml`
- `server/packages/worker/test/seat_sync.int.test.ts`, `tests/e2e/test_T39_costs.py`

## Interfaces you provide
```ts
// @gitai/core, namespace seatCosts (file seat-costs.ts)
export const seatCostSchema = z.object({ product: z.string().min(1), monthly_price: z.number().min(0) /* at most 2 decimals, checked in validate */,
                                         currency: z.string().default("USD"), licence_group_id: z.string().nullable().default(null) });
export type SeatCost = { product: string; monthly_price: number; currency: string; licence_group_id: string | null };
/** Used by T40 before saving the `seat_costs` setting. Throws AppError.invalidRequest naming the bad index. */
export function validate(value: JsonValue): SeatCost[];
```
ClickHouse table (yours, 09 §10 E5):
```sql
CREATE TABLE IF NOT EXISTS gitai.fact_seat_cost (
  org_id UUID, month Date, product LowCardinality(String), person_id UUID, team_id UUID,
  seats Float32,          -- 1 / number of the person's teams
  cost Decimal(18,6), currency LowCardinality(String), computed_at DateTime64(3,'UTC')
) ENGINE = ReplacingMergeTree(computed_at) ORDER BY (org_id, month, product, person_id, team_id);
```
Cube members:
- `SeatCost.cost` (M31, title "Seat cost"), `SeatCost.seats` (M31); dimensions `month` (time), `product`, `currency`, `effective_team_id`, `effective_team_name`, `person_id` (`meta.person_level: true`).
- `Spend.foundry_cost` (M32, title "Foundry spend") from `fact_foundry_cost` (no rows until P2); `Spend.cost_per_landed_ai_line` (M33) = (seat cost + Foundry spend with `is_developer_tool = 1`) ÷ landed AI lines (M02, from `fact_landed_attribution` with `commit_class IN ('tracked','bot')` and `origin_kind = 'ai'`) for the same team and month; NULL when M02 is 0. Dimensions `month` (time), `effective_team_id`, `effective_team_name`, `currency`. `Spend` has no person dimension (team level only).

## Interfaces you consume
- `GraphClient` from `@gitai/core` `directory` (T10, 09 §10 B4): `groupMemberUsers(group_id): Promise<DirectoryUser[]>` (transitive members). Build it from `Config` the same way T10 does (`GRAPH_API_URL`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`). Do not write a second Graph client.
- Postgres `people`, `person_emails`, `team_members`, `seat_assignments`, `settings` (T04); `settings.get` (T03).
- ClickHouse `fact_landed_attribution` (T24), `fact_foundry_cost` (T04), `v_effective_team` (T35).
- The `seat_sync` job kind and its `NewJob` (`{ kind: "seat_sync", payload: {} }`) (T05, 09 §10 E1).

## Steps
1. Write the vitest and e2e tests from "Tests to write"; run them and see them fail.
2. Migration `3901_fact_seat_cost.sql` with the table above.
3. `core::seat_costs::validate`: the value must be a JSON array; each item has a non-empty `product`, `monthly_price` ≥ 0 with at most 2 decimals, an optional 3-letter upper-case `currency` (default `USD`), an optional `licence_group_id`; products are unique. Errors are `AppError.invalidRequest` with a message naming the bad index (e.g. "seat_costs[0].monthly_price must be ≥ 0").
4. Job `seat_sync` (payload `{}`, dedupe `seat_sync`; runs once per org inside `db.withOrg`, 09 §10 G36 item 5):
   1. Read `seat_costs` for the job's org. If the org's `directory_source` is `manual` or Entra isn't configured, skip steps 1–3 and use the org's `manual` rows only. Otherwise, for each product, take its `licence_group_id`, or `ENTRA_CLAUDE_LICENCE_GROUP_ID` for product `claude_code` when none is set and the org is the default org; skip products with neither.
   2. Fetch the group's transitive members with `GraphClient.groupMemberUsers`, match each to a person by email (case-insensitive, `person_emails` then `people.primary_email`), and replace that product's `entra_group` rows in `seat_assignments` in one transaction. Keep `manual` rows.
   3. Unmatched emails: log the count (not the emails) and continue.
   4. For the current month and the previous month, compute one `fact_seat_cost` row per (person, team) for people whose home org is the job's org, over their teams in that org only: `seats = 1 / team_count`, `cost = monthly_price × seats`, `currency` from the setting, `computed_at = clock.now()`.
   5. Insert into ClickHouse (ReplacingMergeTree makes re-runs idempotent).
5. Check that T05's registry and schedule list already contain `seat_sync` (they do; if not, report it to T05 rather than adding them).
6. Cubes `SeatCost.yml` and `Spend.yml` following T35's rules (hidden `org_id`, `meta.metric_id` on every measure, join `v_effective_team` with `min_size = {SECURITY_CONTEXT.min_team_size}`).
7. Run the tests until they pass.

## Rules and edge cases
- M30 stays in T35's `Cost` cube. Never sum M30 with M31 or M32.
- Currency: products with different currencies are not added together; Cube returns one row per currency and the UI shows them separately.
- A person who leaves the licence group drops out at the next sync; months already computed keep their rows.
- An empty `seat_costs` produces no `fact_seat_cost` rows, so `SeatCost.cost` returns no rows and the UI shows "Seat prices not configured" (CST-005).
- Logs never contain emails.

## Tests to write
| Test | Covers | Input | Expected |
|---|---|---|---|
| `validate_rejects_negative_price` (unit, `src/seat-costs.test.ts`) | CST-001 | `[{"product":"x","monthly_price":-1}]` | throws `AppError` `invalid_request` mentioning index 0 |
| `validate_rejects_duplicate_product` (unit) | CST-001 | two items with product `x` | throws `AppError` `invalid_request` |
| `validate_defaults_currency` (unit) | CST-001 | `[{"product":"claude_code","monthly_price":100,"licence_group_id":"g"}]` | one `SeatCost` with currency `USD` |
| `test_T39_seat_sync_members` (e2e, `GRAPH_API_URL` pointing at a fixture route) | CST-002 | licence group with alice, bob, carol; then bob removed and a `manual` row for dave | 3 `entra_group` rows; then alice and carol plus dave's `manual` row |
| `test_T39_seat_sync_allocation` (e2e) | CST-003, MET-037 | price 30, P1 in teams A and B, P2 in team A | `fact_seat_cost`: P1 → A 15, B 15; P2 → A 30 |
| `seat_sync_idempotent` (integration, `server/packages/worker/test/seat_sync.int.test.ts`) | CST-002 | run `seat_sync` twice with no change | identical `seat_assignments` rows; `fact_seat_cost FINAL` count unchanged |
| `test_T39_cube_m31` (e2e) | MET-037 | query `SeatCost.cost` by `effective_team_name` for the month (team B ≥ min size) | A = 45, B = 15 |
| `test_T39_m32_empty` (e2e) | MET-038 | no Foundry rows | `Spend.foundry_cost` returns `data: []` |
| `test_T39_m33` (e2e) | MET-039 | seat 45 for team A, landed AI lines 900; then a team with M02 = 0 | `Spend.cost_per_landed_ai_line` = 0.05; NULL |
| `test_T39_not_configured` (e2e) | CST-005 | `seat_costs = []` | `SeatCost.cost` returns no rows |
| `test_T39_person_dimension_policy` (e2e) | PRV-003 | flag off, member queries `SeatCost.cost` grouped by `SeatCost.person_id` | 403 `per_person_disabled` (T35's rewrite) |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task migrate` applies `3901` on a fresh database.
- [ ] `pnpm --filter @gitai/core exec vitest run src/seat-costs.test.ts` exits 0.
- [ ] `task test:integration` exits 0 (it runs `server/packages/worker/test/seat_sync.int.test.ts`).
- [ ] `uv run deploy/cube/test/check_metric_ids.py` exits 0 with your two cubes present.
- [ ] `task test:e2e -- -k T39` exits 0.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Importing Azure Cost Management exports, Foundry team mapping, non-developer Foundry usage, Foundry-backed Claude Code sessions (CST-007 to CST-010; Phase 2).
- The settings form UI (T40) and the cost section (T37).

## Hand-off notes
- T40 calls `seatCosts.validate` for `PUT /v1/admin/settings/seat_costs`.
- T37's cost section uses `SeatCost.cost`, `Spend.foundry_cost` and `Spend.cost_per_landed_ai_line`.
- Open questions (SPECS §20.4): seat prices and licence group are owner inputs before M7; allocation for people in several teams and part-month seats (this task: equal split, whole months); which licence group wins when both `seat_costs[].licence_group_id` and `ENTRA_CLAUDE_LICENCE_GROUP_ID` are set (this task: the setting's value).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Money arithmetic. **DECIDED (owner, 2026-12-02): compute in SQL with `numeric`, no decimal package and no `bigint` micro-units.** The `seat_costs` setting stays a JSON number with at most 2 decimals (wire and settings shape unchanged, 09 §5.0 "Money and decimals"). In `seat_sync` step 4, pass `monthly_price.toFixed(2)` as a text parameter and compute `cost` in the Postgres query that produces the rows: `trunc(($price::numeric) / team_count, 6)`; read the result as a string and insert it into the ClickHouse `Decimal(18,6)` column as a string (truncation at the sixth decimal, as the Rust original did on insert). `seats` stays `1 / team_count` as a `Float32` number. The test expectations (P1 gives 15 and 15; P2 gives 30) are unaffected; a split such as 100 / 3 gives 33.333333.
- Module naming: the validator lives in `core/src/seat-costs.ts` and is exported as `seatCosts` (kebab-case file name, 09 §2). If the owner prefers another export name, T40 and T47 import it by that name only.
