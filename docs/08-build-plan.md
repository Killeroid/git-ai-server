# 08 — Build plan: tasks for coding agents

The implementation plan (06) broken into **50 build tasks** (`T01`–`T50`) and **6 integration checkpoints** (`I1`–`I6`). Each task is written so one coding agent can build it alone, from its task file plus [09-build-contracts.md](09-build-contracts.md).

## How to hand out a task
Give the agent, in this order:
1. [AGENTS.md](../AGENTS.md) (agents that read it automatically, such as Codex, Cursor and Claude Code via `CLAUDE.md`, already have it): how to work, commands, boundaries, PR template.
2. [09-build-contracts.md](09-build-contracts.md): shared interfaces, ownership, conventions, definition of done. **§10 (amendments) overrides the rest of 09 and the task files.**
3. The task file `tasks/Txx-*.md`.
4. The [SPECS.md](../SPECS.md) requirements listed in the task's "Implements" row, and access to the spec docs (01–07) the task file lists under "Read first".

Rules for every agent:
- Build only what the task file says, in the files it owns (09 §2, §4.2, §6.2).
- Code against the interfaces in 09 even when the other side isn't built yet: use the stubs T05 and T08 create, or a fake in your tests.
- If the task file and 09 disagree, 09 wins. If something you need is missing from both, stop and write the question in your hand-off notes; don't invent a contract.
- A task is done only when every item in its "Definition of done" and 09 §9 passes.

## Task index

