# T23 — Repo sync, mirrors, repo aliases

> Incorporates 09 §10 amendments: A2, A4, A8, D7, G34, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 5 |
| Size | M |
| Depends on | T07, T22 |
| Blocks | T24, T26, T33 |
| Implements | ORG-004 (partly: `resolveRepoUrlAny`), GH-010, GH-011 (partly: the daily enqueue is T05's scheduler), GH-012, GH-013, GH-014 (partly: `resolveRepoUrl`; T16, T17 and T18 resolve URLs in the api with the same SQL), GH-043 (partly: later runs enqueue the catch-up `landed_scan` and 2-day `github_backfill`; T24's sweep triggers them) |
| Branch | `task/T23-repo-sync-mirrors` |

**Goal:** Every active repo has an up-to-date bare mirror, correct metadata and alias URLs for its forks and old names, through the `repo_sync` job and the `ensureFresh` helper every other job uses.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` and `task test:e2e -- -k T23` exit 0, and no mirror's git config contains a token.

## Goal
Every active repo has an up-to-date bare mirror on the worker's persistent volume, correct metadata (`default_branch`, `private`, `archived`, `full_name`, `url_normalized`, `url_key`), and alias URLs for its forks and old names, so events that carry a fork's or renamed repo's URL still resolve to the org repo (D53). The `repo_sync` job does this on install, daily, and on demand; it also kicks off the first landed scan and the 18-month backfill for a new repo, and on later runs a catch-up landed scan and a 2-day catch-up backfill so missed webhooks are recovered. Other jobs get a fresh mirror through one helper, `ensureFresh`.

## Read first
- SPECS.md §10 (GH-010 to GH-014)
- 09 §2, §5.0, §5.5 (gitops), §5.7 (GitHub client), §5.9 (job handler pattern), §6.2 (`repo_sync`, `github_backfill`, `landed_scan` payloads), §6.4 (schedules), §7 (`MIRROR_ROOT`, `GITHUB_GIT_URL_TEMPLATE`), §10 A2, A8, D7, G3, TS1 to TS9
- T07 task file "Interfaces you provide" (`Mirror.openOrClone`, `Mirror.open`, `fetch`, `hasCommit`, `resolve`, `git`, `DEFAULT_REFSPECS`)
- T22 task file "Interfaces you provide" (`GithubClient`, `installationForRepo`, `GhError.intoOutcome`)
- T05 task file (`enqueue`, `JobCtx`, the `repo_sync` schedule)
- 04 §1.4 (`repos`, `repo_aliases`), 04 conventions (repo URL normalization, `url_key`)
- 02 D36, D45, D53; 03 §3.7

## Context
- Mirrors are bare clones at `{MIRROR_ROOT}/{repo_id}.git` (`ctx.mirrors_root`), owned by the worker. They are only fetched, never pushed. Fetch refspecs: `+refs/heads/*:refs/heads/*`, `+refs/tags/*:refs/tags/*`, `+refs/pull/*/head:refs/pull/*/head` (GitHub exposes every PR head under `refs/pull/<n>/head`, including fork PRs).
- The clone URL contains a short-lived installation token, so it is **never stored** in the mirror's git config: pass it on the command line for each fetch (`mirror.fetch(remote_url, refspecs)`). In tests `GITHUB_GIT_URL_TEMPLATE` is `file:///remotes/{full_name}.git` and the token is ignored.
- Disable automatic garbage collection in mirrors (`git config gc.auto 0`) so objects of force-pushed-away commits stay available for T24's un-landing.
- Read current metadata with the stable endpoint `GET /repositories/{id}` (numeric repo id). It works after renames and transfers; `GET /repos/{owner}/{name}` would redirect.
- Forks: `GET /repos/{full_name}/forks` (paginate). The installation token only sees forks it can access; private personal forks may be missing. Admins add missing aliases manually (T40).
- `repo_aliases(org_id, url_key, repo_id, source)` with `source` one of `fork`, `redirect`, `manual`. `url_key = urlKey(normalizeRepoUrl(url))` from `@gitai/compat` (lower-cased normalized URL; `normalizeRepoUrl` returns `string | null`, a null result means the URL is skipped). Never overwrite a `manual` alias.
- **The landed watermark.** `repos.landed_tip_sha` is the last default-branch head T24's `landed_scan` processed. This task creates the column (migration `2301`) because it runs before T24; T24 writes it.
- **Zero SHA.** The `landed_scan` payload has `before_sha: string` (not null). Use `ZERO_SHA` = forty `0` characters (GitHub's own "no previous commit" value) to mean "no previous tip"; T24 treats it as initial mode when `landed_tip_sha` is also NULL.
- First sync of a repo = `repos.last_fetched_at` was NULL before this run: enqueue the initial `landed_scan {repo_id, before_sha: ZERO_SHA, after_sha: head, push_id: null}` and `github_backfill {repo_id, since: now - github_backfill_days}`. T24 interprets initial mode as "land default-branch history committed since `now - github_backfill_days`".
- Later runs: enqueue `landed_scan` `{repo_id, before_sha: landed_tip_sha ?? ZERO_SHA, after_sha: head, push_id: null}` when `head !== landed_tip_sha` (catches missed pushes) and `github_backfill {repo_id, since: now - 2 days}`.
- Schedule: T05's `repo_sync` schedule enqueues `repo_sync` daily for every repo with `archived = false` (GH-011). Archived repos are still synced when an event or another job asks.
- Payloads and dedupe keys are those of 09 §6.2: `landed_scan` dedupe `landed:{repo_id}:{after_sha}`, `github_backfill` dedupe `backfill:{repo_id}` (priority -10), timestamps in payloads are ISO-8601 UTC strings.

## You own
- `server/packages/worker/src/jobs/repo_sync.ts` (replace the T05 stub; keep `export const handler: JobHandler`; the runtime allows a long job: this one declares a 30-minute timeout through the job registry option T05 provides, see "TypeScript notes and open questions")
- `server/packages/worker/src/mirrors.ts` (new module; add `export * from "./mirrors.js";` to `worker/src/index.ts`, one registration line under 09 §10 A4)
- `server/migrations/postgres/2301_landed_tip.sql`
- `tests/mock-github/routes/t23_*.json`
- `tests/e2e/test_T23_*.py`, `server/packages/worker/test/repo_sync.int.test.ts`

## Interfaces you provide
```ts
// @gitai/worker mirrors
export const ZERO_SHA = "0000000000000000000000000000000000000000";
/** Open (cloning if needed) the repo's mirror and make sure `need_sha` (if given) is present,
 *  fetching when it is missing or when the last fetch is older than `max_age_ms`. Throws AppError.notFound when the commit is still missing after a fetch. */
