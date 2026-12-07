# 01 — Features

Phases: **MVP** = first release. **P2** = next. **P3** = later.

> Superseded in part by D63 (multiple orgs per deployment, platform roles), D64 (directory source per org, any OIDC provider or email code, invites and join requests) and D62 (OTLP proxy). SPECS.md §4.5 and 09 §10 G33–G36 win where this file differs.

Every metric named here is defined, with its formula and source, in [07-metrics.md](07-metrics.md) (D40).

## Sources of truth
- **git-ai** owns attribution (which lines are AI, and from which session) and prompts.
- **OpenTelemetry (OTel)** owns agent *behaviour* (decisions, active time, errors, tool, skill and MCP usage). Claude Code in the MVP; other tools as they are onboarded (D34).
- **% AI** comes from **notes on landed commits** (`fact_landed_attribution`, D37), not from client Committed events, which are missing for merges, large commits and rewrites.
- **Cost:** use exactly one source per agent. OTel `claude_code.cost.usage` for Claude Code; git-ai `TokenUsage` for all other agents unless a tool's onboarding (D34) switches it to OTel. Never sum the two. Both are **API-equivalent** estimates; actual spend is seats plus Foundry (D44).
- Commits that have no note are **untracked**, never "human" (git-ai writes a note for every commit it sees, including human-only ones; D38). Every % AI figure is shown with its coverage.

---

## F1. Identity and auth — MVP
- **Why:** every note, event and line must resolve to a person and a team.
- **How:**
  - The server acts as OAuth authorization server for the CLI's device flow (`/worker/oauth/*`) and for install-nonce auto-login.
  - Browser login goes through the org's OIDC provider (Entra by default; Okta, Google or another company's Entra per org) or an emailed one-time code (D64); the login page asks for the email first.
  - A deployment serves one or more orgs (D63), each with its own admins, teams, settings and data, plus platform roles that manage and see across them. Orgs without directory sync add people by invite, CSV upload or approved join requests (D64).
  - Org API keys (`X-API-Key`) for CI and server workers. **Personal API keys** (scope `analyze:read`, expiring) for `git-ai analyze`, created by each person in the dashboard (D48).
  - **GitHub user emails are the same as Entra ID emails** (confirmed), so the Entra email is the canonical identity key for `entra` orgs; other orgs use the verified sign-in email (D64). Git author emails, OTel `user.email` and GitHub accounts all resolve to the person with that email. Other emails (e.g. personal addresses in old commits) go to an admin merge queue.
  - GitHub **login → person** (needed for reviews, comments and pushes, which carry a login, not an email), in priority order:
    1. SAML/SCIM external identities (GraphQL): `organization.samlIdentityProvider.externalIdentities`, falling back to the enterprise-level provider if SSO is configured on the enterprise, then to the enterprise OIDC provider for Enterprise Managed Users (D49, D57)
    2. Commit correlation: GitHub's commit API returns `author.login` for commits whose email is verified on that account, which pairs login with email
    3. The user connects their GitHub account once from the dashboard (GitHub OAuth)
  - Teams come from Entra groups for `entra` orgs (D54); any org can also create teams by hand (D64). The parent team comes from Entra nested groups or is set by an admin (D47). Managers come from the org's Entra manager group plus manual entries, and the teams they cover from the team group's owners plus manual entries (D63).

## F2. Central notes store — MVP
- **Why:** git notes (`refs/notes/ai`) are fragile at team scale. People don't push them, pushes race each other, and some hosts drop them. A server store makes attribution independent of whose machine wrote it.
- **How:**
  - Implement `POST /worker/notes/upload` and `GET /worker/notes/?commits=` exactly as in `reference/notes-backend-spec.md`.
  - Key: `(org, commit_sha)`. The client sends no repo, and identical SHAs in a fork and its upstream are the same commit. Repo membership is tracked separately (F5).
  - Keep **every version** of a note: who uploaded it, when, and from where (client or server worker). Reads return the current version.
  - Parse each note into a line-range index (file → line ranges → session) for analytics and blame.

