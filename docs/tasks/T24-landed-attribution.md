# T24 — Landed scan, commit classes, attribution facts, sweep

> Incorporates 09 §10 amendments: A2, A4, A5, A8, D1, D2, D3, D7, G28, G34, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 7 |
| Size | L |
| Depends on | T06, T14, T23 |
| Blocks | T28, T29, T31, T32, T33, T40, T50 |
| Implements | ORG-005 (partly: attribution reads notes across orgs), ORG-006 (partly: external authors recorded), ATT-001, ATT-002, ATT-003 (partly: `pr_landed_commits` is written by T33), ATT-004, ATT-005, ATT-006, ATT-007, ATT-008, ATT-009, ATT-010, ATT-011, ATT-012 (partly: metric queries are T35), ATT-013, ATT-014, ATT-015, ATT-016, ATT-017, ATT-018, ATT-019, ATT-020, ATT-021 (partly: squash and rebase notes come from T33), ATT-022 (partly: coverage is computed by T31), ATT-023, ATT-024 (partly: T25 records branch commits), GH-032 (partly: commit authors), GH-033 (partly: commit emails), PLT-006 (partly: the sweep calls T05's `requeue_expired_parked`), MET-007, REC-019 (partly: squash and rebase notes come from T33; this task turns them into facts without needing any metrics event), ADM-003 (partly: the sweep re-checks `untracked` commits against agent identities; the admin routes are T40), GH-043 (partly: the sweep's catch-up trigger; `repo_sync` is T23), REC-021 (partly: `note_arrived` re-queues `reconcile_merge`; the re-run is T33), NFR-004 (partly: landed-scan and attribution-fact cost behind the PR snapshot target) |
| Branch | `task/T24-landed-attribution` |

**Goal:** Know which commits reached the default branch (full ancestry), give each one commit class, and write the per-commit AI, human and untracked line split to `fact_landed_attribution`, the only source of % AI.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0, `task test:e2e -- -k T24` passes three runs in a row, and the alpha scenario's facts are exactly `(tracked, ai, 8)` and `(tracked, human, 6)`.

## Goal
For every repo, the server knows exactly which commits reached the default branch (full ancestry, D36), what class each commit is (`tracked`, `merge`, `automation`, `bot`, `pending`, `untracked`; D36, D38, D43, 09 §10 D1), and how many of each commit's added lines are AI (per session, agent and model), human or untracked. That per-commit breakdown is written to ClickHouse `fact_landed_attribution`, **the only source of % AI** (D37, 07 M01–M05). It stays correct when notes arrive late, when commits are force-pushed away, when bots or automation commit, and when PRs are merged with merge commits, squash or rebase. This task also owns the shared attribution functions that T28 and T34 reuse, and the periodic `sweep`.

## Read first
- SPECS.md §11 (ATT-001 to ATT-024), §10 (GH-032, GH-033), §24 (PLT-006)
- 07 §1 (commit classes, lines, landed) and §2.1 (M01–M05): the definitions you implement
- 02 D10, D36, D37, D38, D43
- 03 §3.5 (state diagram), §3.7 (landed scan and attribution facts)
- 04 §1.4 (`repo_commits`, `agent_identities`, `pr_landed_commits`), §3.2c (`fact_landed_attribution`)
- 05 §0 F7 (which commits get notes; clean merge commits get none)
- 09 §3.2, §5.0, §5.3 (notes repository), §5.4 (`@gitai/compat`), §5.5 (gitops), §5.6 (attribution interface), §5.9 (job handler pattern), §6.1–§6.2 (`landed_scan`, `attribution_fact`, `note_arrived`, `sweep`), §10 A2, A5, A8, D1, D2, D3, D7, G28, TS1 to TS9
- T05 task file (`enqueue`, `requeueExpiredParked`, `JobCtx`), T23 task file (`ensureFresh`, `ZERO_SHA`, `repos.landed_tip_sha`)

## Context
**Commit classes** (`repo_commits.tracking`), decided in this order (07 §1.1, 09 §10 D1):
1. A git-ai note exists for the SHA (`notes.hasNote(tx, repo_org, sha)` from `@gitai/core`, which is `note_for_commit(repo_org, sha) IS NOT NULL` and so also finds a note stored under another org's uploader, 09 §10 G36 item 9) → `tracked`. git-ai writes a note for **every** commit it sees, including human-only ones (D38), so a note with no AI ranges means a human-only, tracked commit. `tracking_source = 'server'` if the newest `note_versions.source = 'server_reconcile'`, else `'client'`.
2. No note and 2+ parents → compute the combined diff (`mirror.combinedAddedLines`) and store the line count in `combined_diff_lines`. If it is 0 → `merge` (content-free; its lines are counted on the commits it merged). If > 0 (conflict resolution), continue with rules 3–5 like any commit.
3. No note and the author or committer matches an enabled `agent_identities` row whose `agent = 'automation'` → `automation` (Dependabot, Renovate, `github-actions[bot]`). Excluded from % AI and from coverage; no facts.
4. No note and the author email, committer email or a GitHub-bot `Co-authored-by` trailer matches an enabled `agent_identities` row with any other `agent` → `bot`, `bot_identity = <agent>`.
5. Otherwise → `pending` with `pending_since = now` (keep an existing `pending_since`). The sweep turns `pending` into `untracked` after `untracked_grace_hours` (default 24).
A note wins over `pending`, `untracked`, `bot` and `merge`: such a commit becomes `tracked` when its note arrives (ATT-004, ATT-013). A note arriving for an `automation` commit does not change its class (owner decision, SPECS §26.7, D57).

**Landed = full ancestry.** A push to the default branch lands every commit that is reachable from the new head and was not reachable from the last scanned head, including the PR commits under a merge commit's second parent. The last scanned head is `repos.landed_tip_sha` (column created by T23's migration `2301`; this task writes it).

