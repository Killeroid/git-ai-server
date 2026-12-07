# T05 — Job queue, worker runtime, schedules, stubs for every job kind

> Incorporates 09 §10 amendments: A1, A2, A4, A5, A7, D6, E1, G2, G8, G9, G10, G22, G24, G34, G36, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).
> TypeScript edition: read 09 §5.0 (Rust-to-TypeScript mapping), §5.9 (worker types), §6.1 (queue API) and §10.0 before this file. Behaviour is unchanged from the Rust-era task; only the spelling is TypeScript.

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 3 |
| Size | M |
| Depends on | T04 |
| Blocks | T14, T18, T22, T30, T41 |
| Implements | PLT-001, PLT-002, PLT-003, PLT-004, PLT-005, PLT-006 (partly: `requeueExpiredParked`; the sweep that calls it is T24), PLT-007 (partly: registry and stubs; each kind's behaviour is its owner's), PLT-008, PLT-009 (partly: queue functions and the worker's test-clock sync), NFR-020 (partly: job log fields), NFR-007 (partly: job dedupe and the `rerun_requested` rule; each job owner proves its own handler idempotent), FCT-001 (partly: the `facts_sync` schedule row; the job is T30), PLT-013 (partly: the worker's `main` exits non-zero on a config error) |
| Branch | `task/T05-job-queue-worker` |

**Goal:** Build the Postgres job queue (`jobs` in `@gitai/core`) and the `@gitai/worker` process that claims and runs jobs with retries, parking, deadlines and schedules, and register a stub handler for every job kind (31 in 09 §6.2, plus the two added by 09 §10 G40) so each owner replaces only its own file.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0 (includes `server/packages/core/test/jobs.int.test.ts` and `server/packages/worker/test/runtime.int.test.ts`), `pnpm --filter @gitai/core test` exits 0, and `ls server/packages/worker/src/jobs/*.ts | grep -v index.ts | wc -l` prints `33` (see "TypeScript notes and open questions", item 1, for 31 versus 33).

## Goal
Build the Postgres-backed job queue (`jobs` in `@gitai/core`) and the worker process (`@gitai/worker`) that claims and runs jobs, handles retries, parking and deadlines, runs periodic schedules, and survives crashes. Create a **stub handler for every job kind** in 09 §6.2 plus the two kinds added by 09 §10 G40 (the 31 of §6.2 already include the two added by 09 §10 E1 and the five added by 09 §10 G36 item 5), registered and returning "not implemented", so each owning task only replaces its own file. Also create the placeholder modules other worker tasks own: `github` (T22), `attribution` (T24) and `production` (T38, 09 §10 D6 and G9). In `APP_ENV=test`, keep the worker's clock in step with the api's test clock so tests can move time for both processes.

## Read first
- SPECS.md §24 (PLT-001 to PLT-009), §22 NFR-020.
- `docs/09-build-contracts.md` §5.0 (mapping), §5.1 (`Stores`, `Clock`, `Config`, `db.withOrg`, `db.withPlatform`), §5.7 (GitHub client type referenced by `JobCtx`), §5.9 (job handler pattern), §6 (all of it), §9, §10 A2, A4, A5, D6, E1, G22, TS1 to TS9.
- `docs/tasks/T04-schemas-migrations.md` — the `jobs` and `job_schedules` tables (columns `deadline_passed`, `rerun_requested`, `locked_at`, `locked_by`, `finished_at` exist for you) and the `settings` table. The seeded migration is `server/migrations/postgres/0401_init.sql`.
- `docs/03-architecture.md` §2 "worker".

