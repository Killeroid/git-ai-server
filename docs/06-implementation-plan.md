# 06 — Implementation plan

Build in this order. Each milestone ends with its acceptance criteria passing in CI. For handing work to coding agents, use the task breakdown in [08-build-plan.md](08-build-plan.md), built against [09-build-contracts.md](09-build-contracts.md).
> Superseded in part by D62 (OTLP proxy), D63 (multiple orgs, platform roles) and D64 (onboarding without directory sync); SPECS.md and 09 §10 G33–G36 win where this plan differs.

**Read 05 before writing any endpoint.** Where 05 and another doc disagree, 05 wins on the wire format.

<!-- diagram: plan-01-milestones -->
```mermaid
flowchart LR
  M0["M0<br/>Scaffold<br/>compose, CI, TLS"] --> M1["M1<br/>Identity & auth<br/>orgs, sign-in, device flow"]
  M1 --> M2["M2<br/>Notes store"]
  M1 --> M3["M3<br/>Events, transcripts,<br/>OTel pipe"]
  M2 --> M4["M4<br/>GitHub App,<br/>repo/PR model"]
  M4 --> M5["M5<br/>Merge<br/>reconciliation"]
  M5 --> M6["M6<br/>Rejection funnel"]
  M3 --> M6
  M3 --> M7["M7<br/>Cube + dashboard"]
  M6 --> M7
  M7 --> M8["M8<br/>Azure rollout,<br/>pilot"]
  M8 --> P2["Phase 2<br/>line survival, OTel dashboards,<br/>other OTel tools, PR checks,<br/>incident tracing"]
```
PNG: [diagrams/png/plan-01-milestones.png](diagrams/png/plan-01-milestones.png)

M2 and M3 can be built in parallel after M1.

## Ground rules for the implementing agent
1. **The stock CLI is the test client.** Every CLI-facing endpoint has an e2e test that runs the pinned `git-ai` binary against the stack. Unit tests alone are not enough.
2. **Never port git-ai's rewrite logic** (D7). Use the pinned upstream crate for parsing and decoding (through the `@gitai/native` addon and the `@gitai/compat` facade), and the pinned binary for reconciliation (`GitAiRunner`).
3. Make every ingest idempotent (replayed uploads, redelivered webhooks).
4. Never use a commit without a note as "human" in a metric (D10).
5. If an item marked UNVERIFIED in 05 turns out false, stop and record it in `02-decisions.md`. Don't paper over it.
6. Every number shown to users implements a metric from `07-metrics.md` (D40). Each Cube measure names its metric ID.
7. After editing any doc, run `uv run docs/diagrams/lint.py` and `uv run docs/diagrams/render.py` (see `docs/diagrams/README.md`).

## Prerequisites (owner actions, not engineering)
| Needed before | Item |
|---|---|
| M1 | Decide the org list, slugs and the Entra groups mapped to each org; the platform superuser group or `PLATFORM_SUPERUSER_EMAILS` (D63, D64). |
| M4 | Confirm with the GitHub admin whether Entra SSO is configured at org level, enterprise level or via EMU, and get the matching owner token (D49). |
| M7 | Enter seat prices and the Claude licence group (D44). |
| M7 | Validate the production signal (D33). |
| M7 | Provision the Azure Communication Services Email sender (`SMTP_URL`, `EMAIL_FROM`) and register any non-Entra OIDC providers (D64). |

## M0 — Scaffold
- Repository layout from 09 §2 and 03 §7: a pnpm workspace (Node 22, TypeScript) with a Rust napi-rs addon pinning `git-ai` at `cb36be43…`.
- `deploy/compose`: postgres, clickhouse, azurite (Blob emulator), otel-collector, cube, api, worker, web.
- `deploy/infra`: Bicep and Terraform for the Azure resources in 03 §5, checked against one inventory (D61; can be finished in M8).
- Migration tooling: plain SQL files for Postgres (run with Kysely and `pg`), plain SQL files for ClickHouse, applied by `api migrate`.
- CI: build, test (vitest, plus cargo for the native addon), run the e2e suite in compose. Weekly `upstream-drift` job: build upstream git-ai HEAD and run the contract tests against it; open an issue on failure (D50).
- **HTTPS in dev** (D28): the CLI panics on non-HTTPS OAuth. Use a local CA (mkcert) and trust it in the e2e containers.
- **Accept:** `docker compose up` gives healthy services; `/healthz` responds; migrations apply cleanly from empty.