**Lines** (07 §1.2): added lines of the commit against its first parent (combined diff `--cc` for merge commits), excluding files matched by `defaultIgnorePatterns()` from `@gitai/compat` (the gitops diff functions take the patterns and filter with `ignoreMatcher`, 09 §10 G54; never call `isIgnored` in a loop over paths). A line is AI if it lies inside a `note_ranges` entry (same `file_path`, `start_line ≤ line ≤ end_line`) of the commit's current note; that entry's `session_key` gives the session, and `notes.sessions` gives `agent` and `model`. Other lines of a `tracked` commit are human. All lines of a `bot` commit are AI with `agent = bot_identity`, `session_key = ''`, `model = ''`. All lines of an `untracked` commit are `untracked`. SLOC = lines whose trimmed text is non-empty and doesn't start with `//`, `#`, `--`, `/*`, `*`, `*/` or `<!--` (an approximation; say so in a code comment).

**`commit_class` in `fact_landed_attribution`** = the commit's `tracking` value and is always one of `tracked`, `bot`, `untracked` (09 §10 D3). `pending`, `merge` and `automation` commits get no rows. A merge commit with conflict-resolution lines is classed by rules 1, 4 or 5 and gets rows with that class.

**Seed agent identities** (D43, 09 §10 D1). Copied from upstream `src/authorship/agent_detection.rs` at the pinned commit, plus GitHub and automation rows. A pattern starting with `+` is a case-insensitive **suffix** match; otherwise case-insensitive equality.

| match_kind | pattern | agent | source |
|---|---|---|---|
| `author_email` | `cursoragent@cursor.com` | `cursor-agent` | `upstream` |
| `author_email` | `+copilot@users.noreply.github.com` | `github-copilot-agent` | `upstream` |
| `author_email` | `+devin-ai-integration[bot]@users.noreply.github.com` | `devin` | `upstream` |
| `author_email` | `noreply@anthropic.com` | `claude-web` | `upstream` |
| `author_email` | `noreply@openai.com` | `codex-cloud` | `upstream` |
| `author_email` | `roomote@roocode.com` | `roo-background` | `upstream` |
| `login` | `copilot-swe-agent[bot]` | `github-copilot-agent` | `upstream` |
| `login` | `devin-ai-integration[bot]` | `devin` | `upstream` |
| `login` | `cursor[bot]` | `cursor-agent` | `upstream` |
| `login` | `claude[bot]` | `claude-code-action` | `github` |
| `trailer` | `+copilot-swe-agent[bot]@users.noreply.github.com` | `github-copilot-agent` | `github` |
| `trailer` | `+claude[bot]@users.noreply.github.com` | `claude-code-action` | `github` |
| `trailer` | `+copilot@users.noreply.github.com` | `github-copilot-agent` | `github` |
| `login` | `dependabot[bot]` | `automation` | `github` |
| `login` | `renovate[bot]` | `automation` | `github` |
| `login` | `github-actions[bot]` | `automation` | `github` |
| `author_email` | `bot@renovateapp.com` | `automation` | `github` |

**Matching rules.**
- `author_email` rows are checked against both the author and the committer email.
- `login` rows are matched through the GitHub noreply email form `<id>+<login>@users.noreply.github.com`, that is, as a case-insensitive suffix `+<login>@users.noreply.github.com` on the author or committer email (git commits carry emails, not logins).
- `trailer` rows are matched against the email inside each `Co-authored-by: Name <email>` trailer. Trailer matching only considers trailer emails that belong to GitHub bot accounts: the email ends with `[bot]@users.noreply.github.com`, or with `+copilot@users.noreply.github.com` (case-insensitive). Any other trailer email is ignored, even if an admin adds a `trailer` row for it (09 §10 D2). Local Claude Code adds `Co-Authored-By: Claude <noreply@anthropic.com>` to commits a human drove; matching it would mark locally assisted commits made without git-ai as 100% AI.
- Only `enabled = true` rows count. Automation rows are checked first (rule 3), then the others in the order author_email, login, trailer (rule 4).

**Multiple orgs (09 §10 G34, D63).** Attribution runs in the repo's org and looks up notes with `note_for_commit(repo_org, sha)` (ORG-005). A commit author with no membership in the repo's org is recorded with `author_person_id` as usual; T35 shows them as an external contributor (ORG-006).