## Context
- One Postgres table `jobs` is the queue. Workers claim with `SELECT … FOR UPDATE SKIP LOCKED`, so several worker processes can run safely.
- **Row-level security applies to `jobs` and `job_schedules`** (seeded policy: `org_id IS NULL OR org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all'`). The runtime login is not the table owner, so every queue statement must run inside `db.withOrg(stores, org, …)` or `db.withPlatform(stores, …)`; outside them an org's job rows are invisible and an INSERT for an org is refused. Consequently `enqueue` and `wake` are always called with a `Tx` from one of those helpers (callers inside a route or job already have one). The worker-side functions (`claim`, `complete`, `release`, `reclaimStaleRunning`) open `withPlatform` themselves.
- **Dedupe**: a partial unique index allows only one *active* (`queued`/`running`/`parked`) job per `(org_id, dedupe_key)`. Enqueueing a duplicate is a no-op. Problem: if the existing job is already `running`, new information arriving now (for example a note that changed) would be lost. So when an enqueue hits a `running` duplicate, set `rerun_requested = true` on it; when it finishes `done`, it is re-queued once more.
- **Parking**: a job that waits for something (for example `reconcile_merge` waiting for a client's note) returns `{ kind: "park", waiting_on: "note:<sha>", deadline }`. `wake(..., "note:<sha>", ...)` (called when the note arrives) re-queues it. If the deadline passes first, the sweep (T24) calls `requeueExpiredParked`, which re-queues it with `deadline_passed = true`, and the handler then treats missing data as final.
- **Time** comes from `stores.clock.now()` (T03), never `new Date()`, `Date.now()` or SQL `now()` in queue logic, so e2e tests can move time (`POST /v1/test/clock`). The queue functions take an explicit `now: Date` argument (09 §10 A2, TS6).
- **Test clock across processes**: `stores.test_clock` (T03) is an in-memory clock in each process. The api's `POST /v1/test/clock` (T08) sets the api's clock **and** writes the value to Postgres (`deployment_settings` row, key `test.clock_now`, value an RFC 3339 string or JSON `null`; 09 §10 G36 item 4). In `APP_ENV=test` the worker reads that row before every claim and before every scheduler tick and copies it into its own `stores.test_clock`, so any job claimed after the api has answered the POST sees the new time (PLT-010 acceptance 1). This row is never read outside `APP_ENV=test`.
- `JobCtx` needs a GitHub client, but the real client is built by T22 (wave 4). You create a placeholder `GithubClient` class in `@gitai/worker` `github` with a factory `createGithubClient(config, clock)`; T22 replaces the module keeping that export (09 §5.7 gives its final shape; the placeholder only has to satisfy `JobCtx`).
- Package names: `@gitai/core` and `@gitai/worker` (09 §10 A1, TS2). Commands run through pnpm from the repo root (09 §5.0).
- **Concurrency model (TS8).** One Node process, async I/O; `WORKER_CONCURRENCY` jobs are in flight at once (default 4) as async tasks. No worker threads. Handlers must await their I/O; native and subprocess calls are awaited and never block the event loop, so the claim loop and the schedule timer keep running while jobs execute.

**Multiple orgs (09 §10 G34, D63).** Each job runs inside `db.withOrg(stores, job.org_id, …)`, or `db.withPlatform` when `job.org_id` is null (deployment-level jobs, 09 §10 G36 item 5: `org_remap`, `platform_rollup`, `otel_source_discovery`, `otel_quarantine_replay`, `facts_sync`) — the handler does this itself (09 §5.9); the runtime claims through `withPlatform`. `JobCtx.job.org_id` is `Uuid | null`; `enqueue(db, org: Uuid | null, …)` and `wake(db, org: Uuid | null, …)`; the dedupe index is `UNIQUE NULLS NOT DISTINCT (org_id, dedupe_key) WHERE status IN ('queued','running','parked')` (T04). Scheduled jobs: a `job_schedules` row per org for org jobs (created when an org is created, T47) and one with NULL `org_id` for deployment-level jobs. `enqueue` takes the org explicitly. Test: `job_runs_in_its_org` (a job in org A can't read org B's rows).

**Cost accounting, budgets and export (09 §10 G40, D67).** Register stub handlers for `cost_allocation` and `budget_check` (owner T50) with the dedupe keys in 09 §10 G40 (`costalloc:{org_id}`, `budgetchk:{org_id}`), and seed their per-org schedules (3600 s each). T04's seeded `jobs.kind` CHECK already lists them.

## You own
- `server/packages/core/src/jobs.ts` (replaces T03's placeholder; you may turn it into `jobs/index.ts` + `jobs/payloads.ts`; `index.ts` is the only place `export *` is allowed, 09 §2).
- The `server/packages/worker/` files you create in the Steps: `package.json`, `tsconfig.json`, `vitest.config.ts` (if T01's workspace skeleton already created any of them, adopt and complete them), `src/index.ts`, `src/main.ts`, `src/runtime.ts`, `src/scheduler.ts`, `src/jobs/index.ts`, `src/jobs/types.ts`, `src/jobs/<kind>.ts` (one stub per kind, snake_case file names, 09 §2), `src/github/index.ts`, `src/attribution.ts`, `src/production.ts`.
- `server/packages/core/test/jobs.int.test.ts`, `server/packages/core/src/jobs/payloads.test.ts` (unit), `server/packages/worker/test/runtime.int.test.ts`.

After this task merges, these files pass to their owners: every `src/jobs/<kind>.ts` → the owner in the stub table (step 4); `src/github/` → T22; `src/attribution.ts` → T24; `src/production.ts` → T38. Later tasks may add new modules and test files under `server/packages/worker/` (for example T23's `src/mirrors.ts`, T33's `src/reconcile/`) and single registration lines in `src/index.ts` and `src/jobs/index.ts` (09 §10 A4). You keep `runtime.ts`, `scheduler.ts`, `main.ts` and `jobs/index.ts`.

## Interfaces you provide
### In `@gitai/core` `jobs` (09 §6.1)
```ts
export const JOB_KINDS = ["repo_sync", "github_backfill", "push_record", "landed_scan", "attribution_fact", "note_arrived",
  "pr_upsert", "review_upsert", "review_comment_upsert", "comment_attribution", "check_upsert", "deployment_upsert",
  "production_mark", "identity_sync", "reconcile_sync", "reconcile_merge", "pr_snapshot", "pr_final", "facts_sync", "sweep",
  "otel_quarantine_replay", "otel_source_discovery", "person_erasure", "retention_enforce", "pr_attribution_render", "seat_sync",
  "org_remap", "platform_rollup", "pending_release", "pending_purge", "join_request_expiry",   // last five: 09 §10 G36 item 5
  "cost_allocation", "budget_check"] as const;                                                  // 09 §10 G40 item 9
export type JobKind = (typeof JOB_KINDS)[number];                       // the string-literal union is generated from the one const array
export function isJobKind(s: string): s is JobKind;                      // inverse of the union; unknown string → false

export interface NewJob { kind: JobKind; payload: JsonValue; dedupe_key?: string | null; run_after?: Date | null; priority?: number }   // priority default 0; higher runs first

export type JobOutcome =                                                  // re-exported by @gitai/worker (09 §6.1 lists it there)
  | { kind: "done" }
  | { kind: "retry"; after_ms: number; reason: string }
  | { kind: "park"; waiting_on: string; deadline: Date }
  | { kind: "fail"; reason: string };

export interface ClaimedJob { id: Uuid; org_id: Uuid | null /* null = deployment-level, 09 §10 G36 item 5 */; kind: JobKind; payload: JsonValue;
                              attempts: number; max_attempts: number; deadline_passed: boolean;
                              lock_token: string }                        // "<worker_id>:<uuid>", unique per claim; stored in jobs.locked_by

export function enqueue(db: Db, org: Uuid | null /* null = deployment-level job */, job: NewJob, now: Date): Promise<Uuid | null>;
export function wake(db: Db, org: Uuid | null, waiting_on: string, now: Date): Promise<number>;
export function claim(stores: Pick<Stores, "pg">, worker_id: string, now: Date): Promise<ClaimedJob | null>;   // claims across all orgs inside withPlatform (09 §10 G36 item 5)
export function complete(stores: Pick<Stores, "pg" | "log">, job: ClaimedJob, outcome: JobOutcome, now: Date): Promise<number>;   // returns rows changed (0 = stale claim)
export function release(stores: Pick<Stores, "pg">, job: ClaimedJob): Promise<number>;                         // shutdown: back to queued, no attempt counted
export function requeueExpiredParked(db: Db, org: Uuid, now: Date): Promise<number>;                           // called by T24's sweep, inside withOrg(org)
export function reclaimStaleRunning(stores: Pick<Stores, "pg">, stale_after_ms: number, now: Date): Promise<number>;   // staleness by wall clock; `now` only for finished_at
export function defaultBackoffMs(attempt: number): number;                                                      // 30 s × 2^attempt, capped at 3 600 000 ms
export function parsePayload<T>(schema: ZodType<T>, payload: JsonValue): T;                                     // bad payload → AppError.invalidRequest
export const PARK_RECHECK_MS = 900_000;
```
09 §6.1 shows `enqueue(db, org, job, now)` with `db: Db` (a `Kysely` or a `Tx`, 09 §10 G22 item 1). `enqueue` and `wake` run more than one statement; when given a plain `Kysely` (not a transaction) they wrap their statements in `db.transaction()` so all statements share one connection, and when given a `Tx` they use it directly (so the job is part of the caller's transaction and rolls back with it). Under the runtime login's RLS (see Context) production callers pass a `Tx` from `withOrg` or `withPlatform`.

**Typed payloads and constructors** (`@gitai/core` `jobs`, file `jobs/payloads.ts`), one per row of 09 §6.2, §10 E1 and §10 G40. Each payload has a zod schema (`repoSyncPayload`, `deliveryRefPayload`, …) and a constructor on the exported object `newJob` (`newJob.repoSync(repo_id)`; camelCase per 09 §5.0, payload property names stay snake_case). Every enqueuer must use these constructors so payload shapes and dedupe keys are identical everywhere:

| Constructor | Payload (zod object; TypeScript type) | Dedupe key |
|---|---|---|
| `newJob.repoSync(repo_id)` | `{ repo_id: Uuid }` | `repo_sync:{repo_id}` |
| `newJob.githubBackfill(repo_id, since)` | `{ repo_id: Uuid, since: string }` (RFC 3339; the argument is a `Date`, serialised with `toISOString()`) | `backfill:{repo_id}` |
| `newJob.pushRecord(delivery_id)` | `DeliveryRef = { delivery_id: string }` | `delivery:{delivery_id}` |
| `newJob.landedScan(repo_id, before_sha, after_sha, push_id)` | `{ repo_id, before_sha: string, after_sha: string, push_id: Uuid or null }` | `landed:{repo_id}:{after_sha}` |
| `newJob.attributionFact(repo_id, commit_sha)` | `{ repo_id, commit_sha }` | `attr:{repo_id}:{commit_sha}` |
| `newJob.noteArrived(commit_sha)` | `{ commit_sha }` | `note:{commit_sha}` |
| `newJob.prUpsert(delivery_id)` | `DeliveryRef` | `delivery:{delivery_id}` |
| `newJob.reviewUpsert(delivery_id)` | `DeliveryRef` | `delivery:{delivery_id}` |
| `newJob.reviewCommentUpsert(delivery_id)` | `DeliveryRef` | `delivery:{delivery_id}` |
| `newJob.commentAttribution(comment_id)` | `{ comment_id: number }` (GitHub comment id, 09 §10 D4; fits 2^53, 09 §5.0) | `cattr:{comment_id}` |
| `newJob.checkUpsert(delivery_id)` | `DeliveryRef` | `delivery:{delivery_id}` |
| `newJob.deploymentUpsert(delivery_id)` | `DeliveryRef` | `delivery:{delivery_id}` |
| `newJob.productionMark(repo_id, deployment_id)` | `{ repo_id, deployment_id: Uuid }` | `prod:{deployment_id}` |
| `newJob.identitySync(scope)` | `{ scope: "saml" or "commit_correlation" or "all" }` | `identity:{scope}` |
| `newJob.reconcileSync(pr_id, previous_head_sha, head_sha)` | `{ pr_id, previous_head_sha, head_sha }` | `rsync:{pr_id}:{head_sha}` |
| `newJob.reconcileMerge(pr_id)` | `{ pr_id }` | `rmerge:{pr_id}` |
| `newJob.prSnapshot(pr_id, head_sha)` | `{ pr_id, head_sha }` | `snap:{pr_id}:{head_sha}` |
| `newJob.prFinal(pr_id)` | `{ pr_id }` | `final:{pr_id}` |
| `newJob.factsSync()` | `{}` | `facts_sync` |
| `newJob.sweep()` | `{}` | `sweep` |
| `newJob.otelQuarantineReplay(service_name)` | `{ service_name }` | `oqr:{service_name}` |
| `newJob.otelSourceDiscovery()` | `{}` | `osd` |
| `newJob.personErasure(erasure_request_id)` | `{ erasure_request_id: Uuid }` | `erase:{erasure_request_id}` |
| `newJob.retentionEnforce()` | `{}` | `retention` |
| `newJob.prAttributionRender(pr_id, head_sha)` | `{ pr_id, head_sha }` | `pra:{pr_id}:{head_sha}` |
| `newJob.seatSync()` | `{}` | `seat_sync` |
| `newJob.orgRemap(installation_id, to_org)` | `{ installation_id: Uuid, to_org: Uuid }` | `remap:{installation_id}` |
| `newJob.platformRollup()` | `{}` | `platform_rollup` |
| `newJob.pendingRelease(join_request_id)` | `JoinRequestRef = { join_request_id: Uuid }` | `prel:{join_request_id}` |
| `newJob.pendingPurge(join_request_id)` | `JoinRequestRef` | `ppur:{join_request_id}` |
| `newJob.joinRequestExpiry(org_id)` | `{}` (the org is the job's `org_id`) | `jrexp:{org_id}` |
| `newJob.costAllocation(org_id)` | `{}` (09 §10 G40 item 2) | `costalloc:{org_id}` |
| `newJob.budgetCheck(org_id)` | `{}` (09 §10 G40 item 4) | `budgetchk:{org_id}` |

Note: the six `delivery:` kinds share a key prefix but a delivery maps to exactly one kind (09 §6.3), so they never collide.

### In `@gitai/worker` (09 §5.9, §6.1)
```ts
// src/jobs/types.ts
export type { JobOutcome } from "@gitai/core";
export interface JobCtx { stores: Stores; job: { id: Uuid; org_id: Uuid | null /* 09 §10 G36 item 5, G39 */; kind: JobKind }; attempt: number; deadline_passed: boolean;
                          github: GithubClient; mirrors_root: string; log: Logger /* pino child with org_id and job_id */;
                          signal: AbortSignal /* aborted on timeout or shutdown; see TypeScript notes */ }
export interface JobHandler { kind: JobKind; timeout_ms?: number /* default 600_000 */; run(ctx: JobCtx, payload: JsonValue): Promise<JobOutcome> }

// src/jobs/index.ts
export const registry: readonly JobHandler[];                          // one per JOB_KINDS member (a stub file exports `handler`)

// src/runtime.ts
export interface RuntimeOptions { concurrency: number; worker_id: string; poll_interval_ms: number; stale_after_ms: number; signal: AbortSignal /* shutdown */ }
export function runWorker(stores: Stores, github: GithubClient, opts: RuntimeOptions, handlers?: readonly JobHandler[]): Promise<void>;   // resolves after graceful shutdown; `handlers` defaults to `registry` (tests pass fakes)

// src/production.ts   (placeholder; T38 replaces the body of onPush and keeps the signature, 09 §10 G9)
export function onPush(stores: Stores, org: Uuid, repo_id: Uuid, push_id: Uuid): Promise<Uuid | null>;   // returns null
```
`JobCtx` and `JobHandler` live in the worker package (09 §10 A2) because `JobCtx` holds the worker-only `GithubClient`. The queue functions and payloads are in `@gitai/core` so the api can enqueue. `JobOutcome` is defined in `@gitai/core` (the queue's `complete` needs it and core cannot import the worker) and re-exported from `@gitai/worker`.

## Interfaces you consume
- `@gitai/core`: `Stores`, `Config`, `ConfigError`, `loadConfig`, `connectStores`, `AppError`, `newId`, `Clock`, `TestClock`, `db.withOrg`, `db.withPlatform`, `JsonValue`, `Uuid`, `Db`, `Tx` (T03; 09 §5.1): `config.worker_concurrency` (default 4), `config.mirror_root`, `config.default_org_id` (seeding only; jobs carry `org_id`, 09 §10 G34), `stores.test_clock: TestClock | null` with `set(Date | null)` (non-null only when `APP_ENV=test`), `stores.log` (pino), `stores.pool` (for `LISTEN` only). The names of the config properties are those in 09 §7 as parsed by T03; if a property name differs, use T03's and note it in the hand-off.
- Tables `jobs`, `job_schedules`, `repos`, `deployment_settings` (T04). T04's `jobs.kind` CHECK must list every kind in `JOB_KINDS`; the seeded `0401_init.sql` does (33 kinds). If it doesn't when you start, stop and report it to T04; don't work around it.
- Seeded Rust-era artefacts: none for this task. The compose files in `deploy/compose/` already start a `worker` service with command `gitai-worker`; make `@gitai/worker`'s `package.json` `bin` field expose `gitai-worker` → `dist/main.js` so that command works once T02's image build is adapted (T02 owns the image; record any gap in the hand-off).

## Steps
1. **Queue SQL** in `core/src/jobs.ts` (Kysely with the `sql` template tag; parameters are always bound, never concatenated):
   - `enqueue`:
     ```sql
     INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, priority, run_after, created_at)
     VALUES ($1,$2,$3,$4,$5,'queued',$6,$7,$8)
     ON CONFLICT (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running','parked')
     DO NOTHING RETURNING id
     ```
     `id` = `newId()`, `run_after` = `job.run_after ?? now`, `created_at` = `now`, `priority` = `job.priority ?? 0`, payload bound as jsonb (`JSON.stringify` with a `::jsonb` cast). Run every statement on one connection (`db.transaction().execute(...)` when `db` is not already a `Tx`). If nothing is returned and a dedupe key is set: `UPDATE jobs SET rerun_requested = true WHERE org_id IS NOT DISTINCT FROM $1 AND dedupe_key=$2 AND status='running'` (the org may be NULL, 09 §10 G39). If that also changes 0 rows **and** no `queued`/`parked` row with the key exists, the running job finished between the two statements: repeat the INSERT (at most 3 rounds, then return `null`). Otherwise return `null`. After a successful insert, run `SELECT pg_notify('gitai_jobs', $kind)`.
   - `claim` (inside `withPlatform`):
     ```sql
     UPDATE jobs SET status='running', locked_at=clock_timestamp(), locked_by=$2
     WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_after <= $3
                 ORDER BY priority DESC, run_after, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING id, org_id, kind, payload, attempts, max_attempts, deadline_passed
     ```
     `$2` is the claim's `lock_token` = `` `${worker_id}:${newId()}` ``, returned in `ClaimedJob`. `locked_at` is wall-clock time on purpose: it only measures whether the worker is alive, and a test-clock jump of 25 hours must not make every running job look stale. This is the one queue timestamp not taken from `now`. The handler then runs inside `withOrg(org_id)`, or `withPlatform` when `org_id` is NULL (the handler does it, 09 §5.9).
     If the returned `kind` is not a `JobKind` (`isJobKind` false), set that row `status='failed', last_error='unknown kind: <kind>', finished_at=$3` (helper `failUnknownKind(stores, id, kind, now)`, exported for the test) and claim again.
   - `complete` by outcome (inside `withPlatform`):
     - `done`: if `rerun_requested` → `status='queued', rerun_requested=false, run_after=$now, locked_at=NULL, locked_by=NULL`; else `status='done', finished_at=$now`.
     - `retry {after_ms, reason}`: `attempts = attempts + 1`; if the new `attempts` ≥ `max_attempts` → `status='failed', finished_at=$now, last_error=reason`; else `status='queued', run_after=$now + after_ms, last_error=reason, locked_at=NULL, locked_by=NULL`. `rerun_requested` is left as it is.
     - `park {waiting_on, deadline}`: if `rerun_requested` → treat as `done` with rerun (the new information may be what the job waits for). Else `status='parked', waiting_on, deadline, deadline_passed=false, run_after=$now + PARK_RECHECK_MS, locked_at=NULL, locked_by=NULL`.
     - `fail {reason}`: if `rerun_requested` → `status='queued', rerun_requested=false, run_after=$now, last_error=reason, locked_at=NULL, locked_by=NULL` (one more try with the new input); else `status='failed', last_error=reason, finished_at=$now`.
     Every `complete` statement includes `WHERE id=$id AND status='running' AND locked_by=$lock_token`. A job that was reclaimed and claimed again has a new token, so a late finish from the first claim changes nothing. Log a warning (`stores.log.warn`) if 0 rows changed, and return the row count.
   - `release` (shutdown only): `UPDATE jobs SET status='queued', locked_at=NULL, locked_by=NULL WHERE id=$id AND status='running' AND locked_by=$lock_token`. Attempts are not counted.
   - `wake`: `UPDATE jobs SET status='queued', run_after=$now, waiting_on=NULL WHERE org_id IS NOT DISTINCT FROM $1 AND status='parked' AND waiting_on=$2` (callers fan a note's wake out to every org that has the commit, 09 §10 G36 item 9); then `pg_notify` if > 0 rows; returns the count.
   - `requeueExpiredParked`: `UPDATE jobs SET status='queued', deadline_passed=(deadline <= $now), waiting_on=NULL, run_after=$now WHERE org_id=$1 AND status='parked' AND (deadline <= $now OR run_after <= $now)`. The second condition is the park re-check: a `wake` that ran while the job was still `running` (between the handler's check and `complete` with `park`) finds nothing to wake, so every parked job is re-run at least every `PARK_RECHECK_MS` plus one sweep interval. The handler then checks again and parks again if it must.
   - `reclaimStaleRunning` (inside `withPlatform`, all orgs, including NULL-org jobs, 09 §10 G39): `UPDATE jobs SET status = CASE WHEN attempts + 1 >= max_attempts THEN 'failed' ELSE 'queued' END, finished_at = CASE WHEN attempts + 1 >= max_attempts THEN $now ELSE NULL END, attempts=attempts+1, last_error='worker lost', locked_at=NULL, locked_by=NULL WHERE status='running' AND locked_at < clock_timestamp() - make_interval(secs => $stale_seconds)`, with `$stale_seconds = stale_after_ms / 1000`. A job that kills its worker every time therefore stops after `max_attempts`.
   - `parsePayload(schema, payload)`: `schema.safeParse(payload)`; failure → `AppError.invalidRequest(<zod message>)`. (A job handler that gets this error returns `{ kind: "fail", reason }`, 09 §5.9.)
   - `defaultBackoffMs(attempt)` = `min(30_000 * 2 ** attempt, 3_600_000)`.
2. **Payloads and constructors** exactly as the table, in `core/src/jobs/payloads.ts`. Write the unit test `constructors_dedupe_keys` first (one assertion per constructor), then the code.
3. **Worker package layout** (`server/packages/worker/`):
   ```
   package.json        name @gitai/worker, "type": "module", bin { "gitai-worker": "dist/main.js" }, dependency @gitai/core (workspace), scripts build/test as in 09 §8
   src/index.ts        export { runWorker } from "./runtime.js"; export type { RuntimeOptions } from "./runtime.js";
                       export type { JobCtx, JobHandler, JobOutcome } from "./jobs/types.js"; export { registry } from "./jobs/index.js";
                       (registration lines only; other tasks may add `export { x } from "./x.js"`)
   src/main.ts         loadConfig() (on ConfigError: write it to stderr and exit with status 1, 09 §10 G10; no console.*)
                       → connectStores(config) → createGithubClient(config, stores.clock)
                       → runWorker(stores, github, { concurrency: config.worker_concurrency, worker_id: `${hostname()}-${process.pid}`,
                         poll_interval_ms: 1000, stale_after_ms: 35 * 60_000, signal: <AbortController signal aborted on SIGTERM/SIGINT> })
                       → stores.close(); exit 0. Any other startup error: log it (no secrets) and exit 1.
   src/runtime.ts      claim loop, outcome handling, thrown handlers, timeouts, shutdown, test-clock sync, maintenance
   src/scheduler.ts    schedule seeding and ticking
   src/jobs/types.ts   JobCtx, JobHandler, re-export of JobOutcome
   src/jobs/index.ts   `export const registry` built from the 33 imports
   src/jobs/<kind>.ts  one stub per kind (file name = the kind, snake_case, e.g. review_comment_upsert.ts)
   src/github/index.ts placeholder for T22
   src/attribution.ts  placeholder for T24
   src/production.ts   placeholder for T38
   ```
4. **Stub handler** (identical in each of the 33 files, with the kind and owner changed):
   ```ts
   // Stub. Owned by T23 (see 09 §6.2). Replace this file; keep `export const handler: JobHandler`.
   import type { JobHandler } from "./types.js";
   export const handler: JobHandler = {
     kind: "repo_sync",
     async run() {
       return { kind: "fail", reason: "not implemented: repo_sync (owner T23)" };
     },
   };
   ```
   Owners (09 §6.2, §10 E1, §10 G36 item 5 and §10 G40):

   | Kind | Owner | Kind | Owner |
   |---|---|---|---|
   | `repo_sync` | T23 | `identity_sync` | T27 |
   | `github_backfill` | T26 | `reconcile_sync` | T33 |
   | `push_record` | T25 | `reconcile_merge` | T33 |
   | `landed_scan` | T24 | `pr_snapshot` | T34 |
   | `attribution_fact` | T24 | `pr_final` | T34 |
   | `note_arrived` | T24 | `facts_sync` | T30 |
   | `pr_upsert` | T25 | `sweep` | T24 |
   | `review_upsert` | T25 | `otel_quarantine_replay` | T18 |
   | `review_comment_upsert` | T25 | `otel_source_discovery` | T18 |
   | `comment_attribution` | T28 | `person_erasure` | T41 |
   | `check_upsert` | T25 | `retention_enforce` | T41 |
   | `deployment_upsert` | T25 | `pr_attribution_render` | T36 |
   | `production_mark` | T29 | `seat_sync` | T39 |
   | `org_remap` | T47 | `platform_rollup` | T47 |
   | `pending_release` | T48 | `pending_purge` | T48 |
   | `join_request_expiry` | T48 | `cost_allocation` | T50 |
   | `budget_check` | T50 | | |

   `jobs/index.ts`: `import { handler as repoSync } from "./repo_sync.js"; …` and `export const registry: readonly JobHandler[] = [repoSync, …]` with all 33. Importing `isJobKind`-checked kinds from `@gitai/core` keeps the registry and `JOB_KINDS` in step; the test `registry_is_exhaustive` enforces it.
5. **Placeholders**:
   - `src/github/index.ts`:
     ```ts
     // Placeholder. Owned by T22. Replace this module; keep `createGithubClient`.
     import type { Clock, Config } from "@gitai/core";
     export class GithubClient { /* T22 fills in 09 §5.7 */ }
     export function createGithubClient(_config: Config, _clock: Clock): GithubClient { return new GithubClient(); }   // T22 makes token expiry follow this clock
     ```
     `main.ts` calls it, so T22 may change what it throws.
   - `src/attribution.ts`: `// Placeholder. Owned by T24.` plus an empty export (`export {};`).
   - `src/production.ts`:
     ```ts
     // Placeholder. Owned by T38 (09 §10 G9). Replace the body of onPush; keep the signature.
     import type { Stores, Uuid } from "@gitai/core";
     export async function onPush(_stores: Stores, _org: Uuid, _repo_id: Uuid, _push_id: Uuid): Promise<Uuid | null> { return null; }
     ```
6. **Runtime** (`runWorker`):
   - Build a `Map<JobKind, JobHandler>` from `handlers`; throw at startup (an error naming the missing kinds, logged first) if any `JOB_KINDS` member is missing.
   - **Test-clock sync** (only when `stores.test_clock` is non-null, i.e. `APP_ENV=test`): `syncTestClock(stores)` runs `SELECT value FROM deployment_settings WHERE key='test.clock_now'` (inside `withPlatform`); no row or JSON `null` → `test_clock.set(null)`; an RFC 3339 string → `test_clock.set(new Date(string))`. Call it before every `claim` and at the start of every scheduler tick.
   - **Clock moved backwards** (test only): `syncTestClock` remembers the previous `stores.clock.now()`. If the new value is earlier by more than 5 s (the `clock` fixture resets to real time after a test that moved it forward), run, inside `withPlatform` and across all orgs (09 §10 G39), `UPDATE job_schedules SET next_run_at = $now WHERE next_run_at > $now` and `UPDATE jobs SET run_after = $now WHERE status IN ('queued','parked') AND run_after > $now`. Without this, a test that advanced the clock 25 hours leaves every schedule and retry 25 hours in the future for the tests after it.
   - Start `concurrency` claim loops (async functions started together with `Promise.all`; not threads). Each loop, until `signal` aborts: `syncTestClock` (test only); `claim(stores, worker_id, stores.clock.now())`; if none, wait for either a `LISTEN gitai_jobs` notification (one dedicated client taken from `stores.pool`, notifications fan out through a small in-process wake-up promise) or `poll_interval_ms`, whichever comes first; if claimed, build the `JobCtx` (pino child logger with `org_id` (the string `"platform"` for a NULL org, 09 §10 G34 item 15), `job_id`, `kind`, `attempt`) and run `handler.run(ctx, payload)` raced against a timer of `handler.timeout_ms ?? 600_000`:
     - the handler resolves → that outcome;
     - the handler throws or rejects → `{ kind: "retry", after_ms: 60_000, reason: "panic: <error message>" }` (the Rust-era "panic" rule; log the error with its stack at `error` level, never the payload);
     - timeout → abort `ctx.signal` (an `AbortController` per job), wait for the handler promise to settle (bounded: 5 s, then stop waiting and log), then `{ kind: "retry", after_ms: defaultBackoffMs(attempts), reason: "timeout" }`. A JavaScript promise cannot be cancelled from outside, so a handler that ignores `ctx.signal` keeps running beside its own retry; handlers must pass `ctx.signal` to every long wait and I/O call (see TypeScript notes, item 2);
     - then `complete`. The claim loop awaits nothing but its own job, so `concurrency` loops give exactly `concurrency` jobs in flight and the event loop is never blocked by the runtime.
   - Every 60 s: `reclaimStaleRunning(stores, stale_after_ms, now)` and delete finished jobs inside `withPlatform`: `DELETE FROM jobs WHERE status='done' AND finished_at < $now - interval '7 days'`, and `status='failed'` older than 30 days (`$now` is a bound parameter from the clock).
   - Every job's log lines come from the child logger above (NFR-020): JSON with `org_id`, `job_id`, `kind`, `attempt`. Never log payload contents (TS9 redaction paths apply as well).
   - Shutdown (`signal`, aborted by SIGTERM/SIGINT in `main.ts`): stop claiming, wait up to 60 s for in-flight jobs, then abort their `ctx.signal`s and call `release` for each job still running, so a rolling deploy doesn't leave jobs stuck for `stale_after_ms` (35 min). Then close the `LISTEN` client and resolve. SIGTERM therefore drains in-flight jobs.
7. **Scheduler** (`scheduler.ts`), run as one more async task inside `runWorker`:
   - At startup, upsert these rows into `job_schedules` (`ON CONFLICT (org_id, name) DO UPDATE SET interval_seconds = EXCLUDED.interval_seconds`, which works with the seeded `UNIQUE NULLS NOT DISTINCT (org_id, name)`; keep `next_run_at` if the row exists, else `now`; new `id` = `newId()`). Deployment-level rows have NULL `org_id`; per-org rows are seeded for every existing org (T47 creates them for later orgs; 09 §6.4, §10 G39 item 10):

     | name | scope | interval_seconds | action when due |
     |---|---|---|---|
     | `sweep` | per org | 900 | `enqueue(tx, org, newJob.sweep(), now)` |
     | `facts_sync` | deployment | 120 | `enqueue(tx, null, newJob.factsSync(), now)` |
     | `identity_sync` | per org | 86400 | `enqueue(tx, org, newJob.identitySync("all"), now)` |
     | `otel_source_discovery` | deployment | 3600 | `enqueue(tx, null, newJob.otelSourceDiscovery(), now)` |
     | `retention_enforce` | per org | 86400 | `enqueue(tx, org, newJob.retentionEnforce(), now)` |
     | `seat_sync` | per org | 86400 | `enqueue(tx, org, newJob.seatSync(), now)` |
     | `repo_sync_all` | per org | 86400 | for each `repos` row of the org with `archived = false AND active = true` (both columns from T04): `enqueue(tx, org, newJob.repoSync(id), now)` |
     | `platform_rollup` | deployment | 3600 | `enqueue(tx, null, newJob.platformRollup(), now)` (one deployment-level row, NULL `org_id`; 09 §10 G36 item 5) |
     | `join_request_expiry` | per org | 3600 | `enqueue(tx, org, newJob.joinRequestExpiry(org), now)` (one row per org; 09 §10 G36 item 5) |
     | `cost_allocation` | per org | 3600 | `enqueue(tx, org, newJob.costAllocation(org), now)` (09 §10 G40) |
     | `budget_check` | per org | 3600 | `enqueue(tx, org, newJob.budgetCheck(org), now)` (09 §10 G40) |
   - Every 10 s (a `setTimeout` loop, not `setInterval`, so ticks never overlap): `syncTestClock` (test only); then in one `withPlatform` transaction `SELECT id, org_id, name FROM job_schedules WHERE next_run_at <= $now FOR UPDATE SKIP LOCKED`; each row's job is enqueued with its own `org_id` (NULL for deployment-level schedules) using the same `tx`; then `UPDATE … SET last_run_at=$now, next_run_at=$now + make_interval(secs => interval_seconds)`. Two worker replicas therefore never enqueue the same schedule twice (the row lock plus the dedupe key, PLT-008 acceptance 3).
8. Write the tests in "Tests to write" before the code they cover; run them; then implement until they pass.

## Rules and edge cases
- Use `stores.clock.now()` for every timestamp you write; never SQL `now()` and never `new Date()` in queue statements (09 §9 item 3). Exceptions: the `updated_at` trigger, and `locked_at`, which uses `clock_timestamp()` because it measures worker liveness, not business time.
- While a test holds the clock fixed, time does not pass for the queue: a `retry` or a schedule only becomes due when the test moves the clock or resets it. Say this in hand-off notes for T09.
- `complete` must be safe to call once per claim; a second call, or a call from a claim that was reclaimed and claimed again, changes 0 rows (lock token).
- `PARK_RECHECK_MS` (15 min) bounds the delay from a lost wake-up; `deadline` still decides when missing data becomes final.
- A handler must never block the claim loop: the loop only awaits its own job, and the other `concurrency - 1` loops keep claiming.
- Don't add job kinds beyond those in `JOB_KINDS`. The list is closed by 09 §6.2, §10 E1, §10 G36 item 5, §10 G40 and T04's `CHECK` constraint.
- The `delivery:` dedupe prefix is shared by six kinds; the queue only compares strings.
- `test.clock_now` is read only when `APP_ENV=test`. In `dev` and `prod` the worker uses `SystemClock` and never queries that row.
- No non-null assertion, no `any`, no `throw new Error(...)` for an expected failure (throw `AppError`), no floating promises, no `console.*` (09 §9 item 3).

## Tests to write
Case names below are the test titles (`it("<name>", ...)`); put the requirement ID in the title or a comment (09 §8.1). Integration tests create a fresh org id per test (and may use their own Postgres schema, 09 §8.1); the DB is migrated by `task test:integration` before the tests, and the tests connect with the runtime `DATABASE_URL` like the worker does (09 §10 G24). Because of RLS, tests call `enqueue` and `wake` inside `db.withOrg(stores, org, tx => …)` (or `withPlatform` for NULL-org jobs) and read rows back the same way; a test that rolls back throws out of the callback.

`server/packages/core/src/jobs/payloads.test.ts` unit test (`pnpm --filter @gitai/core test`):

| Test | Steps | Expected | Covers |
|---|---|---|---|
| `constructors_dedupe_keys` | call each of the 33 constructors | each dedupe key equals the table exactly; `JOB_KINDS.length === 33`; `isJobKind` is true for every kind and false for `"nope"` | PLT-001, PLT-007 |

`server/packages/core/test/jobs.int.test.ts` (`pnpm --filter @gitai/core exec vitest run test/jobs.int.test.ts`):

| Test | Steps | Expected | Covers |
|---|---|---|---|
| `enqueue_and_claim` | enqueue `sweep()`; claim | returns the job with `kind="sweep"`; status now `running` | PLT-001 |
| `dedupe_active` | enqueue `repoSync(r)` twice | second returns `null`; one row | PLT-001 |
| `dedupe_after_done` | enqueue, claim, complete `done`, enqueue again | a new job is created and its id returned | PLT-001 |
| `rerun_requested_when_running` | enqueue `attributionFact(r,s)`, claim, enqueue again, complete `done` | job back to `queued` with `rerun_requested=false`; one row total | PLT-001 |
| `enqueue_uses_injected_now` | enqueue with `now = 2026-01-01T00:00:00Z`, `run_after = null` | `created_at` and `run_after` equal that time | PLT-009 |
| `priority_order` | enqueue A (priority 0, older), B (priority 5, newer) | claim returns B first | PLT-002 |
| `run_after_respected` | enqueue with `run_after = now+60s`; claim at `now` | `null`; claim at `now+61s` returns the job | PLT-002 |
| `retry_backoff` | claim at T, complete `{kind:"retry", after_ms:30000}` | `status=queued`, `attempts=1`, `run_after=T+30s` | PLT-003 |
| `retry_exhausts` | `max_attempts=10`, `attempts=9`; claim; complete `retry` | `status=failed`; a later claim returns `null` | PLT-003 |
| `default_backoff_values` | `defaultBackoffMs(0)`, `(1)`, `(10)` | 30 000, 60 000, 3 600 000 | PLT-003 |
| `park_and_wake` | complete `{kind:"park", waiting_on:"note:abc", deadline:now+1h}`; `wake("note:def")`; `wake("note:abc")` | first wake returns 0 and the job stays `parked`; second returns 1, job `queued`, `waiting_on` NULL | PLT-005 |
| `deadline_requeue` | park with `deadline=now+1h`; `requeueExpiredParked(now+2h)` | `queued`, `deadline_passed=true`; next claim has `deadline_passed=true` | PLT-006 |
| `park_recheck` | park at `now` with `deadline=now+24h`; `requeueExpiredParked(now+10min)`; `requeueExpiredParked(now+16min)` | first returns 0; second returns 1, job `queued` with `deadline_passed=false` | PLT-005 |
| `park_with_rerun_requeues` | claim `reconcileMerge(p)`; enqueue it again (sets `rerun_requested`); complete `park` | job `queued`, not `parked`; `rerun_requested=false` | PLT-005 |
| `enqueue_in_transaction` | inside `withOrg`: `enqueue(tx, sweep())`; `enqueue(tx, sweep())` again; then throw so the transaction rolls back | second call returns `null`; after rollback no `sweep` row exists (the job is part of the caller's transaction) | PLT-001 |
| `skip_locked_concurrency` | enqueue 200 jobs; 8 concurrent async claimers (`Promise.all`) claim until empty | each job claimed exactly once (collect ids: no duplicates, count 200) | PLT-002 |
| `reclaim_stale` | claim; `reclaimStaleRunning(0, now)` | job `queued` again, `attempts=1`, `last_error='worker lost'` | PLT-003 |
| `reclaim_exhausts` | job with `max_attempts=2`, `attempts=1`; claim; `reclaimStaleRunning(0, now)` | `status=failed` | PLT-003 |
| `reclaim_ignores_test_clock` | claim; `reclaimStaleRunning(35 min, now + 25 h)` | 0 rows; job still `running` | PLT-009 |
| `late_complete_ignored` | claim (A); reclaim; claim again (B); complete A `done` | 0 rows changed; job `running` under B's token; complete B `done` → `done` | PLT-001 |
| `release_on_shutdown` | claim; `release` | `queued`, `attempts` unchanged, `locked_by` NULL | PLT-004 |
| `unknown_kind_fails` | `isJobKind("nope")`; call the helper the claim path uses to fail such a row (`failUnknownKind(stores, id, "nope", now)`) on a job row you inserted | `isJobKind` returns false; the row becomes `failed` with `last_error = 'unknown kind: nope'` (the T04 CHECK constraint prevents such rows in practice; this tests the defensive path; insert the row with the migrate login, or drop the CHECK inside the test's own schema) | PLT-007 |

`server/packages/worker/test/runtime.int.test.ts` (run by `task test:integration`; use fake handlers and the test clock, never `setTimeout` waits for business time, 09 §8.1; short polling with a bounded timeout helper is fine for "eventually" assertions):

| Test | Steps | Expected | Covers |
|---|---|---|---|
| `registry_is_exhaustive` | `registry` kinds vs `JOB_KINDS` | equal sets, 33 entries | PLT-007 |
| `stubs_fail_not_implemented` | run each stub handler directly | `fail` whose reason starts `not implemented:` and names the owner | PLT-007 |
| `runtime_runs_job` | `runWorker` with a test handler for `sweep` returning `done`; enqueue; run for 2 s | job `done` | PLT-002 |
| `runtime_panic_becomes_retry` | test `sweep` handler throws; a test `facts_sync` handler returns `done`; enqueue both | sweep job `queued`, `attempts=1`, `run_after=now+60s`, `last_error` starts `panic:`; facts_sync job `done` | PLT-004 |
| `runtime_timeout_becomes_retry` | handler waits (using `ctx.signal`, for example `timers/promises` `setTimeout(10_000, undefined, { signal })`) longer than its `timeout_ms` (set 100) and sets a flag after the wait | job `queued`, `last_error='timeout'`; the flag is never set (the handler was aborted through `ctx.signal`) | PLT-003 |
| `clock_reset_rewinds_schedules` | APP_ENV=test; write `test.clock_now` = real now + 25 h; wait one tick; write `null`; wait one tick | every `job_schedules.next_run_at` ≤ real now + its interval; `facts_sync` is enqueued again within 2 ticks | PLT-008, PLT-009 |
| `runtime_concurrency_limit` | `concurrency=2`; 5 handlers that each block on a latch | at most 2 jobs are `running` at once | PLT-002 |
| `scheduler_seeds_and_fires` | TestClock at t0; start runtime; set clock to t0+121 s | `job_schedules` has 11 rows (single default org: 3 deployment-level plus 8 per-org) with the intervals in step 7; a `facts_sync` job was enqueued at least twice in total | PLT-008 |
| `scheduler_two_runtimes_one_job` | two runtimes on the same DB and org; a due `sweep` schedule | exactly one `sweep` job enqueued for that due time | PLT-008 |
| `repo_sync_all_enqueues_per_repo` | insert 4 repos (1 archived, 1 `active = false`); trigger `repo_sync_all` | 2 `repo_sync` jobs | PLT-008 |
| `worker_follows_db_test_clock` | APP_ENV=test config; write `deployment_settings` row `test.clock_now = "2026-03-01T00:00:00Z"`; enqueue a `sweep` job whose test handler records `ctx.stores.clock.now()` | recorded time = 2026-03-01T00:00:00Z; after writing `null`, a second run records a time within 5 s of real now | PLT-009 |
| `job_runs_in_its_org` | two orgs A and B each with a row in an org table; a test handler for a job in org A reads that table through `withOrg(ctx.job.org_id)` | it sees A's rows only, never B's | PLT-001 |
| `graceful_shutdown_drains` | one handler that completes after 300 ms; abort the runtime `signal` while it runs | `runWorker` resolves only after the job reached `done`; a second job still `queued` was not claimed | PLT-004 |
| `job_span_fields` | capture the pino output with a test destination while one job runs | the job's log lines are JSON with `org_id`, `job_id`, `kind`, `attempt` | NFR-020 |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `task test:integration` exits 0 and `pnpm --filter @gitai/core test` exits 0.
- [ ] `ls server/packages/worker/src/jobs/*.ts | grep -v -e index.ts -e types.ts | wc -l` prints `33` (31 of 09 §6.2 plus `cost_allocation` and `budget_check`, 09 §10 G40), and `grep -L "Owned by T" server/packages/worker/src/jobs/*.ts | grep -v -e index.ts -e types.ts` prints nothing (every stub names its owner).
- [ ] `server/packages/worker/src/production.ts` exists and `grep -n "export async function onPush" server/packages/worker/src/production.ts` matches the signature in "Interfaces you provide".
- [ ] With the dev stack up (`task stack:up`), `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env logs worker` shows the runtime started with concurrency 4 and 11 schedules seeded (a structured log line carrying those two numbers); after 2 minutes `psql "$DATABASE_URL" -c "select status, last_error from jobs where kind='facts_sync' limit 1"` shows `failed` and `not implemented: facts_sync (owner T30)` (expected until T30 merges).
- [ ] `task fmt` and `task lint` exit 0 (09 §9).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (not retyped or summarised).

## Out of scope
- Any real job logic (owners in step 4), the GitHub client (T22), attribution (T24), production providers (T38).
- The sweep's own work (T24 calls `requeueExpiredParked`).
- Writing the `test.clock_now` row (T08's test clock route does that).

## Hand-off notes
- Every enqueuer must use the `newJob.<kind>()` constructors; never build payloads by hand. Enqueue inside `withOrg` or `withPlatform` (RLS on `jobs`).
- Owners replace `src/jobs/<kind>.ts` and must keep `export const handler: JobHandler`. Set `timeout_ms` if a job may exceed 10 minutes (`reconcile_merge`, `github_backfill`, `repo_sync` should use 30 minutes; keep it below `stale_after_ms` = 35 minutes). Pass `ctx.signal` to every long wait, `fetch` and child process (`signal` option) so a timeout or shutdown really stops the work.
- T22: replace `src/github/index.ts`, keep `createGithubClient(config, clock)`; `main.ts` already passes `stores.clock`.
- T24: the sweep must call `requeueExpiredParked`. It now also re-runs parked jobs every `PARK_RECHECK_MS`; T33's handler must therefore be cheap to re-run while notes are still pending (its gate check comes before the CLI, so it is).
- T09: while a test holds the clock fixed, retries and schedules don't become due; tests that need the next `facts_sync` either advance the clock past 120 s or reset it.
- T38: replace the body of `src/production.ts` `onPush`; don't add a second export of the same name.
- T39: the `seat_sync` schedule row is seeded here (daily); T39 doesn't need its own schedule migration. T50: the `cost_allocation` and `budget_check` schedule rows are seeded here too.
- T02: the compose `worker` service runs `gitai-worker`; decided (09 §10.8 TS13): the compose and Helm command is `node server/packages/worker/dist/main.js`; the package `bin` entry is for local use only.
- T08: the api's `POST /v1/test/clock` must write `deployment_settings` key `test.clock_now` so the worker follows it (see Context).
- The `test.clock_now` row (test only) lives in `deployment_settings` (09 §10 G36 item 4).
- No dependency added beyond 09 §1 (`kysely`, `pg`, `zod`, `pino` come from `@gitai/core`).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **31 versus 33 kinds (09 §6.2 and §10 G40 item 9 versus T04's seed).** 09 §6.2 says "31 kinds in total" and T05 "creates a stub for every kind below". 09 §10 G40 item 9 adds `cost_allocation` and `budget_check` and says "35 in total" (an arithmetic slip: 31 + 2 = 33; the Rust-era T04 hand-off recorded this and seeded `jobs.kind` with 33 kinds in `server/migrations/postgres/0401_init.sql`). T50's task file says it replaces "T05's stubs" for those two. Suggested default (applied in this file): `JOB_KINDS` has 33 members, T05 creates 33 stubs, and seeds their 3600 s per-org schedules, giving 11 schedule rows for a single org instead of the Rust-era 9. If the owner wants strictly 31, drop the two kinds and their schedules here and let T50 add them with a registration line and a `JOB_KINDS` edit.
2. **Timeouts cannot cancel a JavaScript promise.** The Rust-era runtime aborted a timed-out task (`handle.abort()`), which guaranteed the handler stopped. In Node that is only possible cooperatively. Suggested default (applied): `JobCtx` gains `signal: AbortSignal` and `JobHandler` gains optional `timeout_ms` (default 600 000). Both are additive to 09 §5.9 and §6.1, which show neither; they need a 09 §10 amendment (or the integrator's approval) before other tasks rely on them. Without `ctx.signal` the "concurrency limit still holds after a timeout" guarantee (09 §10 G22 item 4) cannot be met.
3. **`JobOutcome` placement.** 09 §6.1 lists `JobOutcome` under `@gitai/worker`, but `complete` (in `@gitai/core`) must accept it and core cannot import the worker. Suggested default (applied): define it in `@gitai/core` and re-export it from `@gitai/worker`, so both spellings of the import work.
4. **RLS and the queue functions.** The Rust-era text called `enqueue(&stores.pg, …)` and `claim(&PgPool, …)` outside any org context, but the seeded RLS policy on `jobs` and `job_schedules` hides or refuses rows outside `withOrg`/`withPlatform` for the (non-owner) runtime login. Suggested default (applied): worker-side functions open `withPlatform` themselves; `enqueue` and `wake` expect a `Tx` from `withOrg` or `withPlatform`.
5. **`worker_concurrency` and other config property names** are those T03 exports from `loadConfig` (09 §5.1 says only "every env var in §7"); adopt T03's spelling.
