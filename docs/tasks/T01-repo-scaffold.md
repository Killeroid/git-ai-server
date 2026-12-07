# T01 — Repository scaffold, toolchain, task runner, CI

> Incorporates 09 §10 amendments: A1, A4, A6, A7, G24, G41, G43, G45, G48, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 0 |
| Size | M |
| Depends on | – |
| Blocks | T02, T03, T06, T07 |
| Implements | OPS-002 (partly: Node, pnpm, Rust (native addon only) and git-ai pins; image pins are T02), OPS-003 (partly: CI workflow and gating; the e2e suite itself is T09), PLT-014 (partly: CI secret scan and `.gitignore`; `.env.example` is T02), NFR-014 (partly: AC1 repository secret scan; Key Vault is T42) |
| Branch | `task/T01-repo-scaffold` |

**Goal:** Create the empty but compiling monorepo (pnpm workspace with six server packages, pinned toolchains, `Taskfile.yml`, Python e2e dependency group, CI with a secret scan) that every other task builds into.

**Done when:** every box in "Definition of done" is ticked; in short: `task fmt`, `task lint`, `task test:unit`, `task docs:lint` and `task secrets:scan` exit 0 on a fresh clone, and the CI workflow is green on a PR.

## Goal
Create the empty but compiling monorepo every other task builds into: the pnpm workspace with six packages under `server/packages/` (five TypeScript packages and the `native` napi-rs skeleton), the pinned Node, pnpm and Rust toolchains, shared TypeScript, ESLint, Prettier and vitest configuration, a `Taskfile.yml` with the standard targets (`fmt`, `lint`, `test`, `test:integration`, `test:e2e`, `db:types`, `native:build`, …), the Python dependency group for e2e tests, a secret scan, and a GitHub Actions CI workflow that runs those targets. When this is done, `task fmt lint test:unit` passes on a fresh clone and later tasks only add code inside their own directories.

## Read first
- `SPECS.md` §23 (OPS-002, OPS-003), §24 (PLT-014), §22 (NFR-014).
- `docs/09-build-contracts.md` §1 (toolchain and versions, npm packages), §2 (repository layout and ownership), §5.0 (Rust-to-TypeScript mapping), §5.4 (`@gitai/native` and `@gitai/compat`, for the native skeleton), §8 (test layout), §9 (definition of done), §10 A1, A4, A6, A7, G24, G41, G43, G45, G48 and §10.8 (TS1 to TS9).
- `docs/08-build-plan.md` "Skeleton-first rule".
- `docs/03-architecture.md` §7 (repository layout).
- `AGENTS.md` §3 (Commands), if present: it documents the Taskfile targets you create, so the names below must stay exactly as written.