## F3. Prompt and transcript store — MVP
- **Why:** the reason behind each line. Used in code review, incident tracing and agent tuning.
- **How (corrected after contract extraction, see 05):**
  - At the pinned commit, transcripts reach the server as **SessionEvent (e=5)** metrics events: one raw transcript line per event, secrets redacted client-side, sent through `/worker/metrics/upload`.
  - The CAS endpoints (`/worker/cas/*`) are **dormant**: the CLI has no production caller. Implement them as a low-priority contract only.
  - Store session events in ClickHouse. Dedupe on `(session_id, external_event_id)`, because the client can re-send.
  - The client's `prompt_storage` and `exclude_prompts_in_repositories` settings are **no-ops** at this commit. The **server must enforce per-repo exclusion at ingest**: an admin-configured list of repo-URL patterns whose SessionEvent payloads are dropped, keeping only metadata.
  - Server access control (D41): a transcript is readable only by the **session owner, org admins and platform superusers**; every such read is audit-logged (D63). Per-repo ACLs in P2.
  - Retention is configurable per store; the transcript period is OPEN (D42).

## F4. Server-side reconciliation — MVP (GitHub first)
- **Why:** squash and rebase merges done in the GitHub, GitLab, Bitbucket or Azure DevOps UI create new commits on `main` that no client ever sees. Without this, attribution is lost exactly where it matters.
- **How:**
  - A GitHub App webhook (`pull_request.closed` with `merged=true`) enqueues a job.
  - The worker updates its mirror clone and runs the **CLI's own reconciliation headlessly**: `git-ai ci local merge …`. On PR `synchronize` events it runs `ci local sync …` instead. Both run in a sandbox, configured with the `http` notes backend pointing at this server. The rewrite logic must not be reimplemented (see 02, D7). The CLI detects merge, squash and rebase itself (D27).
  - Edge cases:
    - **Pending:** a commit arrives before its note. Mark it pending and reconcile again when the note arrives (triggered by a notes upload, plus a periodic sweep).
    - **Untracked:** no note after a grace period (default 24h). Excluded from % AI and counted in coverage.
    - **Force-push or orphaned:** only commits reachable from the default branch count as *landed*.
    - **Merge commits** ("Create a merge commit" in GitHub, or local merges): git-ai writes no note for a clean merge commit. The PR's own commits are landed through full-ancestry scanning (D36) and keep their notes; the merge commit is class `merge` (content-free) unless it contains conflict-resolution lines.
    - **Conflicting writers:** for commits created by the platform, the server worker's note wins. All versions are kept.

## F5. GitHub activity capture: repos, pushes, PRs, reviews, CI, deployments — MVP
- **Why:**
  - Every metric needs PR, repo and branch context, and needs to know whether a commit landed.
  - Review, CI and deployment activity lets us compare how AI-heavy work moves through delivery with how human work does (F16).
- **How:** the GitHub App subscribes to these events (D30), stores the raw delivery, and normalizes it:

