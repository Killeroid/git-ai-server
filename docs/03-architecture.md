# 03 — Architecture

Diagram convention:
- Every diagram is Mermaid, embedded below, and exported to PNG in `diagrams/png/`.
- The Markdown is the source. After editing a diagram, re-export with `uv run docs/diagrams/render.py` from the repo root (see `diagrams/README.md`).

## 1. System overview

<!-- diagram: arch-01-system-overview -->
```mermaid
flowchart LR
  subgraph Dev["Developer machine"]
    CLI["git-ai CLI + daemon<br/>(stock, unmodified)"]
    CC["Claude Code + other AI tools<br/>(OTLP; Claude Code via managed settings)"]
  end
  GH["GitHub<br/>(GitHub App)"]
  IDP["Identity providers<br/>(Entra by default;<br/>any OIDC per org, D64)"]
  MAIL["Email (SMTP)<br/>sign-in codes, join requests"]

  subgraph Server["git-ai Teams on Azure (one or more orgs, D63)"]
    GW["Ingress<br/>(TLS, path routing)"]
    API["api (Node.js/TypeScript, Fastify)<br/>CLI contract /worker/*, /api/*<br/>dashboard /v1/*, webhooks /hooks/*"]
    WEB["web (Next.js)<br/>/o/{org}/ dashboards, /device, /me,<br/>/platform (D63)"]
    CUBE["Cube<br/>semantic layer"]
    OTC["OTel Collector<br/>(contrib; per-tool routing, D34)"]
    WRK["worker (Node.js/TypeScript)<br/>job runner + git mirrors<br/>+ pinned git-ai binary"]
    PG[("PostgreSQL<br/>transactional + job queue")]
    CH[("ClickHouse<br/>events, transcripts, OTel, facts<br/>+ otel_quarantine (admin-only)")]
    OBJ[("Blob Storage<br/>raw upload copies (D52),<br/>held uploads (D64), backups, CAS")]
    MIR[("Persistent volume<br/>bare repo mirrors")]
  end

  CLI -- "notes, metrics, logs, oauth" --> GW
  CC -- "OTLP + per-user token (D51, D62)" --> GW
  GH -- "webhooks" --> GW
  CD["CD pipelines<br/>(optional, D33)"] -- "POST /v1/deployments" --> GW
  GW --> API
  GW --> WEB
  GW -- "/v1/otlp/* (proxy, default)" --> API
  API -- "OTLP + X-Gitai-Subject" --> OTC
  WEB --> API
  WEB -- "login" --> IDP
  API -- "codes, notices" --> MAIL
  API -- "/api/cube/* (auth checked)" --> CUBE
  API --> PG
  API --> CH
  API -- "raw batch before ack" --> OBJ
  OTC --> CH
  CUBE --> CH
  WRK --> PG
  WRK --> CH
  WRK --> MIR
  WRK -- "fetch, PR data" --> GH
  WRK -- "notes via service key" --> API
```
PNG: [diagrams/png/arch-01-system-overview.png](diagrams/png/arch-01-system-overview.png)

### Routing (single origin = `api_base_url`)

| Path prefix | Target | Notes |
|---|---|---|
| `/worker/oauth/*`, `/worker/notes*`, `/worker/cas*`, `/worker/metrics/*`, `/worker/logs/*`, `/worker/releases/*` | api | CLI contract (05). Paths fixed by the client. |
| `/api/bundles` | api | CLI contract |
| `/api/cube/*` | api → Cube | api checks `x-api-key` and applies the per-person policy (D14), then proxies to Cube with a Cube JWT |
| `/hooks/github` | api | GitHub App webhooks (HMAC-verified) |
| `/v1/*` | api | Dashboard JSON API (internal; session cookie) |
| `/v1/otlp/*` | api OTLP proxy (default), which forwards to the OTel Collector; the collector directly when the proxy is off (D62) | OTLP/HTTP |
| `/v1/otel/token`, `/.well-known/jwks.json` | api | Short-lived per-user OTel tokens for the helper, and the keys the collector validates them with (D51) |
| `/downloads/*` | api | OTel helper binaries from Blob container `downloads` (D56) |
| everything else (`/`, `/me`, `/device`, `/login`) | web | |

## 2. Services