| ID | Task | Milestone | Wave | Depends on | Size |
|---|---|---|---|---|---|
| [T01](tasks/T01-repo-scaffold.md) | Repository scaffold, toolchain, task runner, CI | M0 | 0 | – | M |
| [T02](tasks/T02-dev-stack.md) | Dev stack: Docker Compose, TLS, Azurite, service images | M0 | 1 | T01 | M |
| [T03](tasks/T03-core-library.md) | `@gitai/core` package: config, errors, stores, clock, raw archive, settings, audit | M0 | 1 | T01 | M |
| [T04](tasks/T04-schemas-migrations.md) | All Postgres and ClickHouse schemas, migration runner, org bootstrap | M0 | 2 | T03 | L |
| [T05](tasks/T05-job-queue-worker.md) | Job queue, worker runtime, schedules, stubs for every job kind | M0 | 3 | T04 | M |
| [T06](tasks/T06-gitai-compat.md) | `@gitai/native` addon and `@gitai/compat` facade: note parsing, metrics decoding, git-ai runner, fixtures | M0 | 1 | T01 | L |
| [T07](tasks/T07-gitops.md) | `@gitai/gitops` package: mirrors, rev-list, diffs, blame | M0 | 2 | T01, T06 | M |
| [T08](tasks/T08-api-skeleton.md) | `api` skeleton: router with every route stubbed, extractors, error mapping, test clock | M0 | 3 | T04 | M |
| [T09](tasks/T09-e2e-harness.md) | E2E harness (pytest), mock GitHub, pinned git-ai binary, fake agent | M0 | 4 | T02, T08 | L |
| [T10](tasks/T10-web-login-identity.md) | Web login (Entra OIDC + dev login), sessions, people and teams sync | M1 | 4 | T08 | M |
| [T11](tasks/T11-device-flow.md) | OAuth device flow, token refresh, install nonce (CLI contract) | M1 | 5 | T10 | M |
| [T12](tasks/T12-api-keys-auth.md) | API keys (org and personal), principal resolution, per-person policy | M1 | 5 | T10 | M |
| [T13](tasks/T13-web-shell.md) | Web shell: layout, login, device, API keys, install pages, page stubs | M1 | 6 | T10, T11, T12, T20 | M |
| [T14](tasks/T14-notes-api.md) | Notes upload/read, versioning, precedence, parsing, `note_arrived` | M2 | 6 | T05, T06, T12 | M |
| [T15](tasks/T15-raw-replay.md) | Durable ingest replay (`raw/` → ClickHouse) | M3 | 7 | T14, T16 | S |
| [T16](tasks/T16-metrics-ingest.md) | Metrics and logs ingest: decode, raw events, typed facts | M3 | 6 | T06, T12 | L |
| [T17](tasks/T17-transcripts.md) | Transcript store, prompt exclusion, transcript read API | M3 | 7 | T16 | M |
| [T18](tasks/T18-otel-pipeline.md) | OTel Collector, materialized views, quarantine, source discovery and replay | M3 | 5 | T02, T05, T09 | L |
| [T19](tasks/T19-otel-user-tokens.md) | Per-user OTel tokens, JWKS, `otel-helper` | M3 | 6 | T11, T18 | L |
| [T20](tasks/T20-releases-client-config.md) | `/worker/releases` (pinned version) and client config templates | M3 | 5 | T08, T09 | M |
| [T21](tasks/T21-cas-bundles.md) | CAS and bundles endpoints (dormant in the client) | M3 | 6 | T12 | S |
| [T22](tasks/T22-github-app-webhooks.md) | GitHub App, GitHub client, webhook endpoint and dispatch | M4 | 4 | T05, T08 | M |
| [T23](tasks/T23-repo-sync-mirrors.md) | Repo sync, mirrors, repo aliases | M4 | 5 | T07, T22 | M |
| [T24](tasks/T24-landed-attribution.md) | Landed scan, commit classes, attribution facts, sweep | M4 | 7 | T06, T14, T23 | L |
| [T25](tasks/T25-github-normalization.md) | GitHub event normalization jobs (push, PR, review, comment, check, deployment) | M4 | 5 | T22 | L |
| [T26](tasks/T26-github-backfill.md) | 18-month GitHub backfill | M4 | 6 | T23, T25 | M |
| [T27](tasks/T27-identity-linking.md) | GitHub login ↔ person linking (SAML org/enterprise, commits, OAuth link) | M4 | 5 | T10, T22 | M |
| [T28](tasks/T28-comment-attribution.md) | Review comment line attribution | M4 | 8 | T24, T25 | M |
| [T29](tasks/T29-production-marking.md) | Production marking, `github_deployments` provider | M4 | 8 | T24, T25 | S |
| [T30](tasks/T30-facts-sync.md) | `facts_sync`: Postgres → ClickHouse facts and copies | M4 | 5 | T05 | M |
| [T31](tasks/T31-coverage-api.md) | Coverage and client health API | M4 | 8 | T16, T24 | S |
| [T32](tasks/T32-benchmark.md) | Performance benchmark on the largest repo | M4 | 10 | T24, T28, T34 | S |
| [T33](tasks/T33-merge-reconciliation.md) | Merge reconciliation (`reconcile_merge`, `reconcile_sync`) | M5 | 8 | T14, T23, T24, T25 | L |
| [T34](tasks/T34-pr-snapshot-funnel.md) | PR snapshots, PR final, funnel facts | M6 | 9 | T33 | M |
| [T35](tasks/T35-cube-models.md) | Cube models, `/api/cube` and `/v1/cube` proxies, security context | M7 | 10 | T12, T16, T18, T30, T34, T38 | L |
| [T36](tasks/T36-dashboard-api.md) | Dashboard API (PR attribution, repos, teams, `/v1/me`) | M7 | 11 | T17, T35, T50 | M |
| [T37](tasks/T37-web-dashboard.md) | Web dashboard pages | M7 | 12 | T13, T36, T39, T50 | L |
| [T38](tasks/T38-production-providers.md) | Production providers `release_tag`, `branch`, `api` and config | M7 | 9 | T29 | S |
| [T39](tasks/T39-cost-views.md) | Seat costs and cost views | M7 | 11 | T10, T35, T50 | S |
| [T40](tasks/T40-admin.md) | Admin API and pages | M7 | 12 | T13, T17, T18, T24, T27, T31, T38, T39 | L |
| [T41](tasks/T41-retention-erasure.md) | Retention enforcement and `person_erasure` | M8 | 8 | T05, T16, T17 | M |
| [T42](tasks/T42-azure-infra-helm.md) | Azure infrastructure as code and Helm chart | M8 | 2 | T02 | L |
| [T43](tasks/T43-backup-restore-runbooks.md) | Backups, restore drill, runbooks | M8 | 8 | T15, T42 | M |
| [T44](tasks/T44-drift-load-tests.md) | Upstream drift CI job and load tests | M8 | 7 | T09, T16 | M |
| [T45](tasks/T45-rollout-kit.md) | Rollout kit: MDM packaging, install guidance | M8 | 7 | T19, T20 | S |
| [T46](tasks/T46-terraform-infra.md) | Terraform for the Azure resources | M8 | 9 | T42 | M |
| [T49](tasks/T49-local-kubernetes.md) | Local Kubernetes profile (kind, Envoy Gateway, Calico) | M8 | 9 | T02, T09, T42 | M |
| [T50](tasks/T50-cost-accounting.md) | Cost accounting and budgets: session and commit cost, allocation, M34–M39, M44, budgets and alerts | M7 | 10 | T13, T18, T24, T30, T34 | M |
| [T47](tasks/T47-platform-admin.md) | Platform admin, orgs, settings layering, platform dashboard, `org_remap` | M7 | 12 | T10, T12, T13, T22, T30, T35, T36 | L |
| [T48](tasks/T48-onboarding-without-directory.md) | Onboarding without directory sync: email codes, invites, domains, join requests, held uploads, email | M7 | 13 | T10, T12, T13, T14, T16, T17, T19, T40 | L |

