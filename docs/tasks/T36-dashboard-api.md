# T36 — Dashboard API (PR attribution, repos, teams, `/v1/me`)

> Incorporates 09 §10 amendments: A3, A4, E1, E2, G4, G7, G29, G34, G36, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 11 |
| Size | M |
| Depends on | T17, T35, T50 |
| Blocks | T37, T47 |
| Implements | DSH-029 (partly: API), DSH-030 (partly: API), DSH-032, ORG-006 (partly: display), DSH-018, NFR-027 (partly: api time for the org overview and PR detail), FUN-012, FUN-013, DSH-022 (`/v1/me` half; page in T37), DSH-023, DSH-024, FUN-014, PRV-006 (`/v1/me`), PRV-013 (api half), PRV-005 (partly: policy checks in the dashboard routes) |
| Branch | `task/T36-dashboard-api` |

**Goal:** The non-metric JSON endpoints the dashboard needs (repos, teams, a PR's summary and line-by-line AI attribution, `/v1/me`) and the worker job that renders PR attribution into the `cache` Blob container, with no person fields in any response.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run test/pr_attribution_render.int.test.ts` and `task test:e2e -- -k T36` pass.

## Goal
Provide the non-metric JSON endpoints the web dashboard needs: the list of repos and teams, a PR's summary and its line-by-line AI attribution, and `/v1/me` (the caller's own summary). Metrics themselves come from Cube through `/v1/cube/load` (T35); this task covers entities and the per-line PR view. No endpoint here returns another person's identity (D41).

## Read first
- SPECS.md §17 (DSH-018, DSH-022, DSH-023, DSH-024), §13 FUN-014, §18 (PRV-006, PRV-013).
- `docs/09-build-contracts.md` §3.6 (Blob containers), §4.1 (conventions, error body), §4.2 (your routes in `routes/dashboard.ts`), §4.4 (`PrAttribution`, `SessionInfo`), §5.1 (`Stores`), §5.2 (policy), §5.5 (gitops), §5.6 (attribution functions), §5.9 (`defineRoute`, resolvers, job handler pattern), §6 (jobs), §9, §10 (A3, A4, E1, E2).
- `docs/07-metrics.md` §1 (commit classes, lines), M01, M03.
- `docs/03-architecture.md` §3.6 (`pr_snapshot` method), §3.7 (attribution).
- `docs/02-decisions.md` D36, D37, D41, D47.

## Context
- The api pods have no git mirrors; mirrors live on the worker's volume. Per-line attribution needs `git diff` and `git blame`, so it is computed in the worker and handed to the api through Blob.
- Job `pr_attribution_render {pr_id, head_sha}` (dedupe `pra:{pr_id}:{head_sha}`, 09 §10 E1) computes the `PrAttribution` JSON and stores it in Blob container `cache` (`stores.blobContainer("cache")`, 09 §10 A3; the logical name resolves to `BLOB_CONTAINER_CACHE`, 09 §10 G7) under key `pr-attribution/{org_id}/{pr_id}/{head_sha}.json`. T42 sets a 30-day lifecycle rule on the container (09 §10 E2). The api returns the blob if present, otherwise enqueues the job and returns `202 {"status":"pending"}`. The web polls every 2 s.
- Which lines to show:
  - **Open PR:** the net diff `merge_base(base, head)..head` (gitops `Mirror.netAddedLines`), classified with `classifyLinesViaBlame(stores, mirror, head, files)`.
  - **Merged PR:** the lines the PR landed: for each commit in `pr_landed_commits`, `mirror.addedLines(commit, ignore)` (or `mirror.combinedAddedLines` for a merge commit with conflict-resolution lines), classified with `classifyCommitLines(stores, commit, files)` (the note on that landed commit, D37). For merge-commit PRs the landed commits are the PR's own commits (D36).
  - **Closed, not merged:** same as open, at the last head.
- `ai_share_landed` = AI lines ÷ all lines over the landed set, counting only commits of class `tracked` or `bot` (07 M01). NULL if nothing landed.
- No person fields anywhere in this task's responses (D41, PRV-013), except `/v1/me.session`, which is the caller's own `SessionInfo`. `session_key` is included in attribution lines; whether the caller may open a session's transcript is returned per session by `GET /v1/prs/{id}` (`can_open_transcript`), computed with `policy.canReadTranscript` without revealing the owner.