### api (Node.js 22, TypeScript, Fastify, Kysely)
- Stateless; scales horizontally.
- Modules:
  - `auth`: OAuth AS for the device flow and refresh, install-nonce exchange, web sign-in through each org's OIDC provider (Entra by default) or an emailed code (D64), org resolution and platform roles (D63), org and personal API keys (D48), per-user OTel tokens (D51), sessions
  - `notes`: notes contract, versioning, parse on write → `note_ranges`, enqueue `note_arrived`
  - `cas`: CAS upload and read; blobs in Blob Storage, index in Postgres (dormant in the client, D29)
  - **Durable ingest (D52):** every metrics, notes and logs batch is written to Blob `raw/` before the api returns 200.
  - `metrics`: decode the positional batch with the pinned `git-ai` crate through the napi-rs addon `@gitai/native`, via the `@gitai/compat` facade (09 §5.4); write raw + typed rows to ClickHouse (async insert). SessionEvent (e=5) rows are the transcript store: apply the prompt exclusion list (D25) before writing, and dedupe on `(session_id, external_event_id)`. Return per-event errors only for genuinely bad events, because the client retries.
  - `logs`: store CLI logs in ClickHouse (short retention)
  - `hooks`: verify the GitHub signature, store the raw delivery (deduped on `X-GitHub-Delivery`), enqueue jobs. **Never do work inline.**
  - `dashboard`: `/v1/*` read endpoints (most metrics via Cube), with the per-person policy enforced (D14)
  - `admin`: API keys, feature flags (`per_person_views`), prompt exclusion list, client config templates, coverage and health, seat costs (D44), agent/bot identities (D43), repo aliases (D53), retention settings and `person_erasure` (D42)
  - `releases`: serves `/worker/releases` with only the pinned git-ai version (D50)

### worker (Node.js 22, TypeScript)
- Pulls jobs from Postgres (`SELECT … FOR UPDATE SKIP LOCKED`).
- Owns bare mirror clones on a persistent volume.
- Bundles the **pinned `git-ai` binary**, invoked as a subprocess in a sandbox through `GitAiRunner` (D7, D27).
- The notes it produces reach the api through the git-ai daemon's normal upload path, using a service API key, so every write goes through one path and is versioned.