## M1 — Identity and auth (F1)
- Orgs and memberships with a default org, the `Org` extractor and Postgres row-level security (D63).
- Sign-in through the org's OIDC provider (Entra by default), email-first discovery and `person_identities` (D64); Entra directory sync for `entra` orgs: people, emails, teams (Entra groups), roles.
- Device flow, token refresh and install-nonce endpoints per 05.
- API keys: org keys (create, revoke, list) and personal analyze keys (D48: self-service, `analyze:read`, 90-day expiry, shown once).
- Teams with `parent_team_id` from Entra nested groups (D47).
- **Accept:** e2e: `git-ai login` against the server completes via `/device`; `git-ai whoami` shows the user; the token refreshes after expiry; a revoked key gets 401; an expired personal key gets 401.

## M2 — Notes (F2)
- Notes contract, versioning and precedence rules (04 §1.2), parse into `note_sessions` and `note_ranges`.
- Follow the discrepancies in 05 (the client retries 400s, re-sends whole batches on partial failure, and may send both auth headers).
- **Accept:**
  - every conformance item in `reference/notes-backend-spec.md` §9
  - e2e: with `notes_backend=http`, a commit made by a scripted fake agent checkpoint produces a note on the server; `git-ai blame` and `git-ai stats` on a **fresh clone on another machine** (fresh `HOME`) show the AI attribution
  - replaying the same upload creates no new version

## M3 — Event ingestion and transcripts (F3, F6, F7)
- **Durable ingest (D52):** every upload batch is written to Blob `raw/` before the 200; a `replay_raw` admin command re-ingests a date range idempotently.
- Metrics decoder for event IDs 1–9 with the pinned crate (via `@gitai/compat`) → `gitai_events_raw` plus typed facts. Logs endpoint.
- SessionEvent (e=5) → `fact_session_events` (transcript store), deduped, with the server-side prompt exclusion list (D25). Transcript read API: session owner, org admins and platform superusers only, their reads audit-logged (D41). Retention from `retention_days.transcripts` (D42).
- CAS and bundles endpoints to contract only (D29); low priority, can slip to P2.
- OTel Collector config (auth, routing by `service.name`, allow-list for Claude Code, quarantine for everything else, ClickHouse exporter), materialized views from 04 §3.4, `otel_sources` and `otel_quarantine_replay` (D34).
- `deploy/client-config/`:
  - `git-ai` config template (`api_base_url`, `notes_backend`, prompt storage)
  - Claude Code `managed-settings.json` template (the env block from F7; content flags explicitly `0`/unset)
- **Accept:**
  - e2e: a CLI commit produces a `fact_committed` row whose `ai_additions` and `ai_accepted` match `git-ai stats --json`
  - a sample OTLP payload (recorded from a real Claude Code session) lands in `fact_edit_decisions` and `fact_cc_cost`
  - a payload with `prompt` attributes is stored with them stripped
  - a payload from an unknown `service.name` (metrics, logs, traces, with prompt attributes) lands unfiltered in `otel_quarantine`, creates no `fact_*` rows, and can't be read by the Cube or api ClickHouse users (D34)
  - after onboarding that tool, `otel_quarantine_replay` moves its history into the main tables with non-allow-listed attributes removed
  - a Claude Code session's transcript lines appear in `fact_session_events`; for a repo on the exclusion list only metadata is stored
  - **Resolve:** does Claude Code's OTel `session.id` equal git-ai's `external_session_id` for the same session? Record the answer in 02.
  - **Resolve (D51, D62, VQ2):** prototype the OTel helper: Claude Code `otelHeadersHelper` → helper → `/v1/otel/token` JWT → the api OTLP proxy, which checks the token and passes `X-Gitai-Subject` and `X-Gitai-Org-Id` to the collector. Record whether the collector copies them onto records, and whether `oidc` mode works, in 02. With more than one org the proxy is required (ORG-014).
  - deleting a test batch from ClickHouse and running `replay_raw` restores it exactly once
  - a member who doesn't own a session gets 403 on its transcript; an admin read writes an `audit_log` row