**Multiple orgs (09 §10 G34, D63).** Dashboard routes read the org from the `org` resolver (09 §5.9); PR attribution cache keys keep `{org_id}`. External contributors appear as `External (<home org name>)` with no team (ORG-006).

**Cost accounting, budgets and export (09 §10 G40, D67).** Add `GET /v1/prs` (`PrListItem`, 09 §10 G40 item 5, cursor paging, author only when the caller may see the person and then audit-logged), the `cost` field of `PrAttribution`, and `routes/export.ts` (`GET /v1/export/{dataset}.csv`, G40 item 6, streamed with a 1,000,000-row cap; stream the response body from an async generator or `Readable` instead of building the CSV in memory). Implements DSH-029 (partly: API), DSH-030 (partly: API), DSH-032.

## You own
- `server/packages/api/src/routes/dashboard.ts` (replace T08 stubs; keep `routes` and `onStartup` exported)
- `server/packages/worker/src/jobs/pr_attribution_render.ts` (replace T05's stub; export `handler`; T05 already registers the kind, 09 §10 E1)
- `server/packages/worker/test/pr_attribution_render.int.test.ts`
- `tests/e2e/test_T36_dashboard.py`

## Interfaces you provide
All routes require a web session (the `webPrincipal` resolver, plus `org`); `errorShape: "api"`, errors per 09 §4.1 (handlers throw `AppError`). Validate path and query parameters with zod (`schema.params`, `schema.query`).

`GET /v1/repos` → `200`
```json
{ "repos": [ { "id": "uuid", "full_name": "acme/alpha", "url": "https://github.com/acme/alpha",
               "default_branch": "main", "archived": false, "private": true,
               "last_fetched_at": "2026-10-28T10:00:00Z" } ] }
```
Sorted by `full_name`. Excludes archived repos unless `?include_archived=true`.

`GET /v1/teams` → `200`
```json
{ "teams": [ { "id": "uuid", "name": "Payments", "parent_team_id": "uuid|null",
               "member_count": 7, "effective_team_id": "uuid", "reported_as_parent": false } ] }
```
`effective_team_id` follows D47 with the `min_team_size` setting (same rule as T35's `v_effective_team`). Member names are not returned.

`GET /v1/prs/{id}` → `200`
```json
{ "id": "uuid", "repo_id": "uuid", "repo_full_name": "acme/alpha", "number": 42, "title": "…",
  "state": "open|closed|merged", "merge_method": "merge|squash|rebase|null", "draft": false,
  "opened_at": "…", "merged_at": "…|null", "closed_at": "…|null",
  "additions": 120, "deletions": 8, "head_sha": "…",
  "ai_share_landed": 0.7, "coverage": 1.0,
  "funnel": { "peak_ai_lines": 100, "landed_ai_lines": 70, "rejected_ai_lines": 30 },
  "sessions": [ { "session_key": "…", "agent": "claude_code", "model": "…", "can_open_transcript": true } ] }
```
- `ai_share_landed` from `pull_requests.ai_share_landed` (T34 migration `3401`); NULL while nothing has landed.
- `coverage` = landed commits of the PR (`pr_landed_commits` joined to `repo_commits`) with `tracking` in (`tracked`, `bot`) ÷ those in (`tracked`, `bot`, `untracked`); NULL when the denominator is 0.
- `funnel` from `fact_pr_final` (sum over sessions); NULL while the PR is open.
- `sessions`: the distinct AI sessions in the PR's note sessions (`note_sessions` for the PR's commits); `can_open_transcript = policy::can_read_transcript(principal, owner)` where `owner` is the session's `person_id` from `fact_session_events` (NULL if unknown). The owner id itself is never returned.
- Unknown id or a PR outside the caller's org → `404 not_found`.

`GET /v1/prs/{id}/attribution` → `200 PrAttribution` (09 §4.4, with optional `truncated`) or `202 {"status":"pending"}`.

`GET /v1/me` → `200`
```json
{ "session": <SessionInfo>,
  "summary": { "landed_ai_lines_30d": 1234, "ai_share_landed_30d": 0.41, "coverage_30d": 0.93,
               "sessions_30d": 18, "api_equivalent_cost_30d": 42.10 },
  "display": { "low_coverage_threshold": 0.8 } }
```
Computed by calling `load` from `cube-client.ts` (T35) with a `Principal` of kind `user` for the caller and queries filtered `author_person_id equals [me]` (or `user_id equals [me]`) over the last 30 days. Always allowed, whatever `per_person_views` is (PRV-006). Ratios with no data are `null`; counts with no data are `0`. `display.low_coverage_threshold` is the `low_coverage_threshold` setting, so the web app can mark low coverage (MET-015).

Job `pr_attribution_render {pr_id, head_sha}` (dedupe `pra:{pr_id}:{head_sha}`).

## Interfaces you consume
- Postgres tables `repos`, `teams`, `team_members`, `pull_requests`, `pr_landed_commits`, `repo_commits` (T04, T34), settings via `settings.value` from `@gitai/core`.
- ClickHouse `fact_pr_final`, `fact_session_events`, `note_sessions` copy; parameterized view `v_effective_team` (T35).
- `jobs.enqueue` from `@gitai/core` (T05); `stores.blobContainer("cache")` (T03, 09 §10 A3).
- `policy.canReadTranscript` from `@gitai/core` (T12).
- Worker: `Mirror` from `@gitai/gitops` (T07), `ensureFresh` from `@gitai/worker` `mirrors` (T23), `classifyCommitLines` and `classifyLinesViaBlame` from `@gitai/worker` `attribution` (T24, 09 §5.6), `defaultIgnorePatterns()` from `@gitai/compat` (T06).
- `load` from `@gitai/api` `cube-client.ts` (T35) for `/v1/me`.

## Steps
1. Write the e2e tests and the vitest idempotency test from "Tests to write" first; run them and see them fail.
2. Implement `GET /v1/repos` and `GET /v1/teams` with plain SQL. For `effective_team_id`, compute the walk in TypeScript: up to 5 levels up while `member_count < min_team_size`; if no ancestor qualifies, leave the team out of `GET /v1/teams` (its activity still counts in org totals; same rule as T31 and T35, 09 §10 G39 item 11).
3. Implement `GET /v1/prs/{id}` as specified in "Interfaces you provide".
4. Implement the job `pr_attribution_render`:
   1. Load the PR; `ensureFresh` the mirror (`ensureFresh(ctx, repo_id, head_sha, 60_000)`) and fetch `refs/pull/{n}/head` and the base branch.
   2. Pick the line set per Context. Apply `defaultIgnorePatterns()` from `@gitai/compat`.
   3. Classify. Build `PrAttribution`: files sorted by path, lines sorted by number, each line `{line, kind, session_key, agent, model}`.
   4. Compute `ai_share_landed` (merged PRs only).
   5. If the line set exceeds 20,000 lines, store files with `lines: []` and set `"truncated": true`.
   6. Write the JSON to container `cache`, key `pr-attribution/{org_id}/{pr_id}/{head_sha}.json`. Return `{ kind: "done" }`.
5. Implement `GET /v1/prs/{id}/attribution`: compute the key with the PR's current `head_sha` (for merged PRs, the merge commit SHA); if the blob exists return it with 200; else `jobs.enqueue(stores.pg, org, { kind: "pr_attribution_render", payload: { pr_id, head_sha }, dedupe_key: "pra:" + pr_id + ":" + head_sha }, stores.clock.now())` and return `202 {"status":"pending"}`.
6. Implement `GET /v1/me` by building Cube queries (`Commits.landed_ai_lines`, `Commits.ai_share_landed`, `Commits.coverage_commits`, `Sessions.session_count`, `Cost.api_equivalent_cost`) own-scoped to the caller by filtering `Commits.author_person_id`, `Sessions.person_id` and `Cost.person_id` equal to the caller (T35 defines these members) and calling `load` from `cube-client.ts` (timeout `CUBE_LOAD_TIMEOUT_MS`).
7. Run the tests until they pass.

## Rules and edge cases
- Never include `author_person_id`, emails, logins or names in any response here (except `/v1/me.session`).
- A PR whose commits are all `untracked` returns lines of `kind: "untracked"` and `ai_share_landed: null`.
- `bot` commits show `kind: "ai"` with `agent` = the bot identity and `session_key: null`.
- The job is idempotent: the same `(pr_id, head_sha)` overwrites the same blob with identical bytes.
- Cache invalidation is by key: a new `head_sha` gives a new key.

## Tests to write
| Test | Covers | Input | Expected |
|---|---|---|---|
| `test_T36_repos_list` | DSH-023 | 2 repos, 1 archived | 1 repo; with `include_archived=true`, 2 |
| `test_T36_teams_hierarchy` | DSH-023 | team B (3 members, parent A), `min_team_size=5` | B has `parent_team_id = A`, `effective_team_id = A`, `reported_as_parent: true` |
| `test_T36_pr_summary` | DSH-024 | merged PR with `fact_pr_final` peak 100, landed 70 | `state = "merged"`, `merge_method` in merge, squash, rebase; `funnel` = 100/70/30; `ai_share_landed` and `coverage` present |
| `test_T36_pr_unknown` | DSH-024 | random UUID | 404 `not_found` |
| `test_T36_pr_sessions_can_open` | DSH-020 support, FUN-013 | PR with P1's session; called by P1, by member P2, by an org admin, by a platform superuser, by a platform analyst | `can_open_transcript` true, false, true, true, false (09 §10 G34 item 10) |
| `test_T36_attribution_pending_then_ready` | DSH-018, FUN-012, FUN-014 | first GET on a squash-merged PR (35 AI lines from one session, 15 human) | 202; after the job, 200 with 35 lines `kind = "ai"` and that `session_key`, 15 `human`, `ai_share_landed = 0.7`; blob exists in container `cache` at the documented key |
| `test_T36_attribution_merge_commit_pr` | DSH-018 | PR merged with a merge commit in `acme/alpha` | lines come from the PR's own commits; `ai_share_landed` equals the value computed from those notes |
| `test_T36_attribution_unknown_pr` | FUN-012 | random UUID to `/v1/prs/{id}/attribution` | 404 `not_found` |
| `test_T36_attribution_untracked` | DSH-018 | PR with no notes | all lines `untracked`, `ai_share_landed: null` |
| `test_T36_attribution_truncated` | DSH-018 | PR with more than 20,000 changed lines | `truncated: true`, files with `lines: []` |
| `test_T36_no_person_fields` | PRV-013, DSH-018, FUN-013 | every endpoint response | no key named `person_id`, `author_person_id`, `owner_person_id`, `email`, `author`, `login`, `display_name` (except inside `/v1/me.session`) |
| `test_T36_me_both_flag_states` | DSH-022, PRV-006 | `per_person_views` false, then true; member alice calls `/v1/me` | 200 both times with alice's own numbers only |
| `job_idempotent` (vitest integration, `server/packages/worker/test/pr_attribution_render.int.test.ts`) | FUN-014 | run `pr_attribution_render` twice | identical blob bytes; one blob |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/worker exec vitest run test/pr_attribution_render.int.test.ts` exits 0 (with `task stack:stores` running).
- [ ] `task test:e2e -- -k T36` exits 0.
- [ ] The web can render a PR page from `/v1/prs/{id}` and `/v1/prs/{id}/attribution` alone (checked by T37's `pr-attribution.spec.ts` against your fixture shapes).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- Metric calculations (Cube, T35). Transcript content (T17). UI (T37).
- The 30-day lifecycle rule on the `cache` container (T42).
- Line survival per PR (Phase 2).

## Hand-off notes
- T37 polls `/v1/prs/{id}/attribution` every 2 s while it gets 202, up to 60 s.
- Open question (SPECS §17.4): the response while the render job is pending; this task uses `202 {"status":"pending"}`.
- `GET /v1/prs/{id}.sessions[].can_open_transcript` and `/v1/me.display` are additions inside this task's own response shapes (09 §4.2 fixes the routes, not these bodies); report them to the integrator so 09 §4.4 can record them.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `cube_client::load` is `load` in `server/packages/api/src/cube-client.ts` (T35 owns it; signature `load(stores, caller: { principal, org }, query, timeout_ms): Promise<JsonValue>`, throws `CubeError`). Map `CubeError` kind `timeout` to a 504 `internal` error and any other kind to a 500 `AppError.internal` in `/v1/me`.
- `ensureFresh` (T23): CONFIRMED against T23's converted file (2026-12-02): `ensureFresh(ctx: JobCtx, repo_id: Uuid, need_sha: string | null, max_age_ms: number): Promise<Mirror>`, throwing `AppError` of kind `not_found` when the SHA is still missing after a fetch.
- `routes/export.ts` is not in the 09 §4.2 module table (the Rust-era text had the same gap for `routes/export.rs`). Suggested default: keep it as an extra module file owned by this task, registered with one `routes/index.ts` registration line (09 §10 A4), and raise it with the integrator.
