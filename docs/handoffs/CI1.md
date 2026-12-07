# CI1 hand-off: make the GitHub Actions workflows pass on Linux

## What was built
Fixes for the failures of runs 47595711783 and 47682268690 on `ci/CI1`.

| # | Failure | Root cause | Fix | File (owner) |
| --- | --- | --- | --- | --- |
| 1 | lint: `prettier: not found` | `web/` is not a workspace member, so the root install never installs `web/node_modules` | `pnpm -C web install --frozen-lockfile` in `lint` and `unit` | `.github/workflows/ci.yml` (T01) |
| 2 | integration: no `gitai-native.linux-x64-gnu.node` | the job never built the addon | `task native:build` before `task test:integration` | `.github/workflows/ci.yml` (T01) |
| 3 | e2e: `set: Illegal option -o pipefail` | `sh` is dash on Ubuntu, `make-certs.sh` is bash | `task certs` runs `bash` | `Taskfile.yml` (T01, one command line) |
| 4 | unit: `large_commit_stays_responsive` 13 ms vs 10 ms | wall-clock threshold depends on runner load | replaced by a count of event-loop yields (at least 30 for 200k lines) plus a best-of-three linear-scaling ratio (double the input, under 3.5x) | `server/packages/worker/src/attribution.test.ts` (T24) |
| 5 | unit: `abort_kills_git_and_rejects_with_timeout`, `ps` still lists the fetch after abort | `execFile` SIGKILLs only `git`; on Linux the `git-remote-http` helper keeps running against the hung server | git runs `detached` (own process group) and the group is SIGKILLed on abort and on any failure | `server/packages/gitops/src/runner.ts` (T07) |
| 6 | integration: `gitai_bench.int.test.ts` three tests exit 1 not 2 | the child is `node --import tsx src/bin/gitai-bench.ts`; `@gitai/*` resolve through `exports` to `dist/`, which CI never built (it exists on developer machines after `task lint`) | `pnpm exec tsc -b tsconfig.build.json` before the integration tests | `.github/workflows/ci.yml` (T01) |

## How it was tested
Fixes 5 and 6 and the test rewrite in 4 could not be run on this machine: the worktree has no `node_modules` and installs are forbidden. They are verified only by the CI run on `ci/CI1`. Cause 6 is inferred from the package `exports` and the test's child command, not from the child's stderr (the log does not print it).

## Deviations and contract gaps
- Edits to T07 and T24 files are limited to the root causes above.
- Follow-up for T32: the integration test would not need `dist/` if it ran the compiled `dist/bin/gitai-bench.js`, as the script header says.
- Other workflows (kind-smoke, infra-validate, terraform, upstream-drift) were not examined.