## M4 — GitHub App and repo model (F5) — GitHub only (D21)
- GitHub App manifest, webhook endpoint (HMAC), delivery store, job queue and worker loop.
- `repo_sync`, mirror management, `pr_upsert`, `landed_scan` (full ancestry, D36), `attribution_fact` → `fact_landed_attribution` (D37), `sweep`, tracking classes (`tracked`, `bot`, `pending`, `untracked`, `merge`) and the 24h untracked expiry.
- Agent identities (D43): seed from upstream `agent_detection.rs` plus GitHub bot accounts; admin-editable.
- Repo aliases from the forks API and GitHub redirects (D53).
- Full event capture per F5 / D30: pushes (all branches), all PR actions → `pr_events`, reviews, review comments and threads, check suites/runs, workflow runs, deployments; `github_backfill` (18 months, D45) on install; `facts_sync` to ClickHouse.
- Identity (D31, D49): Entra-email auto-linking, `github_accounts` via SAML external identities (org level, falling back to enterprise level), then commit correlation, then user OAuth link; admin queue for unresolved logins and emails.
- Review-comment line attribution (`target_kind` via blame + `note_ranges`); production marking from `deployment_status`.
- Coverage view: tracked/total landed commits per repo and per person; client health from `client_installs`.
- **Accept:**
  - on a test org/repo (or a recorded-webhook replay harness with a local bare remote), opening, pushing to and merging a PR is reflected in `pull_requests`, `pr_commits` and `repo_commits(landed)`
  - a commit without a note goes pending → untracked after the grace period (clock injectable in tests)
  - a force-push un-lands the dropped commits
  - replaying the recorded fixture set for every subscribed event type populates the matching tables; replaying a delivery twice is a no-op
  - backfill on a fresh install gives the same rows as live webhooks for the same PRs
  - a review comment on an AI-written line gets `target_kind = ai` with the right session; on a human line, `human`
  - a reviewer whose GitHub email equals their Entra email resolves to the same person as their git commits
  - a production `deployment_status` sets `in_production_at` on the released commits (`github_deployments` provider only; the others come in M7, D33)
  - a reviewer's GitHub login resolves to their person through SAML external identities
  - **merge-commit repo:** a PR merged with "Create a merge commit" lands all its commits (full ancestry); the merge commit is class `merge`; landed AI lines equal the AI lines in the PR's commits; coverage doesn't drop
  - a conflicted local merge with an AI-resolved conflict counts only its combined-diff lines
  - a squash-merged PR's squash commit has `fact_landed_attribution` rows from the reconciled note, with no Committed event involved
  - a human-only commit from a git-ai user is `tracked` with 0 AI lines, not `untracked`
  - a commit by `copilot-swe-agent[bot]` (no note) is class `bot` and counts as 100% AI; when a note arrives later the note wins
  - events with a personal-fork `repo_url` resolve to the org repo through `repo_aliases`
  - **benchmark:** `landed_scan`, `attribution_fact` and `pr_snapshot` on the largest repo, recorded in 02 with p50/p95 timings; if `pr_snapshot` p95 exceeds 5 minutes, raise it before M6

## M5 — Merge reconciliation (F4)
- `reconcile_merge` per 03 §3.4: sandboxed `git-ai ci local merge` (and `ci local sync` on synchronize), keeping the daemon alive until upload, parking on pending notes, platform-commit precedence.
- **Accept:** e2e for each of merge, squash and rebase merges, built from scripted AI and human commits:
  - after the merge, `git-ai blame` on base (fresh clone, notes from the server) attributes the same lines to the same sessions as on the PR head
  - a source note uploaded *after* the merge triggers reconciliation (the parked job wakes up)
  - PRs with only untracked commits produce untracked results, not human ones

