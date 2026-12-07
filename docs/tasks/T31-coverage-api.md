# T31 — Coverage and client health API

> Incorporates 09 §10 amendments: A1, D1, F6, G30, G34, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 8 |
| Size | S |
| Depends on | T16, T24 |
| Blocks | T40 |
| Implements | ATT-027, ATT-028, ATT-029, ATT-030, PRV-009 (partly: coverage and client-health team rows), ATT-022 (partly: computes coverage) |
| Branch | `task/T31-coverage-api` |

**Goal:** serve `GET /v1/coverage` (commit coverage for the org, teams and repos) and `GET /v1/clients` (client health), team-level only unless the per-person policy allows more.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/api exec vitest run test/coverage.int.test.ts` and `task test:e2e -- -k T31` exit 0.

## Goal
Show how much of the landed code git-ai actually covers, and which clients are healthy, so admins can find gaps in the rollout. Every % AI figure in the product is shown next to coverage (D10, 07 M03). When done, `GET /v1/coverage` returns coverage rows for the org, teams and repos over a time window, and `GET /v1/clients` returns client health at team level (grouped by OS by default), with per-person rows only where the per-person policy allows.

## Read first
- SPECS.md §11: ATT-027 to ATT-030; §18: PRV-003, PRV-005, PRV-009.
- 09 §4.1 (errors), §4.2 (routes `GET /v1/coverage`, `GET /v1/clients`, module `routes/coverage.ts`), §4.4 (`CoverageRow`), §5.2 (`Principal`, `policy`), §5.9 (`defineRoute`, resolvers), §9, §10 D1 (`automation`), §10 F6.
- 07 §1.1 (commit classes), M03, M04.
- 04 §1.4 (`repo_commits`), §1.6 (`client_installs`), §1.1 (`teams.parent_team_id`, `team_members`).
- 02 D10, D14, D22, D41, D47.

## Context
- Commit classes in `repo_commits.tracking`: `tracked`, `bot`, `pending`, `untracked`, `merge`, `automation`. Coverage (commits) = `(tracked + bot) / (tracked + bot + untracked)`. `pending` is shown separately; `merge` and `automation` are excluded entirely (09 §10 D1).
- Only landed commits count (`landed = true`), within the window on `landed_at`.
- A commit belongs to a team through its author: `repo_commits.author_person_id` → `team_members`. Commits with no resolved person count only at org and repo level.
- **Small teams (PRV-009, D47):** a team with fewer members than `min_team_size` (default 5) is never shown on its own, whatever the value of `per_person_views`. Its counts are added to its nearest ancestor (`teams.parent_team_id`) that has at least `min_team_size` members. If no ancestor qualifies, the team is left out of team-scope results (its commits still count at org and repo level).
- Per-person data is never returned unless `policy::can_view_person` allows it (the caller's own data; org admins and platform superusers and analysts with data access always; managers only with the flag on, for people in the teams they manage (`team_managers`) and those teams' sub-teams; 09 §10 G34 item 10). Every read of someone else must be written to `audit_log` (action `view_person`).
- `client_installs(org_id, install_id, person_id, git_ai_version, os, last_seen_at, last_metrics_at, last_notes_at)` is updated by T16 on each upload.

**Multiple orgs (09 §10 G34, D63).** Client health and coverage are per org (the request's org); `scope=person` follows 09 §10 G34 item 10.

## You own
- `server/packages/api/src/routes/coverage.ts` (replace T08 stub; keep `routes` and `onStartup` exported)
- `server/packages/api/test/coverage.int.test.ts` (integration tests)
- `tests/e2e/test_T31_coverage.py`
- `server/migrations/postgres/3101_*.sql` (only if an index is needed; see Rules)

## Interfaces you provide
`GET /v1/coverage?scope=org|team|repo&from=<rfc3339>&to=<rfc3339>` (session auth). Defaults: `scope=org`, `to=now`, `from=to−30 days`. Response `200`: `CoverageRow[]` (09 §4.4):
```json
[{"scope":"team","id":"<uuid>","name":"Payments","tracked":120,"bot":4,"untracked":30,"pending":2,"coverage":0.805}]
```
`coverage` is a number in `[0,1]` rounded to 3 decimals; when the denominator is 0 it is `0`, and `tracked+bot+untracked = 0` tells the UI to show "no data".

`GET /v1/coverage?scope=person&team_id=<uuid>` → per-person rows (`scope: "person"`, `id` = person id, `name` = display name). Allowed only when `policy::can_view_person` is true for every row's subject; otherwise `403 per_person_disabled`. A member may call `scope=person&person_id=<own id>` and gets their own row. (`"person"` extends 09 §4.4's `scope` union; see Hand-off notes.)

`GET /v1/clients?group_by=os|team|version` (session auth; default `group_by=os`, 09 §10 F6). Response `200`:
```ts
type ClientHealth = { group_by: "os" | "team" | "version";
  rows: { key: string; label: string; installs: number;
          active_7d: number;        // last_seen_at within 7 days
          stale: number;            // last_seen_at older than 3 days
          notes_stale: number;      // last_notes_at older than 3 days while last_seen_at within 7 days
          versions: { version: string; installs: number }[] }[] };