### web (Next.js)
- Dashboard.
- Device-code verification page (`/device`).
- `/me` (a person's own data, always available).

### Cube
- Data models over ClickHouse facts, including the `public_v1_*` cubes (D26).
- Dimension data (people, teams, repos) is read from Postgres through ClickHouse dictionaries (04 §3.6).
- Reads **only ClickHouse** (D46).
- The security context carries the caller's org ids and adds an org filter to every cube (D63). It removes person-level dimensions for members, managers and keys while `per_person_views` is off, except that person-level members (e.g. `public_v1_sessions.user_id`) are allowed when filtered to the caller's own person (personal analyze keys, D41). Org admins and platform superusers and analysts may always use them (audit-logged); managers with the flag on are limited to `viewable_person_ids` (D63).
- Every measure implements a metric from 07 (D40).

### OTel Collector (contrib)
- `otlp` receiver (HTTP + gRPC). Auth (D51, D62): by default the api proxies OTLP, validates the per-user token and passes its identity in `X-Gitai-Subject`; the collector accepts only the api's proxy token and overwrites `user.email` with that identity. With the proxy off, the `oidc` extension validates per-user tokens itself. The shared token remains for the pilot.
- Processors: `memory_limiter`, `resource` (stamp `org_id`), a per-source attribute allow-list keyed on `service.name` (a `transform` processor; drops content attributes as a backstop to D12), and `batch`.
- **Source-agnostic (D34):** any developer AI tool that sends OTLP is accepted. A `routing` connector splits by `service.name`:
  - onboarded sources → their allow-list → main `otel_*` tables
  - all other sources → kept unfiltered in the `otel_quarantine` database (admin-only, 90-day TTL, not exposed to Cube)
  - On onboarding, a worker job (`otel_quarantine_replay`) copies the tool's quarantined history through its allow-list into the main tables. A new tool also needs a fact mapping, an identity mapping and a cost-source decision before it appears in dashboards.
- `clickhouse` exporter.

## 3. Key flows

### 3.1 CLI login (device flow)

<!-- diagram: arch-02-device-login -->
```mermaid
sequenceDiagram
  autonumber
  actor Dev as Developer
  participant CLI as git-ai CLI
  participant API as api
  participant WEB as web (/device)
  participant IDP as Org's IdP (or email code)
  Dev->>CLI: git-ai login
  CLI->>API: POST /worker/oauth/device/code
  API-->>CLI: device_code, user_code, verification_uri
  CLI-->>Dev: open /device, enter user_code
  Dev->>WEB: open /device
  WEB->>API: POST /auth/discover (email)
  API-->>WEB: methods for the person's org (D64)
  WEB->>IDP: OIDC sign-in, or email code
  IDP-->>WEB: id_token (email) / code verified
  Dev->>WEB: enter user_code
  WEB->>API: approve(user_code, person)
  Note over API: a person awaiting join approval may log in the CLI,<br/>their uploads are held until approval (D64)
  loop poll every interval
    CLI->>API: POST /worker/oauth/token (device_code)
    API-->>CLI: authorization_pending / tokens
  end
  Note over CLI: stores access + refresh token,<br/>refreshes automatically near expiry
```
PNG: [diagrams/png/arch-02-device-login.png](diagrams/png/arch-02-device-login.png)

Exact fields are in 05. Install-nonce variant: the web install page creates a one-time nonce, and the install script exchanges it for tokens (05).

### 3.2 Commit on a developer machine

<!-- diagram: arch-03-commit-sync -->
```mermaid
sequenceDiagram
  autonumber
  participant Agent as Coding agent
  participant D as git-ai daemon
  participant API as api
  participant PG as PostgreSQL
  participant CH as ClickHouse
  participant Q as job queue
  Agent->>D: checkpoint (files, session)
  D->>D: git commit → write authorship note
  par every 3 s, batches of 50
    D->>API: POST /worker/notes/upload
    API->>API: write raw batch to Blob raw/ (D52)
    API->>PG: upsert notes + note_versions,<br/>parse → note_sessions, note_ranges
    API->>Q: enqueue note_arrived(sha)
  and
    D->>API: POST /worker/metrics/upload<br/>(Committed, Checkpoint, TokenUsage, SessionEvent)
    API->>API: write raw batch to Blob raw/ (D52)
    API->>API: decode, apply prompt exclusion (D25)
    API->>CH: insert raw + typed facts
  end
  Q->>PG: update tracking status,<br/>wake parked jobs waiting on note:sha
```
PNG: [diagrams/png/arch-03-commit-sync.png](diagrams/png/arch-03-commit-sync.png)

The client retries **every** error, including 400 (up to 6 times), and re-sends the whole batch if `failure_count > 0`. Ingest must be idempotent and should report failures only when they are real.

### 3.3 GitHub events → jobs (GitHub App)

<!-- diagram: arch-04-pr-lifecycle -->
```mermaid
flowchart TD
  WH["GitHub webhook<br/>(HMAC verified, stored raw)"] --> EV{event}
  EV -- "installation /<br/>installation_repositories" --> RS["repo_sync<br/>mirror clone"] --> BF["github_backfill<br/>(PRs, reviews, comments,<br/>checks, deployments; 540 days)"]
  RS --> LS1["landed_scan (backfill)"] --> AF
  EV -- "push<br/>(any branch)" --> PR0["push_record<br/>(forced, commits, pusher)"]
  PR0 -- "default branch" --> LS2["landed_scan<br/>(all commits newly reachable, D36)"] --> CLS["classify: tracked / bot / pending /<br/>untracked / merge (D38, D43)"] --> AF["attribution_fact<br/>→ fact_landed_attribution (D37)"]
  LS2 --> LL["line_lifecycle (P2)"]
  PR0 -- "tag matching pattern /<br/>production branch" --> PM["production_mark<br/>(release_tag / branch provider, D33)"]
  PR0 -- "other branch" --> DC["discover commits<br/>(tracking = pending)"]
  EV -- "pull_request<br/>(every action)" --> PU["pr_upsert + pr_event"]
  PU -- "opened / reopened /<br/>ready_for_review" --> SN1["pr_snapshot(head)"]
  PU -- "synchronize" --> SY["reconcile_sync<br/>(ci local sync)"] --> SN2["pr_snapshot(head)"]
  PU -- "closed, merged" --> RM["reconcile_merge<br/>(ci local merge)"] --> PF1["pr_final<br/>(landed = reconciled result)"]
  PU -- "closed, not merged" --> PF2["pr_final (landed AI = 0)"]
  EV -- "pull_request_review" --> RV["review_upsert"]
  EV -- "pull_request_review_comment /<br/>review_thread" --> RC["review_comment_upsert<br/>→ attribute line via note_ranges"]
  EV -- "check_suite / check_run /<br/>workflow_run" --> CK["check_upsert"]
  EV -- "deployment /<br/>deployment_status" --> DP["deployment_upsert"] -- "production env succeeded" --> PM2["production_mark<br/>(github_deployments provider)"]
  CDAPI["POST /v1/deployments<br/>(api provider)"] --> PM3["production_mark"]
  EV -- "organization / member" --> ID["identity_sync<br/>(login ↔ person)"]
  RV --> FX["copy to ClickHouse facts (D32)"]
  RC --> FX
  CK --> FX
  DP --> FX
  PM --> FX
  PM2 --> FX
  PM3 --> FX
  PF1 --> FX
  PF2 --> FX
  AF --> FX
  CRON["every 15 min"] --> SW["sweep<br/>missed webhooks,<br/>pending → untracked after 24h"]
```
PNG: [diagrams/png/arch-04-pr-lifecycle.png](diagrams/png/arch-04-pr-lifecycle.png)

**GitHub App configuration:**

| Permission (read-only unless stated) | Why |
|---|---|
| Metadata, Contents | clone and fetch mirrors, commits, compare |
| Pull requests | PRs, reviews, review comments, threads |
| Checks, Actions, Commit statuses | CI outcomes |
| Deployments | production deployments |
| Members (organization) | login ↔ person mapping |
| Checks: **write** (P2 only) | F12 PR check run |

Webhook subscriptions: `push`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `check_suite`, `check_run`, `workflow_run`, `deployment`, `deployment_status`, `installation`, `installation_repositories`, `repository`, `organization`, `member`.

Login → person mapping (D31, D49): **primary**: SAML external identities via GraphQL (the GitHub org uses Entra SSO). Try the org-level provider first, then the enterprise-level one, then the enterprise OIDC provider for Enterprise Managed Users (needs a read-only token of a dedicated machine account that is an org or enterprise owner; D57); fallbacks: commit correlation (GitHub returns `author.login` for commits whose email is verified on that account; that email = the Entra email), then a one-time "connect GitHub" from the dashboard. Unresolved logins go to an admin queue.

**Commenting on AI lines:** a review comment carries `(commit_id, path, line or original_line, side)`. Blame that line at `commit_id` (`-M -C`) to get the origin commit and line, then look it up in `note_ranges` to label the comment `ai(session)`, `human` or `untracked`.

**Production lines (D33, provider choice OPEN until M7):** each production event, from any provider, carries `(repo, sha, environment, at)` and is written to `deployments`. Only the providers configured for the repo are acted on. A `production_mark` job then marks every landed commit reachable from that SHA, and not already marked, as `in_production_at`. This feeds `public_v1_sessions.total_production_lines` and the lead-time metrics.

| Provider | Trigger |
|---|---|
| `github_deployments` (default) | successful `deployment_status` in an environment listed in `production_environments` |
| `release_tag` | a `push` creating a tag that matches the repo's pattern (e.g. `v*`) |
| `branch` | a `push` to the repo's configured production branch |
| `api` | CD pipeline calls `POST /v1/deployments {repo, sha, environment, at}` with a service API key |

The provider is configured per repo (an org default plus overrides). Repos with no working provider show production metrics as "not configured", never zero.

### 3.4 Merge reconciliation (`reconcile_merge`)

<!-- diagram: arch-05-merge-reconciliation -->
```mermaid
flowchart TD
  A["PR merged webhook"] --> B["fetch mirror:<br/>base, refs/pull/N/head, merge commit"]
  B --> C{"tracking status of<br/>PR source commits"}
  C -- "all untracked" --> U["mark new commits untracked"] --> Z["done"]
  C -- "any pending" --> P["park job<br/>waiting_on = note:sha<br/>deadline 24h"]
  P -- "note_arrived" --> C
  P -- "deadline passed" --> C2["treat pending as untracked"] --> R
  C -- "all tracked<br/>(or mixed tracked/untracked)" --> R["sandbox: throwaway clone (remote = origin),<br/>isolated HOME, notes_backend=http,<br/>GIT_AI_API_KEY = service key"]
  R --> S["git-ai ci local merge<br/>--merge-commit-sha M --base-ref B<br/>--head-ref H --head-sha HS --base-sha BS --skip-push"]
  S --> K{"CLI classifies"}
  K -- "merge commit (≥2 parents)" --> N1["no-op: originals keep notes<br/>and land via full-ancestry scan (D36);<br/>M = class merge<br/>(fork PR: copy fork notes)"]
  K -- "fast-forward" --> N1
  K -- "rebase" --> N2["per-commit note mapping"]
  K -- "squash" --> N3["merged note on squash commit"]
  N2 --> W["daemon uploads notes<br/>→ POST /worker/notes/upload"]
  N3 --> W
  W --> V{"notes present on server<br/>for every new commit?"}
  V -- "yes" --> T["mark tracked (source=server)<br/>precedence over client notes"] --> Z
  V -- "no, retries left" --> W
  V -- "no, exhausted" --> F["job failed, alert"]
  N1 --> Z
```
PNG: [diagrams/png/arch-05-merge-reconciliation.png](diagrams/png/arch-05-merge-reconciliation.png)

Notes:
- The remote name `origin` is hard-coded in the CLI.
- Keep the daemon alive until the upload completes (`git-ai await`, or poll the server), then shut it down.
- On `pull_request.synchronize` (PR rebased), `reconcile_sync` runs `git-ai ci local sync --previous-head-sha … --head-sha … --base-ref …` the same way.
- `ci` emits no metrics. The server doesn't need them: % AI is computed from the notes on landed commits (`attribution_fact` → `fact_landed_attribution`, D37), which covers squash and rebase output.
- A clean merge commit gets no note from `ci` or from a local `git merge` (05 §0 F7). Its PR commits are landed by the full-ancestry scan (D36) and keep their own notes.
- Full flags: 05 Findings §3.

### 3.5 Commit tracking states

<!-- diagram: arch-06-commit-tracking-states -->
```mermaid
stateDiagram-v2
  [*] --> pending: commit seen<br/>(landed_scan / PR sync), no note
  [*] --> tracked: commit seen, note exists
  [*] --> merge: 2+ parents, no note,<br/>no conflict-resolution lines (D36)
  pending --> bot: author / committer / trailer<br/>is a known agent identity (D43)
  bot --> tracked: note arrives (note wins)
  bot --> [*]
  merge --> [*]
  pending --> tracked: note_arrived
  pending --> untracked: 24h grace expired (sweep)
  untracked --> tracked: late note_arrived
  tracked --> tracked: new note version<br/>(precedence rules, D9)
  tracked --> [*]
  untracked --> [*]
```
PNG: [diagrams/png/arch-06-commit-tracking-states.png](diagrams/png/arch-06-commit-tracking-states.png)

`untracked` is never counted as human (D10). Every % AI figure shows coverage = (tracked + bot) / (tracked + bot + untracked); `merge` and `pending` are excluded (07 M03). git-ai writes a note for every commit it sees, so a missing note means git-ai wasn't running (D38).

### 3.6 Rejection funnel and PR snapshots

<!-- diagram: arch-07-rejection-funnel -->
```mermaid
flowchart LR
  S0["Stage 0<br/>AI edit proposed"] -- "accept / reject: human rejection<br/>(OTel code_edit_tool.decision)" --> S1["Stage 1<br/>gross agent output, incl. self-rewrites<br/>(Checkpoint deltas; churn, not rejection, D39)"]
  S1 -- "agent churn ratio (M12)" --> S2["Stage 2<br/>AI lines committed<br/>(note on the commit)"]
  S2 -- "of which unedited<br/>(ai_accepted)" --> S3["Stage 3<br/>AI lines at PR peak<br/>(pr_snapshot)"]
  S3 -- "removed in review /<br/>PR closed unmerged" --> S4["AI lines landed on main<br/>(pr_final)"]
  S4 -- "edited, reverted, deleted<br/>(line_lifecycle, P2)" --> S5["AI lines surviving<br/>at 7 / 30 / 90 days"]
```
PNG: [diagrams/png/arch-07-rejection-funnel.png](diagrams/png/arch-07-rejection-funnel.png)

Formulas for every stage: 07 §2.2.

`pr_snapshot(pr, head_sha)`:
1. Compute `merge_base(base, head)` and the net diff `merge_base..head`.
2. For each added line in the net diff: run `git blame -M -C --porcelain` at `head` to get the origin commit and the line number in that commit, then look the line up in `note_ranges` to get the AI session, human or untracked.
3. Store per-session line counts for this `(pr, head_sha)`.

`pr_final`:
- `landed_ai_lines` = attribution of the reconciled result on base (same method, over `base_before..base_after`). A PR closed without merging lands 0.
- Peak per session = maximum across the PR's snapshots.
- **Review-rejected AI lines** = Σ over sessions of max(0, peak − landed).

### 3.7 Landed scan and attribution facts (`landed_scan`, `attribution_fact`)
- On each default-branch push, list **every commit newly reachable** from `after`: `git rev-list after --not <tips already landed>` (D36). First-parent order is kept only to record which push or PR landed each commit.
- Insert `repo_commits(landed=true, landed_at, parent_count)`.
- Classify per 3.5: `tracked` (note), `merge` (2+ parents, combined diff empty), `bot` (no note, known agent identity, D43), else `pending` → `untracked`.
- `attribution_fact(commit)` runs when a commit is classified, and again when its note changes:
  - Diff against the first parent (combined diff `--cc` for merge commits), excluding git-ai's effective ignore patterns.
  - Intersect added lines with the current note's `note_ranges` → AI lines per session; the rest are human. `bot` commits: all lines AI, agent = the bot identity. `untracked`: all lines counted as untracked.
  - Write `fact_landed_attribution` (04 §3.2c). This is the only source of % AI (D37, 07 M01).
- Force-pushes: commits no longer reachable get `landed=false`, and their facts are deleted.
- Benchmark `landed_scan`, `attribution_fact` and `pr_snapshot` (blame `-M -C`) against the largest repo in M4 before committing to the MVP schedule.

### 3.8 Line lifecycle (`line_lifecycle`) — P2, can be backfilled

<!-- diagram: arch-08-line-lifecycle -->
```mermaid
flowchart TD
  C["default-branch commit C<br/>(first parent P)"] --> T["touched files only"]
  T --> BC["git blame -M -C at C"]
  T --> BP["git blame -M -C at P"]
  BC --> BI{"line's origin = C?"}
  BI -- "yes" --> BR["BIRTH<br/>classify via C's note_ranges:<br/>ai(session) / human / untracked"]
  BI -- "no (moved/copied)" --> NO["no event"]
  BP --> DI{"(origin_commit, origin_line)<br/>still present in C's blame?"}
  DI -- "yes" --> NO
  DI -- "no" --> DE["DEATH"]
  DE --> CA{"cause"}
  CA -- "C reverts origin<br/>('This reverts commit …')" --> R1["revert"]
  CA -- "file removed, not renamed" --> R2["file_delete"]
  CA -- "replacement lines are AI" --> R3["ai_edit"]
  CA -- "otherwise" --> R4["human_edit"]
  BR --> AGG["aggregate per (origin_commit, session,<br/>file, C, cause) → ClickHouse"]
  R1 --> AGG
  R2 --> AGG
  R3 --> AGG
  R4 --> AGG
  AGG --> SV["survival(h) = births − deaths<br/>with killed_at < landed_at + h,<br/>by landing week, AI vs human"]
```
PNG: [diagrams/png/arch-08-line-lifecycle.png](diagrams/png/arch-08-line-lifecycle.png)

### 3.9 Telemetry

<!-- diagram: arch-09-telemetry -->
```mermaid
flowchart LR
  H["otel helper (MDM)<br/>signs in once with this server's OAuth,<br/>token in OS keychain"] -- "otelHeadersHelper:<br/>Authorization header" --> CC
  H -- "POST /v1/otel/token" --> API9["api<br/>(issues short-lived JWT, D51)"]
  CC["Claude Code<br/>(managed settings env)"] -- "OTLP metrics + events<br/>(traces: pilot only)" --> OTC["api OTLP proxy (per-user JWT) → OTel Collector<br/>proxy token → memory_limiter<br/>→ identity from X-Gitai-Subject<br/>→ resource(org_id) → route by service.name<br/>→ allow-list (onboarded) → batch"]
  OT["Other AI tools<br/>(Codex CLI, Gemini CLI, …)"] -- "OTLP" --> OTC
  OTC -. "validate JWT (JWKS)" .-> API9
  OTC -- "onboarded (Claude Code + others)" --> RAW[("ClickHouse<br/>otel_logs, otel_metrics_*, otel_traces<br/>TTL 90 days")]
  OTC -- "not onboarded, unfiltered" --> QZ[("otel_quarantine<br/>admin-only, TTL 90 days")]
  QZ -. "replay through allow-list<br/>on onboarding" .-> RAW
  RAW -- "MV" --> F1["fact_edit_decisions"]
  RAW -- "MV" --> F2["fact_cc_cost"]
  RAW -- "MV" --> F3["fact_active_time"]
  RAW -- "MV" --> F4["fact_cc_api_errors"]
  GA["git-ai SessionEvent / Checkpoint<br/>(external_session_id)"] --> J{{"join on<br/>session.id = external_session_id<br/>person from token (D51;<br/>user.email in pilot)<br/>repo url → repo"}}
  F1 --> J
  F2 --> J
  F3 --> J
  J --> CUBE["Cube"]
```
PNG: [diagrams/png/arch-09-telemetry.png](diagrams/png/arch-09-telemetry.png)

git-ai `session_id` = `"s_" + sha256("claude:" + session.id)[0:14]`, so either ID can be used for the join.

Other OTLP sources (D34) land in the same raw tables. The materialized views select by `service.name`, so a new tool only reaches the `fact_*` tables once its mapping is added.

## 4. Security
- TLS everywhere, including dev (the CLI panics on non-HTTPS OAuth). Every GitHub webhook is HMAC-verified. Raw webhook payloads are kept 14 days for replay.
- Auth principals (09 §10 G36 item 1): `user` (web session or OAuth token; their role comes from the membership in the request's org, plus any platform roles, D63), `pending` (signed in but awaiting join approval; sees nothing, uploads are held, D64), `service` (org API key: CI, worker), `personal` (personal analyze key, bound to a person, D48), `otel` (per-user OTel JWT validated by the api's OTLP proxy by default, D51, D62; the shared token only during the pilot and only with one org).
- **Transcripts and prompt links (D41):** readable only by the session owner, org admins and platform superusers; every such read is audit-logged (D63). CAS requires an authenticated user. P2 adds per-repo ACLs.
- **Retention and erasure (D42):** every store has a `retention_days.*` setting (defaults decided in D60). `person_erasure` removes or pseudonymises a person's rows in Postgres, ClickHouse (lightweight deletes by person and email) and Blob (`raw/` expires by retention).
- **Per-person data (D14, D22):** the `per_person_views` flag is off by default. Org admins and platform superusers and analysts (with `PLATFORM_DATA_ACCESS=full`) always see person-level data in their orgs (D63). The flag controls managers only: while it's on, they see people in the teams they manage (`team_managers`, from Entra group owners plus manual entries) and sub-teams; while it's off, the api and the Cube security context reject person-level grouping or filtering by members and managers. Every access to another person is audit-logged. Teams smaller than 5 always merge into their parent. `/me` is always allowed.
- Prompts are never written to the main OTel tables (D12). For onboarded tools the collector keeps only allow-listed attributes, even if a client enables content logging. Exception (D34): tools not yet onboarded are stored unfiltered in `otel_quarantine`, which only admins can read and which has no Cube or api grant.
- Sandbox for running git-ai in the worker:
  - no network except the api and GitHub
  - read-only mirror + throwaway clone
  - CPU, memory and time limits
- Audit log: per-person views, admin transcript reads, admin actions, flag changes, API key lifecycle, erasure runs.
- Secrets (GitHub App key, Entra client secret, DB credentials, OTLP proxy token, shared OTel token, OTel signing key, SMTP credentials, `secrets-encryption-key`) come from Azure Key Vault through the CSI driver. Azure resources are accessed with workload identity, not keys.

## 5. Azure deployment (D20)

<!-- diagram: arch-10-azure-deployment -->
```mermaid
flowchart TB
  subgraph Clients["Clients"]
    DEV["Developer laptops<br/>(git-ai, Claude Code, other AI tools)"]
    CDP["CD pipelines<br/>(optional, D33)"]
    BR["Browsers"]
  end
  GHC["GitHub<br/>(App webhooks)"]
  ENTRA["Microsoft Entra ID<br/>(and other OIDC IdPs, D64)"]

  subgraph AZ["Azure subscription (deployment region)"]
    AGC["Application Gateway for Containers<br/>+ WAF<br/>TLS: Key Vault cert"]
    subgraph AKS["AKS cluster"]
      direction TB
      subgraph NSapp["ns: gitai"]
        APIp["api pods (2)"]
        WEBp["web pod (1)"]
        WRKp["worker pod (1, max 2)<br/>+ Azure Disk PVC (mirrors)"]
        CUBEp["Cube pod (1)"]
        OTCp["OTel Collector (2)"]
      end
      subgraph NSch["ns: clickhouse"]
        CHp["ClickHouse, single node (D35)<br/>(Altinity operator)<br/>Premium SSD PVC, 1 TB start<br/>incl. otel_quarantine db"]
      end
    end
    PGF[("Azure Database for PostgreSQL<br/>Flexible Server (zone-redundant HA, PITR)")]
    BLOB[("Azure Blob Storage<br/>raw uploads (D52), ClickHouse backups, CAS")]
    KV["Azure Key Vault<br/>(CSI driver)"]
    ACR["Azure Container Registry"]
    MON["Azure Monitor / Log Analytics<br/>(platform ops)"]
    FW["Azure Firewall (Basic)<br/>egress allow-list (D61)"]
    ACS["Azure Communication Services<br/>Email (SMTP, D64)"]
  end

  DEV -- "HTTPS + OTLP" --> AGC
  BR -- "HTTPS" --> AGC
  GHC -- "webhooks" --> AGC
  CDP -- "POST /v1/deployments" --> AGC
  AGC --> APIp
  AGC --> WEBp
  APIp -- "OTLP proxy (D62)" --> OTCp
  APIp -- "email" --> ACS
  WEBp -- "OIDC" --> ENTRA
  APIp --> PGF
  APIp --> CHp
  APIp --> BLOB
  APIp --> CUBEp
  CUBEp --> CHp
  OTCp --> CHp
  WRKp --> PGF
  WRKp --> CHp
  WRKp -- "git fetch, REST (via firewall)" --> GHC
  AKS -- "all egress" --> FW
  CHp -- "dictionaries" --> PGF
  CHp -- "backups" --> BLOB
  AKS -. "secrets" .-> KV
  AKS -. "images" .-> ACR
  AKS -. "logs, metrics" .-> MON
```
PNG: [diagrams/png/arch-10-azure-deployment.png](diagrams/png/arch-10-azure-deployment.png)

| Component | Azure service | Notes |
|---|---|---|
| Compute | AKS | Node pools (D35): `app` = 2 general-purpose nodes; `clickhouse` = 1 memory-optimised node (~64 GB RAM) |
| Ingress | Application Gateway for Containers + WAF (D61) | One hostname = `api_base_url`; TLS cert from Key Vault |
| Egress | Azure Firewall (Basic), AKS user-defined routing (D61) | Allows only GitHub, Entra and Graph, Azure Monitor, AKS's required endpoints, ACS SMTP (587, api pods) ; api pods, on their own subnet, may reach any HTTPS host, limited in the api to the configured identity providers (09 §10 G37 item 4); everything else denied and logged; api pods on their own subnet may reach any HTTPS host, limited in the api to the configured identity providers (D65) |
| Postgres | Azure Database for PostgreSQL Flexible Server 16, small General Purpose SKU | Zone-redundant HA (it holds the only copy of notes, D6), PITR (35 days), private endpoint |
| ClickHouse | Self-hosted on AKS via the Altinity operator, **single node** (D35) | No replicas or Keeper. `clickhouse-backup` hourly incremental to Blob plus Azure disk snapshots. If the disk is lost: restore the latest backup, then replay Blob `raw/` since then (D52). OTel sent during an outage is lost (accepted); worker facts are rebuilt from Postgres. ClickHouse Cloud on Azure is an alternative if ops capacity is low. |
| Object storage | Azure Blob Storage (zone-redundant) | Raw upload copies (`raw/`, D52), ClickHouse backups, CAS. Accessed through `@azure/storage-blob` with workload identity |
| Identity | Microsoft Entra ID by default (optional, D64); any OIDC provider per org; email codes over Azure Communication Services SMTP | OIDC app registrations; Entra groups → orgs, roles and teams |
| Secrets | Key Vault + Secrets Store CSI driver | |
| Images | ACR | |
| Ops monitoring | Azure Monitor / Log Analytics, plus Prometheus on AKS | Platform monitoring only. Product telemetry stays in ClickHouse. |
| Networking | Private VNet; Postgres and Blob through private endpoints | Only the ingress is public (the CLI, OTel and GitHub webhooks need to reach it) |

Dev: Docker Compose with Postgres, ClickHouse, Azurite (Blob emulator), OTel Collector, Cube, api, worker and web, plus a mkcert TLS proxy.

### Local and Azure-free profiles (D66)
Tests never need Azure or real integrations (09 §10 G38). The compose stack substitutes every Azure service: Azurite for Blob, Mailpit for ACS email, env files for Key Vault, Caddy for Application Gateway (with an optional OWASP Core Rule Set check for its WAF), and Docker internal networks plus an allow-list egress proxy for Azure Firewall. Mock GitHub, mock Entra and Graph, and recorded Claude Code telemetry replace the real integrations. A local kind cluster (Calico, Envoy Gateway, a local registry, Kubernetes Secrets) installs the real Helm chart before staging. Identity, product-specific gateway and firewall behaviour, database high availability, alerts and email deliverability are tested only on Azure staging (I6).

## 6. scale assumptions (up to 1,000 engineers; D35)
Estimates. The pilot (M8) measures the real per-engineer rates; resize from those.

| Data | Volume estimate | Store |
|---|---|---|
| notes | ~3–10k commits/day, a few KB each | Postgres (TOAST) |
| Transcript lines (SessionEvent) | ~0.5–3M/day, 1–50 KB each (~1–2 GB/day compressed; the main storage driver, ~0.5 TB/year) | ClickHouse |
| CAS objects | dormant in the client | Blob |
| git-ai events | ~0.3–1M/day | ClickHouse |
| OTel events and metrics | ~1–5M/day (traces excluded) | ClickHouse, 90-day TTL |
| OTel from tools not yet onboarded | unknown; depends on which tools send | ClickHouse `otel_quarantine`, 90-day TTL |
| line lifecycle rows | aggregated, ~0.1–0.5M/day | ClickHouse |
| GitHub activity (pushes, PR events, reviews, comments, checks, deployments) | ~10–60k/day | Postgres, copied to ClickHouse facts |
| raw upload copies (`raw/`, D52) | ~2–5 GB/day compressed, 35-day retention | Blob |
| raw webhook deliveries | ~20–100k/day, 14-day retention | Postgres (plain table, daily delete job) |

Total: about 1–2 billion ClickHouse rows a year, well within one node. Deployment sizing is in 03 §5 and D35. Mirror disk size depends on the number of repos, not engineers; size it from the GitHub org's repo count.

## 7. Repository layout (to create)
The authoritative layout and file ownership are in 09 §2. In outline:
```
package.json, pnpm-workspace.yaml, tsconfig.base.json   # pnpm workspace (Node 22)
rust-toolchain.toml                                     # native addon only
server/
  packages/
    core/                    # @gitai/core: domain types, db access (Kysely), job queue
    native/                  # @gitai/native: Rust napi-rs addon wrapping the pinned git-ai crate (rev cb36be4...)
    compat/                  # @gitai/compat: TypeScript facade: note parse, metrics decode, GitAiRunner (git-ai binary runner)
    gitops/                  # @gitai/gitops: git CLI wrapper
    api/                     # @gitai/api
    worker/                  # @gitai/worker
  migrations/postgres/
  migrations/clickhouse/
web/                         # Next.js
deploy/
  compose/                   # dev stack (Azurite instead of Blob)
  helm/                      # AKS chart
  infra/                     # Azure resources in both Bicep and Terraform, one inventory (D61)
  otel-collector/ (config.yaml, auth-proxy.yaml, auth-oidc.yaml, auth-shared.yaml)
  cube/model/
  client-config/             # git-ai config template, Claude Code managed-settings template, pinned install command (D50)
tools/otel-helper/           # per-user OTel token helper for otelHeadersHelper (D51)
.github/workflows/           # CI, plus weekly upstream-drift contract run (D50)
tests/e2e/                   # real git-ai binary against the stack
docs/
  diagrams/                  # render.py, lint.py, png/ (generated)
  legal/                     # brief for counsel (not part of the spec)
```
