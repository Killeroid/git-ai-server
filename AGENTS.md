# AGENTS.md — git-ai Teams server (TypeScript edition)

This repo is a self-hosted team server for the open-source [git-ai](https://github.com/git-ai-project/git-ai) CLI. It syncs AI code attribution (git notes) between developers, ingests git-ai metrics and OpenTelemetry, reads GitHub through a GitHub App, keeps attribution correct across merge, squash and rebase, and serves team-level dashboards. The stack is a **TypeScript (Node.js 22) api and worker**, a Next.js web app, Postgres, ClickHouse, Cube and an OTel Collector, deployed to Azure. The Rust in the repo is a thin napi-rs addon that runs the pinned upstream git-ai crate (09 §5.4) and the developer-side `tools/otel-helper` (T19). The work is split into task files (`docs/tasks/T01`–`T50`) and integration checkpoints (`I1`–`I6`), and each one is built by one coding agent.

This file says **how** to work. It doesn't restate the contracts; it tells you where they are. Detail that only some tasks need is in [docs/agent-guide.md](docs/agent-guide.md). If you are starting from this folder as a fresh repo, read [START-HERE.md](START-HERE.md) first.

---

## 1. Where things are, and which source wins

| You need | Read | Notes |
|---|---|---|
| Your work unit | `docs/tasks/Txx-*.md` | Goal, files you own, interfaces, steps, tests, definition of done |
| Shared contracts: versions, file ownership, tables, routes, JSON shapes, TypeScript interfaces, job kinds, env vars, test fixtures, global definition of done | `docs/09-build-contracts.md` | §10 (amendments, including §10.8 TypeScript rows) overrides §1–§9 and every task file |
| Required behaviour (what the system must do), with requirement IDs such as `IDN-001` or `NOT-003` | `SPECS.md` | The "Implements" row of your task file's Task card lists the IDs you implement |
| Task order, waves, dependencies | `docs/08-build-plan.md` | |
| Design detail behind a contract | `docs/03-architecture.md`, `docs/04-data-model.md`, `docs/05-client-api-contract.md`, `docs/07-metrics.md` | Read only the sections your task file lists under "Read first" |
| Why a decision was made (`D1`–`D74`) | `docs/02-decisions.md` | D74 records the move to TypeScript |
| The CLI's wire format for notes | `docs/reference/notes-backend-spec.md`, `docs/reference/git_ai_standard_v3.0.0.md` | 05 §5.1 records where the real client differs from the spec |
| What the Rust-era build learned | `reference-rust-build/handoffs/*.md` | Read only the hand-offs of tasks you depend on. Rust-only details do not apply; contract gaps and SQL/RLS lessons do |

**Precedence for contracts (names, signatures, shapes, files):** task file < 09 §1–§9 < 09 §10. A later item wins.
**Precedence for behaviour:** `SPECS.md` states what is required. `docs/07-metrics.md` is the contract for every metric (D40).
Rust spelling that survives in `SPECS.md`, 05, or 09 §10 (`gitai_core::…`, `Option<Uuid>`, `crates/…rs`) is notation for the same contract: translate it with 09 §5.0 and §10.0. Behaviour never changes.

If two sources disagree and the precedence above doesn't settle it, or `SPECS.md` and 09 disagree, **stop**. Write the conflict in your hand-off notes (quote both places with file and section) and don't guess. If something you need is missing from every source, don't invent an interface: record it as a question and code against a fake.

---

## 2. Doing a task: copy this checklist into your PR and tick it

```
Task Txx workflow
- [ ] 1. Dependencies merged: every task in the header's "Depends on" is on main (08 task index).
- [ ] 2. Read, in this order: 09 (all, including §10 and §10.8) → my task file → the "Read first" sections → the SPECS.md IDs in my Task card's "Implements" row → `docs/handoffs/*.md` files that mention my ID (their follow-ups are part of my task).
- [ ] 3. Listed my "You own" files. I will change only those, plus add-only dirs and registration lines (§5 below).
- [ ] 4. Read each 09 §10 amendment named in the "Incorporates 09 §10 amendments" line at the top of my task file (the task text already applies them; 09 §10 still wins if anything disagrees).
- [ ] 5. Branch created: task/Txx-short-name.
- [ ] 6. Wrote the tests from "Tests to write" first; ran them; they fail for the right reason.
- [ ] 7. Implemented the "Steps" in order.
- [ ] 8. Re-read my diff for code economy (§6): no unused code, no abstraction with a single caller, duplication within my files consolidated, outdated docs noted in my hand-off.
- [ ] 9. Ran the task's "Definition of done" commands on a committed tree and kept their real output, and the 09 §9 checks (§4 below); all pass.
- [ ] 10. Idempotency test exists for every handler/job I wrote (run twice → no change the second time).
- [ ] 11. Logs: structured, carry org_id plus request_id or job_id, no tokens/keys/transcript text.
- [ ] 12. Wrote `docs/handoffs/Txx.md` (sections in docs/handoffs/README.md): what was built, how it was tested, deviations, contract gaps and answers, follow-ups per task ID, and `Done:` or `Declined:` for every review note addressed to me. Read the hand-offs that mention my ID before starting (step 2).
- [ ] 13. Opened the PR with the template in §8, with the real command output in its Evidence block.
```

### When you're blocked
| Situation | Do this |
|---|---|
| A dependency task isn't merged | Don't start. If only an interface is missing, code against the stub (T05 job stubs, T08 route stubs, T03/T05 placeholder modules) or a fake in your tests, as your task file's "Interfaces you consume" says. |
| The contract has a gap, or a name or field differs between your task file and 09 | 09 wins. If 09 is silent, stop and record the question in hand-off notes. Never change a 09 contract yourself. |
| A requirement is ambiguous, or `SPECS.md` has `[NEEDS CLARIFICATION]` on it | Implement the unambiguous part, leave the ambiguous part behind the documented default (09 §5.1 settings), and record the question. |
| An item marked UNVERIFIED in 05 proves false | Stop and record it in hand-off notes with evidence. The integrator copies it into `docs/02-decisions.md` (09 §10 F5). |
| A test needs another task's behaviour that isn't built yet | Mark only that test skipped with the reason and the blocking task id (`it.skip("needs T24: …")`, `pytest.mark.skip(reason="needs T24")`), and list it in hand-off notes. Never skip a test to hide a failure in your own code. |
| `@gitai/native` does not expose something you need from upstream git-ai | Stop. Do not re-implement it in TypeScript (D7). Record it as a question for T06's owner. |

---

## 3. Commands

All commands run from the repo root through [go-task](https://taskfile.dev) (`Taskfile.yml`, owned by T01). Targets are defined in T01 "Interfaces you provide".

### Toolchain managers: read before installing anything
Language runtimes are installed **only** through these managers, and their versions come from files in the repo, never from memory:

| Language | Manager | Pinned by | Use |
|---|---|---|---|
| Node.js | **fnm** | `.nvmrc` (`engines` in each `package.json` is enforced) | `fnm install && fnm use`; pnpm comes from `corepack enable` |
| Rust (native addon and `tools/otel-helper` only) | **rustup** | `rust-toolchain.toml` (1.90.0 with rustfmt and clippy) | `rustup show` installs and selects the pinned toolchain; running `cargo` in the repo does the same |
| Python (e2e tests, mocks, docs tooling) | **uv** | `.python-version` and `pyproject.toml` (`required-version` pins uv itself) | `uv python install`, `uv sync --group e2e`, run everything with `uv run` |

Rules:
- **Never** install or switch a language runtime any other way: no `brew install node` or `rust` or `python`, no `nvm`, no `pip install`, no `curl | sh` installers, no system Python. If a version is wrong, fix the pin file in the task that owns it (T01), not the machine.
- **Check before you install:** `command -v fnm rustup uv`, `fnm list`, `rustup show`, `uv python list`. Use what is already there when it matches the pin.
- **Ask the owner before installing anything that is missing** (a runtime, a version, or any other tool): say what it is and why, propose the exact command, and wait for approval. Other tools (go-task, mkcert, gitleaks, Docker) come from Homebrew on the owner's Mac, also after asking.
- These rules are for developer machines and agent sandboxes. CI and container images use the pinned actions and base images in 09 §1 instead (`actions/setup-node`, `dtolnay/rust-toolchain`, `astral-sh/setup-uv`, `node:22`, `rust:1.90`).

```sh
# one-time setup
brew install go-task          # or: sh -c "$(curl -fsSL https://taskfile.dev/install.sh)"
fnm install && fnm use        # Node 22 from .nvmrc (fnm only, see the table above)
corepack enable && pnpm install --frozen-lockfile
rustup show                   # installs the Rust toolchain pinned in rust-toolchain.toml (native addon only)
uv python install && uv sync --group e2e   # Python from .python-version; e2e deps (pytest, httpx, psycopg, ruff)
task certs                    # mkcert TLS certs for https://gitai.localtest.me (the CLI refuses non-HTTPS OAuth)
cp deploy/compose/.env.example deploy/compose/.env   # dev env; never commit .env
task native:build             # builds the napi-rs addon (needs Rust 1.90 from rust-toolchain.toml); prebuilds also come from CI

# format and lint (09 §9 item 1)
task fmt                      # check only: prettier --check, cargo fmt --check (native), ruff format --check tests
task fmt:fix                  # write mode
task lint                     # eslint --max-warnings 0, tsc -b typecheck, cargo clippy -- -D warnings (native), pnpm -C web lint, ruff check tests
task secrets:scan             # gitleaks over the repo (CI job `secrets`); fake test secrets belong under tests/fixtures/

# tests (09 §9 item 2)
task test                     # test:unit then test:integration
task test:unit                # vitest unit projects in every package, cargo test (native), pnpm -C web test
task test:integration         # starts the stores, runs migrate, then vitest integration projects
task test:e2e -- -k t14       # full test stack + pinned git-ai binary; args after -- go to pytest

# one test file or one package (package names are @gitai/*, see §5)
pnpm --filter @gitai/api exec vitest run test/t14_notes.int.test.ts -t conformance_1_upload_counts
pnpm --filter @gitai/core test

# generated code
task db:types                 # kysely-codegen against the migrated database -> core/src/db/schema.generated.ts (commit it)

# local stack
task stack:up                 # dev stack behind https://gitai.localtest.me
task stack:stores             # Postgres, ClickHouse, Azurite only
task stack:test               # test stack: fake secrets, mock GitHub and Entra, Mailpit, egress blocked (09 §10 G38)
task stack:down               # stops everything and removes volumes
task kind:up                  # local Kubernetes profile with the real Helm chart (T49); kind:smoke, kind:down
task migrate                  # node server/packages/api/dist/main.js migrate (Postgres, ClickHouse, default org row)

# web (inside web/, scripts defined by T13)
cd web && pnpm dev            # also: pnpm build, pnpm lint, pnpm typecheck, pnpm test, pnpm test:e2e

# docs (only if you edit docs/runbooks or an integration report)
task docs:lint                # uv run docs/diagrams/lint.py
```

Integration tests need the stores running and the env the `test:integration` target sets (from `deploy/compose/.env.test`). Prefer `task test:integration`. If you run vitest directly for a single integration test, start `task stack:stores` first and use the same variables.

The task files use only these targets. If you meet a command that doesn't exist (for example `cargo test -p api`, `npm run build` at the root), translate it with 09 §5.0 and don't add new Taskfile targets beyond the registration-line exception.

---

## 4. Definition of done (every task)

A task is done when **all** of these hold, and the PR shows the evidence:

1. Every item in the task file's "Definition of done" passes.
2. 09 §9 passes:
   1. `task fmt` and `task lint` exit 0.
   2. `task test` passes, and the task's e2e tests pass with `task test:e2e -- -k <taskid>`.
   3. No `!` non-null assertions, no `any`, no `@ts-ignore`, no unchecked `as` casts, no floating promises, no `console.*`, no bare `new Date()` or `Date.now()` in logic. Expected failures are `AppError` (or the package's own error class).
   4. Every handler and job is idempotent, and a test proves it.
   5. Logs are structured (`pino`), carry `org_id` plus `job_id` or `request_id`, and never contain tokens, keys or transcript text.
   6. Only owned files changed (§5).
   7. Hand-off notes are written.
3. Every requirement ID in the task's "Implements" row has at least one test that names it (in the test name or a comment, e.g. `// NOT-004`).
4. The PR's Evidence block shows the task's Definition-of-done commands with their **real, unedited output**, run on a committed tree (record the commit SHA next to each). Never paste, retype, summarise or edit output yourself. After a later commit that changes more than your hand-off, run them again. The standard checks (`task fmt`, `task lint`, `task test`, `task test:e2e`, `task secrets:scan`, `task docs:lint`) are shown by the CI jobs on your head commit and need not be pasted.

"Tests pass on my machine" without recorded output is not done. Never weaken, delete or skip a test to get to green.

---

## 5. Repo layout and file ownership

The full map is 09 §2 plus 09 §10 A6. Key points:

```
Taskfile.yml, package.json, pnpm-workspace.yaml, tsconfig.base.json, eslint.config.mjs, .nvmrc,
  rust-toolchain.toml, .github/workflows/ci.yml, pyproject.toml, .gitignore                      T01
server/packages/core/       @gitai/core        T03 (src/notes.ts T14, src/auth/ T12, src/directory/ T10, src/jobs.ts T05)
server/packages/native/     @gitai/native      T06 (Rust napi-rs addon; the only Rust)
server/packages/compat/     @gitai/compat      T06 (TypeScript facade + GitAiRunner)
server/packages/gitops/     @gitai/gitops      T07
server/packages/api/        @gitai/api         T08 skeleton; src/routes/<module>.ts per 09 §4.2
server/packages/worker/     @gitai/worker      T05 runtime; src/jobs/<kind>.ts per 09 §6.2
server/migrations/{postgres,clickhouse}/       T04 adopts the seeded 0401_*; later tasks add-only
web/                                           T13 shell, redirects, /pending, o/[slug]/layout.tsx; pages per 09 §4.3
deploy/compose/ T02 · deploy/otel-collector/ T18 · deploy/cube/ T35 · deploy/client-config/ T20 · deploy/helm/, deploy/infra/ T42 (deploy/infra/terraform/ T46)
T47: api/src/routes/platform.ts · worker/src/jobs/{org_remap,platform_rollup}.ts · web/src/app/platform/
T48: api/src/routes/{auth_email,directory_admin}.ts · core/src/{email,pending}.ts · worker/src/jobs/{pending_release,pending_purge,join_request_expiry}.ts · web/src/app/o/[slug]/admin/{members,join-requests,sign-in}/ · web/src/components/auth/EmailCodeForm.tsx
tests/e2e/ T09 (conftest.py, harness); add-only test_<taskid>_*.py
tests/mock-github/ T09; add-only route files · tests/fixtures/github/ T22 add-only · tests/fixtures/metrics/ T06 add-only · tests/fixtures/notes/ T06 add-only
```

Rules:
- **One owner per file.** Create or substantially edit only files your task owns. In add-only directories, add new files and never edit others' files.
- **Package names are `@gitai/*`** (09 §10.8 TS1). In code: `import { withOrg } from "@gitai/core"` through the package's public `index.ts`; never import another package's `src/` or `dist/` path.
- **Registration-line exception** (09 §10.0 A4): you may add single registration lines to files owned by others, and nothing else. These are: an `export { x } from "./x.js"` line in a package `index.ts`, a job registration in `worker/src/jobs/index.ts`, a route line in `api/src/routes/index.ts`, a startup hook call, a Taskfile target, or a compose service or env entry. A new dependency in a `package.json` is not a registration line (ask first, §7).
- **Skeleton first** (08): T04 adopts every table, T05 creates a stub for every job kind, T08 a 501 stub for every route, and T13 a stub for every page. Replace the stub in the file you own. Keep `routes`, `onStartup` (routes) and `handler` (jobs) exported.
- **Placeholder modules** (09 §10.0 A5): `core` `auth`, `notes`, `jobs`, `migrate`, `email`, `pending` and `worker` `github`, `attribution` are placeholders until their owners replace them. Code against their documented signatures. Each starts with `// Placeholder. Owned by Txx.`
- **Migrations** (09 §3.3, §10 A8):
  - Name: `server/migrations/postgres/NNNN_description.sql` or `server/migrations/clickhouse/NNNN_description.sql`, where `NNNN` = task number × 100 + sequence (T24 → `2401`, `2402`).
  - Add columns, indexes, tables or views only, always with `IF NOT EXISTS` (or `CREATE OR REPLACE VIEW`).
  - Never edit a merged migration (the seeded `0401_*` and `0402_*` count as merged). After a migration changes the schema, run `task db:types` and commit the result.
- **Docs:** build tasks don't edit `docs/` (including `SPECS.md` and `docs/0*.md`). The exceptions are each task's own `docs/handoffs/<ID>.md`, `docs/runbooks/` (T43) and integration reports (`docs/integration/`, I1–I6).

---

## 6. Coding conventions

Stack and exact versions are in 09 §1 (Node 22, pnpm 9, TypeScript 5.7 strict, Fastify 5, Kysely + pg, zod 4, `@clickhouse/client`, `@azure/storage-blob`, pino, jose, openid-client, nodemailer; Next.js 15 and React 19; Postgres 16, ClickHouse 25.8, Cube v1.3, OTel Collector contrib 0.120.0; git-ai pinned at commit `cb36be43183841dfb378921eeb167469732667ce`). Use only packages in 09 §1.

### Code economy
These are style rules: the contracts in 09 and the rules in this file win wherever they seem to disagree. Language-specific rules are in [agent-guide §11](docs/agent-guide.md#11-code-style-by-language).
- **Change before you add.** Adapt existing code in your own files before writing new code. Create the files 09 and your task file name; beyond those, add a file, helper, type or interface only when the code clearly can't live in what exists.
- **No speculative code.** No abstraction with a single caller, no option or parameter nothing uses, no generality "for later". Minimal never means fewer tests, weaker error handling, missing logs or a skipped idempotency test: the definition of done still applies in full.
- **DRY within your files.** Consolidate duplicated logic in files you own. Duplication you find in another task's files goes in your hand-off as a follow-up for its owner; don't refactor it.
- **Delete before you add.** Remove dead code in your own files. Never delete another task's stubs or placeholders, or any test.
- **Single responsibility.** One clear job per module and function. Add an interface only when a second implementation exists (a test fake counts).
- **Keep it simple.** Prefer the plain solution over the clever one, and clarity over fewer lines.
- **No placeholders.** No `throw new Error("TODO")`, no `// TODO` comments in committed code. Work blocked on another task is marked only with `it.skip("needs T24: …")` and listed in your hand-off.
- **Keep the docs true.** If your change makes a document, task file or contract out of date, record it under "Contract gaps and questions" in your hand-off. Don't edit `docs/` yourself (§5).

### TypeScript
- **Strict, ESM.** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`. Relative imports end in `.js` (NodeNext). Named exports only (no default exports) except where Next.js requires them.
- **Names:** functions and variables `camelCase`, types and classes `PascalCase`. **Property names stay exactly as the contract spells them (snake_case for DB rows, JSON bodies, job payloads, ClickHouse rows and `@gitai/compat` output).** There is no case-conversion layer (09 §5.0, TS5).
- **Time comes from the injected clock:** `stores.clock.now()`. Never call `new Date()` or `Date.now()` without an argument in logic. Queue functions take an explicit `now` argument (09 §10 A2). This is what lets e2e tests move time with `POST /v1/test/clock`.
- **IDs:** `newId()` from `@gitai/core` (UUID v7).
- **Orgs (09 §10 G34):** a deployment has one or more orgs. Every org-owned row carries the org of the request (`org` resolver) or job (`ctx.job.org_id`). Query org tables only inside `db.withOrg` (or `db.withPlatform` for platform routes and deployment-level jobs): Postgres row-level security returns nothing outside them.
- **Errors:** throw `AppError` (09 §5.1). `/v1/*`, `/auth/*` and `/hooks/*` routes use `errorShape: "api"` (body `{"error":{"code","message"}}`, 09 §4.1); `/worker/*` and `/api/*` routes use `errorShape: "cli"` (body `{"error": "<message>", "details": …}`, 09 §10 C4) and follow 05's status-code semantics exactly. Never leak internals in `publicMessage()`.
- **Validation:** every route body, query and params, every job payload and every config value is parsed with a zod schema at the boundary. A cast is allowed only directly after a parse or a type guard.
- **Auth:**
  - Declare the resolvers `cliPrincipal`, `webPrincipal`, `org`, `requireOrgAdmin`, `requirePlatform(roles)` and `allowPending(…)` (T08 types, T12 resolution; 09 §5.9). Every resolver except `allowPending` rejects a pending person with 403 `pending_approval`.
  - Call `requireScope` for non-user principals.
  - Use the `policy.*` functions for any per-person or transcript access, and audit-log admin reads. No global auth hook: each route declares its resolvers.
- **git** only through `@gitai/gitops`, which runs the `git` CLI with argument arrays. No git library, no shell strings.
- **git-ai logic** only through `@gitai/compat` (note parsing, metrics decoding, URL normalisation, ignore patterns, session keys: all run in the pinned upstream crate via `@gitai/native`) or the pinned binary (`GitAiRunner`). **Never re-implement git-ai's parsing, decoding or rewrite logic in TypeScript (D7).**
- **Raw bodies:** notes, metrics, logs, OTLP, CAS and webhook routes set `rawBody: true` and work on the exact bytes. Never `JSON.parse` a metrics body before `decodeMetricsBatch` (large integers, 09 §5.0).
- **Integers:** `bigint` and `UInt64` columns are strings; use `toSafeInt` only for values known to be small (09 §5.0).
- **Jobs:**
  - Return `JobOutcome` (`done`, `retry`, `park`, `fail`). A thrown error is retried after 60 s by the runtime.
  - Enqueue with a dedupe key exactly as in the 09 §6.2 table.
  - Turn GitHub rate limits (`GhError` `rate_limited`) into `retry` (09 §5.7).
- **Logging:** `pino` with structured fields on the request or job child logger. Never log note content, tokens, keys or transcript text; log SHAs, ids and sizes. Never `console.*`.
- **Concurrency:** one Node process per pod, async I/O. Never block the event loop on a request path; native and subprocess work is awaited with bounded concurrency (09 §10.8 TS8).

The pattern most often got wrong is a CLI route handler that replaces a T08 stub; the worked example (and the job handler example) are in **09 §5.9**. Copy that shape.

### Rust (native addon only)
- `server/packages/native` holds no business logic (09 §5.4). `cargo fmt` and `cargo clippy -- -D warnings` pass; no `unwrap()` or `expect()` outside tests; never panic on client input (catch at the napi boundary). Everything else in the repo is TypeScript.

### SQL and ClickHouse
- Postgres: every table has `org_id` (except the deployment-level tables in 09 §10 G34) and `updated_at` (shared trigger `set_updated_at()`, which T30's `facts_sync` relies on). Enumerations are `text` with a `CHECK` using exactly the values in 04 and 09. Write queries with the Kysely builder or the `sql` tag with bound parameters; never build SQL by string concatenation.
- ClickHouse:
  - Database `gitai`. Timestamps are `DateTime64(3, 'UTC')`, ids `UUID`, enums `LowCardinality(String)`.
  - Ingest tables are `ReplacingMergeTree` keyed on `event_hash`, so replays de-duplicate (09 §10 C2).
  - Insert through `@gitai/core` `ch` helpers. Write only to the tables 09 §3.4 assigns to your task.

### Next.js
- App Router under `web/src/app/`. TypeScript strict. CSS Modules with the tokens in `web/src/styles/tokens.css`. No CSS framework. Charts use `recharts`.
- Call the api only through `web/src/lib/api.ts`. It adds `X-Requested-With: gitai-web` (CSRF) and redirects to `/login` on 401.
- Every number on a page implements a metric ID from `docs/07-metrics.md`. Show the coverage badge where 07 requires it.
- Tests: `vitest` for components and Playwright (`web/tests/`) for page flows.
- No new npm dependencies beyond those 09 lists; no `any`.

### Python e2e tests
- Files: `tests/e2e/test_<taskid>_<name>.py`, using only the fixtures in `tests/e2e/conftest.py` (09 §8.2): `stack`, `dev_user`, `org` (a second org seeded by SQL, 09 §10 G36 item 19), `mailbox`, `oidc_login`, `bare_remote`, `fake_agent`, `github_webhook`, `mock_github`, `clock`, `wait_for`, `ch_query`, `pg_query`.
- Don't add fixtures to `conftest.py`. Use the `mock_github` fixture or add a route file under `tests/mock-github/routes/`.
- The stock, unmodified git-ai binary at the pinned commit is the client in every CLI-facing e2e test.

---

## 7. Boundaries

### Always
- Use the clock from `Stores`, `AppError` (09 §5.1), and the resolvers from T08.
- Make every ingest and job idempotent: uploads are replayed, webhooks redelivered and jobs retried.
- Archive CLI uploads to `raw/` before acknowledging them (D52). For metrics, archive **after** prompt exclusion (09 §10 C1).
- Classify a commit with no note as `pending`/`untracked`, never as human (D10). Exclude `automation` commits from % AI and from coverage denominators (09 §10 D1).
- Keep per-person data behind `policy.canViewPerson`. With `per_person_views=false` (the default), no route, Cube query, page or export exposes another person's data to members or managers; org admins and platform superusers and analysts may see it, always audit-logged (D63).
- Never return one org's data to a caller without access to that org (09 §10 G34); every two-org test must prove it.
- A pending person (awaiting join approval) gets nothing back but the waiting page and their own uploads' acknowledgements; their uploads go through `pending.hold`, never into ingest (09 §10 G35).
- Restrict transcripts and `public_v1_normalized_events` to the owner, org admins and platform superusers, and audit-log admin reads (D41, 09 §10 C5).
- Keep secrets in env vars (09 §7) and Key Vault. Dev values go in `deploy/compose/.env` (git-ignored); test values in `deploy/compose/.env.test` (fake only).

### Ask first (write the question in hand-off notes; don't proceed on that point)
- Any change to a contract in 09: a route, shape, signature, table, job kind or env var. Contracts change only through a new 09 §10 amendment.
- A dependency not listed in 09 §1, or a different major version (09 §10.8 TS7).
- A schema change outside your migration range, or any change to an existing column's type or meaning.
- Editing a file another task owns beyond a registration line.
- Turning on anything privacy-relevant: per-person views, an OTel content flag (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`, `OTEL_LOG_TOOL_CONTENT`), or reading transcript text in a new place.
- Adding logic to the Rust addon, or anything that would re-implement git-ai behaviour in TypeScript.

### Never
- Commit secrets, tokens, private keys or real `.env` files. (`**/*.pem` is ignored except `tests/fixtures/**/*.pem`.)
- Weaken privacy defaults:
  - per-person views off
  - transcripts readable by owner, org admins and platform superusers only
  - OTel content flags off
  - prompt exclusion applied before the raw archive
- Allow `DEV_AUTH=1` with `APP_ENV=prod` (startup must fail). Never expose `/v1/test/clock` outside `APP_ENV=test`.
- Edit `SPECS.md`, `docs/0*.md`, `docs/reference/` or another task's file from a build task.
- Edit a merged migration.
- Delete, skip or loosen a test to make a check pass.
- Use `latest` image tags. If a pinned tag is missing, use the nearest newer patch and record it in `deploy/versions.md` (09 §1).
- Call GitHub from the webhook endpoint. It stores the delivery, enqueues and returns 202 within 1 s (09 §6.3).
- Build SQL, shell commands or git invocations by string concatenation of untrusted input.
- Put a raw `|` inside a Markdown table cell in any doc you write. Write "or" instead.

---

## 8. Git and pull requests

- Branch: `task/Txx-short-name`, e.g. `task/T14-notes-api`. Integrators use `integration/I1`.
- Commits: small, each type-checking. Message: `Txx: <imperative summary>`, e.g. `T14: store note versions and apply D9 precedence`.
- One PR per task. Rebase on `main` before opening. CI (`.github/workflows/ci.yml`) must be green.
- PR description template (copy exactly):

```markdown
## Txx — <task title>
Implements: <SPECS IDs from the Task card's "Implements" row, e.g. NOT-001, NOT-002>
Amendments applied: <09 §10 ids, or "none">

### Definition of done
- [ ] <each item from the task file's Definition of done>
- [ ] 09 §9: fmt, lint, test, e2e, strict TypeScript rules, idempotency test, structured logs, owned files only, hand-off notes

### Evidence
<the real, unedited output of the Definition-of-done commands, each with the commit SHA it ran on. Notes on checks you couldn't run go here.>

### Files changed outside "You own"
<registration lines only, each with file and line; or "none">

### Deviations and contract gaps
<every place you differed from the task file or 09, and why; open questions>

### HANDOFF.md
(Summary; the full notes are in `docs/handoffs/Txx.md` in this PR.)
- Built:
- Tested how:
- Follow-ups for: <task ids>
- Notes for the integrator:
```

---

## 9. Project gotchas (short list; details in the guide)

- **The CLI only talks HTTPS.** Everything runs behind Caddy at `https://gitai.localtest.me` with the mkcert CA trusted. Run `task certs` first.
- **`notes_backend` must be `http`** in the developer's `~/.git-ai/config.json`, or notes go to `refs/notes/ai` and never reach the server. `api_base_url` in that file beats the env var.
- **A note on every commit, including human-only ones** (05 §0 F7, D38). Clean merge commits get none.
- **Tests never reach real services.** No Azure credentials, no real GitHub, Entra or Anthropic: app containers have no outbound route except the egress proxy, which denies everything in the test profile (09 §10 G38). Use `mock_github`, `mock-entra`, Mailpit and the recorded OTel fixtures.
- **Test repos look like GitHub repos** through `url.file:///remotes/.insteadOf https://github.com/`. Fixture repos: `acme/alpha` (merge commits), `acme/beta` (squash), `acme/gamma` (rebase).
- **Move time with the test clock** (`clock` fixture → `POST /v1/test/clock`), never `sleep`. Queue and grace-period logic only see time through `stores.clock`.
- **ClickHouse is eventually consistent.**
  - Ingest tables are `ReplacingMergeTree`, so count with `FINAL`.
  - Poll with `wait_for(...)` rather than asserting immediately.
  - `facts_sync` copies Postgres to ClickHouse every 120 s.
- **pytest `-k` is case-insensitive.** `-k t14` and `-k T14` both match `test_T14_*`.
- **The repo path may contain spaces** (it lives under OneDrive on some machines). Quote paths in scripts.
- **Postgres `bigint` and ClickHouse `UInt64` arrive as strings** in Node. Don't `Number()` them blindly (09 §5.0).
- **The native addon must be built before tests that touch `@gitai/compat`.** `task native:build` (or the CI prebuild) first. A missing addon is a build problem, never a reason to stub the decoder.
- **ESM import paths end in `.js`**, even though the files are `.ts` (NodeNext).

## 10. Integration checkpoints (I1–I6)

Integrators follow `docs/tasks/I*.md`, not this checklist's build steps:
- **They don't build features.** They wire, configure, run scenarios and fix integration defects only: config values, compose wiring, a forgotten registration, or a JSON field renamed to match 09. Each fix goes in the report with file, line and owning task.
- **A task that misses its own definition of done** gets a defect against that task, and the integrator stops on that scenario.
- **They own** `tests/e2e/test_I<n>_*.py` and `docs/integration/I<n>-report.md`. The checkpoint passes when its suite passes 3 runs in a row on a clean stack (`task stack:down && task stack:test`).
- **They copy recorded results into `docs/02-decisions.md`** (benchmark numbers, verified UNVERIFIED items), per 09 §10 F5.

More: [docs/agent-guide.md](docs/agent-guide.md): command translations, the job handler pattern, test-writing recipes, privacy checklist, the e2e harness, and how to write hand-off notes.