```
`GET /v1/clients?person_id=<uuid>` → `{installs: {install_id, git_ai_version, os, last_seen_at, last_metrics_at, last_notes_at}[]}`, policy-checked the same way (own data always allowed).

## Interfaces you consume
- Resolvers `webPrincipal` and `org` (09 §5.9), `policy.perPersonEnabled`, `policy.canViewPerson` (09 §5.2), `audit.record` (09 §5.1), `settings.value(tx, org, "min_team_size", z.number().int())`; all data access inside `db.withOrg`.
- Postgres only (D46 restricts Cube, not this API). If T24 hasn't populated data, seed rows directly in tests.

## Steps
1. Write the integration tests and the e2e test from "Tests to write" first; run them and confirm they fail against the stub (`501`).
2. Parse and validate query parameters with a zod schema (`schema.query` of `defineRoute`); invalid → `400 invalid_request` (`AppError.invalidRequest`). `from` must be before `to`; maximum window 400 days.
3. Org scope SQL:
   ```sql
   SELECT count(*) FILTER (WHERE tracking='tracked')   AS tracked,
          count(*) FILTER (WHERE tracking='bot')       AS bot,
          count(*) FILTER (WHERE tracking='untracked') AS untracked,
          count(*) FILTER (WHERE tracking='pending')   AS pending
   FROM repo_commits
   WHERE org_id=$1 AND landed AND tracking NOT IN ('merge','automation')
     AND landed_at >= $2 AND landed_at < $3;
   ```
4. Repo scope: same with `GROUP BY repo_id`, joined to `repos` for `name` (the repo's full name).
5. Team scope: same joined through `team_members` on `author_person_id`, `GROUP BY team_id`. Then apply the small-team rollup in TypeScript:
   1. Load teams with member counts and `parent_team_id`.
   2. For each team with `member_count < min_team_size`, add its counts to the nearest ancestor with enough members (walk `parent_team_id`, guarding against cycles), or drop it if none qualifies; never output the small team itself. A commit whose author is in several teams counts once per team (add response header `X-Coverage-Note: multi-team-authors-counted-per-team`).
6. Person scope: check the policy first. For each returned row whose subject isn't the caller, call `audit.record(tx, org, principalId(caller), "view_person", "coverage:<person_id>", {})`.
7. Compute `coverage` in TypeScript from the counts (Postgres `count(*)` is `bigint` and arrives as a string, 09 §5.0: convert with `toSafeInt`).
8. Clients: aggregate `client_installs` with SQL `GROUP BY` on the chosen key (default `os`); for `team`, join `team_members` and apply the same small-team rollup; `versions` lists the top 5 versions per group by install count. Team, OS and version groups never carry person ids or names.
9. Return JSON with `Content-Type: application/json` (set the `X-Coverage-Note` header through `HttpReply`). Errors are thrown as `AppError` and rendered in the 09 §4.1 body (`errorShape: "api"`); no session → `401 unauthenticated`.

## Rules and edge cases
- Never return person names or ids in org, team, repo, OS or version results.
- Org admins and platform superusers and analysts may read person rows in both flag states; each read of someone else is audit-logged (`view_person`; D63, 09 §10 G34 item 10). Members and managers get `403 per_person_disabled` for other people while the flag is off.
- A commit's team comes from the author's `team_members` rows in the request org; an external contributor (no membership in that org) counts at org and repo level only (ORG-006).
- Results must not depend on `pending` turning into `untracked` mid-request; read in one transaction (`REPEATABLE READ`).
- Performance: add no new indexes unless a query exceeds 500 ms on 1 M `repo_commits` rows; if you add one, use migration `3101_*.sql` with `CREATE INDEX IF NOT EXISTS`.

## Tests to write
Integration (`pnpm --filter @gitai/api exec vitest run test/coverage.int.test.ts`), seeding Postgres directly; case names are unchanged:
- `org_coverage_counts`: 6 tracked, 1 bot, 3 untracked, 2 pending, 4 merge, 5 automation → `tracked 6, bot 1, untracked 3, pending 2, coverage 0.7`.
- `repo_coverage_row`: the same data in `acme/alpha`, `scope=repo` → one row for `acme/alpha` with the same counts.
- `coverage_requires_session`: no cookie → `401` with code `unauthenticated`.
- `window_filters_by_landed_at`: commits outside the window are excluded; `landed=false` excluded.
- `small_team_rolls_up`: team A (3 members, parent P with 10 members) → no row for A; P's counts include A's; with `per_person_views` on, A still has no row of its own; with `min_team_size = 2`, A has its own row.
- `orphan_small_team_omitted`: a 3-member team with no parent → no team row; its commits still count in `scope=org`.
- `person_scope_denied_when_flag_off`: member calls `scope=person&team_id=…` → `403 per_person_disabled`; a manager gets the same while the flag is off.
- `own_person_allowed`: member calls `scope=person&person_id=<self>` → 200 with one row; no audit row.
- `manager_person_view_audited`: flag on, a manager listed in `team_managers` for the team → 200 and one `audit_log` row per subject; a manager who is only a member of the team (no `team_managers` row) → 403.
- `admin_person_scope_flag_off` (PRV-005): flag off, org admin calls `scope=person&team_id=…` → 200 and one `audit_log` row per subject.
- `analyst_person_scope` (ORG-009): a platform analyst whose grant covers the org → 200 with audit rows; with `PLATFORM_DATA_ACCESS=none` → 403.
- `other_org_rows_hidden` (ORG-003): commits of a second org (inserted with SQL) never appear in the request org's results.
- `clients_default_group_by_os`: 3 installs on `macos`, 2 on `windows` → two rows with 3 and 2 installs, and no person fields in the body.
- `clients_group_by_version`: 3 installs on 1.7.6, 1 on 1.7.5 → two rows with correct counts.
- `zero_denominator`: no commits → `coverage 0` and all counts 0.

E2E (`tests/e2e/test_T31_coverage.py`):
- `test_T31_repo_coverage`: after the I3 GitHub fixtures land commits in `acme/alpha` (2 tracked, 1 untracked after advancing `clock` 25 h and running `sweep`), `GET /v1/coverage?scope=repo` returns `acme/alpha` with `coverage = 0.667`.
- `test_T31_idempotent_reads`: calling the same coverage URL twice returns identical bodies and writes no rows.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/api exec vitest run test/coverage.int.test.ts` exits 0 (with `task stack:stores` running).
- [ ] `task test:e2e -- -k T31` exits 0.
- [ ] `curl -s -b <member cookie> 'https://gitai.localtest.me/v1/coverage?scope=person&team_id=<id>'` returns `403` with `{"error":{"code":"per_person_disabled",…}}`.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- The admin coverage page (T40) and dashboard tiles (T37).
- Line-weighted coverage (07 M04), served by Cube (T35).