| Event | Captured | Used for |
|---|---|---|
| `push` (**all branches**) | ref, before/after, commits, pusher, `forced` | landed scan (default branch), early commit discovery before a PR exists, force-push rate, time from first push to PR |
| `pull_request` (**all actions**) | opened, edited, ready_for_review, converted_to_draft, synchronize, review_requested, labeled, closed/merged… | PR model, timeline, draft time, cycle time, reconciliation triggers |
| `pull_request_review` | state (approved / changes_requested / commented / dismissed), reviewer, submitted_at, commit_id | review latency, review rounds, approvals and change requests on AI vs human PRs |
| `pull_request_review_comment`, `pull_request_review_thread` | comment, file, line, commit, thread resolved/unresolved | where reviewers comment: on AI-written lines or on human-written lines (comment line → note_ranges) |
| `check_suite`, `check_run`, `workflow_run` | conclusion, head_sha, timing | CI failure rate and reruns on AI-heavy PRs vs human ones |
| `deployment`, `deployment_status` | environment, sha, state, timing | lines that reached production (`public_v1_sessions.total_production_lines`), lead time, change-failure rate |
| `installation*`, `repository`, `organization`/`member` | repos, membership | repo sync, GitHub login ↔ person mapping |

  - A *landed scan* records every commit that a push makes newly reachable from the default branch (full ancestry, D36), classifies it (`tracked`, `bot`, `pending`, `untracked`, `merge`) and computes its attribution facts.
  - **Backfill:** on install, pull PRs, reviews, review comments and check runs for the last N days (default **18 months**, for pre-adoption baselines; D45) through the REST/GraphQL API. Webhooks keep the data current, and the 15-minute sweep catches anything they missed.
  - Comment and review **bodies are stored**, because they're needed to classify review feedback later. Retention is OPEN (D42).
  - **Forks and renamed repos** map to the org repo through `repo_aliases` (D53).

## F16. Review and delivery analytics — capture in MVP, dashboards in P2
- **Why:** shows whether AI code is cheaper or more expensive to review, test and ship, not just how much of it there is.
- **Metrics, each split by the PR's AI share (e.g. 0–25 / 25–75 / 75–100 %), agent and model:**
  - Time to first review, review rounds, change-request rate, review comments per 100 changed lines
  - **Comments on AI lines vs human lines**: the review comment's line is mapped to its origin through `note_ranges`
  - **Rubber-stamp rate**: approved with no comments on large AI-heavy PRs
  - CI failure and rerun rate
  - PR cycle time (first commit → merged) and draft time
  - DORA-style: deployment lead time and change-failure rate (a deployment followed by a revert or hotfix), split by AI share
- Per-person variants follow the `per_person_views` flag (D14, as amended by D63).

## F6. git-ai event ingestion — MVP
- **Why:** % AI code, acceptance, tokens and cost per tool and model, from the data the CLI already emits.
- **How:**
  - `POST /worker/metrics/upload` decodes the positional batch format (see 05).
  - Raw events go to ClickHouse, followed by typed fact tables per event ID.
  - `TokenUsage` is upserted, keeping the highest `emitted_seq`.
  - `/api/cube/load` and `/api/cube/meta` are served by Cube, so `git-ai analyze` keeps working. This requires the `public_v1_*` cubes listed in 05 §8.

## F7. Claude Code OTel ingestion — MVP (pipe only; dashboards in P2)
- **Why:** behavioural data git-ai doesn't have: edit accept/reject decisions, active time, API errors and retries, skill, MCP, plugin and subagent usage, and sessions that write no code. Unlike git history, OTel data **cannot be backfilled**, so start collecting early.
- **How:**
  - A stock OpenTelemetry Collector (contrib) with an OTLP receiver, exporting to ClickHouse. By default the api's OTLP proxy sits in front of it, checks the per-user token and passes identity and org (D62, D63).
  - Rolled out through the `env` block of Claude Code managed settings: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, the endpoint and protocol, the auth header, `OTEL_METRICS_INCLUDE_REPOSITORY=true`, and the exporters pinned.
  - **Content flags stay off:** `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`, `OTEL_LOG_TOOL_CONTENT`.
  - Traces (beta) are enabled for a pilot group only.
  - Join keys:
    - `user.email` → person
    - OTel `session.id` → git-ai `external_session_id` (attribute 23 = the raw Claude Code session UUID). git-ai's own `session_id` is derived as `"s_" + sha256("claude:" + uuid)[0:14]`, so the server can also compute it. Expected to match, but still **UNVERIFIED** that Claude Code's OTel `session.id` equals the hook `session_id`. Verify in M3.
    - `vcs.repository.url.full` → repo
  - **Other tools (D34):** the collector also accepts OTLP from other developer AI tools (e.g. Codex CLI, Gemini CLI). Each tool is onboarded with an attribute allow-list (prompt and content attributes excluded), a fact mapping, an identity mapping and a cost-source decision. Until then everything it sends is kept unfiltered in an admin-only quarantine store, not visible in dashboards, and replayed through the allow-list once the tool is onboarded. Quarantine may hold prompts (a deliberate exception to D12). GitHub Copilot and Cursor don't emit client OTel; Copilot data would come from GitHub's Copilot metrics API instead (P2).