Integration checkpoints (run by one integrator agent each, after the listed tasks are merged):

| ID | Checkpoint | After | Proves |
|---|---|---|---|
| [I1](tasks/I1-identity-notes.md) | Identity and notes | T09–T14 | A developer logs in with the stock CLI, commits, and a second machine sees the attribution |
| [I2](tasks/I2-telemetry.md) | Telemetry | I1, T15–T21 | Events, transcripts and OTel land correctly; replay and access rules work |
| [I3](tasks/I3-github.md) | GitHub | I2, T22–T31 | Webhook and backfill paths produce the same rows; landed attribution and coverage are right on merge, squash and rebase repos |
| [I4](tasks/I4-reconciliation-funnel.md) | Reconciliation and funnel | I3, T32–T34 | Squash and rebase merges keep attribution; funnel numbers match a scripted scenario; benchmark recorded |
| [I5](tasks/I5-analytics-admin.md) | Analytics and admin | I4, T35–T41, T47, T48, T50 | Dashboards show 07's metrics correctly; per-person policy holds on every path; erasure works |
| [I6](tasks/I6-production-readiness.md) | Production readiness | I5, T42–T46, T49 | Staging on Azure, restore drill, drift job, load test, pilot checklist |

## Dependency graph

<!-- diagram: plan-02-task-graph -->
```mermaid
flowchart LR
  subgraph M0["M0 Foundation"]
    T01 --> T02 & T03 & T06
    T06 --> T07
    T03 --> T04 --> T05 & T08
    T02 --> T09
    T08 --> T09
  end
  subgraph M1["M1 Identity"]
    T10 --> T11 & T12
    T11 --> T13
    T12 --> T13
  end
  subgraph M2M3["M2–M3 Notes and telemetry"]
    T14
    T16 --> T15 & T17
    T14 --> T15
    T18 --> T19
    T20
    T21
  end
  subgraph M4["M4 GitHub"]
    T22 --> T23 & T25 & T27
    T23 --> T24 & T26
    T25 --> T26 & T28 & T29
    T24 --> T28 & T29 & T31
    T30
  end
  subgraph M5M6["M5–M6 Reconciliation and funnel"]
    T33 --> T34 --> T32
  end
  subgraph M7["M7 Analytics"]
    T35 --> T36 --> T37
    T35 --> T39
  T39 --> T37
    T29 --> T38
    T38 --> T35
    T31 & T38 & T39 --> T40
    T35 & T36 --> T47
    T18 & T24 & T30 & T34 --> T50
    T50 --> T36 & T37 & T39
    T40 --> T48
  end
  subgraph M8["M8 Rollout"]
    T41
    T42 --> T43 & T46 & T49
    T44
    T45
  end
  T08 --> T10 & T20 & T22
  T05 --> T14 & T18 & T22 & T30 & T41
  T06 --> T14 & T16 & T24
  T07 --> T23
  T02 --> T18 & T42 & T49
  T09 --> T49
  T10 --> T27 & T39
  T12 --> T14 & T16 & T21 & T35
  T11 --> T19
  T14 --> T24 & T33
  T23 --> T33
  T24 --> T33
  T25 --> T33
  T28 --> T32
  T16 --> T31 & T35 & T41 & T44
  T18 --> T35 & T40
  T30 --> T35
  T34 --> T35
  T17 --> T36 & T40 & T41
  T13 --> T37 & T40
  T24 --> T40
  T27 --> T40
  T15 --> T43
  T09 --> T44 & T18 & T20
  T20 --> T13
  T19 --> T45
  T20 --> T45
  T10 & T12 & T13 & T22 & T30 --> T47
  T10 & T12 & T13 & T14 & T16 & T17 & T19 --> T48
```
PNG: [diagrams/png/plan-02-task-graph.png](diagrams/png/plan-02-task-graph.png)