export function ensureFresh(ctx: JobCtx, repo_id: Uuid, need_sha: string | null, max_age_ms: number): Promise<Mirror>;
/** Same as ensureFresh but always fetches. */
export function fetchNow(ctx: JobCtx, repo_id: Uuid): Promise<Mirror>;
/** Resolve a repo URL (from git-ai events, OTel, notes) to a repo id: url_key on repos, then repo_aliases. null when unknown or when the URL cannot be normalized. */
export function resolveRepoUrl(stores: Pick<Stores, "pg">, org: Uuid, url: string): Promise<Uuid | null>;
/** Same lookup across every org (09 §10 G36 item 11): returns the repo and the org that owns it. Ingest routing uses this. */
export function resolveRepoUrlAny(stores: Pick<Stores, "pg">, url: string): Promise<{ repo_id: Uuid; org_id: Uuid } | null>;
```
`resolveRepoUrl` normalizes with `normalizeRepoUrl` and `urlKey`, then runs (inside `db.withOrg`):
```sql
SELECT id FROM repos WHERE org_id = $1 AND url_key = $2
UNION ALL
SELECT repo_id FROM repo_aliases WHERE org_id = $1 AND url_key = $2
LIMIT 1;
```
`resolveRepoUrlAny` runs the same lookup without the `org_id` filter inside `db.withPlatform` and returns `(id, org_id)`. `repos.url_key` for active repos and `repo_aliases.url_key` are unique across the deployment (G36 item 11), so there is at most one match.
The api package can't import the worker package. T16, T17 and T18 run this same SQL in the api (T16's task file already does); list it in hand-off.

Job: `repo_sync {repo_id}` (09 §6.2), dedupe `repo_sync:{repo_id}`. Column: `repos.landed_tip_sha text NULL`.

## Interfaces you consume
- `Mirror.openOrClone`, `Mirror.open`, `fetch`, `hasCommit`, `resolve`, `git`, `DEFAULT_REFSPECS` from `@gitai/gitops` (T07; see the notes at the end about 09 §5.5). If T07 isn't merged, fake it behind a small interface in tests.
- `GithubClient.installationToken`, `get`, `paginate`, `cloneUrl`, `installationForRepo`, `GhError.intoOutcome` (T22).
- `normalizeRepoUrl`, `urlKey` from `@gitai/compat` (T06).
- `jobs.enqueue(db, org, job, now)` (T05), `settings.value(tx, org, "github_backfill_days", z.number().int())` (09 §10 G39 item 17; default 540), `JobCtx` (T05), `jobs.defaultBackoffMs(attempt)`.

## Steps
1. **Migration `2301_landed_tip.sql`:** `ALTER TABLE repos ADD COLUMN IF NOT EXISTS landed_tip_sha text NULL;` Then run `task db:types` and commit the regenerated `core/src/db/schema.generated.ts` (09 §10.8 TS3).
2. **`mirrors.ts`**
   1. `mirrorPath(root: string, repo_id: Uuid): string` = `path.join(root, `${repo_id}.git`)`.
   2. `fetchNow`: load `[installation_id, full_name]` via `installationForRepo`; get a token; `url = ctx.github.cloneUrl(full_name, token)`; `Mirror.openOrClone(ctx.mirrors_root, repo_id, url)`; on first clone run `mirror.git(["config", "gc.auto", "0"])` and `mirror.git(["config", "fetch.prune", "true"])`; `mirror.fetch(url, DEFAULT_REFSPECS)` (the three refspecs in Context); `UPDATE repos SET mirror_path = $path, last_fetched_at = $now WHERE id = $repo_id` with `now = ctx.stores.clock.now()`.
   3. `ensureFresh`: `Mirror.open(ctx.mirrors_root, repo_id)`; if it exists, and (`need_sha` is null or `mirror.hasCommit(sha)` is true), and `last_fetched_at` is newer than `now - max_age_ms`, return it without fetching. Otherwise `fetchNow`. If after fetching `need_sha` is still missing, throw `AppError.notFound(`commit ${sha} not in mirror`)` (callers turn this into `retry`).
   4. Serialize fetches per repo: hold `pg_advisory_xact_lock(hashtext('mirror:' || $repo_id))` in a transaction around the fetch, so two workers never fetch the same mirror at once.
3. **`jobs/repo_sync.ts`** (`run(ctx, payload)`; parse the payload with a zod schema `{ repo_id: string }`, a parse failure is `{ kind: "fail" }`):
   1. Load the repo row. If `active = false`, return `done`.
   2. `ctx.github.get(installation, "/repositories/{external_id}")`. Read `full_name`, `default_branch`, `private`, `archived`. On `GhError` with `kind: "not_found"` set `active = false` and return `done`. Other `GhError`s → `err.intoOutcome(now, ctx.attempt)`.
   3. If `full_name` differs from `repos.full_name`: insert an alias for the **old** URL (`source = 'redirect'`, `ON CONFLICT (url_key) DO NOTHING`; `url_key` is the deployment-wide key, 09 §10 G36 item 11).
   4. `UPDATE repos SET default_branch = $1, private = $2, archived = $3, full_name = $4, url_normalized = $5, url_key = $6 WHERE id = $7`.
   5. Forks: `paginate(installation, "/repos/{full_name}/forks")`; for each fork insert `repo_aliases (org_id, url_key(normalizeRepoUrl("https://github.com/" + fork.full_name)), repo_id, 'fork')` after looking the `url_key` up with `db.withPlatform` (deployment-wide key, 09 §10 G36 item 11, G39 item 5): no row → insert in the repo's org; a row in the same org whose `source` isn't `manual` → update `repo_id` and `source` (never `org_id`); a row in another org, or a `manual` row → skip it and log `alias_conflict` with both repo ids. Cap at 2,000 forks; log a warning if capped.
   6. Remember `first_sync = (last_fetched_at IS NULL)` from the row loaded in 3.1, then `fetchNow`.
   7. `head = await mirror.resolve("refs/heads/<default_branch>")`. If `null` (empty repo), return `done`.
   8. Follow-ups (in one transaction):
      - If `first_sync`: enqueue `landed_scan` `{repo_id, before_sha: ZERO_SHA, after_sha: head, push_id: null}` (dedupe `landed:{repo_id}:{head}`) and `github_backfill` `{repo_id, since: now - github_backfill_days days}` with `priority = -10`.
      - Else: enqueue `landed_scan` `{repo_id, before_sha: landed_tip_sha ?? ZERO_SHA, after_sha: head, push_id: null}` only if `head !== landed_tip_sha`, and `github_backfill` `{repo_id, since: now - 2 days}` with `priority = -10`.
   9. Return `done`. Git failures (`GitError`) → `{ kind: "retry", after_ms: jobs.defaultBackoffMs(ctx.attempt), reason }`.
4. **Mock GitHub routes** for the e2e stack (`tests/mock-github/routes/t23_repositories.json`, `t23_forks.json`): `GET /repositories/1001`, `/repositories/1002`, `/repositories/1003` returning `{id, full_name, default_branch: "main", private: true, archived: false, fork: false}`; `GET /repos/acme/alpha/forks` returning one fork `{"full_name": "alice/alpha"}`; empty arrays for beta and gamma.
5. **Tests.** Write the tests below before steps 2–3 and watch them fail first.

## Rules and edge cases
- Never write the token to disk or logs. Redact `x-access-token:...@` in any logged URL.
- An archived repo is synced when asked, and `archived = true` is recorded; the daily schedule skips it (T05).
- A repo transferred out of the org returns 404 from `/repositories/{id}` → `active = false`.
- Empty repo (no default branch yet) → no landed scan; the next push triggers one.
- Fetch failures with "repository not found" after a token refresh → `active = false` and `audit.record(tx, org, null, "repo_inaccessible", repo_id, details)`.
- Idempotent: running `repo_sync` twice in a row fetches twice but changes no row except `last_fetched_at`, and enqueues nothing new while the first follow-up jobs are still active (dedupe keys).
- Use `ctx.stores.clock.now()` for every timestamp.

## Tests to write
Integration tests (`server/packages/worker/test/repo_sync.int.test.ts`, integration Postgres, a local bare repo created in the test with `git` commands run through `node:child_process` argument arrays, and an in-process `node:http` server on `127.0.0.1:0` standing in for GitHub):
- `first_sync_clones_and_enqueues_backfill` (GH-010, GH-012): repo row with `last_fetched_at` NULL → mirror exists at `{MIRROR_ROOT}/{repo_id}.git`, `default_branch = 'main'`, jobs `landed_scan` (payload `before_sha` = `ZERO_SHA`) and `github_backfill` (`since` within 1 minute of now − 540 days).
- `second_sync_fetches_not_clones` (GH-010): run again → same mirror directory (inode of `HEAD` unchanged), `last_fetched_at` advanced.
- `second_sync_enqueues_incremental_backfill`: after the first jobs are completed, run again → `github_backfill` with `since` ≈ now − 2 days; no `landed_scan` when `landed_tip_sha` equals head.
- `rename_creates_redirect_alias` (GH-013): mock returns `full_name: "acme/alpha2"` → alias for `https://github.com/acme/alpha`, repo `full_name` and `url_key` updated.
- `forks_create_aliases` (GH-013, GH-014): alpha has fork `alice/alpha` → alias row source `fork`; `resolveRepoUrl("https://github.com/Alice/alpha.git")` returns alpha's id; `resolveRepoUrl("https://github.com/ACME/Alpha")` returns alpha's id without an alias.
- `aliases_not_duplicated` (GH-013): run twice → one alias row per fork.
- `resolve_repo_url_any_across_orgs` (ORG-004): with `acme/alpha` in the default org and `acme/gamma` in a second org (inserted with SQL), `resolveRepoUrlAny` returns each repo with its own org; an unknown URL returns `null`.
- `manual_alias_not_overwritten`: an existing manual alias for `alice/alpha` pointing to beta stays.
- `not_found_deactivates`: `/repositories/1003` → 404 → `active = false`, outcome `done`.
- `ensure_fresh_fetches_missing_sha`: push a new commit to the bare remote; `ensureFresh(need_sha = <new>)` fetches and returns; a non-existent SHA rejects with `AppError` of kind `not_found`.
- `gc_disabled`: `git -C <mirror> config gc.auto` prints `0`.
- `no_token_in_config`: with a template containing `x-access-token:{token}@`, `git -C <mirror> config --get-regexp remote` prints nothing containing `x-access-token`.

