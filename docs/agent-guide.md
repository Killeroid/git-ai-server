# Agent guide (reference for AGENTS.md)

Detail that only some tasks need. Read [AGENTS.md](../AGENTS.md) first. This guide doesn't define contracts: [09-build-contracts.md](09-build-contracts.md) does, and §10 of that file overrides everything else.

## Contents
1. [Command translations for older task files](#1-command-translations-for-older-task-files)
2. [Reading your task file](#2-reading-your-task-file)
3. [Job handler pattern](#3-job-handler-pattern)
4. [Route handler variants](#4-route-handler-variants)
5. [Writing tests](#5-writing-tests)
6. [The e2e harness](#6-the-e2e-harness)
7. [Privacy checklist](#7-privacy-checklist)
8. [Attribution and metrics rules](#8-attribution-and-metrics-rules)
9. [Configuration and settings](#9-configuration-and-settings)
10. [Writing hand-off notes](#10-writing-hand-off-notes)
11. [Code style by language](#11-code-style-by-language)
12. [Known inconsistencies in the task files](#12-known-inconsistencies-in-the-task-files)

---

## 1. Command translations for older task files

Some older notes, other docs and the Rust-era hand-offs in `reference-rust-build/` use commands from the Rust build. This table translates them. Use the right-hand column.

| Written in an older note | Run instead | Why |
|---|---|---|
| `cargo test -p api`, `cargo test -p gitai-api` | `pnpm --filter @gitai/api test` (unit and integration), or `pnpm --filter @gitai/api exec vitest run test/t14_notes.int.test.ts -t conformance_1_upload_counts` for one file or one case | Package names are `@gitai/*` (09 §5.0); vitest's `-t` filters by test title |
| `cargo test -p worker`, `core`, `gitops` | `pnpm --filter @gitai/worker test`, `@gitai/core`, `@gitai/gitops` | same |
| `cargo test -p gitai-core --lib` | `pnpm --filter @gitai/core exec vitest run --project unit` | Unit tests are the vitest project `unit` |
| `cargo run -p api`, `cargo run -p gitai-api -- migrate` | `task migrate` (runs `node server/packages/api/dist/main.js migrate`) | Run the built api |
| `cargo build --workspace`, `task build` | `pnpm -r build` (`tsc -b`) from the repo root | No `build` target in T01 |
| `cargo clippy`, `cargo fmt` | `task lint`, `task fmt`. Only `server/packages/native` still uses cargo, and `task lint` and `task fmt` run it | Rust is left only in the native addon |
| `task test -- t14` | `task test`, or for one file the vitest command above with the stores up (AGENTS.md §3) | T01's `test` target doesn't forward arguments |
| `task up` | `task stack:test` (integration and e2e) or `task stack:up` (dev) | T01 names |
| `task down -v` | `task stack:down` (already removes volumes) | T01 names |
| `task otel:validate` | the `docker run … validate` command in T18 step 4 | Only exists if T18 adds it |

Integration tests that need Postgres or ClickHouse read `DATABASE_URL` and `CLICKHOUSE_URL`. `task test:integration` sets them from `deploy/compose/.env.test` and runs `migrate` first. `DATABASE_URL` is the runtime login: it can read and write rows but not create tables or roles (09 §10 G24). A test that needs DDL (creating a scratch database or schema, simulating a migration) connects with `MIGRATE_DATABASE_URL`.

## 2. Reading your task file

- The line after the title may say **"Incorporates 09 §10 amendments: …"**. The task text already applies them; read each one anyway, because 09 §10 wins if anything still disagrees.
- Sections in order: Task card, Goal, Read first, Context, You own, Interfaces you provide, Interfaces you consume, Steps, Rules and edge cases, Tests to write, Definition of done, Out of scope, Hand-off notes. The Task card is a summary (milestone, wave, size, dependencies, requirement IDs, branch, short goal, done-when); the sections below it are the detail.
- The Task card's **"Implements"** row lists the `SPECS.md` IDs you implement ("partly" means another task does the rest; the note says which). Each needs a test that names it.
- **"Interfaces you consume"** says how to fake a dependency that isn't merged. Use exactly that fake.
- **"Out of scope"** is binding. If you find yourself writing code for it, stop.
- Work the **Steps** in order, then make every **Definition of done** item true. If a step conflicts with 09, follow 09 and record the deviation.

## 3. Job handler pattern

Replace the stub file T05 created (`server/packages/worker/src/jobs/<kind>.ts`, snake_case kind names). Keep the exported `handler`; the registry already lists it. Types are in 09 §6.1 and §10 A2, and the worked example is in 09 §5.9:

```ts
// Owned by T24 (09 §6.2). One handler per file, exported as `handler`.
import { z } from "zod";
import { db, enqueue } from "@gitai/core";
import type { JobHandler } from "../jobs/types.js";

const payloadSchema = z.object({ repo_id: z.string().uuid(), commit_sha: z.string() });   // exactly the 09 §6.2 payload

export const handler: JobHandler = {
  kind: "attribution_fact",
  async run(ctx, payload) {
    const parsed = payloadSchema.safeParse(payload);
    if (!parsed.success) return { kind: "fail", reason: "bad payload" };     // permanent: retrying won't help
    const p = parsed.data;
    const now = ctx.stores.clock.now();
    ctx.log.info({ repo_id: p.repo_id, sha: p.commit_sha }, "attribution_fact");   // child logger already carries org_id and job_id
    try {
      await db.withOrg(ctx.stores, ctx.job.org_id, async (tx) => { /* idempotent work, using `now` */ });
      return { kind: "done" };
    } catch (e) {
      return { kind: "retry", after_ms: 60_000, reason: e instanceof Error ? e.message : "error" };
    }
  },
};
```

Rules:
- **Outcomes** (`JobOutcome`, 09 §6.1):
  - `done`: the work is complete. Running again must change nothing.
  - `retry` with `after_ms` and `reason`: a transient failure. Default backoff is `30 s × 2^attempt`, capped at 1 h. A job fails permanently after 10 attempts.
  - `park` with `waiting_on` and `deadline`: waiting for a named event such as `note:<sha>`. The producer calls `wake`; past the deadline, the sweep re-queues the job with `ctx.deadline_passed = true`.
  - `fail` with `reason`: a permanent error, such as a malformed payload.
- **Enqueue:** use `enqueue(tx, org, { kind, payload, dedupe_key, run_after: null, priority: 0 }, now)` with the dedupe key format from 09 §6.2 exactly; pass `null` as `org` for a deployment-level job (09 §10 G36 item 5).
  - A `null` result means a duplicate is already active. That's fine, not an error.
  - If a duplicate is already running, T05 sets `rerun_requested`, so new information isn't lost.
- **GitHub:** a `GhError` with `kind` `rate_limited` becomes `retry` with `after_ms` = `retry_at` minus `now`.
- **Thrown errors** count as `retry` after 60 s (09 §6.1). Don't throw deliberately for an expected failure; return an outcome. Parse the payload with zod and return `fail` on a parse error.
- **New schedules** go in `job_schedules` through T05's runtime (09 §6.4), not your own timer loop.

## 4. Route handler variants

| Route family | Error shape | Principal resolver | Notes |
|---|---|---|---|
| `/worker/*`, `/api/*` (CLI) | `errorShape: "cli"` | `cliPrincipal` (X-API-Key wins, else Bearer) or none where 05 says so | Follow 05 status semantics exactly; batch endpoints return 200 with per-item counts |
| `/v1/*` | `errorShape: "api"` | `webPrincipal` (session cookie + CSRF header on mutations) | Error body `{"error":{"code","message"}}` |
| `/v1/admin/*` | `errorShape: "api"` | `requireOrgAdmin` (09 §10 G36 item 1) | Write an `audit.record` row for every change |
| `/v1/platform/*` | `errorShape: "api"` | `requirePlatform(roles)`; no org header | Write an `audit.record` row with `org` = `null` for every change |
| `/auth/*` | `errorShape: "api"` | none or session | `POST /auth/dev-login` only when `DEV_AUTH=1` |
| `/hooks/github` | `errorShape: "api"` | HMAC `X-Hub-Signature-256` | Store, enqueue, 202 within 1 s; never call GitHub |

Audit an admin reading someone else's data (pattern from T17):

```ts
if (!policy.canReadTranscript(p, owner)) throw new AppError("forbidden", "transcript");
if (principalPersonId(p) !== owner) {
  await audit.record(tx, org, auditActor(p), "transcript.read", sessionKey, { owner });
}
```

Routes are declared through `defineRoute` (09 §5.9). Exact names of the `policy` and `audit` helpers are in 09 §5.1 and §5.2; translate any Rust spelling with 09 §5.0.

## 5. Writing tests

- **Order:** write the tests from your task file's "Tests to write" first, run them, see them fail, then implement.
- **Names:** use the names in the task file. Add the requirement ID in a comment or the name, e.g. `// NOT-004` or `def test_T14_platform_precedence_NOT_004`.
- **Unit tests** (`src/**/*.test.ts` next to the code, vitest project `unit`): no network, no database.
- **Integration tests** live in `server/packages/<pkg>/test/t<NN>_*.int.test.ts` (vitest project `integration`, 09 §8.1). Each test file creates its own org (`newId()`, plus an `orgs` row) and uses unique emails, because `people` and `person_emails` are deployment-level (09 §10 G34 item 2). Where a test needs schema isolation it creates its own Postgres schema `t_<random>` (through `MIGRATE_DATABASE_URL`) and drops it at the end. Files may run in parallel against the shared stores, so never share mutable state through the process.
- **Native tests** (T06 only): `cargo test` in `server/packages/native` for the Rust glue, and vitest tests in `@gitai/compat` that call the built addon against the golden fixtures.
- **Idempotency test** (09 §9 item 4), for every handler and job: run it twice with the same input, snapshot the relevant rows after each run, and assert they're equal (and that no new version, job or fact appeared).
- **Time:** in integration tests, build `Stores` with the test clock and move it with `stores.test_clock.set(...)`. In e2e, use the `clock` fixture. Never `sleep` to wait out a grace period. The worker follows the api's test clock through the `deployment_settings` row `test.clock_now` (09 §10 G2, G36 item 4), so a job claimed after `POST /v1/test/clock` returns sees the new time.
- **Fake HTTP services in tests:** start a small in-process `node:http` server on `127.0.0.1:0` and point the client's base URL at it. No mocking library beyond those in 09 §1 (09 §10 G19).
- **Fake secrets** (keys, tokens) used by tests live under `tests/fixtures/`, which the secret scan allow-lists (09 §10 G5).
- **ClickHouse assertions:** query with `FINAL` (`SELECT … FROM fact_landed_attribution FINAL …`) and wrap in `wait_for(...)`. Inserts are async and `facts_sync` runs every 120 s.
- **Metric tests:** compute the expected value independently from the rows using the formula in `docs/07-metrics.md`, then compare it with the API or Cube value. Counts must match exactly; ratios within 1e-9.
- **Skipping:** only for a dependency that isn't merged, with the reason naming the task (`needs T24`). List each skip in hand-off notes.

## 6. The e2e harness

T09 builds the harness (`tests/e2e/conftest.py`, 09 §8.2). Facts every e2e author needs:
- **Where tests run:**
  - Inside the `e2e-runner` container: repo at `/work`, bare remotes at `/remotes` (shared with the worker), fixtures at `/fixtures`, CA at `/certs/rootCA.pem`.
  - URLs: public `https://gitai.localtest.me`, mock GitHub `http://mock-github:8080`, ClickHouse `http://clickhouse:8123`, Postgres `postgres:5432`.
- **Simulated developers:** `dev_user(email, role, teams, orgs=…, home=…, platform_role=…)` (dev-login body in 09 §10 G36 item 3) gives each developer an isolated `HOME`, git config, the global `url.file:///remotes/.insteadOf https://github.com/`, and a completed `git-ai login`.
  - git-ai reports `repo_url` from the raw `remote.origin.url`, so clones look like `https://github.com/acme/alpha`.
- **Agent edits:** `fake_agent(dev, repo, session_id)` runs `git-ai checkpoint` as Claude Code would. Use it for AI-written lines; plain file writes are human lines.
- **Webhooks:**
  - `github_webhook(event, payload_file, **overrides)` signs and posts a fixture from `tests/fixtures/github/<event>/<name>.json`.
  - Override `before`/`after` SHAs with the real ones from `bare_remote(...).log()`.
- **Mock GitHub:**
  - Add JSON route files under `tests/mock-github/routes/`, or add routes at runtime with the `mock_github` fixture (`POST /_mock/routes`).
  - Don't edit the FastAPI app.
- **Client binary:** the pinned build is the default. `E2E_CLIENT_GITAI_BIN` overrides it for T44's drift job, which also uses the `contract` marker (09 §10 F4). The path must exist inside the container, e.g. `/work/.drift/git-ai` (09 §10 G21).
- **Web UI tests:** Playwright runs with `pnpm -C web test:e2e [path]`; set `PLAYWRIGHT_BASE_URL` to test a running stack (09 §10 G18).
- **Failure artifacts:** on failure, logs go to `tests/e2e/artifacts/<test-name>/`, and CI uploads them.

## 7. Privacy checklist

Run through this list for any code that reads people, sessions, transcripts, OTel or reviews.

- [ ] **Per-person data:** goes through `policy.canViewPerson`. With `per_person_views=false`, members and managers see team-level data only; org admins and platform superusers and analysts see person-level data, audit-logged (D63).
- [ ] **Orgs:** every query runs inside `db.withOrg` or `db.withPlatform`; a test with two orgs shows nothing crosses (09 §10 G34).
- [ ] **Teams below `min_team_size` (default 5):** merged into the parent team in every aggregate.
- [ ] **Transcripts and `public_v1_normalized_events`:** owner, org admins and platform superusers only (not analysts), with every non-owner read audit-logged (D41, D63, 09 §10 C5, G34).
- [ ] **No person fields** in `PrAttribution` or other PR-level responses. Session links work only for the owner, an org admin or a platform superuser.
- [ ] **Prompt exclusion** (`prompt_exclusion_patterns`): applied at ingest before the raw archive. Excluded repos store `raw_json = null` (09 §10 C1).
- [ ] **No OTel content flags** enabled in client config templates or collector config.
- [ ] **Logs** carry no tokens, keys, note content, prompts or transcript text.
- [ ] **Erasure and retention:** new tables holding person data are added to T41's erasure report (raise it in hand-off notes if you aren't T41).

## 8. Attribution and metrics rules

- **Commit classes** (07 §1.1, 09 §10 D1–D3):
  - Classes: `tracked` (has a note, human-only included), `bot` (agent identity, no note), `pending` (no note, inside the grace period), `untracked` (no note after the grace period), `merge` (clean merge commit), `automation` (Dependabot, Renovate, `github-actions[bot]` and similar).
  - `fact_landed_attribution.commit_class` holds only `tracked`, `bot` or `untracked`.
- **What counts:**
  - The landed scan uses full ancestry (D36).
  - % AI is computed from notes on landed commits only (D37).
  - A commit without a note is never counted as human (D10).
  - `automation` is excluded from % AI and from coverage.
- **Co-author trailers:** `Co-authored-by` counts as agent authorship only for GitHub bot accounts, never for the `noreply@anthropic.com` or `noreply@openai.com` trailers local agents add (09 §10 D2).
- **Metric IDs:** every number shown to a user has a metric ID from 07 (M01–M43). Cube measures name their metric ID (06 ground rule 6).
- **Labels:**
  - Cost from telemetry is labelled "API-equivalent".
  - Impact views carry "associations, not causes".
  - Pages showing % AI show the coverage badge, with a "low coverage" marker below `low_coverage_threshold` (0.8).

## 9. Configuration and settings

- **Env vars:** complete list in 09 §7 plus §10 F2. Parse them once with `loadConfig` in `@gitai/core` (T03). Adding one is a contract change; ask first.
- **Settings keys and defaults:** complete list in 09 §5.1. Read them with `settings.value` (or `settings.get` for `{value, source, locked}`, 09 §10 G36 item 14); changes go through `settings.set`, which records the actor.
- **Dev and test values:** `deploy/compose/.env.example` and `.env.test` (T02). Production secrets come from Key Vault (T42).

## 10. Writing hand-off notes

Write `docs/handoffs/<ID>.md` in your PR, with the sections in `docs/handoffs/README.md` (09 §10 G42), and append a short `HANDOFF.md` summary to the PR description (09 §9 item 7). Follow-ups go one per line, addressed to the task ID that must act, because the next agents find them with `grep`. Cover:
- **Built:** routes, jobs, tables, migrations (numbers), files.
- **Tested how:** the commands, and which requirement IDs each test covers.
- **Deviations:** every place you differed from the task file or 09, with the reason.
- **Contract gaps and questions:** quote the conflicting sources. The integrator or owner turns these into 09 §10 amendments.
- **Follow-ups:** each with the task id it belongs to. Include skipped tests and why.
- **Measurements the task asks for:** benchmarks, resolved package versions, image tags used.
- **Review notes:** `Done: <note ID>` or `Declined: <note ID> (reason)` for every review note addressed to you, and, when your own review approves with notes, the note lines themselves (docs/handoffs/README.md, 09 §10 G52).

Keep it factual and short. The next agent reads it instead of your code.

## 11. Code style by language

The general rules are in AGENTS.md §6 "Code economy". The formatters and linters that `task fmt` and `task lint` run are the authority on layout; these rules cover what they don't.

**TypeScript (api, worker, shared packages)**
- `prettier --check`, `eslint --max-warnings 0` and `tsc -b` must be clean. Strict ESM: relative imports end in `.js` (NodeNext), named exports only, no default exports.
- Names: `camelCase` functions and variables, `PascalCase` types and classes. Property names stay exactly as the contract spells them (snake_case for DB rows, JSON bodies, job payloads, ClickHouse rows); there is no case-conversion layer (09 §5.0).
- Parse every route body, query and params, job payload and config value with zod at the boundary. A cast is allowed only directly after a parse or a type guard. Prefer `z.infer` over a hand-written duplicate type.
- Database access goes through Kysely (builder, or the `sql` tag with bound parameters); never concatenate SQL. Use `db.withOrg` or `db.withPlatform`.
- No `!` non-null assertions, no `any`, no `@ts-ignore` outside tests, no floating promises, no `console.*`, no bare `new Date()` or `Date.now()` in logic. Narrow `undefined` explicitly (`noUncheckedIndexedAccess` is on).
- Throw `AppError` for expected failures, never a bare `Error`. Log with the request or job child `pino` logger.
- Use `async`/`await`; use array methods (`map`, `filter`, `flatMap`) when they read more clearly than a loop, not to save lines. Imports: `node:` built-ins first, then packages, then relative.
- No new packages beyond 09 §1.

**Rust (native addon only, `server/packages/native`)**
- `cargo fmt` and `cargo clippy -- -D warnings` must be clean. The crate holds glue only (09 §5.4): no business logic, no `unwrap()` or `expect()` outside tests, and never panic on client input; convert errors at the napi boundary. Use `?` and idiomatic iterator forms.

**Python (e2e tests)**
- `ruff format` and `ruff check` must be clean. Absolute imports, standard library first, then third-party, then local.
- Prefer comprehensions, `any()` and `all()` when they're clearer than a loop. Use only the `conftest.py` fixtures (AGENTS.md §6).

**Next.js (web)**
- `pnpm lint` and `pnpm typecheck` must be clean. Strict types, no `any`, no `// @ts-ignore`.
- Call the api only through `web/src/lib/api.ts`; style with CSS Modules and the tokens; no new dependencies or CSS framework.
- Reuse existing components before writing new ones; a component used once stays in the page that uses it.

**Bash**
- `set -euo pipefail` at the top of a new script; don't add it to an existing script you're only changing.
- Indent with 2 spaces. Double-quote every expansion (`"$var"`).
- Under `pipefail`, a `grep` that matches nothing, or a `grep -q` that stops reading early, fails the whole pipeline. Write `{ grep … || true; }` where no match is fine, and test a match with `[[ … == *… ]]` or a variable rather than `cmd | grep -q`.

## 12. Known inconsistencies in the task files

The task review (2026-10-28) fixed the earlier list (package names, task-runner commands, dev-login `name`, job kinds, `format:check`, test file names). What remains, and how to resolve it:

| Where | Inconsistency | Follow |
|---|---|---|
| 09 §3.2 vs §10 B1 | Access tokens opaque vs JWT | JWT (B1), stored per token in `oauth_access_tokens` (§10 G1) |
| 06 ground rule 5 says record findings in `02-decisions.md` | Build tasks don't edit `docs/` | Record in hand-off notes; the integrator copies to 02 (09 §10 F5) |
| Any task file vs 09 §10.7 (G1–G21) | §10.7 was added after the task review; a task file may still lag on a detail (e.g. the `production.onPush` signature, who seeds the `seat_sync` schedule, who writes `seat_assignments`, the dependencies of T13, T18, T20, T35, T40) | 09 §10.7 |
| 08 task index vs a Task card | The index is the source of truth for "Depends on" and wave | 08 index |