## M6 — Rejection funnel (F8)
- `pr_snapshot`, `pr_final` and facts per 03 §3.6, with formulas from 07 §2.2. Stage 0 from OTel; stage 1 reported as gross agent output and churn ratio, not rejection (D39); stage 2 from `fact_committed` where emitted; stages 3–4 from notes.
- **Accept:** scripted PR: AI writes 100 lines → a human deletes 30 in a later PR commit → merge. Result: peak 100, landed 70, rejected 30. A PR closed without merging: rejected = peak.

## M7 — Dashboard and Cube (F10)

- Cost accounting: per-commit and per-PR cost and tokens, unlanded spend, generated : production ratio, budgets with alerts (T50); PR list with cost, CSV and bulk export, Cube SQL API for BI tools (T35–T37, D67).
- Platform admin, settings layering, the platform dashboard and `org_remap` (T47); invites, join requests, held uploads, email codes and manual teams (T48).
- **Gate (D33):** before starting M7, validate how the organisation's repos signal production and choose the provider(s). Implement the chosen provider(s) and `repo_production_config` here. Unconfigured repos show "not configured".
- Cube models from 04 §4, **reading only ClickHouse** (D46), including every `public_v1_*` cube and member from 05 §8 (D26). `/api/cube/load` and `/api/cube/meta` proxy behind `x-api-key`, blocking until results are ready. `git-ai analyze query` and `git-ai analyze sessions pull/next` work.
- Web views:
  - **Org/Team:** % AI with coverage (M01, M03), funnel, cost (seat + API-equivalent, clearly labelled; D44), trend by week
  - **Repo:** the same, plus a PR table
  - **PR detail:** diff with AI attribution; session → transcript (`fact_session_events`)
  - **/me**
- Roles: team-level by default. Per-person filters and views are built behind the org flag `per_person_views` (default **off**); org admins and platform superusers and analysts always see person-level data; with the flag on, managers see the teams they manage (`team_managers`) and sub-teams; every access is audit-logged (D14, D22, D59, D63). Enforce this in the API and with Cube security context (deny person-level dimensions), not only in the UI.
- **Accept:**
  - e2e: `git-ai analyze query` returns data; the PR detail page renders attribution for an M5 fixture
  - with the flag off, every per-person query by a member, manager or key (UI, `/v1/*` and `/api/cube/load` grouped by person) is rejected, an org admin's succeeds and is audit-logged, and teams below a minimum size (default 5) are merged into their parent
  - with the flag on, a member still can't see another person's view, a manager can, and the access is in `audit_log`
  - `/me` works in both modes
  - with the flag off, `git-ai analyze` with a personal key returns `public_v1_sessions.user_id` rows only for the caller (D41)
  - **metrics conformance:** each dashboard tile and Cube measure names a 07 metric ID, and a test recomputes M01, M03 and M14 from the fact tables for a fixture repo and matches the dashboard

## M8 — Rollout readiness (F11 basic)
- Azure deployment per 03 §5 (D20): infrastructure as code, Helm chart for AKS, Key Vault CSI, workload identity, private endpoints.
- `/worker/releases` serving the pinned version only; MDM install command pins `GIT_AI_RELEASE_TAG` (D50).
- `person_erasure` job (leaver and erasure modes) and retention settings (D42).
- Per-user OTel tokens rolled out with the helper, if the M3 prototype passed (D51).
- Install guidance for WSL, devcontainers and remote dev boxes; coverage broken down by environment.
- Sizing per D35 (single ClickHouse node, pod counts, node pools).
- Backups (Postgres Flexible Server PITR; `clickhouse-backup` hourly incremental to Blob plus disk snapshots; Blob soft delete); a restore drill for ClickHouse (backup restore plus `raw/` replay); retention TTLs (D23).
- MDM guidance (D28):
  - install git-ai and run `git-ai install`
  - the login-start scripts from upstream `mdm/`
  - write `~/.git-ai/config.json` (`api_base_url`, `notes_backend.kind=http`); this file wins over env for the base URL; there is no org-pushed config
  - users run `git-ai login`
  - push Claude Code managed settings