## F8. Rejection funnel — MVP
- **Why:** answers "what % of AI code do humans reject, and at which stage".
- **Stages:**

| Stage | Measure | Source |
|---|---|---|
| 0. Proposed → applied | edit accept/reject rate | OTel `claude_code.code_edit_tool.decision` (Claude Code only) |
| 1. Gross agent output | AI lines written, **including the agent rewriting its own output**. Reported as agent churn, not rejection (D39). | git-ai Checkpoint (`lines_added` is a delta since the previous checkpoint of that file) |
| 2. Committed unedited | `ai_accepted / ai_additions`, where Committed was emitted | git-ai Committed event |
| 3. Committed → merged | AI lines at peak in the PR vs AI lines landed. A PR closed without merging counts as 100% rejected. | PR head snapshots (F5) + reconciled notes (F4) |
| 4. Merged → survives | see F9 | P2 |

Human rejection is stage 0 (direct) and stages 2–4 (net lines). Formulas: 07 §2.2.

## F9. Line survival on main — P2 (can be backfilled from git history and notes)
- **Why:** the main quality signal. Most bad AI code is edited away bit by bit, not reverted.
- **How:**
  - A line-tracking pipeline over default-branch commits records a **birth** for each new line and a **death** for each removed line, attributed to the original commit and session. Moves and copies are detected (`-M -C`) and are not counted as deaths.
  - Each death has a cause: `human_edit | ai_edit | revert | file_delete`.
  - Survival at 7, 30 and 90 days is a query. Report it by the week the code landed, with AI and human survival side by side.
  - **Revert rate falls out of this** (cause = `revert`). It is not a separate feature.

## F10. Web dashboard — MVP basic, P2 full
- MVP views:
  - % AI by repo, team and PR, with coverage (07 M01, M03)
  - funnel stages 0, 2 and 3
  - cost by tool and model
  - PR detail: attribution per line on the diff, no per-person rollups; links to sessions and prompts only for the session owner, org admins and platform superusers (D41, D63)
  - `/me`
- `git-ai analyze` with a personal key: person-level members return only the caller's own rows while the flag is off (D41).
- **Team-level views by default.** Per-person filters and views are built in the MVP but ship **disabled** behind the org flag `per_person_views` (02, D14/D22). Org admins and platform superusers and analysts always see person-level data, audit-logged (D63). The flag controls managers: when it's on, they see people in the teams they manage and those teams' sub-teams; when it's off, no per-person filter, column or URL is reachable by members or managers (enforced in the API and in Cube, not just hidden in the UI). `/me` (a person's own data) is always available.
- P2: share bundles (`/api/bundles`), survival charts, OTel behaviour dashboards.

## F11. Admin and governance — MVP basic, P2 full
- MVP: API keys (org and personal), client config templates (git-ai config + Claude Code managed settings), MDM packaging notes, server-side prompt exclusion list (F3), client health and coverage (who has stale or missing uploads), seat cost settings (D44), the agent/bot identity list (D43), repo aliases (D53) and the `person_erasure` job for leavers and erasure requests (D42).
- **Client version control (D50):** the server serves `/worker/releases` with only the pinned version, and MDM installs with `GIT_AI_RELEASE_TAG` set, so clients don't drift ahead of what the server parses.
- **Coverage beyond laptops:** install guidance for WSL, devcontainers and remote dev boxes, which MDM doesn't reach; coverage is broken down by OS and environment where the client reports it.
- The git-ai CLI has **no org-pushed config**. MDM must write `~/.git-ai/config.json` (`api_base_url` (the file value beats the env var), `notes_backend.kind=http`). Users then run `git-ai login`. The server must be HTTPS: the CLI panics on non-HTTPS OAuth.
- P2: retention policy UI, audit log UI, per-repo prompt access, data residency controls.