## Hand-off notes
- T40's `/admin/coverage` page calls `/v1/coverage` and `/v1/clients`. T40 is in wave 12, after this task, so it calls the real routes.
- `ClientHealth` is defined here, not in 09 §4.4; T40 uses it for `/admin/coverage`. Ask the integrator to copy it into 09 §4.4, together with the `"person"` value of `CoverageRow.scope`.
- Coverage by development environment (WSL, devcontainer) needs the client to report it; T16 stores only `os`, so grouping by `os` is the available proxy (09 §10 F6).
- A small team with no qualifying parent is left out of team results and counted only in org totals; this is the rule everywhere (09 §10 G39 item 11).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- The rule "read in one transaction (`REPEATABLE READ`)" cannot be met literally with `db.withOrg` (09 §5.1): it runs `set_config` first, and `SET TRANSACTION ISOLATION LEVEL` must precede any query. 09 does not give `withOrg` an isolation option. Suggested default: compute each scope with a single SQL statement (a single statement already sees one snapshot), and run the `ClientHealth` and coverage queries as separate statements without relying on cross-statement consistency; or ask the T03 owner for an optional `isolation` parameter.
- `ClientHealth` and the `"person"` scope value are still absent from 09 §4.4 (see hand-off notes); define the zod schemas next to the route.
- **Audit 2026-12-02: RESOLVED.** `db.withOrg` now takes `opts?: { isolation?: "repeatable read" }` (09 §5.1); use it for the single-transaction read instead of the single-statement workaround.
