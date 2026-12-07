# Migration notes: Rust edition to TypeScript edition

What changed, what did not, which decisions the language change touched, and what is still open. Written 2026-12-02 when this folder was prepared.

## 1. What did not change
- **Behaviour.** `SPECS.md` (every requirement ID and acceptance criterion), `docs/07-metrics.md`, `docs/05-client-api-contract.md` (the stock CLI's wire contract), `docs/04-data-model.md`, the HTTP surface (09 §4), job kinds, payloads, dedupe keys and schedules (09 §6), settings keys, env vars (09 §7, plus three additions below) and every 09 §10 amendment.
- **Data layer artefacts.** The Postgres and ClickHouse migrations, the compose dev and test stack, the Helm chart, Bicep, Terraform plans, Cube models, the Python e2e harness and mock services, Next.js web app and the OTel collector config are language-neutral and carry over.
- **Process.** Task cards, waves, ownership rules, definition of done, hand-offs, the integration checkpoints I1–I6.

## 2. What changed
| Area | Rust edition | TypeScript edition |
|---|---|---|
| Server language | Rust 1.90, axum, sqlx, tokio | TypeScript 5.7 on Node 22: Fastify 5, Kysely + `pg`, zod 4, pino (09 §1) |
| Layout | Cargo workspace, `server/crates/*` | pnpm workspace, `server/packages/{core,native,compat,gitops,api,worker}` (09 §2) |
| Interfaces | Rust signatures (09 §5) | TypeScript interfaces (09 §5), with a translation table in 09 §5.0 so surviving Rust spelling still reads correctly |
| git-ai parsing and decoding | pinned crate linked directly | the **same pinned crate**, exposed through a thin napi-rs addon, `@gitai/native`, consumed only via `@gitai/compat` (09 §5.4, D74) |
| Reconciliation | pinned `git-ai` binary as a subprocess | unchanged (`GitAiRunner`, now `node:child_process`) |
| Errors | `Result<T, AppError>` | thrown `AppError`, rendered per route `errorShape` |
| Extractors | axum extractors | typed resolvers declared per route through `defineRoute` (09 §5.9) |
| Migrations runner | sqlx migrate (Postgres) | in-house runner recording `public._migrations`; ClickHouse unchanged (`gitai._migrations`) |
| Process orchestration | `orchestrator/` (agent VMs, evidence tool) | none; plain `AGENTS.md` workflow, PR Evidence = real unedited command output with the commit SHA |
| Tests | `cargo test`, `#[ignore]` | vitest unit and integration projects, `it.skip("needs Txx: …")`; cargo only for the native addon |

New 09 §10.8 rows record the decisions: TS1 (language and layout), TS2 (git-ai compatibility), TS3 (database access), TS4 (errors), TS5 (wire fidelity), TS6 (time), TS7 (dependencies), TS8 (concurrency), TS9 (security defaults), TS10 (no orchestrator), TS11 (queue and route additions), TS12 (operational additions), TS13 (decisions on conversion gaps). D74 in `docs/02-decisions.md` records the language decision and amends D7 and D16.

## 3. How the decisions D1–D74 are affected
| Decision | Effect |
|---|---|
| D1 (stock CLI, pinned commit) | Unchanged. |
| D7 (never re-implement git-ai's rewrite logic) and D16 (Rust and Next.js stack, pinned crate) | **Amended by D74.** Still no re-implementation: parsing and decoding run in the pinned crate through the addon; reconciliation runs the pinned binary. D16's "Rust server" part is replaced. |
| D52 (archive raw before ack), C1 (exclusion before archive) | Unchanged; implemented with raw-body routes. Prompt exclusion needs `redactSessionEvents` in the addon so large integers survive (09 §5.4). |
| D63, D64 (orgs, onboarding) | Unchanged. |
| D68–D73 (orchestrator, evidence) | Apply in intent only (09 §10.8 TS10). |
| All others | Unchanged. |

## 4. What was done to the seeded files
| File | Change |
|---|---|
| `server/migrations/postgres/0401_init.sql` | One token on line 593: `_sqlx_migrations` → `_migrations`. The TypeScript runner creates `public._migrations` before applying any file. |
| `Taskfile.yml` | Written for the TypeScript edition from T01's target table and the Rust-era file (the Rust-era one stays in `reference-rust-build/Taskfile.rust.yml`). Syntax-checked with `task --list` and `task --dry`; not run, because it calls scripts and packages T01 creates. |
| `.gitignore`, `.github/workflows/infra-validate.yml`, `rust-toolchain.toml`, `server/Dockerfile.dockerignore`, `server/packages/native/{rustfmt,clippy}.toml` | Added to the seed. `.gitignore` was rewritten for TypeScript (the original was a mixed file with unrelated sections). `.gitleaks.toml` path entry changed to `server/packages/native/target/`. The workflow, toolchain and rust settings are copied unchanged. |
| `deploy/compose`, `deploy/helm`, `deploy/infra` | Copied unchanged. T02 and T42 list what must change (commands, image name, non-root settings). |
| `tests/fixtures/metrics` | Copied unchanged. T06 regenerates them with the Rust generator and adds `*.decoded.json` goldens. |
| `SPECS.md` | Implementation statements updated (api and worker are TypeScript; `@gitai/compat` function names; the native addon). No requirement changed. |
| `docs/` | 09 rewritten; 03, 06, 08, agent-guide, README, kickoff updated; all 50 task files and 6 checkpoints converted. |

## 5. Open questions for the owner
These were found while converting; each has a default recorded in the task file named, so nothing blocks the start.
1. **The native addon is the highest risk.** T06 assumes the pinned upstream crate exposes what is needed as public items (09 §5.4 allows vendoring the minimum with an Apache-2.0 header). **Checked 2026-12-02 against upstream at the pinned rev:** every item the addon needs is `pub` (`AuthorshipLog::deserialize_from_string`, `generate_session_id`, `normalize_repo_url`, `default_ignore_patterns`, `build_ignore_matcher`, `IgnoreMatcher::is_ignored`, the nine `*Values` structs, `EventAttributes`, `PosEncoded`, `MetricsBatch`), so vendoring is not expected. The `*Values` structs expose `pub` **fields** (type `PosField<T>`), not getters, and have no `Serialize`: the addon maps each field to JSON by hand, so the field list per event id must be enumerated in T06. Calling reconciliation in-process is not feasible: `ci_handlers.rs` calls `process::exit` 31 times (supports keeping the subprocess). Still do T06 early.
2. ~~`tools/otel-helper` stays Rust~~ **Decided (owner, 2026-12-02): stays Rust.** The git-ai hybrid (addon for library calls, pinned binary for reconciliation) was also confirmed.
3. ~~Egress proxy with Node `fetch`~~ **Resolved 2026-12-02: verified on Node v22.23.5** that `NODE_USE_ENV_PROXY=1` makes built-in `fetch` honour `HTTP(S)_PROXY` and `NO_PROXY` (control without the flag ignores them). Details and the Squid and `NO_PROXY` consequences are in 09 §10.8 TS12. No `undici` needed.
4. ~~`bi:read` scope~~ **Resolved (owner, 2026-12-02): thirteen scopes**; `bi:read` added to T12's table.
5. ~~Money arithmetic in T39~~ **Decided (owner, 2026-12-02): compute in SQL with `numeric`**, read as strings, truncate at 6 decimals; no decimal package, no bigint micro-units.
6. ~~T07 depends on T06~~ **Decided (owner, 2026-12-02): T07 depends on T06** (T07 is now wave 2, in 08, kickoff, the graph source and both task cards). The rendered `docs/diagrams/png/plan-02-task-graph.png` is stale until `docs/diagrams/render.py` is run (needs Docker for mmdc).
7. ~~Node heap sizing~~ **Decided (owner, 2026-12-02): leave to T42 and T44.** T42 ships clearly named placeholder limits and `--max-old-space-size` at about 75 percent of the limit; T44's load test measures and proposes final numbers.
8. ~~GitHub Actions versions~~ **Resolved:** 09 §10 G41 already pins `pnpm/action-setup@v6` and `actions/setup-node@v7`; T44 now uses them (the converter's claim that they were unlisted was wrong).
9. ~~Cross-task signature assumptions~~ **Checked 2026-12-02, consistent:** `ensureFresh` (T23) matches the uses in T29, T33, T34, T36; `principalId` (T12) matches T14 and T15; T14's `ingestNotesBody`, `PrincipalRef` and `UploadOutcome` match T15's calls; T16's `ingestMetricsBody`, `ingestLogsBody` and `IngestError` match T15.

## 6. Known weaknesses of this edition
- The Rust build verified the *behaviour* (tasks T01–T07 and T42 were completed and reviewed), but **no TypeScript has been built**. The 09 §5 interfaces are new and untested; expect T03, T05, T08 to surface small gaps. Record each as the next `TSnn` amendment before dependent tasks start.
- Documents were converted by parallel agents under one brief and then reconciled in 09 §10.8; the converted task files were not re-read end to end. Run `uv run docs/diagrams/lint.py` and `python3 docs/diagrams/trace.py --check` after copying, and read each task file once before assigning it.
- 09 §10 still contains Rust spelling by design (read through §5.0 and §10.0).

## 7. Audit of the task files' "TypeScript notes and open questions" (2026-12-02)
All 48 notes sections (about 170 items) were read and checked against 09 and the other task files.
- **About 60 percent were already answered** by 09 §5, §7 or §10.8 after the converters wrote them. Every notes section now opens with a line saying 09 wins; specific resolved items carry an explicit "Audit" bullet.
- **Real conflicts fixed:** T05's handler timeout default (600 s) now matches 09; T06 said a panic code `Panic`, 09 says `Native` (T06 now follows 09); T02 read client config from the working directory while 09 has `CLIENT_CONFIG_DIR`; T22 to T26 called `jobs.defaultBackoff` but T05 defines `defaultBackoffMs`; T11 relied on Fastify's `ignoreDuplicateSlashes` which T08 never set (now set in `buildApp`); T01's CI expected the runner tests in a file T06 does not create (CI now points at `src/runner.test.ts`); T42's notes disagreed with TS13 on non-root and the image name.
- **Accepted limit (09 §5.4):** integers above 2^53 inside JSON that reaches TypeScript through `JSON.parse` (transcript `raw_json`, CAS `content`) can lose precision; raw bytes are always archived unchanged.
- **Still genuinely open (decide when the owning task starts):** T03's `db:types` ordering (default: script applies the seed to a scratch database), T07's logging (package-local pino), T08's `HttpReply` shape and gzip handling of raw bodies, T21's `types_match_upstream` (default: golden fixtures), T38 and T39 module and export names, T47's test file name.