## F12. PR comments and checks — P2
A GitHub check run or comment with AI %, models used and session links.

## F13. Incident tracing — P2
Input a file and line range, or a commit. Output the AI session, prompt and author behind it. This is a query over F2, F3, F5 and F9.

## F14. Other git hosts — P2
GitLab, Bitbucket and Azure DevOps webhooks and reconciliation. The CLI already has GitLab CI support.

## F15. Other agents' OTel — capture in MVP, onboarding per tool in P2
- **Why:** behavioural data for agents other than Claude Code, without waiting for each integration (OTel can't be backfilled).
- **How (D34):** the F7 collector already accepts any OTLP source; anything not yet onboarded is kept unfiltered in the admin-only quarantine. Onboarding a tool (Codex CLI, Gemini CLI, …) adds its attribute allow-list, its mapping into the F7 fact tables, its identity mapping and its cost source, then replays its quarantined history. GitHub Copilot comes from GitHub's Copilot metrics API instead (no client OTel).

## F17. Claude API usage through Azure Foundry — P2
- **Why:** part of the organisation's Claude spend runs through Azure Foundry, not seats (D44). Without it, cost per team (07 M32, M33) is incomplete.
- **How:**
  - Daily Azure Cost Management export (actual cost, to Blob) filtered to Claude models on Foundry → `fact_foundry_cost`, attributed to teams by subscription, resource group, Foundry project or tag mapping (admin-configured).
  - Token volumes per deployment from Azure Monitor metrics, where available.
  - Team level only: Foundry does not identify the person unless each person has their own key or project.
  - Claude Code sessions configured to use Foundry as their provider are billed here, not through seats; the dashboard shows them under Foundry spend.
  - Usage outside developer tools (apps, pipelines) is shown as a separate "non-developer" bucket, or excluded by tag if the sponsor prefers.
  - Verify the available cost meters and metrics against the Foundry setup before building.

## F19. Cost accounting, budgets and export — MVP (D67)
- **Why:** see what each commit and PR cost, where spend never reaches main, and keep spend within budgets.
- **How:** session cost (OTel for Claude Code, git-ai TokenUsage for other agents) allocated to commits by each session's AI lines; per-PR cost and tokens with the sessions behind them; a PR list with % AI, cost, agents and models; unlanded spend (M38); the generated : production ratio (M39); monthly budgets for the org, teams and people with email alerts; CSV download of every table, bulk export, and BI tools through Cube's SQL API on an internal endpoint. All cost is API-equivalent (M30).
- P2: model and workflow comparison, web blame for any file, cloud-agent cost.

## F18. Agent and bot commits — MVP
- **Why:** fully autonomous agents (Claude Code GitHub Action, Copilot coding agent, Codex cloud, CI bots) don't run the local git-ai CLI, so their commits have no note. They are the 100%-AI PRs, and would otherwise show as untracked.
- **How (D43):**
  - Commits without a note whose author, committer or `Co-authored-by` trailer matches a known agent identity get class `bot`: all added lines count as AI, agent = that identity.
  - The identity list starts from upstream git-ai's own list (`agent_detection.rs`) plus GitHub bot accounts; admins can add entries.
  - Optional: install git-ai in the CI runners that host agents (`GIT_AI_CLOUD_AGENT=1`) for line-level notes. A note always takes precedence over the `bot` class.