- Runbook: rotating the GitHub App key, re-running reconciliation for a PR, replaying webhooks.
- **Accept:** a pilot team of 10–20 developers runs for 2 weeks with coverage ≥ 90% of landed commits.

---

## Phase 2 (after the pilot)
| Item | Notes |
|---|---|
| F9 line survival | `line_lifecycle` per 03 §3.7, plus `backfill_lifecycle` over history. Test with a moves/renames fixture (no false deaths) and revert fixtures (cause = revert). |
| OTel dashboards | active time, errors and retries, skill/MCP/plugin cost, autonomy (blocked-on-user from traces) |
| Other agent OTel sources (D34) | onboard per tool (Codex CLI, Gemini CLI, …): allow-list, fact mapping, identity, cost source. Copilot via GitHub's Copilot metrics API. |
| F16 review and delivery dashboards | `Reviews` and `Delivery` cubes (04 §4), split by AI-share band, agent and model |
| F12 PR check/comment | GitHub check run on `pr_snapshot` |
| F13 incident tracing | file:line or commit → session → prompt |
| F14 other hosts | GitLab first (CLI already supports GitLab CI) |
| D67 follow-ups | model and workflow comparison, web blame for any file, cloud-agent cost |
| F11 full | SCIM, per-repo prompt ACLs, audit UI, `/api/bundles` |
| F17 Foundry cost | Cost Management export import, team attribution by subscription/project/tag, Foundry-backed Claude Code sessions |

## Test strategy
- **Unit:** vitest (`src/**/*.test.ts`). Decoders (golden fixtures produced by the pinned crate), note precedence, survival arithmetic. `cargo test` runs only for the native addon glue. Integration tests (vitest, `test/*.int.test.ts`) run against the compose stores (09 §8.1).
- **Contract:** the notes conformance checklist, plus one contract test per endpoint in 05, asserting status-code handling matches what the client expects.
- **E2E harness** (`tests/e2e`):
  - compose stack + pinned `git-ai` binary + a local bare "remote"
  - a scripted fake agent that calls `git-ai checkpoint` (see upstream `docs/` and `agent-support/` for the checkpoint interface)
  - a webhook replayer for GitHub events
  - isolated `HOME` per simulated developer, to prove cross-machine sync
- **Load (before M8):** 3M events/day replay into metrics ingest plus 5M OTel records/day (about 3× expected peak for 1,000 engineers, D35); reconciliation on a large monorepo mirror.

## Known risks
| Risk | Mitigation |
|---|---|
| Reconciliation finishes before the daemon has uploaded the notes | Keep the daemon alive, verify notes are on the server before completing the job (D27) |
| Upstream CLI changes the wire format | Pin the version; contract tests in CI; re-run 05 extraction before bumping |
| OTel `session.id` ≠ git-ai `external_session_id` | Fall back to joining on (person, repo, time window) |
| Prompts leak for sensitive repos (client exclusion is a no-op) | Server-side exclusion at ingest (D25); configure it before the pilot |
| Low coverage (devs without git-ai or daemon not running) | Coverage shown everywhere; MDM login-start scripts; client health view |
| Per-person analytics rejected by works council | Team-level by default (D14); per-person views behind a feature flag |
| Single ClickHouse node down (D35) | OTel sent during the outage is lost (accepted). git-ai uploads retry; worker facts rebuild from Postgres. Hourly backups + disk snapshots; restore drill before the pilot; add a replica if needed. |
| Upstream git-ai stalls or changes direction (its commercial cloud was discontinued) | Pin the version, serve releases ourselves (D50), weekly drift check; Apache-2.0, so fork at the pinned commit if needed |
| Merge strategy skews numbers | Full-ancestry landed scan and `merge` class (D36); acceptance tests for merge, squash and rebase repos (M4) |
| Fully agentic PRs (cloud/CI agents) invisible | `bot` class from agent identities (D43); optional git-ai in agent CI runners |
| ClickHouse disk loss | Hourly backups + `raw/` replay (D52) |
| Spoofed OTel identity with a shared token | Per-user OTel tokens (D51) through the api OTLP proxy, on by default (D62) |