E2E (`tests/e2e/test_T23_mirrors.py`):
- `test_T23_install_creates_mirrors`: replay `installation/created.json` → within 30 s three mirrors exist under `MIRROR_ROOT` and each has `refs/heads/main`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs `server/packages/worker/test/repo_sync.int.test.ts`).
- [ ] `task test:e2e -- -k T23` exits 0.
- [ ] After the e2e run, `git -C $MIRROR_ROOT/<alpha repo id>.git for-each-ref refs/pull` lists every PR head pushed in the fixtures.
- [ ] `grep -r "x-access-token" $MIRROR_ROOT/*/config` prints nothing (exit code 1).
- [ ] `task fmt` and `task lint` exit 0; 09 §9 checklist.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Landed scan and classification (T24), backfill contents (T26), the admin page for aliases (T40), mirror disk-usage monitoring (T42, T43), the daily schedule itself (T05).

## Hand-off notes
- `mirrors.ensureFresh` (`@gitai/worker`) is the only way other jobs get a mirror (T24, T28, T33, T34).
- `repos.landed_tip_sha` is created here (migration `2301`); T24 writes it.
- `ZERO_SHA` is the "no previous tip" value in `landed_scan` payloads.
- `resolveRepoUrl` and `resolveRepoUrlAny` SQL is above; T16, T17 and T18 use the `_any` form in the api to map `repo_url` to `(repo_id, org_id)` (09 §10 G36 item 11).
- `worker/src/index.ts` got one line `export * from "./mirrors.js";`.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Mirror API surface.** 09 §5.5 lists only `openOrClone`, `fetch`, `revListNew`, `firstParentChain`, `commitInfo`, `addedLines`, `combinedAddedLines`, `netAddedLines`, `blame`, `mergeBase`, `isAncestor`, `worktreeClone`. This task also needs `Mirror.open(root, repo_id): Mirror | null` (no network), `hasCommit(sha)`, `resolve(rev)`, `git(args)` and the `DEFAULT_REFSPECS` constant, which 09 §10 D7 and the Rust T07 provide (camelCase here). Suggested default: T07's TypeScript port exports them exactly so (`resolve` returns `string | null`). If it does not, record the gap.
- **Per-job timeout.** The Rust job overrode `timeout()` to 30 minutes. 09 §5.9 and §6.1 define no per-handler timeout field. Suggested default: T05's registry accepts an optional `timeout_ms` on `JobHandler`; until it exists, the runtime default applies and the job remains safe to re-run.
- **`jobs.defaultBackoffMs`** is T05's helper (30 s x 2^attempt, capped at 1 h, in milliseconds); name assumed.
