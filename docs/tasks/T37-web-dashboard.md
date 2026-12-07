# T37 — Web dashboard pages

> Incorporates 09 §10 amendments: E6, G34, G36, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 12 |
| Size | L |
| Depends on | T13, T36, T39, T50 |
| Blocks | – (checkpoint I5) |
| Implements | DSH-029 (partly: page), DSH-030 (partly: page), DSH-031, FUN-010 (dashboard labels), DSH-012 (dashboard half), DSH-013, DSH-014, DSH-015, DSH-016, DSH-017, DSH-020, DSH-021, DSH-022 (page), MET-001 (dashboard half), MET-014, MET-015, MET-036, MET-044 (Q1 view; cost tiles of Q5), MET-045 (Q1 view), CST-004, CST-005, PRV-008, PRV-013 (page half), IDN-036 (partly: the `/me` page content) |
| Branch | `task/T37-web-dashboard` |

**Goal:** Fill the dashboard pages T13 created as stubs (org overview, team, repo list, repo, PR detail, `/me`, session transcript) so every number is a 07 metric from `/v1/cube/load`, every % AI shows its coverage, every API-equivalent cost is labelled as such, and no per-person UI exists for members and managers while `per_person_views` is off (org admins and platform superusers and analysts always see it, D63).

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm -C web lint`, `pnpm -C web test` and `pnpm -C web exec playwright test tests/dashboard` exit 0.

## Goal
Fill the dashboard pages the web shell (T13) created as stubs: org overview, team, repo list and repo, PR detail with line attribution, `/me`, and the session transcript page. Every number on these pages is a metric from `docs/07-metrics.md` fetched through `/v1/cube/load`; every % AI figure shows its coverage; every API-equivalent cost is labelled "API-equivalent" and kept apart from seat and Foundry spend; the impact view states that it shows associations, not causes. Per-person UI exists but is not rendered for members and managers while `per_person_views` is off; org admins and platform superusers and analysts always see it (D63).

## Read first
- SPECS.md §17 (DSH-012 to DSH-022), §16 (MET-001, MET-014, MET-015, MET-036, MET-044, MET-045), §20 (CST-004, CST-005), §18 (PRV-008, PRV-013).
- `docs/09-build-contracts.md` §1 (web stack), §4.1, §4.3 (your pages), §4.4 (`SessionInfo`, `PrAttribution`, `Transcript`), §8.1 (vitest, Playwright), §9.
- `docs/07-metrics.md`: all; §3 (impact questions) drives the overview.
- `docs/tasks/T35-cube-models.md` step 4 (cube and member names you query).
- `docs/tasks/T36-dashboard-api.md` "Interfaces you provide" (entity endpoints).
- `docs/tasks/T39-cost-views.md` "Interfaces you provide" (`SeatCost`, `Spend` members).
- `docs/01-features.md` F10.

## Context
- Next.js 15 App Router, React 19, TypeScript strict, CSS Modules with tokens from `web/src/styles/tokens.css` (T13). Charts with Recharts 2.
- All requests go through `web/src/lib/api.ts` (T13): `apiGet<T>(path)` and `apiSend<T>(method, path, body)`. They add `X-Requested-With: gitai-web`, redirect to `/login` on 401 and throw `ApiError {status, code}` on other errors.
- Session info: `useSession()` from `web/src/lib/session.tsx` (T13) returns `{session, loading}`; `session.org.can_view_people` drives per-person UI and `session.org.can_read_transcripts` the transcript links (09 §10 G36 item 2).
- Metric queries: `apiSend("POST", "/v1/cube/load", {query})` → `{"data": [{"Commits.ai_share_landed": "0.42", …}]}`. Numbers may be strings: parse with `Number()`. A `null` value means "no data".
- If the api answers 403 with code `per_person_disabled`, show "Per-person data is turned off for this organisation" in place of the widget; never crash.
- Coverage rule (07 §2.1, MET-014, MET-015): every % AI tile shows `Commits.coverage_commits` (M03) for the same scope and period beside it; if coverage < `low_coverage_threshold` (read once from `/v1/me` → `display.low_coverage_threshold`, default 0.8 while loading), show a "Low coverage" badge.
- Cube members (T35, T39): `Commits.{ai_share_landed, landed_ai_lines, coverage_commits, pending_commits, coverage_lines, agent_commit_share, ai_share_commit_time}` with dimensions `repo_id`, `effective_team_id`, `effective_team_name`, `agent`, `model`, `landed_week`, filter-only `scope_team_id`; `Funnel.{edit_acceptance, gross_agent_output, agent_churn_ratio, committed_unedited, committed_event_coverage}`; `PullRequests.{review_rejection, peak_ai_lines, landed_ai_lines, rejected_ai_lines}` with `pr_id`, `ai_share_landed`, `ai_share_band`; `Cost.api_equivalent_cost` by `tool`, `model`; `Sessions.active_ai_users_share`; `Delivery.lead_time_to_production_p50` with `production_configured`; `SeatCost.cost` (M31); `Spend.foundry_cost` (M32), `Spend.cost_per_landed_ai_line` (M33).
- Team scope: filter `Commits.scope_team_id equals [<team id>]` so a team page includes its sub-teams (DSH-014); other cubes filter by `effective_team_id`.

**Multiple orgs (09 §10 G34, D63).** Pages live under `/o/[slug]/`; person-level columns and filters show for org admins and platform superusers and analysts in both flag states, and for managers only with the flag on (PRV-008). With 09 §10 G36 item 2, read `session.org.can_view_people` (and `session.org.can_read_transcripts` on the session page) instead of `session.role` and `session.per_person_views`.

**Cost accounting, budgets and export (09 §10 G40, D67).** Add the PR list page `/o/[slug]/prs` (sortable, filterable; DSH-029), the PR page's cost section (DSH-030), the budget bar on team pages from `GET /v1/budgets/status` (segmented by model; person rows only under the person-level rule), and a "Download CSV" action on every table component (DSH-031). Implements DSH-029 (partly: page), DSH-030 (partly: page), DSH-031.

## You own
- `web/src/app/o/[slug]/page.tsx` (org overview `/o/{slug}`)
- `web/src/app/o/[slug]/teams/[id]/page.tsx`
- `web/src/app/o/[slug]/repos/page.tsx`, `web/src/app/o/[slug]/repos/[id]/page.tsx`
- `web/src/app/o/[slug]/prs/[id]/page.tsx`
- `web/src/app/o/[slug]/me/page.tsx`
- `web/src/app/o/[slug]/sessions/[key]/page.tsx`
- (`web/src/app/page.tsx` and `web/src/app/me/page.tsx` are T13's redirects, 09 §10 G36 item 18.)
- `web/src/components/dashboard/*` (new: `MetricTile.tsx`, `CoverageBadge.tsx`, `TrendChart.tsx`, `FunnelChart.tsx`, `AttributionDiff.tsx`, `ImpactNote.tsx`, `CostLabel.tsx`, `PersonFilter.tsx`, `TeamPicker.tsx`)
- `web/src/lib/metrics.ts` (new: typed Cube query builders, one function per metric group)
- `web/tests/dashboard/*.spec.ts` (Playwright), `web/tests/fixtures/dashboard/*.json`, `web/src/components/dashboard/*.test.tsx` (vitest)

## Interfaces you provide
Pages only. `web/src/lib/metrics.ts` exports, for reuse by T40:
```ts
export type Scope = { teamId?: string; repoId?: string; personId?: string; from: string; to: string };
export async function aiShareLanded(s: Scope): Promise<{ value: number | null; coverage: number | null; pending: number }>;   // M01 + M03
export async function landedAiLinesByWeek(s: Scope): Promise<{ week: string; ai: number; total: number }[]>;               // M02 trend
export async function agentCommitShare(s: Scope): Promise<number | null>;                                                   // M05
export async function activeAiUsers(s: Scope): Promise<number | null>;                                                      // M40
export async function funnel(s: Scope): Promise<{ editAcceptance: number | null; grossOutput: number; churnRatio: number | null;
  committedUnedited: number | null; committedEventCoverage: number | null; reviewRejection: number | null }>;               // M10–M14
export async function apiEquivalentCost(s: Scope): Promise<{ byTool: { tool: string; model: string; cost: number }[] }>;   // M30
export async function spend(s: Scope): Promise<{ seatCost: number | null; foundry: number | null; costPerLandedAiLine: number | null; seatPricesConfigured: boolean }>; // M31–M33
export async function leadTime(s: Scope): Promise<{ p50Hours: number | null; configured: boolean }>;                       // M27
export const DEFINITIONS: Record<string, string>;   // one-line 07 definition per metric ID used
```
Each function builds a Cube query with the member names in Context, a `timeDimensions` entry for the date range, and filters for the scope. `personId` is added only when `PersonFilter` is allowed to render.

## Interfaces you consume
- `/v1/session` via `useSession()` (T13), `/v1/cube/load` (T35), `/v1/repos`, `/v1/teams`, `/v1/prs/{id}`, `/v1/prs/{id}/attribution`, `/v1/me` (T36), `/v1/sessions/{key}/transcript` (T17), `/v1/admin/settings/seat_costs` is not used (admin only): seat prices are "configured" when `SeatCost.cost` returns rows.
- Until those are merged, tests use JSON fixtures in `web/tests/fixtures/dashboard/` that match the documented shapes (Playwright `page.route` mocks).

## Steps
1. Write the vitest and Playwright tests from "Tests to write" with fixtures; run them and see them fail.
2. **Shared components.**
   - `MetricTile`: props `{label, value, format: 'percent'|'number'|'hours'|'currency', metricId, coverage?, help?}`. Shows the value, the metric ID in small text (e.g. "M01") and a tooltip with `DEFINITIONS[metricId]`. `null` value shows "No data for this period".
   - `CoverageBadge`: props `{coverage, threshold}`; text "Coverage 93%"; adds a "Low coverage" pill when `coverage < threshold`; `null` coverage shows "Coverage unknown".
   - `CostLabel`: renders "API-equivalent cost" for M30 (always this wording), "Seat cost" for M31, "Foundry spend" for M32.
   - `ImpactNote`: fixed text "These figures show associations, not causes. AI-heavy work differs from other work in size and type; comparisons are matched where noted."
   - `PersonFilter`: renders only if `session.org.can_view_people` is true (org admin or platform superuser or analyst with data access in either flag state; manager only with the flag on, G36 item 2); otherwise renders nothing (no disabled control, no hint).
   - `TeamPicker`: from `/v1/teams`; teams with `reported_as_parent` are listed under their parent and disabled.
3. **Org overview `/`.** Date range picker (default last 90 days). Sections, top to bottom:
   - **Q1 "How much of our shipped code is AI-written?"** (MET-044 Q1): `MetricTile` M01 with `CoverageBadge` (M03) and the pending count; M05 tile; `TrendChart` of M02 by week (AI vs total lines) with M03 per week; M40 tile; `ImpactNote`.
   - **Funnel** (DSH-016): `FunnelChart` with stage 0 (M10), stage 1 (M11, labelled "Gross agent output (churn), includes agent self-rewrites", greyed, with the M12 churn ratio), stage 2 (M13, with "M13 coverage: x of y landed commits" from `committed_event_coverage`), stage 3 (M14). Stage 1 never uses the word "rejected".
   - **Cost** (DSH-017, Q5 tiles): separate tiles for M31 seat cost (`CostLabel` "Seat cost"), M33 cost per landed AI line, and M30 API-equivalent cost broken down by tool and model (`CostLabel` "API-equivalent cost"). M32 shows "Foundry spend not connected" while `Spend.foundry_cost` returns no rows. If seat prices are not configured, the seat-cost and M33 tiles read "Seat prices not configured" (CST-005), never 0. No tile adds M30 to M31 or M32.
   - **Q2 card:** "Line survival (M15) arrives in Phase 2".
4. **Team page `/teams/[id]`.** Same sections as the overview, filtered with `Commits.scope_team_id equals [id]` (team and sub-teams). If the team is `reported_as_parent`, redirect to the parent with the note "Teams under the minimum size are shown as part of their parent team."
5. **Repos `/repos`.** Table from `/v1/repos` joined with M01, M03 and merged PR count per repo (one Cube query grouped by `Commits.repo_id`). Columns: repo, % AI, coverage badge, PRs merged (90 d), last fetched. Sortable by any column.
6. **Repo `/repos/[id]`.** Overview sections scoped to the repo, an M27 tile (`leadTime`) that shows "Production signal not configured" when `configured` is false (PRD-011), and a PR table: number, title, state, merge method, AI share (value and band), each row linking to `/prs/[id]`.
7. **PR `/prs/[id]`.** Header from `/v1/prs/{id}`: title, state, merge method, AI share with `CoverageBadge` (PR `coverage`), funnel numbers when merged. `AttributionDiff` from `/v1/prs/{id}/attribution`: poll every 2 s while 202 (max 60 s, then show "Still computing, refresh later"). Each file collapsible; lines coloured by kind with a letter in the gutter (A for AI, H for human, U for untracked), a legend and counts. Hovering an AI line shows agent and model. A transcript link is rendered only for sessions whose `can_open_transcript` is true in `/v1/prs/{id}.sessions` (DSH-020); otherwise no link. If `truncated`, show counts only and a note. No person names or per-person totals anywhere (PRV-013).
8. **Me `/me`.** From `/v1/me`: summary tiles (landed AI lines, % AI with coverage, sessions, API-equivalent cost; 30 days) and the caller's recent sessions (query `public_v1_sessions` own-scoped with `user_id equals [session.person_id]`), each linking to its transcript. Works in both flag states (DSH-022).
9. **Session `/sessions/[key]`.** `apiGet` `/v1/sessions/{key}/transcript`. 403 → "Only the session owner and administrators can read this transcript." Otherwise render events in order: user text, assistant text, tool calls (collapsed, showing tool name and target), tool results (collapsed). Events with `raw_json: null` render "Content not stored for this repository".
10. **Per-person UI.** Only when `PersonFilter` renders: a person selector on team and repo pages that adds `personId` to the scope. When it doesn't render, there is no selector or person column, and a `?person=` URL parameter is ignored and shows the notice "Per-person views are not available" (PRV-008).
11. **Accessibility.** Keyboard focus visible, colour is never the only signal (gutter letters), pages work at 400 px width.
12. Run the tests until they pass.

## Rules and edge cases
- Never compute a metric in the browser from raw rows beyond formatting; use the Cube measure that implements the 07 ID.
- Never label M30 as "spend" or "cost" alone; it is always "API-equivalent cost".
- Empty data shows "No data for this period", not zero.
- Dates display in the viewer's locale; queries use UTC.
- Don't store anything in `localStorage` except the chosen date range.

## Tests to write
| Test | Covers | Setup | Expected |
|---|---|---|---|
| `metric-tile.test.tsx` | MET-001 | value 0.4263, format percent, metricId M01 | "42.6%" and "M01" visible |
| `coverage-badge.test.tsx` | MET-015 | coverage 0.79 / 0.80 with threshold 0.8; coverage 0.85 with threshold 0.9 | "Low coverage" shown / not shown; shown |
| `cost-label.test.tsx` | MET-036 | metricId M30 | text "API-equivalent cost" |
| `person-filter.test.tsx` | PRV-008 | `can_view_people=false` (member, or manager with the flag off) | renders nothing; with `can_view_people=true` (admin, flag off) it renders |
| `overview.spec.ts` (Playwright) | DSH-013, MET-014, DSH-012 | stack seeded with `deploy/cube/test/seed.sql` | Q1 tile shows 52.6% with "Coverage 75%" and "Low coverage"; funnel stage 3 shows 30%; the values equal `deploy/cube/test/expected.json` |
| `overview-empty.spec.ts` | DSH-013 | empty fixtures | tiles read "No data for this period", not 0% |
| `funnel-labels.spec.ts` | DSH-016, FUN-010 | overview | stage 1 label contains "Gross agent output" and not "rejected"; M13 shows its coverage |
| `cost.spec.ts` | DSH-017, MET-036, CST-004, CST-005 | fixtures for 2 tools and 3 models; then empty `SeatCost` | M30 by tool and model under "API-equivalent cost"; separate "Seat cost" tile; then "Seat prices not configured" |
| `team-subteams.spec.ts` | DSH-014 | team X with child Y | the Cube request for X carries `Commits.scope_team_id equals [X]` and shows X+Y totals |
| `repo.spec.ts` | DSH-015, PRD-011 | repo with 3 PRs, no production signal | M01 with M03; PR table with 3 rows; "Production signal not configured" |
| `pr-attribution.spec.ts` | DSH-020, PRV-013 | squash-merged PR fixture; viewer is not the session owner; then the owner | first "Computing…", then lines with A/H/U markers and counts; no transcript link for the non-owner; link to `/sessions/<key>` for the owner; no person names |
| `transcript.spec.ts` | DSH-021 | owner; excluded repo; user P2 on P1's session | events in order; "Content not stored for this repository"; the 403 message |
| `me.spec.ts` | DSH-022 | flag off, then on | own tiles render in both |
| `no-person-ui.spec.ts` | PRV-008 | flag off, member and then manager | no person selector or person column on any page you own; `/o/acme/teams/X?person=P1` shows "Per-person views are not available"; flag off, admin: the selector is visible |
| `person-ui-on.spec.ts` | PRV-008 | flag on, manager | person selector visible; selecting P1 changes the Q1 tile |
| `impact-note.spec.ts` | MET-045 | overview | the "associations, not causes" sentence appears in the Q1 section |
| `narrow.spec.ts` | Accessibility | each page at 400 px | no horizontal scrolling |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm -C web lint` and `pnpm -C web typecheck` exit 0.
- [ ] `pnpm -C web test` exits 0.
- [ ] `pnpm -C web exec playwright test tests/dashboard` exits 0.
- [ ] Every number on every page has a visible metric ID (tooltip or caption) that exists in 07 (checked by `metric-tile.test.tsx` and a grep: every `MetricTile` usage passes `metricId`).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Login, device, API key and install pages (T13). Admin pages (T40, T41), including the seat-cost settings form.
- Impact views Q2 to Q5 beyond the cost tiles, review and delivery dashboards (M20–M29), line survival charts: Phase 2 (SPECS MET-044, DSH-026).

## Hand-off notes
- The cost section consumes T39's `SeatCost` and `Spend` cubes; if their member names differ from T39's task file, report it.
- List any Cube member you needed that T35 or T39 doesn't provide.
- Open question (SPECS §17.4): dashboard page latency target; record p95 load time of `/` and `/prs/[id]` on the seed data set.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- None. This task is Next.js and TypeScript only; the server edition change (Fastify, Kysely, Cube unchanged) does not affect it. The pages call the api through `web/src/lib/api.ts` as before, and every `/v1/*` response shape it consumes is the wire shape in 09 §4.4 (snake_case property names, no conversion).

## TypeScript notes and open questions
- None. This task is Next.js and TypeScript only and the server's move to TypeScript does not change it: pages call the api through `web/src/lib/api.ts` and consume the wire shapes in 09 §4.4 (snake_case property names, no case conversion). No `cargo` or Rust path appeared in the original; only the amendment line and the evidence wording changed.
