# Kickoff: running coding agents on the build

How to hand the build to coding agents, one task at a time, in the order of [08-build-plan.md](08-build-plan.md). Agents get their instructions from [AGENTS.md](../AGENTS.md) (Claude Code loads it through `CLAUDE.md`) and from their task file; this page is for the person running them.

## 1. One-time setup

1. **Create the repo outside OneDrive** from the seed folder (see START-HERE.md), for example `~/dev/git-ai-server-ts`. Build output (`node_modules/`, native `target/`) is large and OneDrive syncing slows and breaks builds; the path also must not need quoting everywhere.
2. **Protect `main`** on GitHub where your plan allows it (private repositories need GitHub Pro or an organisation plan): pull requests required, the six CI jobs required (T01 creates `.github/workflows/ci.yml`; turn this on once T01 is merged).
3. **Install the tools:** Docker (8 GB memory or more for the kind profile), `uv`, `go-task`, `mkcert`, `gitleaks`, Node 22 and pnpm 9 (T01 writes `.nvmrc`), and Rust 1.90 (only for the native addon, `rust-toolchain.toml`), and Claude Code. No Azure, GitHub App or Entra is needed until staging: the test stack mocks them (09 §10 G38).

## 2. Run one agent per task

Each agent works on one task, on its own branch, in its own worktree, so agents in the same wave don't touch each other's files.

```sh
cd ~/dev/git-ai-server-ts && git pull
git worktree add ../wt-T02 -b task/T02-dev-stack     # branch name: task/Txx-short-name
cd ../wt-T02 && claude
```

Kickoff prompt for a build task (replace `T02` and the file name):

> Implement task T02 from `docs/tasks/T02-dev-stack.md`. Follow AGENTS.md: copy the §2 checklist into your todo list, read 09 (including all of §10) and your task file first, change only the files you own (plus registration lines), write the tests first, run the task's Definition of done and the 09 §9 checks, and open a PR with the template in AGENTS.md §8; the PR Evidence block holds the real, unedited output of the Definition-of-done commands/bin/evidence` (AGENTS.md §4 item 4). If the contracts are unclear or contradict each other, stop and write the question in your hand-off notes instead of guessing.

Kickoff prompt for an integration checkpoint (I1 to I6):

> Run integration checkpoint I1 from `docs/tasks/I1-identity-notes.md`. Follow AGENTS.md §10: don't build features; wire, configure and run the scenarios; fix only integration defects and list each with file, line and owning task; the checkpoint passes when its suite passes 3 runs in a row on a clean stack. Write `docs/integration/I1-report.md` and open a PR on branch `integration/I1`.

When the PR is merged, remove the worktree: `git worktree remove ../wt-T02`.

## 3. Order of work

A wave starts when every task it depends on is merged. Tasks in the same wave run in parallel, one agent each. The task index in 08 lists each task's dependencies.

| Wave | Tasks | Then |
|---|---|---|
| 0 | T01 | |
| 1 | T02, T03, T06 | |
| 2 | T04, T07, T42 (infrastructure can start early and finish in wave 8) | |
| 3 | T05, T08 | |
| 4 | T09, T10, T22 | |
| 5 | T11, T12, T18, T20, T23, T25, T27, T30 | |
| 6 | T13, T14, T16, T19, T21, T26 | **I1** |
| 7 | T15, T17, T24, T44, T45 | **I2** |
| 8 | T28, T29, T31, T33, T41, T43 | **I3** |
| 9 | T34, T38, T46, T49 | |
| 10 | T32, T35, T50 | **I4** |
| 11 | T36, T39 | |
| 12 | T37, T40, T47 | |
| 13 | T48 | **I5**, then **I6** |

The busiest wave is 5 (8 agents). A checkpoint must pass before the next wave starts; a failed scenario is a defect against the task that owns it, fixed on that task's branch.

## 4. Reviewing and merging a PR

Before merging, check:
- [ ] CI is green.
- [ ] The PR's "Evidence" has the real output of every Definition-of-done command, ending in a pass summary.
- [ ] "Files changed outside You own" lists registration lines only.
- [ ] Every requirement ID in the task's Implements row has a test that names it.
- [ ] Hand-off notes are filled in; read their questions and follow-ups.

A second agent can do a first-pass review with `/code-review` on the PR before you look.

## 5. When an agent asks a question

Build agents never change contracts. A question (a gap or contradiction in 09, a SPECS ambiguity, an UNVERIFIED item that proved false) comes back to the planning side (09 §10 G42):
- If the answer doesn't change a contract, the agent applies it and records the question and answer in its `docs/handoffs/<ID>.md`.
- If it does, answer it as a new 09 §10 amendment (next free `Gnn`) plus the SPECS and task-file changes (and a decision in 02 when it's an owner choice), with the question and answer in `docs/questions/<ID>-q<n>.md`, in a planning pull request. Run `uv run docs/diagrams/lint.py` and `python3 docs/diagrams/trace.py --check` first.
- The agent continues once the planning PR is merged, after rebasing on `main`.


Agents also leave follow-ups for later tasks in `docs/handoffs/<ID>.md`; each new agent reads the files that mention its ID before starting.

Facts to verify during the build (SPECS §26.2, VQ1 to VQ10) are settled by the task that meets them; it records the result and the integrator copies it into 02.

## 6. What the owner supplies, and when

| Before | Item |
|---|---|
| Wave 0 | GitHub repo access for the agents; branch protection on `main` |
| M1 | The org list, slugs and the Entra groups mapped to each org; the platform superuser group or `PLATFORM_SUPERUSER_EMAILS` (D63, D64) |
| M4 | Whether Entra SSO is configured on GitHub at org level, enterprise level or through EMU, and the matching owner token (D49) |
| M7 | Seat prices and the Claude licence group (D44); the production signal (D33); the ACS email sender domain and any non-Entra OIDC providers (D64) |
| I6 | An Azure subscription and resource groups for staging; a staging GitHub App and Entra app registration; Key Vault values |

## 7. Useful commands

```sh
task stack:test && task test:e2e -- -k t14   # one task's e2e tests on the mocked, offline stack
task kind:up && task kind:smoke              # the Helm chart on a local cluster (after T49)
uv run docs/diagrams/lint.py                 # doc lint, after any doc edit
python3 docs/diagrams/trace.py --check       # every requirement has a task
```