## Context
- **Seeded files (already in the repo; adopt them, don't recreate).** `pyproject.toml` (a uv project named `git-ai-teams`, `requires-python >=3.12`, `[tool.uv] required-version = ">=0.13.5,<0.14"` and the `e2e` dependency group, 09 §10 G45), `uv.lock`, `.python-version` (3.14), `.gitleaks.toml`, `SPECS.md`, `docs/`, `tests/fixtures/{metrics,notes}/`, `deploy/` (T02, T42), `server/migrations/` (T04). Keep them. The only edit to a seeded file is the one `.gitleaks.toml` path entry named in "Interfaces you provide" item 9.
- **Not seeded, you create:** `.nvmrc`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`, `tsconfig.build.json`, `eslint.config.mjs`, `.prettierrc`, `.prettierignore`, `vitest.config.ts`, `vitest.shared.ts`, `.github/workflows/ci.yml`, and everything under `server/packages/`.
- **Also seeded (adopt, verify, extend only if needed):** `.gitignore` (TypeScript-appropriate; matches step 12), `rust-toolchain.toml` (1.90.0, rustfmt and clippy), `Taskfile.yml` (written from step 10's table; it parses with `task --list` and every target name below is present; verify each command against the packages and scripts you create and adjust), `.github/workflows/infra-validate.yml` (T42 owns it), `server/Dockerfile.dockerignore`, and `server/packages/native/rustfmt.toml` and `clippy.toml` (the values in step 11). Only `.github/workflows/ci.yml` is written by this task.
- The server is TypeScript on Node.js 22 (09 §1, §10.8 TS1). The only Rust is the napi-rs addon `@gitai/native` (09 §5.4), which wraps the pinned upstream `git-ai` crate. Upstream uses `edition = "2024"`, so the Rust toolchain for the addon must be at least 1.85; we pin **1.90.0**.
- Package names and directories are fixed by 09 §2 and §10.8 TS1:

  | Directory | Package name | Kind | Imported as |
  |---|---|---|---|
  | `server/packages/core` | `@gitai/core` | library | `@gitai/core` |
  | `server/packages/native` | `@gitai/native` | napi-rs addon (Rust), not a TypeScript project | `@gitai/native` (only `@gitai/compat` imports it) |
  | `server/packages/compat` | `@gitai/compat` | library (depends on `@gitai/native`) | `@gitai/compat` |
  | `server/packages/gitops` | `@gitai/gitops` | library | `@gitai/gitops` |
  | `server/packages/api` | `@gitai/api` | library plus entry `src/main.ts` (compiled to `dist/main.js`) | `@gitai/api` |
  | `server/packages/worker` | `@gitai/worker` | library plus entry `src/main.ts` | `@gitai/worker` |

  "core" in any task text means `@gitai/core`. Every command in this repo names packages with `pnpm --filter @gitai/<name>`.
- `web/` is owned by T13. Do not create it. `web/` is self-contained and is NOT a workspace member (09 §2, §10.8 TS12): T13 gives it its own `package.json`, `pnpm-lock.yaml` and `.nvmrc`, because compose builds it with context `web/`. The Taskfile must skip web steps when `web/package.json` doesn't exist.
- `deploy/compose/` is owned by T02 and already seeded. The Taskfile refers to `deploy/compose/compose.yaml`; targets that need it must fail with a clear message if it doesn't exist.
- Task runner: [go-task](https://taskfile.dev) v3 (`Taskfile.yml`). Developers install it with `brew install go-task` or `sh -c "$(curl -fsSL https://taskfile.dev/install.sh)"`.
- Other tasks may add a single Taskfile target to `Taskfile.yml` under the registration-line exception (09 §10 A4): T49 adds `kind:up`, `kind:smoke`, `kind:down`; T02 owns the `test:e2e:waf` line (already part of the table below because the seeded compose file has the `waf` profile).

## You own
- `.nvmrc`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`, `tsconfig.build.json`, `eslint.config.mjs`, `.prettierrc`, `.prettierignore`, `vitest.config.ts`, `vitest.shared.ts` (09 §2 names the first five; the rest are tooling files of the same kind, see "TypeScript notes and open questions" item 1)
- `rust-toolchain.toml` (native addon only)
- `Taskfile.yml`
- `.github/workflows/ci.yml`
- `.gitleaks.toml` (seeded; the `server/packages/native/target/` path entry is already updated, verify)
- `.gitignore`
- The initial skeleton files of all six packages: each package's `package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `src/index.ts`, one smoke test, and for `api` and `worker` also `src/main.ts`; for `native` also `Cargo.toml`, `Cargo.lock`, `build.rs`, `rustfmt.toml`, `clippy.toml`, `src/lib.rs`, `index.js`, `index.d.ts`. After this task, each package's owner (T03, T06, T07, T08, T05) takes over its directory.
- Edits to the seeded `pyproject.toml` only if something is missing (it should already be complete).
- Not yours: `deploy/versions.md` (T02), `web/` (T13), `.github/workflows/upstream-drift.yml` (T44), `.github/workflows/infra-validate.yml` (T42), `server/Dockerfile` (T02).

## Interfaces you provide

1. **`.nvmrc`**: the current Node 22 LTS patch version as a bare version (for example `22.x.y`), resolved when you write it; fnm (the project's Node version manager; run `fnm install && fnm use`) reads it. Every `package.json` has `"engines": { "node": ">=22 <23" }`. Record the version in hand-off notes.

2. **`rust-toolchain.toml`** (read only by the `native` package and CI, 09 §1):
   ```toml
   [toolchain]
   channel = "1.90.0"
   components = ["rustfmt", "clippy"]
   profile = "minimal"
   ```

3. **Root `package.json`**: `"private": true`, `"type": "module"`, `"packageManager": "pnpm@9.x.y"` (the latest 9.x patch at the time; pnpm 9 is the 09 §1 pin), `engines` as above, and these scripts (the Taskfile calls them; developers may too):

   | Script | Runs |
   |---|---|
   | `format` | `prettier --write .` |
   | `format:check` | `prettier --check .` |
   | `lint` | `eslint . --max-warnings 0` |
   | `typecheck` | `tsc -b tsconfig.build.json` (builds every package with project references and type-checks sources), then `pnpm -r --filter "./server/packages/*" exec tsc -p tsconfig.json --noEmit` (type-checks tests and configs) |
   | `test:unit` | `vitest run --project unit` |
   | `test:integration` | `vitest run --project integration --passWithNoTests` |

   Root `devDependencies` (all `catalog:`): `typescript`, `eslint`, `@eslint/js`, `typescript-eslint`, `prettier`, `vitest`, `@vitest/coverage-v8`, `tsx`, `@types/node`, `@napi-rs/cli`.

4. **`pnpm-workspace.yaml`**: `packages: ["server/packages/*"]`, plus a `catalog:` that pins **every npm package allowed by 09 §1 and §10.8 TS7** to one exact version, so later tasks never edit this file and never float a version (the analogue of the Rust-era workspace dependency table). Packages reference entries as `"fastify": "catalog:"`. Entries:
   - runtime: `fastify`, `@fastify/cookie`, `fastify-plugin`, `zod`, `kysely`, `pg`, `@clickhouse/client`, `@azure/storage-blob`, `@azure/identity`, `pino`, `jose`, `openid-client`, `nodemailer`, `uuid`, `canonicalize`, `commander`
   - dev and types: `kysely-codegen`, `yaml`, `@types/pg`, `@types/nodemailer`, `@types/node`, plus the root `devDependencies` listed in item 3, `@napi-rs/cli` (major 3) and `@vitest/coverage-v8`
   - Majors are those of 09 §1 (`fastify 5`, `zod 4`, `kysely 0.28`, `pg 8`, `@clickhouse/client 1`, `@azure/storage-blob 12`, `@azure/identity 4`, `pino 9`, `jose 6`, `openid-client 6`, `nodemailer 7`, `uuid 11`, `canonicalize 2`, `commander 13`, `typescript 5.7`, `vitest 3`, `eslint 9`, `typescript-eslint 8`, `prettier 3`); `web/` packages (Next.js, React, recharts, Playwright) are added to the catalog by T13 as a registration line (09 §10 A4). No package outside 09 §1 may be added (TS7).
   - Unused catalog entries are not written to the lockfile; the first package that uses each one pins it. Write the exact resolved versions you used to hand-off notes.

5. **`tsconfig.base.json`** (09 §1): `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `module` and `moduleResolution` = `NodeNext`, `target` `ES2023`, `verbatimModuleSyntax`, `isolatedModules`, `skipLibCheck`, `declaration`, `sourceMap`, `forceConsistentCasingInFileNames`. ESM only.
   Per package: `tsconfig.build.json` (extends the base; `composite: true`; `outDir: dist`; `rootDir: src`; `include: ["src"]`; `exclude: ["src/**/*.test.ts"]`; `references` to the build configs of the packages it depends on) and `tsconfig.json` (extends the base; `noEmit: true`; `include: ["src", "test", "vitest.config.ts"]`; used by ESLint and the test type-check). Root `tsconfig.build.json` has `"files": []` and a `references` entry per TypeScript package (`core`, `compat`, `gitops`, `api`, `worker`; `native` is not a TypeScript project).
   Package `package.json` shape (every TypeScript package): `"name": "@gitai/<dir>"`, `"version": "0.0.0"`, `"private": true`, `"type": "module"`, `"exports": { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } }`, `"engines"`, and scripts `build` (`tsc -b tsconfig.build.json`), `test` (`vitest run --project unit --passWithNoTests`), `test:integration` (`vitest run --project integration --passWithNoTests`). Dependencies between packages are `"@gitai/core": "workspace:*"`. Dependency edges for the skeleton: `compat` → `native`; `gitops` → `compat`, `core`; `api` → `core`, `compat`, `gitops`; `worker` → `core`, `compat`, `gitops`. Add no other dependency in this task except the dev dependencies `kysely-codegen` and `tsx` (see item 10) and whatever the smoke tests need (vitest only).

6. **Lint and format configuration.**
   - `.prettierrc`: `printWidth: 110`, `singleQuote: false`, `trailingComma: "all"`. `.prettierignore`: `dist`, `node_modules`, `pnpm-lock.yaml`, `server/packages/native/target`, `server/packages/native/index.js`, `server/packages/native/index.d.ts`, `server/packages/core/src/db/schema.generated.ts`, `web` (T13 formats web with its own scripts), `docs`, `deploy`, `tests`, `*.md`.
   - `eslint.config.mjs` (ESLint 9 flat config, `typescript-eslint` `strictTypeChecked` and `stylisticTypeChecked`, `parserOptions.projectService: true`): ignores `**/dist/**`, `**/node_modules/**`, `server/packages/native/**`, `server/packages/core/src/db/schema.generated.ts`, `web/**`, `tests/**`, `deploy/**`, `docs/**`. Rules at `error` for non-test files, encoding 09 §9 item 3: `@typescript-eslint/no-floating-promises`, `@typescript-eslint/no-explicit-any`, `@typescript-eslint/no-non-null-assertion`, `@typescript-eslint/ban-ts-comment` (all of `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`), `@typescript-eslint/no-unsafe-type-assertion` (an unchecked `as` cast is allowed only directly after a zod parse or a type guard, with a one-line `eslint-disable-next-line` comment naming that reason), `no-console`, and `no-restricted-syntax` for (a) `ThrowStatement > NewExpression[callee.name="Error"]` (message: "throw AppError or the package's own error class for an expected failure") and (b) `NewExpression[callee.name="Date"][arguments.length=0]` and `CallExpression[callee.object.name="Date"][callee.property.name="now"]` (message: "use stores.clock.now()", 09 §10 TS6). Files matching `**/*.test.ts` and `**/test/**` switch off `no-non-null-assertion`, `ban-ts-comment`, the `no-restricted-syntax` Date rule and `no-explicit-any` only for the pattern `vi.fn` mocks; everything else stays on. `server/packages/core/src/clock.ts` is exempt from the Date rule (it implements the clock). Both `lint` and CI run with `--max-warnings 0`.

7. **Vitest** (`vitest 3`, 09 §8.1). `vitest.shared.ts` exports `packageProjects(dir)` returning two projects: `unit` (`include: ["src/**/*.test.ts"]`, environment `node`) and `integration` (`include: ["test/**/*.int.test.ts"]`, `testTimeout: 30000`, `hookTimeout: 60000`; vitest 3.2.7 accepts `maxWorkers: 4` only in the top-level `test` options of each `vitest.config.ts`, and file parallelism is on by default; 09 §10.8 TS14); both resolve `@gitai/<name>` to `server/packages/<name>/src/index.ts` through `resolve.alias` (and `@gitai/native` to `server/packages/native/index.js`), so tests need no prior `tsc -b`. Each package's `vitest.config.ts` is `export default defineConfig({ test: { projects: packageProjects(import.meta.dirname) } })`. Root `vitest.config.ts` is `defineConfig({ test: { maxWorkers: 4, projects: workspaceProjects(import.meta.dirname) } })`, where `workspaceProjects(root)` (also in `vitest.shared.ts`) returns the same two projects with workspace-wide include globs (`server/packages/*/src/**/*.test.ts` and `server/packages/*/test/**/*.int.test.ts`); vitest 3.2.7 ignores a nested `test.projects`, so listing `["server/packages/*"]` fails with `No projects matched the filter "unit"` (09 §10.8 TS14, `docs/questions/T01-q1.md`). This layout makes both of these work (09 §5.0): `pnpm --filter @gitai/core test` and `pnpm --filter @gitai/api exec vitest run test/t14_notes.int.test.ts -t conformance_1_upload_counts`.

8. **Skeleton packages that compile and pass one smoke test each:**
   - `@gitai/core`: `src/index.ts` containing only `// Shared library. Owned by T03.` and `export {};`. Smoke test `src/index.test.ts`: `skeleton_imports` (dynamic `import("./index.js")` resolves).
   - `@gitai/native`: napi-rs skeleton, see item 11. No TypeScript project.
   - `@gitai/compat`: `src/index.ts` with `// Owned by T06.` and `export { metricsApiVersion as METRICS_API_VERSION }`-style wiring that really loads the addon, i.e. `import { metricsApiVersion } from "@gitai/native"; export const METRICS_API_VERSION: number = metricsApiVersion();` so the pinned upstream crate is compiled and linked from day one. Smoke test `src/index.test.ts`: `upstream_api_version_is_1` (see "Tests to write"). `@gitai/native` is the only package that may be imported here as `@gitai/native` (09 §5.4).
   - `@gitai/gitops`: `src/index.ts` with `// Owned by T07.` and `export {};`; smoke test `skeleton_imports`.
   - `@gitai/api`: `src/index.ts` (`// Owned by T08.` and `export {};`) and `src/main.ts`: `process.stdout.write("gitai-api: skeleton (owned by T08)\n");` (no `console.*`). Smoke test `skeleton_imports`. Scripts: add `"start": "node dist/main.js"`.
   - `@gitai/worker`: same pattern, `process.stdout.write("gitai-worker: skeleton (owned by T05)\n");`.
   Every `index.ts` is the only place `export *` is allowed (09 §2); the skeletons need none.

9. **`.gitleaks.toml`** (seeded): extends the default rules (`[extend] useDefault = true`) and allow-lists the paths that hold fake development and test secrets only: `deploy/compose/.env.example`, `deploy/compose/.env.test`, `tests/fixtures/`, plus the exact documentation placeholder values in 09 §10 G43 item 1 as anchored `regexes` in the single `[allowlist]` table. **One change:** the Rust-era fourth path `^server/target/` becomes `^server/packages/native/target/` (the native addon's Cargo build directory). Node's `node_modules/` and `dist/` are git-ignored and never scanned, so they get no entry. No other path or value is added.

10. **`Taskfile.yml`** (seeded; verify and adjust) targets (exact names; other tasks, CI and `AGENTS.md` §3 call them). Version `'3'`. Variable `COMPOSE: docker compose -f deploy/compose/compose.yaml`. `NATIVE: --manifest-path server/packages/native/Cargo.toml`.

   | Target | Does |
   |---|---|
   | `fmt` | `pnpm run format:check`; `cargo fmt {{.NATIVE}} --check`; `pnpm -C web run --if-present format:check` if `web/package.json` exists; `uv run --group e2e ruff format --check tests` if `tests/` exists |
   | `fmt:fix` | `pnpm run format`; `cargo fmt {{.NATIVE}}`; `pnpm -C web run --if-present format` if web exists; `uv run --group e2e ruff format tests` |
   | `lint` | `pnpm run typecheck`; `pnpm run lint`; `cargo clippy {{.NATIVE}} --all-targets -- -D warnings`; `pnpm -C web lint` and `pnpm -C web typecheck` if web exists; `uv run --group e2e ruff check tests` if `tests/` exists (typecheck runs first because typed ESLint reads the built `.d.ts` files of the other packages) |
   | `test` | `test:unit` then `test:integration` (takes no arguments) |
   | `test:unit` | `native:build`; `pnpm run test:unit` (vitest project `unit`); `cargo test {{.NATIVE}}`; `pnpm -C web test` if web exists |
   | `test:integration` | `stack:stores` with `ENV_FILE=deploy/compose/.env.test`; then, with the localhost environment below, `task migrate` and `pnpm run test:integration` (vitest project `integration`, 09 §8.1) |
   | `test:e2e` | `stack:test` then `docker compose ... --env-file deploy/compose/.env.test --profile test run --rm e2e-runner uv run --group e2e pytest tests/e2e {{.CLI_ARGS}}` (forwards everything after `--` to pytest) |
   | `test:e2e:waf` | as `test:e2e` but with `--profile waf` added to the stack and `-e E2E_BASE_URL=https://waf:8443` on the runner; default pytest selection `-k 't14 or t16 or t19'` (T02, OPS-022) |
   | `stack:stores` | `docker compose ... --profile stores up -d --wait`; takes `ENV_FILE` (default `deploy/compose/.env`; `test:integration` passes `deploy/compose/.env.test`, 09 §10 G43 item 3) |
   | `stack:up` | `docker compose ... --env-file deploy/compose/.env --profile stores --profile app {{.OPTIONAL_PROFILES}} up -d --build --wait` |
   | `stack:test` | `docker compose ... --env-file deploy/compose/.env.test --profile stores --profile app --profile test {{.OPTIONAL_PROFILES}} up -d --build --wait` |
   | `stack:down` | `docker compose ... --profile '*' down -v`, always with `deploy/compose/.env.test` so it works without a dev `.env` |
   | `certs` | runs `sh deploy/compose/scripts/make-certs.sh` (seeded by T02) |
   | `migrate` | `pnpm --filter @gitai/api exec tsx src/main.ts migrate` (09 §5.0; the `migrate` subcommand is T08's; creates the runtime and dictionary logins, 09 §10 G24) |
   | `db:types` | `stack:stores` with `ENV_FILE=deploy/compose/.env.test`; with the localhost environment below, `task migrate`; then `pnpm --filter @gitai/core exec kysely-codegen --dialect postgres --url "$MIGRATE_DATABASE_URL" --out-file src/db/schema.generated.ts` (09 §10 TS3; T03 owns the generated file and T04's migrations make it complete) |
   | `native:build` | `pnpm --filter @gitai/native build` (debug build: `napi build --platform`, produces the `.node` file next to `index.js`); `NATIVE_RELEASE=1 task native:build` runs `build:release` (`napi build --platform --release`) |
   | `docs:lint` | `uv run docs/diagrams/lint.py` |
   | `docs:render` | `uv run docs/diagrams/render.py` |
   | `secrets:scan` | `docker run --rm -v "$PWD:/repo" -w /repo zricethezav/gitleaks:v8.21.2 detect --source /repo --config /repo/.gitleaks.toml --redact --no-banner` |

   `test:integration` and `db:types` share a **localhost environment**: a Taskfile variable `LOCAL_ENV` holding this shell snippet, used by both (single definition):
   ```sh
   set -eu
   # Load the test env and point every compose host name at localhost: the host names only resolve inside the compose network (09 §10 G18).
   set -a; . deploy/compose/.env.test; set +a
   local_host() { printf '%s' "$1" | sed -E 's#(://([^/@]*@)?)[A-Za-z0-9._-]+([:/])#\1localhost\3#g'; }
   export DATABASE_URL="$(local_host "$DATABASE_URL")"
   export MIGRATE_DATABASE_URL="$(local_host "$MIGRATE_DATABASE_URL")"
   export CLICKHOUSE_URL="$(local_host "$CLICKHOUSE_URL")"
   export BLOB_CONNECTION_STRING="$(local_host "$BLOB_CONNECTION_STRING")"
   # CLICKHOUSE_PG_USER, CLICKHOUSE_PG_PASSWORD, CLICKHOUSE_USER and CLICKHOUSE_PASSWORD are not URLs.
   ```
   so `migrate` and the integration tests see `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_PG_USER`, `CLICKHOUSE_PG_PASSWORD`, `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` and `BLOB_CONNECTION_STRING` from `deploy/compose/.env.test` with each compose host name replaced by `localhost`. (`task migrate` run on its own uses whatever environment the developer exported; `test:integration` and `db:types` run it inside the localhost environment.)

   `OPTIONAL_PROFILES` is a Taskfile variable computed with `sh:` so services whose files belong to later tasks start only once those files exist:
   ```yaml
   vars:
     OPTIONAL_PROFILES:
       sh: |
         p=""
         [ -f web/package.json ] && p="$p --profile web"
         [ -f deploy/otel-collector/config.yaml ] && p="$p --profile otel"
         [ -d deploy/cube/model ] && p="$p --profile cube"
         echo "$p"
   ```
   Every target that uses `deploy/compose/compose.yaml` first runs a precondition: `test -f deploy/compose/compose.yaml` with message `deploy/compose/compose.yaml not found: T02 (dev stack) is not merged yet`. Use go-task `preconditions:`. (The compose file is seeded, so the message appears only if someone deletes it; the precondition stays because the Definition of done proves it is wired.)
   `task test:e2e -- -k t14` passes `-k t14` through to pytest (that's what `{{.CLI_ARGS}}` does). `task test` does not forward arguments; to run one integration test file use `pnpm --filter @gitai/<pkg> exec vitest run test/<file>.int.test.ts -t <name>` (09 §5.0).

11. **`@gitai/native` skeleton** (09 §5.4; T06 fills it). Everything in this package is Rust except `package.json`, `index.js` and `index.d.ts`:
   - `Cargo.toml`: `[package] name = "gitai-native"`, `edition = "2024"`, `rust-version = "1.90"`, `license = "Apache-2.0"`, `publish = false`; an empty `[workspace]` table (so Cargo doesn't look upward); `[lib] crate-type = ["cdylib", "rlib"]`; `[dependencies] napi = { version = "3", default-features = false, features = ["napi9", "async"] }`, `napi-derive = "3"`, `git-ai = { git = "https://github.com/git-ai-project/git-ai", rev = "cb36be43183841dfb378921eeb167469732667ce" }`; `[build-dependencies] napi-build = "2"`; `[profile.release] debug = "line-tables-only"`, `[profile.dev.package."*"] opt-level = 1`. If a feature name or major doesn't exist for the resolved version, remove the feature, keep the crate, and note it in hand-off notes. `Cargo.lock` is committed.
   - `build.rs`: `napi_build::setup();`. `rustfmt.toml`: `edition = "2024"`, `max_width = 110`. `clippy.toml`: `too-many-arguments-threshold = 10`.
   - `src/lib.rs`: `//! Owned by T06. napi-rs wrapper over the pinned upstream git-ai crate (09 §5.4).` and one exported function: `#[napi] pub fn metrics_api_version() -> u32 { git_ai::metrics::METRICS_API_VERSION as u32 }` (napi-rs exposes it to JavaScript as `metricsApiVersion`). No business logic, no `unwrap()` or `expect()`.
   - `package.json`: `"name": "@gitai/native"`, `"private": true`, `"main": "index.js"`, `"types": "index.d.ts"`, `"napi": { "binaryName": "gitai-native", "targets": ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu", "aarch64-apple-darwin"] }` (09 §1: linux-x64-gnu, linux-arm64-gnu, darwin-arm64; no musl), scripts `build` (`napi build --platform`) and `build:release` (`napi build --platform --release`), devDependency `@napi-rs/cli: catalog:`.
   - `index.js` and `index.d.ts` are the loader and type declarations that `napi build` generates; commit them (so `tsc -b` and ESLint need no Rust build). The `.node` binaries are git-ignored.

12. **`.gitignore`** (seeded: verify it contains at least these entries, and extend it only if a task needs more): `node_modules/`, `dist/`, `*.tsbuildinfo`, `coverage/`, `server/packages/native/target/`, `server/packages/native/*.node`, `web/.next/`, `deploy/compose/.env`, `deploy/compose/certs/`, `**/*.pem` with the exception `!tests/fixtures/**/*.pem`, the exception `!deploy/compose/.env.test` (09 §10 G43 item 2), `.pytest_cache/`, `__pycache__/`, `.ruff_cache/`, `.venv/`, `.DS_Store`.

## Interfaces you consume
- None. You only need network access to the npm registry, crates.io and GitHub (for the `git-ai` git dependency of the native package) and Docker (for the secret scan).

## Steps
1. Write `.nvmrc`, `.gitignore` and `rust-toolchain.toml` as above. Install Node and pnpm as pinned (`fnm use`, `corepack enable`).
2. Write root `package.json`, `pnpm-workspace.yaml` (with the catalog), `tsconfig.base.json`, `tsconfig.build.json`, `.prettierrc`, `.prettierignore`, `eslint.config.mjs`, `vitest.shared.ts`, `vitest.config.ts`.
3. Create the five TypeScript packages and the `native` package skeleton as in item 8 and item 11. Write the smoke tests first, in particular `upstream_api_version_is_1` in `server/packages/compat/src/index.test.ts` (it fails until step 5).
4. Run `pnpm install`; commit `pnpm-lock.yaml`. Confirm `pnpm install --frozen-lockfile` is clean.
5. Run `task native:build` (several minutes the first time: it compiles upstream `git-ai`), commit the generated `server/packages/native/index.js`, `index.d.ts` and `Cargo.lock`. Then run `pnpm run typecheck`, `pnpm run lint`, `pnpm run test:unit` and `cargo test --manifest-path server/packages/native/Cargo.toml`.
6. Write `Taskfile.yml` (version `'3'`) with the targets in the table. Use `status` and `preconditions` so web and compose steps are skipped or explained when their files don't exist.
7. Edit `.gitleaks.toml` (the one path entry) and run `task secrets:scan`; it must exit 0.
8. Run `uv lock` and `uv sync --group e2e` and confirm nothing changed in `pyproject.toml` or `uv.lock` (they are seeded).
9. Write `.github/workflows/ci.yml`:
    - Triggers: `push` to `main`, `pull_request`.
    - Job `changes` (09 §10 G48): `actions/checkout@v7` with `fetch-depth: 0`; lists the changed files with `git diff --name-only "$BASE...$HEAD"` (the PR's base and head, or the push's previous and new head, passed through `env`) and outputs `code=false` when every file is under `docs/` or `orchestrator/` or ends in `.md`, otherwise `code=true` (also when the list can't be made). `lint`, `unit`, `integration` and `e2e` have `needs: changes` and `if: needs.changes.outputs.code == 'true'`; `docs` and `secrets` always run.
    - Shared setup steps for `lint`, `unit` and `integration` (ubuntu-24.04), in this order: `actions/checkout@v7`; `dtolnay/rust-toolchain@1.90.0` with `components: rustfmt, clippy` (Rust is needed only for the native addon); `Swatinem/rust-cache@v2` with `workspaces: server/packages/native`; `arduino/setup-task@v3.0.0`; `astral-sh/setup-uv@v10.3.3` with `version: "0.13.5"`; `pnpm/action-setup@v6`; `actions/setup-node@v7` with `node-version-file: .nvmrc` and `cache: pnpm`; `pnpm install --frozen-lockfile` (one root lockfile covers `web/` once T13 adds it).
    - Job `lint`: the shared setup, then `task fmt lint`.
    - Job `unit`: the shared setup, then `task test:unit`.
    - Job `integration`: runs for code changes, and a first step's output skips the remaining steps until `deploy/compose/compose.yaml` exists (`hashFiles()` isn't allowed in a job-level `if`; 09 §10 G43 item 4); the shared setup, then `task test:integration`. Then the pinned-binary tests (REC-007; T02F1-R3): resolve the rev with `sed -n 's/^ARG GITAI_REV=//p' server/Dockerfile`, restore or build the binary (`actions/cache@v4` keyed on the rev, path `${{ runner.temp }}/git-ai`; on a miss `OSS_BUILD=1 cargo install --locked --git https://github.com/git-ai-project/git-ai --rev <rev> --root "${{ runner.temp }}/git-ai" git-ai`), then run `GITAI_BIN=${{ runner.temp }}/git-ai/bin/git-ai pnpm --filter @gitai/compat exec vitest run --project unit src/runner.test.ts --passWithNoTests` (T06 names its runner test file `src/runner.test.ts`, in the unit project, and skips its binary-dependent cases with `it.skipIf(!process.env.GITAI_BIN)`; 09 §10.8 TS14). The steps that read `server/Dockerfile` also require `hashFiles('server/Dockerfile') != ''` in their step-level `if:` and fail if the extracted rev is empty.
    - Job `e2e`: runs for code changes, with its steps skipped until `tests/e2e/conftest.py` exists (same mechanism); `task certs && task test:e2e`; upload `tests/e2e/artifacts/` on failure with `actions/upload-artifact@v7`.
    - Job `docs`: `uv run docs/diagrams/lint.py`.
    - Job `secrets`: `actions/checkout@v7` with `fetch-depth: 0` (the scan covers history); `arduino/setup-task@v3.0.0`; `task secrets:scan`.
    - Document in the workflow header comment that branch protection on `main` must require `lint`, `unit`, `integration`, `e2e`, `docs` and `secrets` (OPS-003: results gate the merge). Setting branch protection is a repo-admin action; list it in hand-off notes.
10. Run every command in "Definition of done" on a committed tree.

## Rules and edge cases
- Pin GitHub Actions to the versions written here; never `@main`/`@master` (09 §10 G41). If a pinned image or action tag doesn't exist, use the nearest newer patch of the same line and record it in hand-off notes.
- Do not add application code. Skeletons only. Owners replace these files. Every skeleton file that an owner will replace starts with the placeholder header (`// Owned by Txx.` or `// Placeholder. Owned by Txx.`, 09 §10 A5).
- The `git-ai` dependency of the native package is large; the first build takes several minutes. Don't remove it to save time: T06 depends on it compiling under our toolchain. If it fails to compile on 1.90.0, report the exact error in hand-off notes and try 1.91.0; record the final choice in `rust-toolchain.toml` and CI.
- `pnpm run lint` and `cargo clippy -D warnings` must pass on the skeletons (no unused imports etc.). Don't switch off a rule to get green.
- Versions are exact in `pnpm-lock.yaml`; nothing floats (09 §1). `package.json` files outside the catalog may not contain a literal version for a registry package: use `catalog:` or `workspace:*`.
- The secret scan must not be weakened to pass: only the three allow-listed paths and the exact placeholder values in 09 §10 G43 item 1 may be excluded; no file is skipped.
- No `console.*` and no `new Date()` or `Date.now()` without an argument in skeletons or tests (09 §9 item 3). The ESLint Date rule is switched off for test files (item 6), so tests may construct fixed dates; skeleton tests use none.

## Tests to write
| Test | Input | Expected |
|---|---|---|
| `server/packages/compat/src/index.test.ts` test `upstream_api_version_is_1` | `expect(METRICS_API_VERSION).toBe(1)` | passes (proves the addon loads and upstream links; OPS-002) |
| `src/index.test.ts` test `skeleton_imports` in `core`, `gitops`, `api`, `worker` | `await import("./index.js")` | resolves |
| `cargo test --manifest-path server/packages/native/Cargo.toml` | the `metrics_api_version` unit test (`assert_eq!(metrics_api_version(), 1)`) | passes |
| Secret scan clean (`task secrets:scan`) | the repo after this task | exit 0, `no leaks found` (PLT-014, NFR-014 AC1) |
| Secret scan catches a leak | temporarily add a file `leak.txt` containing `AKIAIOSFODNN7EXAMPLE` plus a fake 40-char secret, run `task secrets:scan`, then delete the file | exit non-zero; the finding names `leak.txt` |
| CI dry run | push a branch | `lint`, `unit`, `docs`, `secrets` jobs green; `integration`/`e2e` skipped or with their steps skipped until T02 and T09 files exist (OPS-003) |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm install --frozen-lockfile` exits 0 and `pnpm exec tsc -b tsconfig.build.json` exits 0 with the pinned Node.
- [ ] `task native:build` exits 0 with Rust 1.90.0 (or the documented fallback) and `cargo test --manifest-path server/packages/native/Cargo.toml` passes.
- [ ] `task fmt`, `task lint`, `task test:unit`, `task docs:lint` and `task secrets:scan` each exit 0 on a fresh clone.
- [ ] `task --list` shows every target in the table (`fmt`, `fmt:fix`, `lint`, `test`, `test:unit`, `test:integration`, `test:e2e`, `test:e2e:waf`, `stack:stores`, `stack:up`, `stack:test`, `stack:down`, `certs`, `migrate`, `db:types`, `native:build`, `docs:lint`, `docs:render`, `secrets:scan`).
- [ ] With `deploy/compose/compose.yaml` temporarily moved away, `task stack:up` prints `deploy/compose/compose.yaml not found: T02 (dev stack) is not merged yet` and exits non-zero; `task test:e2e -- -k foo` prints the same precondition message (proves the targets are wired).
- [ ] `uv sync --group e2e` exits 0 and `uv run --group e2e pytest --version` prints a version ≥ 8.
- [ ] `grep -nE '"[^"]+": "[\^~0-9]' server/packages/*/package.json | grep -v '"version"'` prints nothing (every registry dependency comes from the catalog).
- [ ] The CI workflow passes on a PR with jobs `lint`, `unit`, `docs`, `secrets` green.
- [ ] 09 §9 items 1, 3, 6 and 7 hold.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs and its Evidence block is the real, unedited output of the commands above, run on a committed tree (never retyped or summarised).

## Out of scope
- Any real code in packages, compose files, Dockerfiles, web app, migrations.
- `.github/workflows/upstream-drift.yml` (T44), `.github/workflows/infra-validate.yml` (T42).
- Configuring branch protection in GitHub (a repo-admin action; list it in hand-off notes).
- The `gen-metrics-fixtures` Rust binary and the real addon functions (T06).

## Hand-off notes
- Record in the PR: the Node patch version in `.nvmrc`, the resolved versions of every catalog package actually used (in particular `fastify`, `kysely`, `zod`, `typescript`, `vitest`), the resolved `napi`, `napi-derive` and `napi-build` crate versions and any feature you had to drop, and the gitleaks image tag used.
- Tell T02 the exact compose path and profile names the Taskfile expects: file `deploy/compose/compose.yaml`; env files `deploy/compose/.env` (dev, git-ignored, copied from `.env.example`) and `deploy/compose/.env.test` (committed, fake secrets only); profiles `stores`, `app`, `test`, `waf`, plus optional `web`, `otel`, `cube` (enabled automatically when `web/package.json`, `deploy/otel-collector/config.yaml` or `deploy/cube/model/` exist); service `e2e-runner`; script `deploy/compose/scripts/make-certs.sh`. Also that CI's `integration` job reads `ARG GITAI_REV=` from `server/Dockerfile`.
- Tell T08 that `task migrate` runs `pnpm --filter @gitai/api exec tsx src/main.ts migrate`, so `main.ts` must accept a `migrate` subcommand (09 §5.0).
- Tell T13 that `task fmt` calls `pnpm -C web run --if-present format:check` and `task lint` calls `pnpm -C web lint` and `pnpm -C web typecheck`; a `format:check` script is optional. `web/` is not in the root pnpm workspace: T13 keeps its own lockfile and pins its own dependencies (still limited to the 09 §1 web list).
- Tell T03, T04 and every later task that the catalog already holds every allowed npm package (09 §1, §10.8 TS7), so they add `"x": "catalog:"` lines to their own package's `package.json` only. `task db:types` is wired but can't produce a complete `schema.generated.ts` until T04's migration runner exists.
- Tell T06 that the addon skeleton exports only `metricsApiVersion`, that `index.js` and `index.d.ts` are committed and regenerated by `napi build`, and that CI expects the runner tests in `server/packages/compat/src/runner.test.ts`.
- Ask the repo admin to require the six CI jobs on `main`.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **Root tooling files not named in 09 §2.** 09 §2 lists `.nvmrc, package.json, pnpm-workspace.yaml, tsconfig.base.json, eslint.config.mjs, .prettierrc` for T01. This task also creates `tsconfig.build.json`, `.prettierignore`, `vitest.config.ts`, `vitest.shared.ts`, `.gitignore` and per-package configs. Suggested default: treat them as T01-owned tooling files; add them to the 09 §2 list at the next amendment.
2. **pnpm catalog.** 09 §1 says exact versions are written into `pnpm-lock.yaml` by T01 and never floated, but doesn't say how later tasks add packages without editing a T01 file. Suggested default: the `catalog:` in `pnpm-workspace.yaml` (item 4) holds every allowed package, mirroring the Rust-era workspace dependency table; a package outside it is an "ask first" item (TS7).
3. **Separate lockfile for `web/`. Decided (09 §2, TS12):** `web/` has its own lockfile; CI installs it in its own step with `cache-dependency-path: web/pnpm-lock.yaml`.
4. **Strictness of the "no unchecked cast" rule.** 09 §9 item 3 forbids unchecked `as` casts but allows a cast after a zod parse or type guard. ESLint can't see that context, so item 6 uses `no-unsafe-type-assertion` plus a justified `eslint-disable-next-line` comment. Suggested default: keep it; reviewers check the comment names the guard.
5. **Native test ordering.** `test:unit` runs `native:build` (a debug build) first because `@gitai/compat` tests load the `.node` file. Suggested default: keep the debug build for dev and CI unit runs; only T02's Dockerfile and release packaging use `build:release`.
6. **Print width.** 09 sets no Prettier width. Suggested default: 110, matching the Rust-era `rustfmt` `max_width`.
7. **Compat runner test file name. RESOLVED:** T06 puts them in `server/packages/compat/src/runner.test.ts` (unit project, no stores) and CI runs that file with `GITAI_BIN` set; T06 uses it or tell T01's owner to change CI.
8. **`kind:*` targets.** The Rust-era T01 didn't define them either (T49 adds them under 09 §10 A4); this edition keeps that split.