## Waves (what can run in parallel)
A wave starts when every task it depends on is merged. Tasks in the same wave are independent.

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

Peak parallelism is 8 agents (wave 5).

The task review (2026-10-28) added four dependencies: T18 and T20 use T09's e2e fixtures; T13's `/install` page renders T20's install template; T35 reads T38's `v_repo_production_status`; T40 uses T31's `ClientHealth` and calls T38's and T39's validators, so it moved from wave 8 to wave 12.

The consistency review (2026-10-30, 09 §10 G36 item 19) moved T48 to wave 13 because it depends on T40; I5 runs after wave 13.

## Skeleton-first rule
To let tasks run in isolation without editing each other's files:
- **T04** creates every table up front (09 §3).
- **T05** creates a stub file and registration for every job kind (09 §6.2).
- **T08** creates every route with a 501 stub, one module file per owner (09 §4.2).
- **T13** creates every web page as a stub (09 §4.3).
- **T09** creates the shared e2e fixtures and the mock GitHub app; tasks only add test files and mock route files.

Feature tasks then replace stubs in files they own. Merging is mechanical because no two tasks edit the same file.

## Task file template
Every task file has these sections, in this order:

1. **Task card**: a table (milestone, wave, size, depends on, blocks, implements = SPECS.md requirement IDs, branch), then a one-sentence **Goal** and a **Done when** line with the key commands. Agents read the start of a file most reliably, so the summary goes first.
2. **Goal**: one paragraph: what exists when this is done and why it matters.
3. **Read first**: exact doc sections (09 §…, 03 §…, 05 §…).
4. **Context**: the facts the agent needs, written out (don't make the agent hunt).
5. **You own**: files and directories this task creates or edits.
6. **Interfaces you provide**: exact signatures, schemas or endpoints, quoting 09.
7. **Interfaces you consume**: what you call, and how to fake it if it isn't built yet.
8. **Steps**: numbered, prescriptive implementation steps.
9. **Rules and edge cases**.
10. **Tests to write**: named tests, each with input and expected result.
11. **Definition of done**: a checklist of commands and observable results.
12. **Out of scope**.
13. **Hand-off notes**: what the next tasks and the integrator need to know.

Integration checkpoint files (`I1`–`I6`) use the same card with "Runs after" and "Verifies" (the SPECS.md IDs they exercise end to end) in place of "Depends on" and "Implements".

Traceability: every MVP requirement in SPECS.md is listed in at least one task's "Implements" row; [tasks/TRACEABILITY.md](tasks/TRACEABILITY.md) is the generated matrix (requirement → tasks → checkpoints).

## TypeScript edition notes
The task index, waves, dependencies and sizes above are unchanged from the Rust-era plan. The server is now TypeScript on Node.js (09 §10.8), and the plan has 50 build tasks (T01 to T50) and 6 integration checkpoints (I1 to I6). What changes in practice:

- **T01** includes a napi-rs native skeleton (`server/packages/native`, `rust-toolchain.toml`) besides the pnpm workspace, so T06 has a place to land.
- **T06** now builds the native addon (`@gitai/native`, wrapping the pinned upstream git-ai crate) plus the TypeScript facade (`@gitai/compat`). It is the largest risk and should land first: T14, T16, T17, T24 and T33 depend on it.
- **T02, T04 and T42** adopt seeded files (`deploy/compose`, `server/migrations`, `deploy/helm` and `deploy/infra`) from the Rust-era build, so they are smaller than their original sizes. They verify and adapt the seeds (for example the image build for Node) instead of writing them from scratch.
- The Rust-era hand-offs are in `reference-rust-build/handoffs/`; read those of the tasks you depend on (language-independent contract gaps and SQL lessons apply, Rust-only details do not).