## You own
- `server/packages/worker/src/attribution.ts` (09 §5.6; replaces T05's placeholder, which is already exported from `worker/src/index.ts`)
- `server/packages/worker/src/jobs/landed_scan.ts`, `attribution_fact.ts`, `note_arrived.ts`, `sweep.ts` (replace T05 stubs; keep `export const handler: JobHandler`)
- `server/migrations/postgres/2401_attribution.sql`
- `server/packages/worker/test/attribution.int.test.ts`, `landed_scan.int.test.ts`, `sweep.int.test.ts`, and `server/packages/worker/src/attribution.test.ts` (pure unit tests)
- `tests/e2e/test_T24_*.py`

## Interfaces you provide
09 §5.6, exactly (object-form return type):
```ts
export type LineOrigin = { kind: "ai"; session_key: string; agent: string; model: string } | { kind: "human" } | { kind: "untracked" };
export interface ClassifiedLine { path: string; line: number; origin: LineOrigin }
export function classifyCommitLines(stores: Stores, commit: string, files: FileLines[]): Promise<ClassifiedLine[]>;
export function classifyLinesViaBlame(stores: Stores, mirror: Mirror, rev: string, files: FileLines[]): Promise<ClassifiedLine[]>;
```
Plus, in the same module:
```ts
export interface ClassResult { tracking: "tracked" | "merge" | "automation" | "bot" | "pending" | "untracked";
                               tracking_source: "client" | "server" | null; bot_identity: string | null; combined_diff_lines: number | null }
export function classifyCommit(stores: Stores, org: Uuid, mirror: Mirror, info: CommitInfo): Promise<ClassResult>;
export type IdentityMatch = { kind: "automation" } | { kind: "bot"; agent: string };
export function matchAgentIdentity(stores: Pick<Stores, "pg">, org: Uuid, author_email: string, committer_email: string,
                                   trailers: [string, string][], opts?: { bypass_cache?: boolean }): Promise<IdentityMatch | null>;
export function ensureAgentIdentitiesSeeded(stores: Pick<Stores, "pg">): Promise<void>;   // seeds deployment-wide rows (org_id NULL) with db.withPlatform (09 §10 G36 item 12)
export function resolvePersonByEmail(stores: Pick<Stores, "pg">, org: Uuid, email: string, now: Date): Promise<Uuid | null>;
export function sloc(line_text: string): boolean;
```
- `classifyCommitLines` looks the commit up in `repo_commits` (any repo of the org) to know its class; if absent, it uses `notes.currentRanges` (tracked) or treats lines as `untracked`. It opens its own `db.withOrg` transaction for the org of the commit's row.
- `classifyLinesViaBlame`: run `mirror.blame(rev, path, lines)`; group the results by `orig_commit`; for each origin commit call `classifyCommitLines(stores, orig_commit, [{ path: orig_path, lines: orig_lines }])`; map each result back to the final line number. Lines whose origin commit has no note and no row → `untracked`.
- `resolvePersonByEmail`: lowercase the email; return the person from `people.primary_email` or `person_emails.person_id`; if neither exists, insert `person_emails (email, person_id NULL, source 'git')` `ON CONFLICT DO NOTHING` and return `null` (GH-033). `person_emails` is deployment-level (no `org_id`, 09 §10 G34 item 2), so run that lookup and insert with `db.withPlatform`. A person found here who has no membership in the repo's org is still recorded as `author_person_id`; T35 shows them as an external contributor (ORG-006).

Jobs (09 §6.2): `landed_scan {repo_id, before_sha, after_sha, push_id | null}`, `attribution_fact {repo_id, commit_sha}`, `note_arrived {commit_sha}`, `sweep {}`.

## Interfaces you consume
- `mirrors.ensureFresh`, `ZERO_SHA` from `@gitai/worker` (T23); `Mirror` methods from `@gitai/gitops` (T07): `revListNew`, `revListBefore`, `fileContent`, `commitInfo`, `addedLines`, `combinedAddedLines`, `blame`, `isAncestor`, `hasCommit`, `firstParentChain`, `git` (`revListBefore` and `fileContent` are the 09 §10 D7 helpers; see the notes at the end about 09 §5.5). Don't spawn `git` directly.
- `notes.hasNote`, `notes.currentRanges`, `notes.sessions` from `@gitai/core` (T14), each taking the repo's org and reading through `note_for_commit` so notes uploaded under another org count (09 §10 G34 item 6, G36 item 9)
- `defaultIgnorePatterns` from `@gitai/compat` (T06)
- `jobs.enqueue`, `jobs.wake`, `jobs.requeueExpiredParked`, `jobs.defaultBackoffMs` (T05), `settings.value(tx, org, key, schema)` (09 §10 G36 item 14, G39 item 17; keys `untracked_grace_hours`, `github_backfill_days`), `ctx.stores.clock`
- Not built yet? Fake `notes` with rows inserted directly into `notes`, `note_versions`, `note_ranges` and `note_sessions` in tests.

## Steps
1. **Migration `2401_attribution.sql`** (all statements idempotent, 09 §10 A8):
   ```sql
   CREATE INDEX IF NOT EXISTS repo_commits_tracking ON repo_commits (org_id, tracking, pending_since);
   CREATE UNIQUE INDEX IF NOT EXISTS agent_identities_unique_lower ON agent_identities (org_id, match_kind, lower(pattern)) NULLS NOT DISTINCT;
   ```
   T04 owns the `repo_commits.tracking` CHECK constraint, which already accepts `automation` (09 §10 D1). Don't redefine it here. Run `task db:types` if the schema types change (indexes do not).
2. **Write the tests first** (`match_*`, `ranges_classify_lines`, `sloc_rule`; see "Tests to write") and watch them fail.
3. **`ensureAgentIdentitiesSeeded`**: insert the seed table in Context as deployment-wide rows (`org_id` NULL, 09 §10 G36 item 12) with `INSERT ... ON CONFLICT DO NOTHING`, `enabled = true`, inside `db.withPlatform`. Call it at the start of `landed_scan` and `sweep` (cheap and idempotent).
4. **`matchAgentIdentity`**: load the enabled rows that apply to the org: deployment-wide rows (`org_id` NULL) not listed in `org_disabled_agent_identities` for this org, plus the org's own rows (cache 60 s in memory per process and org, keyed on `stores.clock.now()`; `opts.bypass_cache` skips it); apply the matching rules in Context; return `{ kind: "automation" }` for an `agent = 'automation'` row, else `{ kind: "bot", agent }` for the first other match.
5. **`classifyCommit`**: implement rules 1–5 of Context in order. Return `combined_diff_lines` for merge commits.
6. **`landed_scan` job** (parse the payload with a zod schema for `{repo_id, before_sha, after_sha, push_id | null}`; `now = ctx.stores.clock.now()`):
   1. Load the `repos` row (`default_branch`, `landed_tip_sha`).
   2. `mirror = await ensureFresh(ctx, repo_id, after_sha, 0)`. `AppError` of kind `not_found` → `{ kind: "retry", after_ms: 30000, reason }`.
   3. Decide the exclusion tip: `tip = repos.landed_tip_sha`, else `payload.before_sha` if it is not `ZERO_SHA`, else **initial mode**.
   4. **Force-push and un-landing** (only when `tip` is set): if `!(await mirror.isAncestor(tip, after_sha))`: `dropped = await mirror.revListNew(tip, [after_sha])` (commits reachable from the old tip but not the new head). If git fails because the old objects are gone, fall back to: for each `repo_commits` row with `landed = true AND landed_at > now - 30 days`, include it in `dropped` when `!(await mirror.isAncestor(sha, after_sha))`. For dropped commits: `UPDATE repo_commits SET landed = false, landed_at = NULL WHERE org_id = $1 AND repo_id = $2 AND commit_sha = ANY($3)`, then enqueue `attribution_fact` for each (it deletes their facts).
   5. **New commits**: `new = await mirror.revListNew(after_sha, [tip])` (oldest first). In initial mode: boundary `B` = `await mirror.revListBefore(after_sha, now - github_backfill_days)` (T07; the newest first-parent commit before that time, or null); `new = revListNew(after_sha, [B])` if `B` is not null, else `revListNew(after_sha, [])`.
   6. `landed_at`: `pushes.pushed_at` for `push_id` if given; otherwise `now`. In initial mode use step 6a instead.
   6a. **Initial-mode landing time** (ATT-002, 09 §10 G28): history has no push, so give each commit the time it reached the default branch, the same rule as live landing. `chain = await mirror.firstParentChain(B, after_sha)` when `B` is not null, else `mirror.git(["rev-list", "--reverse", "--first-parent", after_sha])` (oldest first). For each `F` in `chain`: `F` gets `landed_at = commitInfo(F).committed_at`; when `F` has 2 or more parents, every SHA of `revListNew(F, [F^1, B])` (omit `B` when null) that has no `landed_at` yet gets the same value. A commit reachable through several merges keeps the earliest. Only merges need the extra `rev-list`, so the cost is one git call per merge on `main`.
   7. Process `new` in batches of 500 (one `db.withOrg` transaction per batch). For each SHA: `info = await mirror.commitInfo(sha)`; `author_person_id = await resolvePersonByEmail(stores, org, info.author_email, now)`; `class = await classifyCommit(...)`; upsert:
      ```sql
      INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, author_person_id, committer_email,
          authored_at, committed_at, parent_count, subject, trailers, landed, landed_at, created_by_platform,
          tracking, tracking_source, bot_identity, combined_diff_lines, pending_since)
      VALUES ($1,$2,$3,lower($4),$5,lower($6),$7,$8,$9,$10,$11,true,$12,false,$13,$14,$15,$16,
              CASE WHEN $13 = 'pending' THEN $17 ELSE NULL END)
      ON CONFLICT (org_id, repo_id, commit_sha) DO UPDATE SET
          landed = true,
          landed_at = COALESCE(repo_commits.landed_at, EXCLUDED.landed_at),
          parent_count = EXCLUDED.parent_count, subject = EXCLUDED.subject, trailers = EXCLUDED.trailers,
          author_person_id = COALESCE(repo_commits.author_person_id, EXCLUDED.author_person_id),
          tracking = CASE WHEN repo_commits.tracking = 'tracked' THEN 'tracked' ELSE EXCLUDED.tracking END,
          tracking_source = COALESCE(EXCLUDED.tracking_source, repo_commits.tracking_source),
          bot_identity = EXCLUDED.bot_identity,
          combined_diff_lines = EXCLUDED.combined_diff_lines,
          pending_since = CASE WHEN EXCLUDED.tracking = 'pending'
                               THEN COALESCE(repo_commits.pending_since, EXCLUDED.pending_since) ELSE NULL END;
      ```
      (`created_by_platform` and `first_pushed_at` are never touched here.) `trailers` is a JSON array of `[key, value]` pairs. `$17` is `now`.
   8. Enqueue `attribution_fact` `{repo_id, commit_sha}` (dedupe `attr:{repo_id}:{sha}`) for every new commit whose class is `tracked`, `bot` or `untracked`.
   9. `UPDATE repos SET landed_tip_sha = $after WHERE id = $repo_id`. Return `{ kind: "done" }`.
7. **`attribution_fact` job.**
   1. Load the `repo_commits` row. Not found or `landed = false` → delete facts (step 7.5, delete only) and `done`. `tracking` in (`pending`, `merge`, `automation`) → delete facts and `done`.
   2. `mirror = await ensureFresh(ctx, repo_id, sha, 3_600_000)`.
   3. `files = parent_count >= 2 ? combinedAddedLines(sha, patterns) : addedLines(sha, patterns)` with `defaultIgnorePatterns()`. Root commits (no parent) diff against the empty tree (gitops handles it).
   4. `origins = await classifyCommitLines(stores, sha, files)`. For SLOC, read each touched file at the commit (T07's `mirror.fileContent(sha, path)`, decoded as UTF-8) and test each counted line with `sloc`.
   5. ClickHouse, in this order (parameters bound through the `@clickhouse/client` query params, never string-built):
      ```sql
      DELETE FROM fact_landed_attribution WHERE org_id = {org} AND repo_id = {repo} AND commit_sha = {sha};
      INSERT INTO fact_landed_attribution (org_id, repo_id, commit_sha, landed_at, pr_id, commit_class,
          author_person_id, origin_kind, session_key, agent, model, lines, sloc, computed_at) VALUES ...;
      ```
      Insert through the `@gitai/core` `ch` helpers. One row per `(origin_kind, session_key, agent, model)` with summed `lines` and `sloc`. `origin_kind` is one of `ai`, `human`, `untracked`; human rows have empty `session_key`, `agent` and `model`. `pr_id` = `pr_landed_commits.pr_id` for the SHA if present, else the merged PR (`pull_requests.state = 'merged'`) whose `pr_commits` contains the SHA, else NULL. `computed_at = now`. Skip the INSERT when there are no lines.
8. **`note_arrived` job** (`{commit_sha}`). T14 enqueues one per org: the uploader's org and every org whose `repo_commits` contain the SHA (09 §10 G36 item 9). The job runs in its own org (`$1` below).
   1. `UPDATE repo_commits SET tracking = 'tracked', tracking_source = <'server' if the version `note_for_commit($1, sha)` returns has source 'server_reconcile', else 'client'>, bot_identity = NULL, pending_since = NULL WHERE org_id = $1 AND commit_sha = $2 AND tracking IN ('tracked','pending','untracked','bot','merge') RETURNING repo_id, landed`. This covers every repo containing the SHA (ATT-014).
   2. For each landed row enqueue `attribution_fact` `{repo_id, commit_sha}`. A second note version must also recompute (ATT-020); because the dedupe index only covers active jobs, a new job is created once the previous one is done.
   3. `jobs.wake(db, org, `note:${sha}`, now)` (wakes parked `reconcile_*` jobs).
   4. If no `repo_commits` row exists yet, do nothing else (the landed scan will see the note later).
   5. **Late source note re-runs reconciliation** (REC-021, 09 §10 G28; runs whether or not step 4 returned early). Only when the SHA has exactly one `note_versions` row (its first note): `SELECT DISTINCT pr.id FROM pull_requests pr JOIN pr_commits pc ON pc.org_id = pr.org_id AND pc.pr_id = pr.id WHERE pr.org_id = $1 AND pc.commit_sha = $2 AND pr.state = 'merged' AND pr.merge_method IN ('squash','rebase') AND pr.merged_at >= $now - make_interval(days => $late_note_reconcile_days)`; for each, enqueue `reconcile_merge` `{pr_id}` (dedupe `rmerge:{pr_id}`, so a queued, parked or running job is not duplicated; a running one gets `rerun_requested`, 09 §10 G22). Merge-commit PRs need nothing: the note applies to the landed commit directly (step 1).
9. **`sweep` job** (every 900 s; `now = ctx.stores.clock.now()`):
   1. `ensureAgentIdentitiesSeeded`.
   2. Late notes the event missed: `UPDATE repo_commits rc SET tracking = 'tracked', pending_since = NULL, bot_identity = NULL WHERE rc.org_id = $1 AND rc.tracking IN ('pending','untracked','bot','merge') AND note_for_commit(rc.org_id, rc.commit_sha) IS NOT NULL RETURNING repo_id, commit_sha, landed` (09 §10 G36 item 9; finds notes uploaded under another org) → `attribution_fact` for landed ones.
   3. Grace expiry: `UPDATE repo_commits SET tracking = 'untracked', pending_since = NULL WHERE org_id = $1 AND tracking = 'pending' AND pending_since < $now - make_interval(hours => $grace) RETURNING repo_id, commit_sha, landed` → `attribution_fact` for landed ones.
   3a. Identity re-check (ADM-003 AC2; SPECS §26.6 NC34): select `repo_id, commit_sha, author_email, committer_email, trailers` from `repo_commits` where `org_id = $1 AND tracking = 'untracked'` (batches of 500, ordered by `(repo_id, commit_sha)`); for each, call `matchAgentIdentity` with `bypass_cache: true` (so a just-added identity is seen); on `bot` run `UPDATE repo_commits SET tracking = 'bot', bot_identity = $agent WHERE ... AND tracking = 'untracked'`, on `automation` set `tracking = 'automation', bot_identity = NULL`; enqueue `attribution_fact` for landed ones. Never demote: removing or disabling an identity leaves existing `bot`/`automation` commits as they are. A note still wins over both (step 2 runs first).
   4. Parked jobs past their deadline: `jobs.requeueExpiredParked(db, org, now)` (sets them `queued` with `deadline_passed = true`).
   5. Missed-webhook catch-up: enqueue `repo_sync` `{repo_id}` for every `repos` row with `active = true AND archived = false AND (last_fetched_at IS NULL OR last_fetched_at < $now - interval '6 hours')` (its landed scan and 2-day backfill pick up missed pushes and PR events).
   6. Return `{ kind: "done" }`.

## Rules and edge cases
- Never count `pending`, `merge`, `automation` or `untracked` lines as human (D10). `untracked` lines appear only as `origin_kind = 'untracked'`.
- A commit can be in several repos (forks, mirrors): rows are per `(repo_id, commit_sha)`; the note is per SHA (D8).
- Never downgrade `tracked` to anything else (the upsert's `CASE` enforces it).
- `created_by_platform` commits (squash and rebase output) start `pending` and become `tracked` when T33 uploads the server note.
- Large pushes: batches of 500, one transaction each; the job is safe to re-run after a crash (upserts plus dedupe).
- Use the injected clock everywhere so e2e tests can move time.
- ClickHouse deletes: lightweight `DELETE FROM` (supported on the MergeTree family in 25.8); readers query with `FINAL`.
- Subprocess work (`git` through gitops) is awaited with bounded concurrency; never run synchronous work longer than ~10 ms on the event loop (09 §10.8 TS8). Do not re-implement note parsing or ignore-pattern logic: use `@gitai/core` `notes` and `@gitai/compat`.

## Tests to write
Unit tests (`server/packages/worker/src/attribution.test.ts`, no database):
- `sloc_rule` (ATT-019): lines `""`, `"// c"`, `"let x=1;"` → sloc 1.

Integration tests (`server/packages/worker/test/attribution.int.test.ts`, `landed_scan.int.test.ts`, `sweep.int.test.ts`; integration Postgres and ClickHouse plus a local bare repo built in the test with `git` commands). The identity-matching and range cases need the seeded `agent_identities` rows or note tables, so they live in `attribution.int.test.ts`:
- `match_email_exact_and_suffix` (ATT-007): `cursoragent@cursor.com` → bot `cursor-agent`; `12345+Copilot@users.noreply.github.com` → bot `github-copilot-agent`; `alice@acme.example` → null.
- `match_login_via_noreply_suffix` (ATT-007): author `98765+claude[bot]@users.noreply.github.com` → bot `claude-code-action`.
- `match_automation` (ATT-006): author `49699333+dependabot[bot]@users.noreply.github.com` → automation; committer `41898282+github-actions[bot]@users.noreply.github.com` → automation.
- `anthropic_trailer_is_not_bot` (ATT-008): trailer `Co-authored-by: Claude <noreply@anthropic.com>` on a human-authored commit → null.
- `admin_trailer_row_for_non_bot_email_ignored` (ATT-008): an enabled `trailer` row `noreply@anthropic.com` → trailer `Claude <noreply@anthropic.com>` still → null.
- `copilot_trailer_is_bot` (ATT-007): trailer `Co-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>` → bot `github-copilot-agent`.
- `ranges_classify_lines` (ATT-016): ranges `{a.rs, s_1, 1..3}`, lines `a.rs:[1,2,5]` → `[ai(s_1), ai(s_1), human]`.
- `merge_commit_lands_second_parent` (ATT-001, ATT-005): main has M = merge(main, feature with commits f1, f2, f3). Scan → `repo_commits` rows for f1, f2, f3 and M all `landed = true`; M `tracking = 'merge'`, `combined_diff_lines = 0`; no facts for M.
- `conflicted_merge_counts_combined_diff` (ATT-005, ATT-015): merge with a 2-line conflict resolution and a note covering those 2 lines → M `tracked`, facts: ai 2 lines, nothing else from the merged branch.
- `human_only_note_is_tracked` (ATT-004): commit with a note that has no attestations, 10 added lines → `tracked`, `tracking_source = 'client'`, facts one row `human` 10 lines.
- `no_note_is_pending_then_untracked` (ATT-010, ATT-011, ATT-018): no note → `pending`; clock +23 h, sweep → still `pending`; clock +25 h, sweep → `untracked`; facts one row `untracked`.
- `late_note_flips_to_tracked` (ATT-013, ATT-020): after the previous test insert a note and run `note_arrived` → `tracked`, facts recomputed, no `untracked` row left.
- `note_applies_to_every_repo` (ATT-014): the same SHA landed in two repos → one `note_arrived` makes both rows `tracked`.
- `note_from_other_org_tracks_commit` (ORG-005): a second org (inserted with SQL) owns `acme/gamma`; erin's note for a gamma commit is stored under her home org (the default org); `landed_scan` in the second org classes the commit `tracked` and `attribution_fact` uses the note's ranges.
- `external_author_recorded` (ORG-006): the author of that commit has no membership in the second org → `author_person_id` is still erin and her lines count in the fact rows.
- `bot_commit` (ATT-007, ATT-017): author `123+copilot-swe-agent[bot]@users.noreply.github.com`, 7 lines, no note → `bot`, `bot_identity = 'github-copilot-agent'`, facts `ai` 7 lines with agent `github-copilot-agent` and `commit_class = 'bot'`.
- `automation_commit` (ATT-006, ATT-019): Dependabot-authored commit, no note → `automation`, no fact rows.
- `local_claude_trailer_is_pending` (ATT-008): human author, trailer `Co-authored-by: Claude <noreply@anthropic.com>`, no note → `pending`.
- `force_push_unlands` (ATT-023): land A→B→C, then force main to A→B' → C `landed = false`, C's facts deleted; B' landed; A and B unchanged.
- `ignored_files_excluded` (ATT-015): commit touching `Cargo.lock` (500 lines) and `src/x.rs` (20 lines) → total lines 20.
- `fact_class_values` (ATT-019): after all the scenarios above, `SELECT DISTINCT commit_class FROM fact_landed_attribution FINAL` is a subset of {`tracked`, `bot`, `untracked`}.
- `landed_metadata` (ATT-002): a commit landed by a push with `pushed_at = 2026-11-02T10:00:00Z` → `landed_at` equals it; a `Co-authored-by` trailer appears in `trailers`.
- `initial_scan_landed_at_first_parent` (ATT-002): repo with no `landed_tip_sha`; `main` = c1 (committed 2026-03-01) → M = merge of feature commit f1 (committed 2026-03-02) committed 2026-03-05 → c2 (2026-03-06). Initial scan → c1 `landed_at` 2026-03-01, f1 and M 2026-03-05, c2 2026-03-06.
- `late_note_requeues_reconcile` (REC-021): a merged squash PR (`merge_method = 'squash'`, `merged_at` = now − 10 days) whose `pr_commits` holds S; insert the first note for S and run `note_arrived` → one queued `reconcile_merge` with dedupe `rmerge:{pr_id}`. Same with `merged_at` = now − 31 days → none. A merge-commit PR → none. A second note version for S → none.
- `sweep_enqueues_catch_up_repo_sync` (GH-043): repos with `last_fetched_at` now − 7 h and now − 1 h → the sweep enqueues `repo_sync` only for the first.
- `merge_lands_all_at_merge_time` (MET-007): a PR with 3 commits merged with a merge commit by a push at `T = 2026-11-03T09:00:00Z` → all 3 commits and the merge commit have `landed = true` and `landed_at = T`.
- `server_note_facts_need_no_metrics` (REC-019): a squash commit with `created_by_platform = true` and a server note covering 35 AI lines, and no `fact_committed` row for that SHA → after `note_arrived`, `fact_landed_attribution FINAL` holds 35 `ai` lines for it.
- `branch_commit_reused_on_landing` (ATT-024): insert a `repo_commits` row with `landed = false` and `first_pushed_at` set (as T25 does), then land it → same row, `landed = true`, `first_pushed_at` unchanged.
- `unknown_author_email_recorded` (GH-033): commit by `contractor@example.com` → `person_emails` row with `person_id` NULL and `source = 'git'`; commit by alice's email in mixed case → `author_person_id` = alice (GH-032).
- `idempotent_rescan`: run the same `landed_scan` twice → identical `repo_commits` and `fact_landed_attribution FINAL` contents.
- `sweep_reclassifies_untracked_by_new_identity` (ADM-003, ATT-007): an untracked landed commit by `acme-agent[bot]@users.noreply.github.com`, no note; insert an enabled `agent_identities` row for `acme-agent[bot]` (agent `acme-agent`); run the sweep → `tracking = 'bot'`, `bot_identity = 'acme-agent'`, facts rewritten as `ai` with `commit_class = 'bot'`; disable the identity and sweep again → still `bot`.
- `parked_job_requeued_after_deadline` (PLT-006): parked job with a past deadline → sweep sets it `queued` with `deadline_passed = true`.
- `attribution_fact_idempotent`, `note_arrived_idempotent`, `sweep_idempotent` (09 §9 item 4): each handler run twice with the same input leaves identical rows.

E2E (`tests/e2e/test_T24_landed.py`, the 06 M4 acceptance scenarios; uses `dev_user`, `fake_agent`, `bare_remote`, `github_webhook`, `clock`):
- `test_T24_merge_commit_repo`: on `acme/alpha`, alice makes 3 commits with `fake_agent` (AI lines 5, 3, 0 and human lines 2, 0, 4), merges them with `git merge --no-ff` into `main`, pushes; replay `push/alpha_main.json` with the real `before`/`after`. Expect: 3 commits and the merge commit landed; merge commit `merge`; `SELECT sum(lines) FROM fact_landed_attribution FINAL WHERE origin_kind = 'ai'` = 8; human = 6; repo coverage (07 M03, computed in the test from `repo_commits`) = 100%.
- `test_T24_human_only_commit`: a commit with git-ai running but no agent → `tracked`, 0 AI lines (not `untracked`).
- `test_T24_untracked_without_gitai`: a developer without git-ai commits and pushes; advance `clock` 25 h; trigger the sweep → `untracked`.
- `test_T24_bot_commit_then_note`: commit authored as `copilot-swe-agent[bot]` → `bot`, counted 100% AI; then upload a note for it with the service key → `tracked` with the note's split.
- `test_T24_squash_commit_from_server_note`: push a commit to `acme/beta` main, set `created_by_platform = true` on its row in the test, then upload a note for it via `POST /worker/notes/upload` with the service API key (`notes:reconcile`) → `tracked`, `tracking_source = 'server'`, facts present.
- `test_T24_force_push`: as the integration test, through webhooks.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs the three integration test files above).
- [ ] `task test:e2e -- -k T24` passes three runs in a row.
- [ ] For the alpha scenario, `SELECT commit_class, origin_kind, sum(lines) FROM fact_landed_attribution FINAL WHERE repo_id = '<alpha>' GROUP BY 1, 2` returns exactly `(tracked, ai, 8)` and `(tracked, human, 6)`.
- [ ] After the e2e run, `SELECT count(*) FROM jobs WHERE kind IN ('landed_scan','attribution_fact','note_arrived','sweep') AND status = 'failed'` returns 0.
- [ ] `task fmt` and `task lint` exit 0; 09 §9 checklist.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Writing notes for squash and rebase output (T33), PR snapshots (T34), review comment attribution beyond the shared `classifyLinesViaBlame` (T28), coverage endpoints (T31), Cube measures (T35), line survival (Phase 2, ATT-032).

## Hand-off notes
- `repos.landed_tip_sha` (created by T23's migration `2301`) is the scan watermark; this task writes it.
- `fact_landed_attribution.commit_class` follows 09 §10 D3 (`tracked`, `bot`, `untracked`); 04 §3.2c's comment about `merge` rows is superseded. Tell T35.
- `pr_landed_commits` is **not** written here (T33 writes it); `pr_id` in facts falls back to merged PRs via `pr_commits`. T33 should enqueue `attribution_fact` for the commits it records in `pr_landed_commits`.
- A late note does not change an `automation` commit's class (owner decision, SPECS §26.7, D57).
- Adding an agent identity reclassifies matching `untracked` commits on the next sweep (≤ 15 min); removing one never demotes existing `bot` commits (SPECS §26.6 NC34, ADM-003 AC2).
- `landed_at` for history landed in initial mode comes from the first-parent chain (step 6a; owner decision, SPECS §26.7, D57).
- `note_arrived` re-queues `reconcile_merge` for squash and rebase PRs merged in the last `late_note_reconcile_days` (step 8.5). Tell T33: the re-run may meet `AlreadyExists` (SPECS VQ9).
- The agent identity seed and matching rules are above; T40's admin page edits the same table.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **`classifyCommit` takes `org`.** The Rust-era signature `classify_commit(stores, mirror, info)` had no org, but `notes.hasNote(tx, org, sha)` and the `repo_commits` lookup need one. This file adds `org: Uuid` as the second parameter; it is not a 09 §5 contract (only `classifyCommitLines` and `classifyLinesViaBlame` are). `matchAgentIdentity` and the other helpers take `Pick<Stores, "pg">` instead of a pool and open `db.withOrg` or `db.withPlatform` themselves.
- **`matchAgentIdentity` options.** The Rust function had no argument for bypassing the 60-second cache (step 9.3a said to bypass it). The optional `opts.bypass_cache` is the TypeScript form of that instruction.
- **Test placement.** The Rust "unit tests in `attribution.rs`" for identity matching and range classification read the database, so in this edition they are integration tests (09 §8.1: unit tests touch no database). Only `sloc_rule` is a pure unit test. Names and requirement IDs are unchanged.
- **Mirror API surface.** `revListBefore`, `fileContent`, `hasCommit`, `git` are used but not listed in 09 §5.5 (they come from 09 §10 D7 and the Rust T07). Suggested default: T07's TypeScript port exports them in camelCase; otherwise record the gap.
- **`jobs.requeueExpiredParked`, `jobs.wake`, `jobs.defaultBackoffMs`** are T05 names assumed from the Rust `requeue_expired_parked`, `wake`, `default_backoff` (09 §6.1 shows only `enqueue` and `wake`).
