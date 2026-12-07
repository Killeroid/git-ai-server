# git-ai Teams Server — System Specification

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-10-30 |
| Owner | Project owner |
| Status | Baseline for build |
| Generated from | docs/01–07, docs/09 (including §10 amendments), docs/legal/ |

## Contents
1. Introduction
2. Product overview
3. System context and architecture summary
4. Identity, authentication, access and orgs (`IDN`; `ORG` in §4.5)
5. Notes sync (`NOT`)
6. Metrics ingest, raw archive and replay (`ING`)
7. Transcripts and CAS (`TRN`)
8. OpenTelemetry ingest (`OTL`)
9. Client compatibility, releases and configuration (`CMP`)
10. GitHub integration (`GH`)
11. Landed attribution, commit classes and coverage (`ATT`)
12. Merge reconciliation (`REC`)
13. PR snapshots and the funnel (`FUN`)
14. Production marking (`PRD`)
15. Facts sync and analytics stores (`FCT`)
16. Metrics (`MET`)
17. Dashboards, Cube and analyze (`DSH`)
18. Privacy and access policy (`PRV`)
19. Administration (`ADM`)
20. Cost (`CST`)
21. Retention and erasure (`RET`)
22. Non-functional requirements (`NFR`)
23. Deployment, operations and rollout (`OPS`)
24. Platform services (`PLT`)
25. Constraints and assumptions
26. Open questions and pending decisions
27. Glossary
- Appendix A. Source document map
- Appendix B. Feature index
- Appendix C. Decision index

---

## 1. Introduction

### 1.1 Purpose
This document states **what** the git-ai Teams Server must do, end to end, as a numbered set of testable requirements. It is the single checklist against which the build (the task files in docs/tasks/) is verified for completeness: every requirement here must be implemented by at least one task and proved by at least one test.

### 1.2 Scope
In scope:
- A self-hosted server that adds team-wide AI code attribution to the open-source git-ai CLI, replacing the discontinued closed-source "Git AI for Teams" cloud.
- Wire compatibility with the **stock, unmodified** git-ai CLI pinned at commit `cb36be43183841dfb378921eeb167469732667ce` (crate version 1.7.7) (D1).
- A shared notes store, prompt/transcript store, metrics and log ingest, OpenTelemetry ingest from Claude Code and other developer AI tools, GitHub activity capture, server-side merge reconciliation, landed attribution, the rejection funnel, production marking, a semantic layer (Cube) that keeps `git-ai analyze` working, a web dashboard, administration, cost reporting, retention and erasure.
- **One or more organisations per deployment** (D63), each with its own admins, teams, settings and data, and platform roles that manage and see across them. A deployment may serve orgs from other companies (D64, 09 §10 G36 item 17).
- Sign-in per org through any OIDC provider (Entra by default) or a one-time code sent by email, and onboarding without directory sync (D64).
- **GitHub only** as git host for the MVP (D21).
- **Azure** as the production platform (AKS, PostgreSQL Flexible Server, Blob, Entra ID (optional per org, D64), Azure Communication Services Email, Key Vault, ACR) and Docker Compose for development (D20).
- Scale up to **1,000 engineers** (D35).

Out of scope for this version (see §2.3): other git hosts (P2), line survival (P2), OTel behaviour dashboards (P2), PR checks/comments (P2), incident tracing (P2), Foundry cost import (P2), SCIM (P2), per-repo prompt ACLs, audit-log UI, a forked CLI.

### 1.3 Audience
- **Humans:** the product owner, architects, reviewers, integrators and operators.
- **Coding agents:** agents implementing tasks read the requirements their task lists, and the integrator uses this document to check coverage. Requirements are written to be understood without opening the source documents; the detailed contracts they reference remain authoritative for field-level detail.

### 1.4 How to read this document
- §1–§3 give the context: conventions, product overview and architecture.
- §4–§24 hold the requirements, one section per area. Each area has a summary, a behaviour narrative, numbered requirements with acceptance criteria, an interface summary and open items.
- §25–§27 and the appendices hold constraints, open questions, the glossary and indexes from features and decisions to sections.
- References such as "05 §2.1" mean section 2.1 of docs/05-client-api-contract.md; "D24" is decision 24 in docs/02-decisions.md; "M01" is metric M01 in docs/07-metrics.md; "F5" is feature F5 in docs/01-features.md; "09 §10 B1" is amendment B1 in docs/09-build-contracts.md §10.

### 1.5 Relationship to other documents
| Document | Role relative to this spec |
|---|---|
| SPECS.md (this file) | WHAT the system must do: requirements and acceptance criteria |
| 01 Features | Feature narrative and phasing; the origin of most requirements |
| 02 Decisions | Decisions and their status; constrains requirements |
| 03 Architecture | HOW: services, flows, pipelines |
| 04 Data model | HOW: Postgres, ClickHouse, Blob and Cube schemas |
| 05 Client API contract | HOW: the exact wire contract of the stock CLI; source of truth for wire format |
| 06 Implementation plan | Milestones, milestone acceptance and test strategy |
| 07 Metrics | The contract for every number shown (D40) |
| 08 Build plan and docs/tasks/ | Implementation: tasks that satisfy this spec (not a source for it) |
| 09 Build contracts | HOW: interfaces, ownership, versions, settings, jobs; §10 amendments are authoritative |
| legal/ | Brief for counsel; informative only, not a source of requirements |

### 1.6 Precedence when sources disagree
1. 09 §10 amendments
2. 09 §1–§9
3. 02 decisions (latest status)
4. 07 metrics (D40: the dictionary is the contract for every number)
5. 03, 04, 05 (05 wins on wire format)
6. 01 features
7. 06 implementation plan

If this spec and a higher-precedence source disagree, the source wins and this spec must be corrected.

### 1.7 Requirement conventions

**Identifiers.** Each requirement has a stable ID `PFX-NNN`, numbered from 001 per prefix with no gaps. IDs are never reused. A requirement that duplicated another keeps its ID as a one-line stub "PFX-NNN (merged into XYZ-NNN)"; tasks and tests cite the surviving ID.

| Prefix | Section | Area |
|---|---|---|
| `IDN` | §4 | Identity, authentication and access |
| `ORG` | §4.5 | Multiple orgs, platform roles and onboarding without directory sync |
| `NOT` | §5 | Notes sync |
| `ING` | §6 | Metrics ingest, raw archive and replay |
| `TRN` | §7 | Transcripts and CAS |
| `OTL` | §8 | OpenTelemetry ingest |
| `CMP` | §9 | Client compatibility, releases and configuration |
| `GH` | §10 | GitHub integration |
| `ATT` | §11 | Landed attribution, commit classes and coverage |
| `REC` | §12 | Merge reconciliation |
| `FUN` | §13 | PR snapshots and the funnel |
| `PRD` | §14 | Production marking |
| `FCT` | §15 | Facts sync and analytics stores |
| `MET` | §16 | Metrics |
| `DSH` | §17 | Dashboards, Cube and analyze |
| `PRV` | §18 | Privacy and access policy |
| `ADM` | §19 | Administration |
| `CST` | §20 | Cost |
| `RET` | §21 | Retention and erasure |
| `NFR` | §22 | Non-functional requirements |
| `OPS` | §23 | Deployment, operations and rollout |
| `PLT` | §24 | Platform services: job queue, scheduler, API conventions, health, test clock, configuration, migrations, audit, Blob containers |

**Statement form (EARS).** Every requirement is one sentence with exactly one "shall", in one of these patterns:

| Pattern | Template |
|---|---|
| Ubiquitous | The <component> shall <response>. |
| Event-driven | When <trigger>, the <component> shall <response>. |
| State-driven | While <state>, the <component> shall <response>. |
| Unwanted behaviour | If <condition>, then the <component> shall <response>. |
| Optional feature | Where <feature or setting is enabled>, the <component> shall <response>. |

Components are named where it matters: "the api", "the worker", "the web app", "the OTel collector", "Cube", or "the server" when the component is not material.

**Priority.** Each requirement carries one priority:

| Value | Meaning |
|---|---|
| MVP-M0 … MVP-M8 | Part of the first release, delivered by the named milestone in 06 (M0 scaffold, M1 identity, M2 notes, M3 events/transcripts/OTel, M4 GitHub, M5 reconciliation, M6 funnel, M7 Cube and dashboard, M8 rollout) |
| P2 | Phase 2, after the pilot |
| Later | Phase 3 or unscheduled |

**Acceptance criteria.** Written as Given/When/Then with concrete values (status codes, row counts, field values, time limits), each checkable by an automated test or a named manual check. Where the stock CLI is involved, the test drives the pinned `git-ai` binary (06 ground rule 1).

**Open items.** `[NEEDS CLARIFICATION: …]` marks behaviour the sources leave open or ambiguous. Each names the decision and the milestone it blocks. Requirements are written as far as the sources go; the implementation must not invent behaviour beyond them. All open items are consolidated in §26.

**Normative words.** "shall" is mandatory. "should" and "may" are not used in requirement statements. Notes, rationale and narrative are informative.

---

## 2. Product overview

### 2.1 Problem statement
git-ai is an open-source CLI (Apache-2.0) that records which lines of each commit AI coding agents wrote and keeps that attribution correct through git rewrites (rebase, amend, cherry-pick, stash, reset). Attribution is stored in git notes (`refs/notes/ai`) on each developer's machine. At team scale that breaks down: developers don't push notes, pushes race, some hosts drop notes, and squash or rebase merges done in GitHub's web UI create new commits on `main` that no developer machine ever sees, so attribution is lost exactly where it matters. The vendor's closed-source team server ("Git AI for Teams") that solved this has been discontinued. The owner needs its own server to measure how much shipped code is AI-written, how it moves through review and delivery, and what it costs, for up to 1,000 engineers, without modifying the CLI.

### 2.2 Goals
1. **Shared store:** every developer's authorship notes, transcripts and usage events reach one server, so attribution doesn't depend on whose machine wrote it (F2, F3, F6).
2. **Reconciliation:** attribution survives squash, rebase and merge-commit merges done on GitHub, and late, missing or conflicting notes are handled (F4).
3. **Trustworthy headline numbers:** % AI of landed code, always shown with coverage, computed from notes on landed commits, never treating unknown as human (D10, D37, D38).
4. **Behaviour and cost:** agent behaviour from OpenTelemetry (Claude Code first, any tool kept from day one) and cost that separates actual spend (seats plus Foundry) from API-equivalent estimates (F7, F15, D44).
5. **Delivery impact:** capture GitHub review, CI and deployment activity (with an 18-month backfill) so leadership's impact questions Q1–Q5 can be answered as associations (F5, F16, D45).
6. **Privacy by default:** team-level dashboards; per-person views for managers built but disabled; org admins and platform superusers and analysts see person-level data, audit-logged; transcripts readable only by their owner, org admins and platform superusers (D14, D22, D41, D63).
7. **Zero client maintenance:** the stock CLI works unmodified, pinned to a tested version served by the server (D1, D50).

### 2.3 Non-goals
- Modifying or forking the git-ai CLI (unless upstream stalls; D50).
- Reimplementing git-ai's rewrite or attribution logic on the server (D7).
- Git hosts other than GitHub in the MVP (D21).
- Per-person analytics for managers while `per_person_views` is off (D14, D22, D63).
- Collecting prompt or response content through OpenTelemetry for onboarded tools (D12).
- Causal claims about AI's impact; the system reports associations (D45).
- Production-service observability; only developer AI tooling telemetry is in scope (D34).
- Scaling beyond 1,000 engineers (D35).

### 2.4 Success criteria
| ID | Criterion | Target | Source |
|---|---|---|---|
| SC1 | Pilot coverage | A pilot team of 10–20 developers runs for 2 weeks with coverage ≥ 90% of landed commits (M03) | 06 M8 |
| SC2 | CLI compatibility | `git-ai login`, `whoami`, `blame`, `stats`, `analyze query` and `analyze sessions pull/next` work unmodified against the server; every CLI-facing endpoint has an e2e test with the pinned binary | 06 ground rule 1, M1, M2, M7 |
| SC3 | Cross-machine attribution | `git-ai blame` on a fresh clone on another machine shows the AI attribution recorded elsewhere | 06 M2 |
| SC4 | Merge-strategy survival | For merge-commit, squash and rebase merges, blame on the base branch attributes the same lines to the same sessions as on the PR head | 06 M5 |
| SC5 | Funnel correctness | Scripted PR: AI writes 100 lines, a human deletes 30, merge → peak 100, landed 70, rejected 30 | 06 M6 |
| SC6 | Metrics conformance | Every dashboard tile and Cube measure names a 07 metric ID; M01, M03 and M14 recomputed from fact tables match the dashboard | 06 M7, D40 |
| SC7 | Privacy enforcement | With `per_person_views` off, every per-person query by a member, manager, service key or personal key (other than the caller's own rows) through UI, `/v1/*` and `/api/cube/load` is rejected; org admins' and platform superusers' and analysts' queries succeed and are audit-logged | 06 M7, D14, D63 |
| SC8 | Reconciliation performance | `pr_snapshot` p95 ≤ 5 minutes on the largest repo | 06 M4 |
| SC9 | Load | 3M git-ai events/day plus 5M OTel records/day ingested without errors | 06 test strategy, D35 |
| SC10 | Recoverability | ClickHouse restored from backup plus `raw/` replay with no loss of data in `raw/` | D52, 06 M8 |

### 2.5 Actors and personas
| Actor | Description | Main interactions |
|---|---|---|
| Developer | Engineer using Claude Code or other AI tools with git-ai installed | Logs in with `git-ai login`; commits; pushes; sees own data on `/me`; creates a personal analyze key; reads own transcripts |
| Team manager | Manages one or more teams (membership role `manager`; the teams in `team_managers`, from Entra group owners or set by an org admin) | Team dashboards; per-person views of the teams they manage and their sub-teams only if the org's flag is on |
| Org admin | Administrator of one org (membership role `admin`) | API keys, flags, exclusion list, agent identities, repo aliases, seat costs, production providers, retention, erasure; person-level data and transcript reads (audit-logged); invites, join requests, teams, team managers and email-code settings |
| Platform superuser | Owner of the deployment across all orgs | Creates orgs, maps GitHub installations, manages OIDC providers, platform roles and locked deployment defaults; org-admin rights in every org |
| Platform operator | Runs setup and health across orgs | Orgs, installations, settings and health; no org data |
| Platform analyst | Cross-org reporting, optionally limited to some orgs | Platform dashboard and read-only team and person data in its orgs; no transcripts or settings |
| Pending person | Signed in from an org's allowed email domain, awaiting approval | Sees only `/pending`; CLI and OTel uploads are accepted and held until an org admin decides |
| External contributor | Person working in a repo of an org they are not a member of | Shown in that org as External (home org name); counts in its repo and org totals, in no team |
| Leadership | Sponsors asking the impact questions | Org dashboards: % AI, coverage, funnel, cost, impact views |
| On-call operator | Runs the deployment | Backups, restores, replays, key rotation, runbooks, monitoring |
| CI and bots | Agent and automation identities (Copilot coding agent, Claude GitHub Action, Dependabot) and CD pipelines | Author commits without notes (`bot`, `automation` classes); CD calls `POST /v1/deployments` with a service key |
| Stock git-ai CLI and daemon | Unmodified client on laptops, and the pinned binary in the worker sandbox | Device flow, notes upload/read, metrics and log upload, release checks, Cube queries via `git-ai analyze` |
| Coding agents (Claude Code and others) | Write code; emit OTel; call git-ai checkpoints via hooks | OTLP to `/v1/otlp` (api proxy, then collector); transcripts via git-ai SessionEvents |
| GitHub | Git host, through the GitHub App on one or more GitHub organizations, each installation mapped to one org | Webhooks, REST/GraphQL API, mirrors, SAML identities |
| Entra ID | Default identity provider, optional per org (D64) | OIDC web login, groups → orgs, roles and teams, licence group |
| Other OIDC providers and email | Sign-in for orgs without Entra (another company's Entra, Okta, Google and so on); one-time codes sent over SMTP | OIDC web login; email sign-in codes and join-request notices |
| OTel helper | Small MDM-distributed tool (D51) | Gets per-user OTel tokens for Claude Code's `otelHeadersHelper` |

### 2.6 End-to-end user journeys

**J1. Onboard and log in.**
1. MDM installs the pinned git-ai (`GIT_AI_RELEASE_TAG`), writes `~/.git-ai/config.json` (`api_base_url`, `notes_backend.kind=http`) and pushes Claude Code managed settings.
2. The developer runs `git-ai login`; the CLI starts the device flow against the api.
3. The developer opens `/device` in the web app, signs in with their org's method (Entra ID by default, another OIDC provider or an email code) and approves the code.
4. The CLI receives access and refresh tokens; `git-ai whoami` shows the developer's identity.
5. The server records the client install (version, OS) for coverage and health.
Sections: §4, §9, §19, §23.

**J2. Write code with an agent and commit.**
1. Claude Code edits files; git-ai records checkpoints; Claude Code sends OTel to the collector.
2. The developer commits; git-ai writes an authorship note and emits metrics events.
3. The daemon uploads notes, metrics (including SessionEvent transcript lines) and logs; the api archives each batch to `raw/` before acknowledging.
4. The api versions and parses the note into session and line-range indexes and enqueues `note_arrived`; metrics become raw and typed ClickHouse facts; excluded repos keep only metadata.
5. The collector filters OTel by source allow-list (or quarantines unvetted tools) and writes to ClickHouse.
Sections: §5, §6, §7, §8, §21.

**J3. Push and open a PR.**
1. The developer pushes a branch and opens a PR on GitHub.
2. GitHub sends `push` and `pull_request` webhooks; the api verifies HMAC, stores the delivery and enqueues jobs.
3. The worker refreshes the repo mirror, upserts the PR model, records events, and takes a `pr_snapshot` of AI lines per session at the head.
4. Reviewers review and comment; comments are attributed to AI or human lines; CI results are recorded.
Sections: §10, §13, §11.

**J4. Squash-merge on GitHub and land.**
1. A maintainer squash-merges the PR in GitHub's UI.
2. The `pull_request.closed` (merged) webhook enqueues `reconcile_merge`; the worker runs the pinned `git-ai ci local merge` in a sandbox, which writes a server note for the squash commit via the daemon.
3. The default-branch `push` triggers the landed scan (full ancestry); the squash commit is classified `tracked` once its server note exists.
4. `attribution_fact` writes `fact_landed_attribution`; `pr_final` computes peak, landed and rejected AI lines.
5. A developer's `git-ai blame` on a fresh clone of `main` shows the same attribution as the PR head.
Sections: §12, §11, §13, §5.

**J5. Late or missing notes and agent commits.**
1. A commit lands before its note arrives and is classed `pending`; reconciliation parks on the note.
2. When the note uploads, the parked job wakes and the commit becomes `tracked`.
3. If no note arrives within 24 h, the commit becomes `untracked` (never human) and lowers coverage.
4. A commit by `copilot-swe-agent[bot]` with no note is classed `bot` (100% AI); a Dependabot commit is `automation` (excluded).
Sections: §11, §12, §19.

**J6. Release to production.**
1. A repo's configured production provider fires (deployment status, release tag, production branch or API call).
2. The server records the deployment and marks every landed commit reachable from the SHA as in production.
3. Lead time and production lines become available; repos without a provider show "not configured".
Sections: §14, §16, §19.

**J7. Leadership reads the dashboards.**
1. `facts_sync` copies GitHub activity and commit and note indexes to ClickHouse.
2. Cube exposes metrics defined in 07 only; the api enforces the per-person policy.
3. Leadership views % AI with coverage, the funnel, cost (seat spend versus API-equivalent) and impact views labelled "associations, not causes"; small teams roll up to their parent.
4. A developer views `/me` and runs `git-ai analyze` with a personal key, seeing only their own person-level rows.
Sections: §15, §16, §17, §18, §20.

**J8. Admin governance and a leaver.**
1. An admin configures the prompt exclusion list, agent identities, repo aliases, seat prices and production providers.
2. An admin reads a transcript for an investigation; the read is audit-logged.
3. When an engineer leaves, `person_erasure` runs in mode `leaver`, automatically a set number of days after Entra deactivates the person (`leaver_processing_days`, default 30, or never), when an org admin of a manual org removes their membership (09 §10 G36 item 8), or when an admin starts it; it revokes the person's credentials and records a report. An individual erasure request (mode `erasure`) deletes or pseudonymises the person's rows across Postgres, ClickHouse and Blob.
4. Retention jobs remove data older than each store's configured period.
Sections: §19, §18, §21.

**J9. Recover from a ClickHouse loss.**
1. The ClickHouse disk is lost.
2. The operator restores the latest hourly backup, then replays `raw/` batches received since the backup.
3. Worker facts are rebuilt from Postgres; only OTel sent during the outage is lost (accepted, D35).
Sections: §6, §15, §22, §23.

---

## 3. System context and architecture summary

### 3.1 Components
| Component | Technology | Responsibilities |
|---|---|---|
| api | TypeScript (Node.js 22, Fastify, Kysely); stateless, 2 pods | CLI contract endpoints (`/worker/*`, `/api/bundles`, `/api/cube/*` proxy); OAuth authorisation server for device flow, refresh and install nonce; web sign-in through any OIDC provider or an email code, and Entra directory sync for `entra` orgs; orgs, memberships, invites, join requests and held uploads of pending people; platform API (`/v1/platform/*`); org and personal API keys; per-user OTel tokens and JWKS; OTLP ingest proxy (`/v1/otlp/*`, D62); helper downloads (`/downloads/*`); email through SMTP; notes versioning and parsing; durable raw archive; metrics and log decode and ingest; transcript store with prompt exclusion; GitHub webhook receipt (never works inline); dashboard and admin JSON API (`/v1/*`); releases; migrations (`api migrate`) |
| worker | TypeScript (Node.js 22); 1 pod (can scale to 2) | Postgres job queue (`SKIP LOCKED`) and schedules; bare mirror clones on a persistent volume; the pinned `git-ai` binary run headlessly in a sandbox for reconciliation; repo sync, PR model, landed scan, attribution facts, PR snapshots, identity linking, comment attribution, production marking, facts sync, backfill, retention, erasure, quarantine replay; org jobs run under row-level security, deployment-level jobs (`org_remap`, `platform_rollup`) across orgs; release, purge and expiry of held uploads (`pending_release`, `pending_purge`, `join_request_expiry`) |
| web | Next.js 15, React 19, TypeScript; 1 pod | Org pages under `/o/{slug}/` with an org switcher: dashboards (org, team, repo, PR detail, cost, coverage), admin pages (including people, invites, join requests and teams), `/me`; `/device` verification page, `/login` (email first), `/pending`, personal key management; platform pages (`/platform`, `/platform/orgs`, `/platform/settings`, `/platform/roles`, `/platform/health`) |
| OTel Collector | contrib 0.120.0; 2 pods | OTLP receiver (HTTP and gRPC); by default reachable only from the api OTLP proxy, which passes identity and org in headers; per-user JWT (`oidc`) or shared-token auth only in those modes (D62); `gitai.org_id` stamping (from the proxy, or `ORG_ID` in `oidc` and `shared` mode, 09 §10 G36 item 15); routing by `service.name` to per-source allow-lists or the quarantine; ClickHouse exporter |
| Cube | v1.3; 1 pod, no Cube Store | Semantic layer over ClickHouse only, including `public_v1_*` cubes for `git-ai analyze`; security context enforces the per-person policy; every measure implements a 07 metric |
| Postgres | Azure Database for PostgreSQL Flexible Server 16 (zone-redundant HA, PITR 35 days); `postgres:16` in dev | Source of truth for identity, notes and note versions, repos, commits, PRs and GitHub activity, jobs, settings, audit log, API keys and tokens |
| ClickHouse | 25.8, single node on AKS (Altinity operator) | git-ai events and facts, transcripts, OTel and quarantine, landed attribution, funnel facts, copies of Postgres data for Cube; dictionaries for dimensions |
| Blob Storage | Azure Blob (zone-redundant); Azurite in dev | `raw/` upload copies (D52), including held uploads of pending people under `raw/pending/`, `cas` (CAS objects and bundles), `cache` (PR attribution), `backups` (ClickHouse), `downloads` (OTel helper binaries, D56) |
| Entra ID | Microsoft Entra; optional per org (D64) | OIDC login (provider `entra-default`), groups → orgs, roles and teams (with nesting), licence group for seats |
| Other OIDC providers | Any OIDC provider (another company's Entra, Okta, Google and so on) | Sign-in for orgs that use them; added by platform superusers and operators (D64) |
| Email | SMTP through `lettre`; Azure Communication Services Email in production, Mailpit in dev and test | Sign-in codes, new join requests to org admins, decisions to requesters (D64) |
| Key Vault | Azure Key Vault + Secrets Store CSI driver | GitHub App key, Entra secret, DB credentials, signing secrets, OTel proxy and collector tokens, SMTP credentials, `secrets-encryption-key` |
| GitHub | GitHub App on one or more GitHub organizations; each installation belongs to one org (D63) | Webhooks, REST and GraphQL APIs (including SAML external identities), git fetch for mirrors |
| git-ai CLI and daemon | Stock binary pinned at `cb36be43…` | On laptops: hooks, notes, metrics, transcripts, uploads every 3 s in batches of 50; in the worker: headless `ci local merge`/`sync` |
| OTel helper | `tools/otel-helper`, distributed by MDM | Signs in once with this server's OAuth (client `gitai-otel-helper`, 09 §10 G16), caches a refresh token in the OS keychain, prints a bearer header for Claude Code's `otelHeadersHelper` (D51) |

### 3.2 Routing (single origin = `api_base_url`)
| Path prefix | Target |
|---|---|
| `/worker/oauth/*`, `/worker/notes*`, `/worker/cas*`, `/worker/metrics/*`, `/worker/logs/*`, `/worker/releases/*`, `/api/bundles` | api (CLI contract; paths fixed by the client) |
| `/api/cube/*` | api, which checks `x-api-key`, applies the per-person policy and proxies to Cube |
| `/hooks/github` | api (HMAC-verified webhooks) |
| `/v1/*` | api (dashboard, admin and platform JSON; session cookie) |
| `/auth/*` | api (web sign-in: email discovery, OIDC, email codes, dev login, logout) |
| `/v1/otlp/*` | api OTLP proxy (default), which forwards to the OTel Collector; the collector directly in `oidc` and `shared` mode (D62) |
| `/v1/otel/token`, `/.well-known/jwks.json`, `/.well-known/openid-configuration` | api (per-user OTel tokens and their keys) |
| `/downloads/*` | api (OTel helper binaries from Blob `downloads`, D56) |
| everything else (`/`, `/o/{slug}/…`, `/me`, `/device`, `/login`, `/pending`, `/platform/*`) | web |

### 3.3 Main data flows
1. **Login:** CLI → api device-code endpoints → web `/device` → the org's sign-in method (OIDC provider, Entra by default, or email code) → api approval → CLI token poll and refresh.
2. **Notes:** daemon → `POST /worker/notes/upload` → raw archive → Postgres `notes` and `note_versions` → parse to `note_sessions` and `note_ranges` → `note_arrived` job (wakes parked reconciliation and reclassifies pending commits).
3. **Metrics and transcripts:** daemon → `POST /worker/metrics/upload` → decode with the pinned crate → prompt exclusion → raw archive → ClickHouse `gitai_events_raw`, typed facts and `fact_session_events`.
4. **Logs:** daemon → `POST /worker/logs/upload` → raw archive → ClickHouse `cli_logs`.
5. **OTel:** Claude Code and other tools → api OTLP proxy (`/v1/otlp/*`, per-user token, identity and org passed on) → collector → onboarded: allow-list → `otel_*` tables → materialized views into `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors`; not onboarded: `otel_quarantine` → replay on onboarding.
6. **GitHub:** webhooks → `/hooks/github` → `webhook_deliveries` → jobs → worker normalises into Postgres (`repos`, `pull_requests`, `pr_events`, reviews, comments, checks, pushes, deployments); backfill and a 15-minute sweep fill gaps.
7. **Landing and attribution:** default-branch push → `landed_scan` (full ancestry) → `repo_commits` classes → `attribution_fact` → ClickHouse `fact_landed_attribution`.
8. **Reconciliation:** PR merged or synchronized → `reconcile_merge` or `reconcile_sync` → sandboxed pinned `git-ai ci local …` → server notes through the daemon (service key with `notes:reconcile`) → note versions with source `server_reconcile`.
9. **Funnel:** PR head changes → `pr_snapshot`; PR closed → `pr_final` → `fact_pr_snapshot`, `fact_pr_final`.
10. **Production:** provider event → `deployments` → `production_mark` → `repo_commits.in_production_at`.
11. **Analytics:** `facts_sync` copies Postgres activity and indexes to ClickHouse → Cube → `/v1/*` dashboards and `/api/cube/*` for `git-ai analyze`.
12. **Releases:** CLI update check → `/worker/releases` → pinned version only.
13. **Recovery:** ClickHouse backup restore + `replay_raw` over `raw/` + facts rebuilt from Postgres.

### 3.4 External interfaces
| Interface | Direction | Contract |
|---|---|---|
| git-ai CLI wire protocol | inbound | 05 (source of truth), reference/notes-backend-spec.md, reference/git_ai_standard_v3.0.0.md |
| Cube REST (`/api/cube/load`, `/api/cube/meta`) | inbound | 05 §8, 04 §4 |
| OTLP/HTTP and OTLP/gRPC | inbound | OpenTelemetry protocol; Claude Code monitoring docs |
| GitHub webhooks | inbound | 03 §3.3 event list, HMAC signature |
| GitHub REST and GraphQL | outbound | GitHub App installation tokens; org- or enterprise-owner token for SAML identities |
| Entra ID OIDC and Microsoft Graph | outbound | OIDC login; groups, nested groups, licence group (orgs with directory source `entra`) |
| Other OIDC providers | outbound | OIDC authorization-code flow with PKCE; 09 §10 G35 item 2 |
| SMTP (Azure Communication Services Email; Mailpit in dev and test) | outbound | 09 §10 G35 item 10; egress allowed on TCP 587 (09 §10 G36 item 16) |
| CD pipelines (`POST /v1/deployments`) | inbound | 03 §3.3, service API key with `deployments:write` |
| Dashboard JSON API (`/v1/*`) | inbound (web app) | 09 §4 |
| Azure Blob | outbound | `@azure/storage-blob` with `@azure/identity`, workload identity |

### 3.5 Technology constraints and pinned versions
| Item | Version or constraint |
|---|---|
| git-ai upstream | commit `cb36be43183841dfb378921eeb167469732667ce`, crate 1.7.7, used through the napi-rs addon `@gitai/native` (the pinned crate) and as the worker binary |
| Node.js and TypeScript | Node 22 LTS, TypeScript 5.7 strict; npm packages as listed in 09 §1 (Fastify 5, Kysely, pg, zod, @clickhouse/client, @azure/storage-blob, jose, openid-client, pino, nodemailer) |
| Rust (native addon only) | 1.90.0, edition 2024; the napi-rs addon that wraps the pinned git-ai crate (09 §5.4) |
| Node.js / pnpm / Next.js | 22 LTS / 9 / 15 (App Router), React 19, TypeScript strict, recharts 2 |
| Python (e2e) | 3.12+ via uv |
| PostgreSQL | 16 |
| ClickHouse | 25.8 |
| OTel Collector | contrib 0.120.0 |
| Cube | v1.3 |
| Azurite (dev) | 3.34.0 |
| TLS proxy (dev) | Caddy 2.8 with mkcert certificates |
| Version policy | Never `latest`; if a pinned tag is unavailable use the nearest newer patch and record it in `deploy/versions.md` |
| Git operations | Through the `git` CLI, never libgit2 |
| HTTPS | Mandatory everywhere including dev (the CLI panics on non-HTTPS OAuth) |

## 4. Identity, authentication, access and orgs (`IDN`, `ORG`)

Every note, event and line must resolve to a person and a team. The server is the OAuth authorization server for the stock git-ai CLI (device flow, refresh, install nonce), delegates browser login to the org's OIDC provider (Microsoft Entra ID by default) or signs people in with a one-time code sent by email (D64), issues org and personal API keys, and keeps people, emails, teams and roles in sync with Entra for orgs whose directory source is `entra`. Principals are `user` (web session or CLI OAuth token; no global role, with the request org and any platform grants), `pending` (signed in, awaiting a join-request decision), `personal` (personal analyze key), and `service` (org key: service or CI; the bootstrap key has no org) (09 §10 G36 item 1, G39 item 2). Per-user OTel tokens (§8) are checked only by the OTLP proxy and `/v1/otel/token` and are not a principal. Sources: 01 F1; 03 §2 api `auth`, §3.1, §4; 04 §1.1; 05 §1.2, §1.4, §2; 09 §3.2, §4.1–§4.4, §5.2, §7, §10.2, §10 G34–G36; D14, D28, D31, D41, D47, D48, D63, D64.

### 4.1 Behaviour

1. **Web login.** A browser hits any web page without a session and is sent to `/login`, which asks for the email and offers the methods of that person's org (D64): its OIDC provider (Entra by default, or another company's IdP), a one-time code sent by email, or both. On success the api finds or creates the person through their identity, refreshes their memberships (from Entra groups for `entra` orgs), creates a server-side web session and sets the session cookie. A person who only has a pending join request sees a waiting page and nothing else.
2. **CLI login (device flow).** `git-ai login` calls `POST /worker/oauth/device/code`, shows the user code and opens `/device`. The developer signs in to the web app, enters (or is linked with) the user code and approves. The CLI polls `POST /worker/oauth/token` and receives an access token (a JWT, so `git-ai whoami` can decode it) and a refresh token. The CLI refreshes the access token itself when fewer than 300 s remain.
3. **Install-nonce login.** The web `/install` page asks the api for a one-time nonce and shows an install command that carries it. The installer runs `git-ai exchange-nonce`, which exchanges the nonce for tokens through `POST /worker/oauth/token`.
4. **API keys.** Admins create org keys (`service`, `ci`). Any user creates personal keys (scope `analyze:read`, expiring) for `git-ai analyze`. Each key is shown once.
5. **Request authentication.** CLI-facing routes accept `X-API-Key` and/or `Authorization: Bearer`; a valid API key wins. Web routes (`/v1/*`, `/auth/*`) accept only the session cookie.

### 4.2 Requirements

#### IDN-001 OIDC web login
- **Requirement:** When an unauthenticated browser requests `GET /auth/login` or `GET /auth/oidc/{provider_id}/login`, the api shall redirect it to that OIDC provider's authorization endpoint (for `/auth/login`, the default org's provider, normally `entra-default` from `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID`) using the authorization-code flow with PKCE (IDN-042).
- **Priority:** MVP-M1
- **Source:** 01 F1; 03 §2 api `auth`; 09 §4.2 (T10 routes), §7
- **Acceptance criteria:**
  1. Given no session cookie, when the browser requests `GET /auth/login`, then the response is a 302 to the Entra authority (`ENTRA_AUTHORITY_URL` when set) with `response_type=code`, the configured client id and a `state` value.
  2. Given a valid authorization code returned to `GET /auth/callback`, when the callback completes, then a `web_sessions` row exists for the person and the browser receives a session cookie.
- **Errors and edge cases:** an invalid or replayed `state` creates no session and redirects (302) to `/login?error=state_invalid`, where the web app shows the error.

#### IDN-002 Person resolution on login
- **Requirement:** When an OIDC login completes, the api shall find the person through `person_identities` (IDN-044), or create one if none exists, using the provider's verified email (the Entra email for `entra-default`) as the primary email.
- **Priority:** MVP-M1
- **Source:** 01 F1; 04 §1.1; D31 (amended by D64); 09 §10 G35 item 3
- **Acceptance criteria:**
  1. Given no person with subject S, when a user with subject S and email `Alice@acme.example` logs in, then one `people` row exists with a `person_identities` row (`entra-default`, S) and `primary_email` = that email, and a `person_emails` row with `source = 'idp'` links the email (compared case-insensitively) to the person.
  2. Given that person already exists, when they log in again, then no second `people` row is created.

#### IDN-003 Email auto-linking
- **Requirement:** The server shall link any email observed in git authors, OTel or IdP data to the person whose primary or linked email (the Entra email for people from `entra` orgs) equals it case-insensitively, and record unmatched emails in `person_emails` with `person_id = NULL` for the admin merge queue.
- **Priority:** MVP-M1
- **Source:** 01 F1; 04 §1.1; D31
- **Acceptance criteria:**
  1. Given person P with Entra email `bob@acme.example`, when an event carries author `Bob <BOB@acme.example>`, then the event resolves to P.
  2. Given no person with email `bob@gmail.com`, when an event carries that email, then a `person_emails` row with `person_id IS NULL` exists for it and the event's `person_id` is null.
  3. Given an admin later links `bob@gmail.com` to P, when the data is queried, then earlier rows resolve to P (resolution happens through `person_emails`/dictionaries at query time, not by rewriting facts).

#### IDN-004 Roles from Entra groups
- **Requirement:** When a person logs in or the directory sync runs, the api shall set the role of each of the person's org memberships to `admin` if they are in that org's admin group (`ENTRA_ADMIN_GROUP_ID` for the default org), else `manager` if in its manager group (`ENTRA_MANAGER_GROUP_ID`), else `member`, except memberships whose role was set manually (IDN-040).
- **Priority:** MVP-M1
- **Source:** 04 §1.1; 09 §10 G34 items 3–4 (`org_memberships.role` ∈ member, manager, admin), §7
- **Acceptance criteria:**
  1. Given a user in the default org's admin group, when they log in, then `GET /v1/session` returns `org.role: "admin"` and an `orgs` entry with `role: "admin"` for that org (09 §10 G36 item 2).
  2. Given a user removed from the manager group, when the next directory sync runs, then their role becomes `member`.

#### IDN-005 Teams and team hierarchy from Entra
- **Requirement:** For orgs with directory source `entra` (ORG-016), the api shall maintain `teams` and `team_members` (except `manual` teams, ORG-024) from Entra groups whose display name starts with `ENTRA_TEAM_GROUP_PREFIX`, and set `teams.parent_team_id` from Entra nested-group membership unless an admin has set it (`teams.parent_source = 'admin'`, set through `PUT /v1/admin/teams/{id}/parent`, ADM-014, 09 §10 G13).
- **Priority:** MVP-M1
- **Source:** 01 F1; 04 §1.1; 09 §7, §10 B4; D47
- **Acceptance criteria:**
  1. Given Entra groups `team-payments` and `team-payments-api` (prefix `team-`) where the second is nested in the first, when the directory sync runs, then two `teams` rows exist and `team-payments-api.parent_team_id` = the id of `team-payments`.
  2. Given a person in `team-payments-api`, when the sync runs, then a `team_members` row links them to that team.
  3. Given a group whose name lacks the prefix, when the sync runs, then no team is created for it.
  4. Given an admin has set a team's parent, when the sync runs, then `parent_team_id` keeps the admin's value.
- **Errors and edge cases:** the full sync runs every hour, plus a refresh of the person at each login (owner decision, §26.7). A cycle in nested groups is broken by ignoring the edge that would close the cycle (parent stays NULL for that team) and logging a warning.

#### IDN-006 Directory sync runs once per deployment
- **Requirement:** The api shall run the Entra directory sync through `gitai-core::directory::GraphClient` with a single-replica guard so that at most one api replica performs a sync at a time.
- **Priority:** MVP-M1
- **Source:** 09 §10 B4
- **Acceptance criteria:**
  1. Given two api replicas, when the sync interval elapses, then exactly one sync run is recorded.
  2. Given the Graph API is unreachable, when the sync runs, then existing teams and roles are left unchanged and the failure is logged.

#### IDN-007 Web session cookie
- **Requirement:** The api shall issue web sessions as a random cookie value marked `HttpOnly; Secure; SameSite=Lax`, storing only its SHA-256 hex in `web_sessions.id_hash` with an expiry.
- **Priority:** MVP-M1
- **Source:** 09 §3.2 (`web_sessions`), §4.1
- **Acceptance criteria:**
  1. Given a successful login, when the `Set-Cookie` header is inspected, then it has `HttpOnly`, `Secure` and `SameSite=Lax`.
  2. Given the cookie value V, when `web_sessions` is queried, then a row with `id_hash = sha256_hex(V)` exists and no row stores V in clear.
  3. Given an expired or revoked session, when the browser calls `GET /v1/session`, then the api returns 401 `unauthenticated`.
  4. Given a session created 12 hours ago, when the browser calls `GET /v1/session`, then the api returns 401; there is no idle timeout (owner decision, §26.7).

#### IDN-008 Logout
- **Requirement:** When a browser calls `POST /auth/logout`, the api shall set `revoked_at` on its web session and clear the cookie.
- **Priority:** MVP-M1
- **Source:** 09 §4.2
- **Acceptance criteria:**
  1. Given a logged-in browser, when it posts to `/auth/logout` and then calls `GET /v1/session`, then the second call returns 401.

#### IDN-009 Session info endpoint
- **Requirement:** When a browser with a valid session calls `GET /v1/session`, the api shall return a `SessionInfo` object (`person_id`, `email`, `display_name`, `pending`, `home_org_slug`, `orgs[{id, slug, name, role, is_home}]`, `platform_roles`, `platform_data_access`, and `org {id, slug, role, teams, managed_teams, per_person_views, can_view_people, can_read_transcripts}` for the org named by `X-Gitai-Org`, else the home org, or null).
- **Priority:** MVP-M1
- **Source:** 09 §4.2, §4.4, §10 G36 item 2
- **Acceptance criteria:**
  1. Given alice (member of team X in her home org, flag off), when she calls `GET /v1/session`, then the body has her `person_id`, `pending: false`, `org.role: "member"`, `org.teams` containing X, `org.per_person_views: false` and `org.can_view_people: false`.
  2. Given a person with only a pending join request, when they call `GET /v1/session`, then the body has `pending: true` and `org: null`.

#### IDN-010 CSRF guard on mutating web requests
- **Requirement:** If a mutating `/v1/*` request authenticated by session cookie lacks the header `X-Requested-With: gitai-web`, then the api shall reject it with 403 `forbidden`.
- **Priority:** MVP-M1
- **Source:** 09 §4.1
- **Acceptance criteria:**
  1. Given a valid session, when the browser sends `POST /v1/api-keys` without the header, then the response is 403 and no key is created.
  2. Given the same request with the header, then the request is processed.

#### IDN-011 Dev login
- **Requirement:** Where `DEV_AUTH=1`, the api shall accept `POST /auth/dev-login` with body `{"email", "name"?, "role"?, "teams"?, "parent_teams"?, "orgs"?: [{"slug", "role", "teams"?, "manages"?}], "home"?, "platform_role"?, "pending_org"?}` (`role`, `teams` and `parent_teams` apply to the default org when `orgs` is absent), create or update that person, their identity `person_identities('dev', email)`, memberships, roles, teams and platform role, and start a web session for them (09 §10 G36 item 3).
- **Priority:** MVP-M1
- **Source:** 09 §4.2, §7, §10 B3, §10 G36 item 3
- **Acceptance criteria:**
  1. Given `DEV_AUTH=1`, when a test posts `{"email":"carol@acme.test","role":"manager","teams":["T1"],"parent_teams":{"T1":"T0"}}`, then carol exists with role manager in the default org, member of T1 whose parent is T0, and the response sets a session cookie.
  2. Given `DEV_AUTH=1`, when a test posts `{"email":"erin@acme.test","orgs":[{"slug":"acme","role":"member"},{"slug":"globex","role":"manager","manages":["G1"]}],"home":"acme"}`, then erin has both memberships, home org Acme, and manages team G1 in Globex.
  3. Given `DEV_AUTH` unset, when the same request is sent, then the api returns 404.
- **Errors and edge cases:** shape of `parent_teams` follows T10's definition (see Open items).

#### IDN-012 Dev login is impossible in production
- **Requirement:** If `APP_ENV=prod` and `DEV_AUTH=1`, then the api shall refuse to start and exit non-zero.
- **Priority:** MVP-M1
- **Source:** 09 §7; I6 security checks (06 M8)
- **Acceptance criteria:**
  1. Given `APP_ENV=prod DEV_AUTH=1`, when the api starts, then the process exits with a non-zero code and logs the reason.

#### IDN-013 Device code issuance
- **Requirement:** When the CLI calls `POST /worker/oauth/device/code` with body `{}`, the api shall return 200 with `device_code`, `user_code`, `verification_uri`, `verification_uri_complete`, `expires_in` and `interval`, and store the device code hashed with status `pending`.
- **Priority:** MVP-M1
- **Source:** 05 §2.1; 04 §1.1 (`oauth_device_codes`); 09 §4.2
- **Acceptance criteria:**
  1. Given any request body `{}` with no auth, when posted, then the response is 200 and every required field is present with the documented type (u32 for `expires_in`/`interval`).
  2. `verification_uri` equals `{PUBLIC_BASE_URL}/device` and `verification_uri_complete` contains the user code.
  3. An `oauth_device_codes` row exists with `device_code_hash` = SHA-256 of `device_code`, `status = 'pending'`.
  4. `expires_in = 900`, `interval = 5`, and `user_code` matches `^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$` (owner decision, §26.7).

#### IDN-014 Device verification page and approval
- **Requirement:** When a signed-in user approves a pending user code through `/device` (`GET /v1/device/{user_code}`, then `POST /v1/device/{user_code}/approve`), the api shall bind the device code to that person and set its status to `approved`.
- **Priority:** MVP-M1
- **Source:** 03 §3.1; 09 §4.2, §4.3
- **Acceptance criteria:**
  1. Given a pending code, when alice approves it, then the row has `person_id` = alice and `status = 'approved'`.
  2. Given a pending code, when the user calls `POST /v1/device/{user_code}/deny`, then `status = 'denied'`.
  3. Given an unknown or expired user code, when `GET /v1/device/{user_code}` is called, then the api returns 404.

#### IDN-015 Device token polling
- **Requirement:** When the CLI polls `POST /worker/oauth/token` with grant `urn:ietf:params:oauth:grant-type:device_code`, the api shall respond per 05 §2.2: `authorization_pending` while pending, `slow_down` when polled faster than `interval`, `access_denied` when denied, `expired_token` when expired, and 200 with tokens once approved.
- **Priority:** MVP-M1
- **Source:** 05 §2.2; 03 §3.1
- **Acceptance criteria:**
  1. Given a pending code, when polled, then the response is non-200 with `{"error":"authorization_pending"}`.
  2. Given a denied code, then `{"error":"access_denied"}`; given an expired code, then `{"error":"expired_token"}`.
  3. Given an approved code, then 200 with `access_token`, `token_type`, `expires_in`, `refresh_token`, `refresh_expires_in` (all required), and the device code cannot be exchanged a second time.
  4. E2E: `git-ai login` against the stack completes after approval via `/device` (06 M1).

#### IDN-016 Access tokens are JWTs
- **Requirement:** The api shall issue CLI access tokens as HS256 JWTs signed with `OAUTH_TOKEN_SIGNING_SECRET`, carrying claims `sub` (person id), `email`, `name`, `exp`, `iat`, `personal_org_id` (the home org) and `orgs: [{org_id, org_name, org_slug, role}]` with the home org first, then the person's other memberships (owner decisions, §26.7; D63).
- **Priority:** MVP-M1
- **Source:** 09 §10 B1 (overrides 09 §3.2); 05 §2.5
- **Acceptance criteria:**
  1. Given a token from IDN-015, when its payload is base64url-decoded, then `sub` equals the person id, `email`/`name` match the person, and `orgs[0]` holds the home org's id, name, slug and the person's role there.
  2. E2E: `git-ai whoami` prints the user's email (06 M1).

#### IDN-017 Tokens are stored hashed and validated by lookup
- **Requirement:** The api shall store only SHA-256 hex hashes of access and refresh tokens (`oauth_tokens.access_hash`, `refresh_hash`) and accept a bearer token only if its hash matches a row that is not revoked and not expired.
- **Priority:** MVP-M1
- **Source:** 09 §3.2, §10 B1; 04 §1.1
- **Acceptance criteria:**
  1. Given a valid token whose `oauth_tokens` row is then revoked, when it is used on `/worker/notes/upload`, then the api returns 401 even though the JWT signature and `exp` are valid.
  2. Given a JWT signed with the right secret but never issued (no row), when used, then 401.

#### IDN-018 Token refresh without rotation
- **Requirement:** When the CLI posts grant `refresh_token` with a valid, unexpired refresh token, the api shall return a new access token and the same refresh token, without invalidating that refresh token.
- **Priority:** MVP-M1
- **Source:** 05 §2.2–§2.3; 09 §10 B1
- **Acceptance criteria:**
  1. Given an access token past expiry and a valid refresh token, when two processes refresh concurrently, then both get 200 and both new access tokens work.
  2. E2E: after the access token expires (test clock advanced), the next CLI upload succeeds using a refreshed token (06 M1).
  3. Given an expired or unknown refresh token, then the api returns a non-200 `{"error":"invalid_grant"}`.

#### IDN-019 Token lifetimes
- **Requirement:** The api shall issue access tokens with `expires_in` of 3600 s and refresh tokens with `refresh_expires_in` of 90 days.
- **Priority:** MVP-M1
- **Source:** 05 §2.3 (client comments assume 1 h and 90 d; server may choose)
- **Acceptance criteria:**
  1. Given a successful device-code or install-nonce grant, then `expires_in = 3600` and `refresh_expires_in = 7776000`.
  2. Given a refresh grant (the refresh token is not rotated, 09 §10 B1), then `expires_in = 3600` and `refresh_expires_in` is the refresh token's remaining lifetime in seconds.

#### IDN-020 Accepted OAuth client ids
- **Requirement:** The api shall accept OAuth token requests only from `client_id` values `git-ai-cli` and `gitai-otel-helper`.
- **Priority:** MVP-M1
- **Source:** 05 §2.2; 09 §10 B5
- **Acceptance criteria:**
  1. Given `client_id: "other"`, when posting any grant, then a non-200 `{"error":"invalid_client"}` is returned.

#### IDN-021 Install nonce issuance
- **Requirement:** When a signed-in user calls `POST /v1/install-nonce`, the api shall create a single-use nonce bound to that person, store only its hash, and return `{nonce, expires_at}`.
- **Priority:** MVP-M1
- **Source:** 05 §2.4; 03 §3.1; 09 §4.2, §4.3 (`/install` page)
- **Acceptance criteria:**
  1. Given alice signed in, when she posts, then `install_nonces` has a row with `nonce_hash` = SHA-256 of the nonce, `person_id` = alice and `used_at IS NULL`.
  2. The `/install` page shows an install command containing `INSTALL_NONCE=<nonce>` and `API_BASE=<PUBLIC_BASE_URL>`.
  3. `expires_at` is 1 hour after issue (owner decision, §26.7).

#### IDN-022 Install nonce exchange
- **Requirement:** When the CLI posts grant `install_nonce` with an unused, unexpired nonce, the api shall return tokens for the bound person and set `used_at`.
- **Priority:** MVP-M1
- **Source:** 05 §2.2, §2.4
- **Acceptance criteria:**
  1. Given a fresh nonce, when exchanged, then 200 with all token fields.
  2. Given the same nonce again, then a non-200 `{"error":"invalid_grant"}`.

#### IDN-023 API key format and storage
- **Requirement:** The api shall generate API keys as `gai_` followed by 40 base62 characters, store `key_hash` = SHA-256 hex of the full key and `key_prefix` = the 8 characters after `gai_`, and return the full key only in the creation response.
- **Priority:** MVP-M1
- **Source:** 09 §3.2, §4.4 (`ApiKeyCreated`); D48
- **Acceptance criteria:**
  1. Given `POST /v1/api-keys`, then the response is an `ApiKeyCreated` whose `key` matches `^gai_[0-9A-Za-z]{40}$`.
  2. `GET /v1/api-keys` afterwards returns the `ApiKey` without a `key` field.

#### IDN-024 Org API keys are admin-only
- **Requirement:** The api shall allow only admins of the request's org (membership `admin`, or a platform superuser with data access) to create, list all, and revoke that org's keys (`principal_type` `service` or `ci`); platform operators and analysts get 403 (09 §10 G36 item 1).
- **Priority:** MVP-M1
- **Source:** 01 F1, F11; 09 §4.2, §10 B2; D48
- **Acceptance criteria:**
  1. Given a member, when posting `{principal_type:"service"}`, then 403 `forbidden`.
  2. Given an admin, then 201/200 with an `ApiKeyCreated` and an `audit_log` row for the creation.
  3. Given an admin creates a `ci` key with `deployments:write`, when created, then the response contains the full key once and later listings show only `key_prefix`.
- **Errors and edge cases:** personal keys are IDN-023; revocation is IDN-026.

#### IDN-025 Personal analyze keys
- **Requirement:** The api shall let any signed-in user create a personal key with `principal_type = personal`, `person_id` = the caller, scopes exactly `["analyze:read"]` and `expires_at` = now + `personal_key_days` (default 90 days).
- **Priority:** MVP-M1
- **Source:** 01 F1; 04 §1.1; 09 §5.1 settings; D48
- **Acceptance criteria:**
  1. Given alice, when she creates a personal key, then its `scopes = ["analyze:read"]`, `person_id` = alice and `expires_at` = creation + 90 days.
  2. Given a request asking for other scopes on a personal key, then 400 `invalid_request`.
  3. Given alice lists keys, then she sees only her own personal keys.

#### IDN-026 Key revocation
- **Requirement:** When the owner of a personal key or an admin calls `DELETE /v1/api-keys/{id}`, the api shall set `revoked_at` and record an `audit_log` row.
- **Priority:** MVP-M1
- **Source:** 09 §4.2; 03 §4 (audit of key lifecycle)
- **Acceptance criteria:**
  1. Given a revoked key, when it is used on any CLI route, then 401 (06 M1).
  2. Given bob tries to revoke alice's personal key, then 403 (or 404).

#### IDN-027 Expired keys are rejected
- **Requirement:** If an API key's `expires_at` is in the past, then the api shall reject requests using it with 401.
- **Priority:** MVP-M1
- **Source:** 06 M1; D48
- **Acceptance criteria:**
  1. Given a personal key and the test clock advanced 91 days, when used on `/api/cube/load`, then 401.

#### IDN-028 Key usage tracking
- **Requirement:** When a request authenticates with an API key, the api shall update that key's `last_used_at`.
- **Priority:** MVP-M1
- **Source:** 04 §1.1; 09 §4.4
- **Acceptance criteria:**
  1. Given a key never used, when it authenticates one request, then `GET /v1/api-keys` shows a non-null `last_used_at`.

#### IDN-029 API key scopes
- **Requirement:** The api shall authorize API-key requests by scope from the closed set `notes:read`, `notes:write`, `notes:reconcile`, `metrics:write`, `logs:write`, `cas:write`, `analyze:read`, `deployments:write`, `admin:replay`, `notes:migrate`, `admin:settings` (org keys of type `service` or `ci` only, never personal keys or the bootstrap key; 09 §10 G37, G39 item 2), `ingest:replay` (bootstrap service key only; 09 §10 G39 item 2), and reject a key lacking the route's scope with 403.
- **Priority:** MVP-M1
- **Source:** 09 §10 B2, G37 item 2, G39 item 2
- **Acceptance criteria:**
  1. Given a personal key (`analyze:read` only), when it posts to `/worker/notes/upload`, then 403.
  2. Given a key with an unknown scope in the create request, then 400.

#### IDN-030 Worker service key bootstrap
- **Requirement:** When the api starts, it shall create or update the `api_keys` row for `GITAI_SERVICE_API_KEY` as a `service` key with `is_bootstrap = true`, no org, and scopes `notes:read`, `notes:write`, `notes:reconcile`, `ingest:replay`.
- **Priority:** MVP-M1
- **Source:** 09 §10 B2, G36 item 7, G39 items 2 and 5
- **Acceptance criteria:**
  1. Given an empty `api_keys` table and `GITAI_SERVICE_API_KEY` set, when the api starts twice, then exactly one matching row exists with those four scopes and `org_id` NULL.

#### IDN-031 CLI principal resolution
- **Requirement:** For CLI-facing routes (`/worker/*`, `/api/bundles`), the api shall resolve the principal as: a valid `X-API-Key` first; otherwise a valid `Authorization: Bearer` token; otherwise reject with 401 and body `{"error": "<message>"}`.
- **Priority:** MVP-M1
- **Source:** 05 §1.2, §11; 09 §5.2, §10 C4
- **Acceptance criteria:**
  1. Given a request with both a valid service key and a valid bearer, then the principal is the service key.
  2. Given an invalid API key and a valid bearer, then the principal is the user from the bearer.
  3. Given neither, then 401 with a JSON body containing an `error` string.
- **Errors and edge cases:** `/worker/oauth/*` and `/worker/releases*` need no auth (IDN-013, CMP-004).

#### IDN-032 (merged into DSH-005)
`/api/cube/*` accepts only `x-api-key`: merged into DSH-005 to keep one normative statement per behaviour; this ID is retired.

#### IDN-033 Web routes accept only the session cookie
- **Requirement:** The api shall authenticate `/v1/*` routes (except `/v1/otel/token`, `/v1/otlp/v1/*` (OTel JWT, OTL-020), `/v1/deployments`, `/v1/test/clock`, `POST /v1/admin/raw/replay` and the `/v1/admin/settings` routes, which also accept an org key with `admin:settings` (09 §10 G37 item 2)) and `/auth/logout` only by session cookie.
- **Priority:** MVP-M1
- **Source:** 09 §4.2, §5.2
- **Acceptance criteria:**
  1. Given a valid bearer token and no cookie, when calling `GET /v1/session`, then 401.
  2. Given an API key with scope `admin:replay` and no cookie, when calling `POST /v1/admin/raw/replay`, then the request is authorised (ING-013, 09 §10 B2); an admin session is also accepted.

#### IDN-034 Admin-only routes
- **Requirement:** If a principal without the admin role in the request's org (membership `admin`, or a platform superuser with data access; `RequireOrgAdmin`, 09 §10 G36 item 1) calls a `/v1/admin/*` route, then the api shall return 403 `forbidden`.
- **Priority:** MVP-M1
- **Source:** 09 §4.2, §5.2; §10 G36 item 1 (`RequireOrgAdmin`)
- **Acceptance criteria:**
  1. Given a manager session, when calling `GET /v1/admin/audit-log`, then 403.

#### IDN-035 `/v1/*` error body
- **Requirement:** The api shall return every non-2xx response on `/v1/*` and `/auth/*` with body `{"error":{"code","message"}}` using the codes `unauthenticated` (401), `forbidden` (403), `not_found` (404), `invalid_request` (400), `conflict` (409), `per_person_disabled` (403), `internal` (500), `not_implemented` (501), and the codes added by 09 §10 G34–G37: `org_forbidden` (403), `no_org` (403), `pending_approval` (403), `setting_locked` (409), `otel_proxy_required` (409), `code_invalid` (400), `email_not_configured` (409), `shared_token_single_org` (401).
- **Priority:** MVP-M1
- **Source:** 09 §4.1, §10 C4, G36 item 13, G39 item 3
- **Acceptance criteria:**
  1. Given an unauthenticated `GET /v1/session`, then 401 with `error.code = "unauthenticated"`.

#### IDN-036 Personal dashboard path
- **Requirement:** When a browser requests `GET /me`, the web app shall show the signed-in person's own data, redirecting to `/login` first if there is no session.
- **Priority:** MVP-M7
- **Source:** 05 §2.6; 01 F10; 03 §2 web; 09 §4.3
- **Acceptance criteria:**
  1. Given `git-ai personal-dashboard` (opens `{api_base_url}/me`), when the browser follows it with no session, then it ends at `/login` (the sign-in method of the person's org) and returns to `/o/{home}/me` after login (G34 item 14).
  2. `/me` is reachable whether `per_person_views` is on or off.

#### IDN-037 `whoami` needs no server endpoint
- **Requirement:** The server shall provide the identity shown by `git-ai whoami` only through the access-token claims (IDN-016), with no user-info endpoint.
- **Priority:** MVP-M1
- **Source:** 05 §2.5
- **Acceptance criteria:**
  1. E2E: with the api stopped after login, `git-ai whoami` still prints the user's email.

#### IDN-038 Logout from the CLI is local
- **Requirement:** The server shall keep a CLI's tokens valid after `git-ai logout` (the CLI makes no server call on logout), revoking them only through admin token revocation or erasure.
- **Priority:** Client behaviour, verified by I1 (no server work; no build task implements it)
- **Source:** 05 §2.3
- **Acceptance criteria:**
  1. Given a CLI logs out, then no request reaches the api and the `oauth_tokens` row is unchanged (checked by the I1 integrator against the request log).

#### IDN-040 Manual manager role
- **Requirement:** When an org admin calls `PUT /v1/admin/people/{id}/role` with a role, the api shall set the person's role in that org with `role_source = manual`, which the directory sync shall not change; with `{"role": null}` it shall clear the override so the Entra role applies at the next sync.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 item 10
- **Acceptance criteria:**
  1. Given dave is a member through Entra, when an admin sets `manager`, then he is a manager after the next sync and an `audit_log` row exists.
  2. Given the override is cleared, when the sync runs, then his role follows Entra again.

#### IDN-041 Team managers
- **Requirement:** The server shall keep the managers of each team in `team_managers`, filled by the directory sync from the owners of the team's Entra group and editable by org admins through `/v1/admin/teams/{id}/managers` and the admin pages, with manual entries never changed by the sync.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 items 4, 10
- **Acceptance criteria:**
  1. Given carol owns team X's Entra group, when the sync runs, then she is a manager of X with `source = entra`.
  2. Given an admin adds dave as a manager of Y, when the sync runs, then he stays one.

#### IDN-042 OIDC providers
- **Requirement:** The server shall sign people in through the OIDC provider configured for their org, from a deployment-wide list that platform superusers and operators manage, seeded with provider `entra-default` from `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID` when those are set, and shall store other providers' client secrets only encrypted with `SECRETS_ENCRYPTION_KEY`.
- **Priority:** MVP-M1
- **Source:** D64; 09 §10 G35 item 2
- **Acceptance criteria:**
  1. Given `ENTRA_TENANT_ID` set, when `api migrate` runs, then provider `entra-default` exists and the default org uses it.
  2. Given an operator adds a provider with a client secret, when the providers are listed, then the secret is not returned and the stored value is not the plain text.

#### IDN-043 Email-first sign-in
- **Requirement:** When `POST /auth/discover {email}` is called, the api shall return the sign-in methods of the org the email belongs to (home org, else pending invite, else allowed domain), and for an unknown email shall return `{methods: ["email_code"]}` without sending any email.
- **Priority:** MVP-M1
- **Source:** D64; 09 §10 G35 item 4, G39 item 4
- **Acceptance criteria:**
  1. Given alice in an org whose provider is `entra-default` and email codes off, then `{methods: ["oidc"], provider_id: "entra-default", provider_name}`.
  2. Given an unknown email, then `{methods: ["email_code"]}`, and a later `POST /auth/email-code/request` for it returns 202 and sends nothing.

#### IDN-044 Person identities across providers
- **Requirement:** When an OIDC or email-code sign-in completes, the api shall find the person by `(provider, subject)` in `person_identities`, else by primary email when the provider trusts emails and the email is not marked unverified, else create the person, and record the identity.
- **Priority:** MVP-M1
- **Source:** D64; 09 §10 G35 item 3
- **Acceptance criteria:**
  1. Given alice invited by email, when she first signs in through the org's provider, then her invited person row gains the identity and no second person is created.
  2. Given a provider with `trust_email = false`, when someone signs in with alice's email, then a separate person is created and an admin sees both in the identity queue.

#### IDN-045 Email one-time code sign-in
- **Requirement:** Where an org allows email codes, when a person of that org requests a code, the api shall email a 6-digit code valid for 10 minutes and usable once, accept at most 5 attempts per code, at most 5 requests per email and 20 per client IP per hour, and start a session on a correct code.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 4
- **Acceptance criteria:**
  1. Given erin in an email-code org, when she requests a code and submits the code from Mailpit, then she gets a session.
  2. Given a code used once, or older than 10 minutes, or after 5 wrong attempts, then 400 `code_invalid`.
  3. Given a sixth request for the same email within an hour, then 429.

#### IDN-046 Email codes can be refused for admins
- **Requirement:** If a person is an admin of an org with `email_code_for_admins = false`, or holds a platform role while any org they administer refuses it, then the api shall refuse their email-code sign-in and offer only OIDC.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 4
- **Acceptance criteria:**
  1. Given dave is an admin of an org with `email_code_for_admins = false`, when he requests a code, then 202 and no email is sent, and `POST /auth/discover` returns only `oidc`.

#### IDN-047 Email delivery
- **Requirement:** Where `SMTP_URL` is set, the server shall send sign-in codes, new-join-request notices to the org's admins and decision notices to requesters through SMTP from `EMAIL_FROM`; where it is not set, it shall refuse to enable email codes (409 `email_not_configured`) and skip notices with a log line.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 10
- **Acceptance criteria:**
  1. Given the test stack (Mailpit), when a join request is created, then each org admin receives a message.
  2. Given `SMTP_URL` unset, when an org admin enables email codes, then 409 `email_not_configured`.

#### IDN-039 Leaver credentials are revoked
- **Requirement:** When the directory sync marks a person inactive (the person has an `entra-default` identity, Entra reports the account disabled or deleted, and the person has no membership in a `manual` org), or when an org admin removes a person's last remaining membership (`DELETE /v1/admin/memberships/{person_id}`, 09 §10 G39 item 9), the api shall revoke that person's web sessions, OAuth tokens and personal API keys permanently and record one `audit_log` row, and shall report org keys the person created as `created_by_active = false`.
- **Priority:** MVP-M1
- **Source:** owner decision 2026-10-28 (§26.7, resolves NC7); D20; D64; 09 §10 G25, §10 G36 item 8
- **Acceptance criteria:**
  1. Given alice holds a web session, an OAuth token pair and a personal key, when the sync sees her Entra account disabled, then `revoked_at` is set on all three, and one `audit_log` row `person.deactivated` lists the counts.
  2. Given alice's account is re-enabled, when the next sync runs, then she is `active` again but the revoked token, refresh token and personal key still return 401; she signs in again with `git-ai login`.
  3. Given alice created a service key, when an admin lists keys with `GET /v1/api-keys?all=true`, then that key is still valid and shows `created_by_active = false`, and the `/settings/api-keys` page marks it "creator left".
- **Errors and edge cases:** dev-login people (identity provider `dev`) are never deactivated by the sync. A person disabled in Entra who still has a membership in a `manual` org loses only their `entra` org memberships and keeps their credentials (09 §10 G36 item 8).

### 4.3 Interfaces and data

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`, `POST /auth/dev-login` | route | web login and logout | 09 §4.2, §10 B3, §10 G36 item 3 |
| `POST /auth/discover`, `GET /auth/oidc/{provider_id}/login`, `POST /auth/email-code/request`, `POST /auth/email-code/verify` | route | email-first sign-in, OIDC per provider, email codes | 09 §10 G35 item 4 |
| `GET /v1/session` | route | `SessionInfo` for the web app | 09 §4.4, §10 G36 item 2 |
| `POST /worker/oauth/device/code`, `POST /worker/oauth/token` | route | CLI OAuth (device, refresh, install nonce) | 05 §2.1–§2.2 |
| `GET /v1/device/{user_code}`, `POST …/approve`, `POST …/deny` | route | device approval from `/device` | 09 §4.2 |
| `POST /v1/install-nonce` | route | one-time install nonce | 09 §4.2 |
| `GET/POST /v1/api-keys`, `DELETE /v1/api-keys/{id}` | route | org and personal keys | 09 §4.2, §4.4 `ApiKey` |
| `/login`, `/device`, `/install`, `/settings/api-keys`, `/me`, `/pending` | web page | login, device approval, install, keys, own data, waiting page | 09 §4.3, §10 G36 item 18 |
| `people`, `person_emails`, `person_identities`, `teams`, `team_members`, `team_managers` | table | identity and teams | 04 §1.1; 09 §10 G34, G35 |
| `oidc_providers`, `oidc_login_states`, `email_login_codes` | table | sign-in providers and codes (deployment-level) | 09 §10 G35, G36 item 7 |
| `api_keys`, `oauth_device_codes`, `oauth_tokens`, `install_nonces`, `web_sessions` | table | credentials (hashed) | 04 §1.1; 09 §3.2 |
| `audit_log` | table | key lifecycle and admin actions; `org_id` NULL for platform actions | 04 §1.6; 09 §10 G36 item 6 |
| `ENTRA_*`, `GRAPH_API_URL`, `ENTRA_AUTHORITY_URL`, `DEV_AUTH`, `OAUTH_TOKEN_SIGNING_SECRET`, `GITAI_SERVICE_API_KEY`, `PUBLIC_BASE_URL`, `SMTP_URL`, `EMAIL_FROM`, `SECRETS_ENCRYPTION_KEY` | env | identity and email configuration (`ENTRA_*` optional, D64) | 09 §7, §10 F2, G35 |
| `Principal`, `resolve_cli`, `resolve_web`, `policy::*`; extractors `Org`, `RequireOrgAdmin`, `RequirePlatform`, `AllowPending` | TypeScript API | principal resolution and policy | 09 §5.2, §10 G36 item 1 |

### 4.4 Open items
All open items in this section were decided by the owner on 2026-10-28 (§26.7, D54):
- Device flow: code valid 900 s, polling every 5 s, `user_code` as `XXXX-XXXX` from `BCDFGHJKLMNPQRSTVWXZ`; install nonce valid 1 h (IDN-013, IDN-021).
- Web sessions: 12 h absolute, no idle timeout (IDN-007).
- Entra directory sync every hour plus at login (IDN-005).
- Teams come from Entra groups in `entra` orgs (follows 09 §10 B4); manual teams are allowed in any org (ORG-024, D64).
- Dev-login `parent_teams` is a JSON object mapping team name to parent team name (T10; test harness only).
- The access token carries an `orgs` claim (IDN-016).
- Leavers: credentials are revoked permanently when Entra disables the account, or in manual orgs when the last membership is removed (IDN-039, 09 §10 G36 item 8).

### 4.5 Multiple orgs (`ORG`)
A deployment serves one or more orgs (D63). Each org has its own admins, teams, settings and data and includes zero or more GitHub organizations. An org's people come from Entra directory sync or, without a directory connection, from invites and approved join requests (D64). People are global identities with a membership, a role and one home org. Repo-bound data goes to the repo's org; everything else goes to the person's home org. Platform roles manage orgs and can see across them. A deployment may serve orgs from other companies (09 §10 G36 item 17). Sources: D63, D64; 09 §10 G34–G36.

#### ORG-001 Orgs and the default org
- **Requirement:** The server shall keep orgs in `orgs` with a unique `slug` and exactly one default org, which `api migrate` upserts from `ORG_ID` and `ORG_NAME`; a platform superuser or operator shall create and rename orgs through `/v1/platform/orgs`.
- **Priority:** MVP-M1
- **Source:** D63; 09 §10 G34 items 1, 8
- **Acceptance criteria:**
  1. Given empty databases, when `api migrate` runs, then one org exists with id `ORG_ID`, `is_default = true` and a slug derived from `ORG_NAME`.
  2. Given a superuser, when they `POST /v1/platform/orgs {"name":"Globex"}` with `OTEL_AUTHENTICATOR=proxy`, then 201 with slug `globex` and an `audit_log` row; with any other mode, 409 `otel_proxy_required`.
  3. Given an org admin who holds no platform role, when they call `POST /v1/platform/orgs`, then 403.

#### ORG-002 Memberships and home org from Entra
- **Requirement:** When a person signs in or the directory sync runs, the server shall give them a membership in every org whose mapped Entra groups contain them (and in the default org if they have no other), set the home org to the membership whose group has the lowest priority (else the default org), and keep memberships and home orgs marked `manual` unchanged.
- **Priority:** MVP-M1
- **Source:** D63; 09 §10 G34 item 4
- **Acceptance criteria:**
  1. Given erin in Entra groups mapped to Acme (priority 1) and Globex (priority 2), when she signs in, then she has memberships in both and her home org is Acme.
  2. Given a platform admin set erin's home org to Globex manually, when the sync runs, then it stays Globex.
  3. Given a person in no mapped group while other orgs exist, then they become a member of the default org.

#### ORG-003 The org of each request
- **Requirement:** The api shall resolve the org of every request: the home org for CLI OAuth and OTel tokens, the key's org for API keys, the installation's org for webhooks, and the `X-Gitai-Org` header for web sessions, which it shall accept only when the caller has a membership in that org or a platform grant covering it with data access.
- **Priority:** MVP-M1
- **Source:** D63; 09 §10 G34 item 5
- **Acceptance criteria:**
  1. Given erin (home Acme, member of Globex), when her CLI uploads a note, then the note is stored under Acme.
  2. Given alice (member of Acme only), when her web session calls `GET /v1/repos` with `X-Gitai-Org: globex`, then 403 `org_forbidden`.
  3. Given a webhook for an installation mapped to Globex, then the stored push has Globex's `org_id`.

#### ORG-004 Repo-bound data goes to the repo's org
- **Requirement:** The server shall store GitHub data, repos, landed attribution, PR data and every CLI metrics event whose `repo_url` resolves to a known repo under that repo's org, and every other event, transcript, OTel record, cost and token row under the uploader's home org (or the API key's org).
- **Priority:** MVP-M2
- **Source:** D63; 09 §10 G34 item 6
- **Acceptance criteria:**
  1. Given erin (home Acme) and a metrics batch with one committed event for a Globex repo and one with no repo, when ingested, then the first is stored under Globex and the second under Acme.
  2. Given the same batch replayed from `raw/`, then the rows are the same.

#### ORG-005 Notes across orgs
- **Requirement:** The server shall store each note under the uploader's home org and make it readable by a CLI caller, and usable by an org's attribution jobs, when the note's org is one of the caller's or the job's orgs or the commit is in a repo of such an org, applying D9 precedence across all orgs' versions, and when a note is stored shall fan `note_arrived` and wakes out to the uploader's org and to every org whose `repo_commits` contain the SHA.
- **Priority:** MVP-M2
- **Source:** D63; 09 §10 G34 item 6, §10 G36 item 9
- **Acceptance criteria:**
  1. Given erin (home Acme) commits to Globex's repo and her note lands under Acme, when Globex's attribution job runs for that commit, then it uses the note.
  2. Given bob (member of Globex only) fetches that commit, when his CLI reads its note, then it is returned.
  3. Given carol (member of Initech only) requests that note by SHA, then it is not returned.

#### ORG-006 External contributors
- **Requirement:** Where a commit's author has no membership in the repo's org, the server shall count the commit in that org's repo and org figures and show the author as `External (<home org name>)`, outside every team of that org.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 item 6
- **Acceptance criteria:**
  1. Given erin's commit in Globex's repo, when Globex's org overview renders, then her lines count in % AI and her team column reads `External (Acme)`.

#### ORG-007 Row-level isolation in Postgres
- **Requirement:** The server shall enforce Postgres row-level security on every table with `org_id`, running every org-scoped query in a transaction that sets `app.org_id`, and allowing cross-org access only through the platform helper, which is used by `/v1/platform/*`, deployment-level jobs, `facts_sync`, principal resolution, routing of bootstrap-key uploads to the repo's org, and the deployment-wide lookups of installations, repos and aliases during upserts.
- **Priority:** MVP-M0
- **Source:** D63; 09 §10 G34 item 11, G36 items 7 and 11
- **Acceptance criteria:**
  1. Given rows for Acme and Globex, when a transaction with `app.org_id` = Acme selects from `notes` as the runtime login, then no Globex row is returned.
  2. Given a query outside `with_org` or `with_platform`, then it returns no org-owned rows.

#### ORG-008 Org filter in Cube
- **Requirement:** The Cube security context shall carry the caller's org ids and `queryRewrite` shall restrict every cube to them.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 item 11
- **Acceptance criteria:**
  1. Given alice (Acme) and data in both orgs, when she queries M01 through `/v1/cube/load` or `/api/cube/load`, then only Acme's rows count.
  2. Given a platform analyst limited to Acme, when they query the platform overview, then only Acme appears.

#### ORG-009 Platform roles
- **Requirement:** The server shall grant platform roles `superuser`, `operator` and `analyst` from `ENTRA_PLATFORM_SUPERUSER_GROUP_ID`, `ENTRA_PLATFORM_OPERATOR_GROUP_ID` and `ENTRA_PLATFORM_ANALYST_GROUP_ID` (grant source `entra`), from `PLATFORM_SUPERUSER_EMAILS` (source `env`, ORG-025) or from grants a superuser makes (source `manual`, optionally limited to listed orgs), and apply the permissions in 09 §10 G34 item 7.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 items 7, 8, §10 G36 items 1, 7
- **Acceptance criteria:**
  1. Given an operator, when they map an installation, then 200; when they read an org's dashboard or grant a role, then 403.
  2. Given an analyst limited to Acme, when they read Acme's person-level view, then 200 with an `audit_log` row; for Globex, 403; for a transcript, 403.
  3. Given a superuser, when they read any org's transcript, then 200 with an `audit_log` row visible in that org's audit log.

#### ORG-010 Platform data access switch
- **Requirement:** Where `PLATFORM_DATA_ACCESS=none`, the api shall refuse every platform role access to org data and to the platform dashboard, while superusers and operators keep the setup routes, unless the person is also an admin of that org.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 item 7
- **Acceptance criteria:**
  1. Given `none` and a superuser who is not an Acme admin, when they read Acme's org overview, then 403; when they map an installation, then 200.
  2. Given the default (`full`), the same read returns 200.
- **Errors and edge cases:** set at deploy time (Helm `platform.dataAccess`); no route changes it.

#### ORG-011 Settings layering and locks
- **Requirement:** The server shall resolve each setting as the org's value, else the deployment default, else the built-in default, ignore and refuse (409 `setting_locked`) org values for keys a platform admin has locked, and merge list settings as deployment list plus org additions minus org removals.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 item 9
- **Acceptance criteria:**
  1. Given a deployment default `retention_days.transcripts = 365` and no org value, then Acme's effective value is 365 with `source: "deployment"`.
  2. Given Acme sets 180, then Acme's value is 180; `DELETE /v1/admin/settings/retention_days.transcripts` returns it to 365.
  3. Given the platform admin locks `per_person_views` at `false`, when Acme's admin sets it to `true`, then 409 `setting_locked`.

#### ORG-012 Platform dashboard
- **Requirement:** The web app shall show platform superusers and analysts (with data access) a dashboard of every org in their scope, with M01, M03 and M31 per org from 07 plus operational counts (members, repos, last ingest) labelled as such, filtered to the caller's scope even when served from the cache, and drill-down to team and person level; no org can be excluded.
- **Priority:** MVP-M7
- **Source:** D63; D40; 09 §10 G34 items 7, 8, §10 G36 item 18
- **Acceptance criteria:**
  1. Given two orgs, when a superuser opens `/platform`, then both appear with % AI (M01), coverage (M03) and seat cost (M31), and the operational counts carry an "operational" label.
  2. Given an analyst limited to Acme, when the cached overview is served, then only Acme appears.

#### ORG-013 Moving an installation between orgs
- **Requirement:** When a platform admin maps a GitHub installation to another org, the worker shall move its repos and their repo-bound data to that org in job `org_remap` and rebuild their ClickHouse facts.
- **Priority:** MVP-M7
- **Source:** D63; 09 §10 G34 item 13
- **Acceptance criteria:**
  1. Given `acme/alpha`'s installation in Acme, when it is mapped to Globex and `org_remap` completes, then the repo, its PRs and its attribution facts are under Globex and none under Acme; notes stay under their uploaders' home orgs and attribution is unchanged.
  2. Given the job runs twice, then the second run changes nothing.

#### ORG-014 OTel with several orgs
- **Requirement:** While more than one org exists, the OTLP proxy shall pass the token holder's home org to the collector, which shall stamp it on every record as `gitai.org_id`.
- **Priority:** MVP-M3
- **Source:** D63; 09 §10 G34 item 12
- **Acceptance criteria:**
  1. Given erin (home Globex) posts OTLP through the proxy, then the stored rows carry Globex's org id.

#### ORG-016 Directory source per org
- **Requirement:** The server shall give each org a directory source, `entra` (memberships, roles, teams and managers from the Entra sync) or `manual` (no Graph calls; everything set by admins), and shall run without any `ENTRA_*` configuration, in which case the default org is `manual`.
- **Priority:** MVP-M1
- **Source:** D64; 09 §10 G35 item 1
- **Acceptance criteria:**
  1. Given no `ENTRA_*` variables and `PLATFORM_SUPERUSER_EMAILS=root@example.com`, when the stack starts, then it starts, the default org is `manual`, and root can sign in with an email code and create orgs.
  2. Given a `manual` org, when the directory sync runs, then it makes no Graph call for that org.

#### ORG-017 Inviting people
- **Requirement:** The api shall let org admins add people by email one at a time (`POST /v1/admin/invites`), by CSV upload (`POST /v1/admin/invites/import`, at most 5,000 rows, all-or-nothing on validation errors) or through the API, with a role, teams and optionally the home org, and remove a membership in their own org (`DELETE /v1/admin/memberships/{person_id}`, 09 §10 G39 item 9), which creates an org-scoped `leaver` request (trigger `admin`) that removes the membership, team and team-manager rows in that org and revokes the person's credentials only when no membership remains (IDN-039).
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 5, §10 G36 items 8, 13
- **Acceptance criteria:**
  1. Given a CSV with 3 valid rows, then 3 memberships exist and each row reports `created` or `updated`; given one invalid row, then nothing is written and the row's error is reported.
  2. Given an invited email, when that person signs in with the org's method, then they have the invited role and teams.

#### ORG-018 Allowed domains create join requests
- **Requirement:** When a person with no membership signs in with an email whose domain an org lists in `org_email_domains`, the api shall create a pending join request for that org (unless a rejection newer than `join_request_retry_days` exists) and email the org's admins.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 6
- **Acceptance criteria:**
  1. Given Initech lists `initech.test`, when `pat@initech.test` signs in for the first time, then a pending request exists and Initech's admins get an email.
  2. Given a domain already listed by another org, when an admin adds it, then 409.

#### ORG-019 Approving and rejecting join requests
- **Requirement:** The api shall let org admins list, approve (with role, teams and optionally home org) and reject join requests, writing an `audit_log` row and emailing the requester for each decision.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 6
- **Acceptance criteria:**
  1. Given pat's pending request, when an admin approves it as `member` of team T, then pat has an active membership in T and `GET /v1/session` no longer shows `pending`.
  2. Given a member calls the approve route, then 403.

#### ORG-020 Pending people see nothing
- **Requirement:** While a person's only link to an org is a pending join request, the api shall answer every route except those listed in 09 §10 G35 item 7 with 403 `pending_approval`, answer CLI note and CAS reads with 404, and the web app shall show only the waiting page.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 7
- **Acceptance criteria:**
  1. Given pat pending, when pat calls `/v1/me`, `GET /v1/repos`, `/v1/cube/load`, `/api/cube/load` or opens `/o/initech/`, then 403 `pending_approval` (or the waiting page).
  2. Given pat pending, when pat's CLI logs in through the device flow, then it receives tokens.
- **Errors and edge cases:** the routes allowed for a pending person use the `AllowPending` extractor; every other extractor rejects the `Pending` principal (09 §10 G36 item 1).

#### ORG-021 Holding pending uploads
- **Requirement:** While `pending_upload_hold_days` is above 0, the api shall archive CLI and OTLP uploads from a pending person under `raw/pending/{person_id}/` without ingesting them and acknowledge them as usual, up to `pending_upload_quota_mb` per person, above which it shall answer 429 with `Retry-After`.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 8
- **Acceptance criteria:**
  1. Given pat pending, when pat's CLI uploads a metrics batch and a note, then both get 2xx, both are under `raw/pending/`, and no row exists in `notes`, `gitai_events_raw` or any fact table.
  2. Given pat's held data exceeds the quota, then the next upload gets 429.
  3. Given `pending_upload_hold_days = 0`, then pat's uploads get 403 `pending_approval`.

#### ORG-022 Releasing held uploads on approval
- **Requirement:** When a join request is approved, the worker shall replay the person's held uploads in arrival order through normal ingest into the approved org in job `pending_release`, then delete the held copies.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 9
- **Acceptance criteria:**
  1. Given pat's held metrics, note and OTLP, when pat is approved, then after `pending_release` the events, the note and the OTel rows exist under the org, and nothing remains under `raw/pending/{pat}`.
  2. Given the job runs twice, then nothing is duplicated.
- **Errors and edge cases:** approving a request that has already expired adds the membership but releases nothing, and the response says so (09 §10 G36 item 10).

#### ORG-023 Purging held uploads on rejection or expiry
- **Requirement:** When a join request is rejected, or `pending_upload_hold_days` pass without a decision, the worker shall delete the person's held uploads and write an `audit_log` row with their count and size.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 9
- **Acceptance criteria:**
  1. Given pat pending with held data, when the clock moves 8 days and `join_request_expiry` runs, then the request is `expired`, nothing remains under `raw/pending/{pat}`, and an `audit_log` row records the counts.

#### ORG-024 Manual teams
- **Requirement:** The api shall let org admins create, rename and delete teams and set their members in any org, marking them `manual`, and the directory sync shall never change manual teams or their members.
- **Priority:** MVP-M7
- **Source:** D64; 09 §10 G35 item 11
- **Acceptance criteria:**
  1. Given a manual org, when an admin creates team T under parent P and sets members, then they appear in team-level results.
  2. Given a team with sub-teams, when an admin deletes it, then 409.

#### ORG-025 Platform superusers by email
- **Requirement:** When a person signs in with an email listed in `PLATFORM_SUPERUSER_EMAILS`, the server shall give them a `superuser` grant with `source = env`, and in prod shall refuse to start unless `PLATFORM_SUPERUSER_EMAILS` or `ENTRA_PLATFORM_SUPERUSER_GROUP_ID` is set.
- **Priority:** MVP-M1
- **Source:** D64; 09 §10 G35 item 12
- **Acceptance criteria:**
  1. Given `PLATFORM_SUPERUSER_EMAILS=root@example.com`, when root signs in, then `GET /v1/session` lists the `superuser` role.
  2. Given `APP_ENV=prod` and neither variable set, then startup fails naming both.

#### ORG-015 Org in web URLs
- **Requirement:** The web app shall serve org pages under `/o/{slug}/`, redirect `/` and `/me` to the caller's home org, and offer an org switcher listing the caller's orgs.
- **Priority:** MVP-M1
- **Source:** D63; 09 §10 G34 item 14
- **Acceptance criteria:**
  1. Given erin (home Acme, member of Globex), when she opens `/`, then she lands on `/o/acme/`; the switcher lists Acme and Globex.

### 4.6 Interfaces, data and open items for orgs

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `/v1/platform/orgs`, `/v1/platform/installations`, `/v1/platform/settings`, `/v1/platform/roles`, `/v1/platform/people/{id}/home-org`, `/v1/platform/overview`, `/v1/platform/health`, `/v1/platform/oidc-providers`, `/v1/platform/agent-identities`, `/v1/platform/otel-sources`, `/v1/platform/erasure-requests` (list, approve, reject), `POST /v1/platform/erasure` | route | platform administration, dashboard and deployment-wide erasure | 09 §10 G34 item 8, G35 item 2, G36 item 12, G37 item 6 |
| `POST /v1/admin/invites`, `POST /v1/admin/invites/import`, `DELETE /v1/admin/memberships/{person_id}`, `/v1/admin/email-domains`, `/v1/admin/join-requests`, `/v1/admin/teams`, `/v1/admin/teams/{id}/managers`, `PUT /v1/admin/people/{id}/role`, `PATCH /v1/admin/org` | route | org membership, teams and sign-in settings | 09 §10 G34 item 10, G35 items 5–6 and 11, G36 item 13, G39 item 9 |
| `orgs`, `org_memberships`, `org_entra_groups`, `platform_role_grants`, `deployment_settings`, `org_disabled_agent_identities`, `org_email_domains`, `org_join_requests` | table | orgs, memberships, platform roles, settings layering, join requests | 09 §10 G34 items 1–3, G35 items 1 and 6, G36 item 7 |
| `org_remap`, `platform_rollup`, `pending_release`, `pending_purge`, `join_request_expiry` | job | installation moves, platform cache, held uploads | 09 §10 G36 item 5 |
| `PLATFORM_DATA_ACCESS`, `PLATFORM_SUPERUSER_EMAILS`, `ENTRA_PLATFORM_*_GROUP_ID`, `ORG_ID`, `ORG_NAME` | env | platform roles and the default org | 09 §10 G34 item 15, G35 item 12 |
| `/o/{slug}/…`, `/pending`, `/platform`, `/platform/orgs`, `/platform/settings`, `/platform/roles`, `/platform/health`, `/platform/providers`, `/platform/erasure` | web page | org pages, waiting page, platform pages | 09 §10 G34 item 14, G35 item 2, G36 item 18, G37 item 6 |

Open items: none. Decided by the owner on 2026-10-30 (§26.7, D63, D64); consistency resolutions in 09 §10 G36.

---

## 5. Notes sync (`NOT`)

The server is the source of truth for git-ai authorship notes (D6). Every developer's CLI, configured with `notes_backend.kind = http`, uploads each note it writes and reads notes for commits it fetches, so attribution is independent of whose machine wrote it. Notes are keyed by `(org_id, commit_sha)` only, every version is kept, and the platform's reconciled version wins for commits the platform created. Each stored note is parsed into sessions and line ranges for analytics and blame. Sources: 01 F2; 03 §2 api `notes`, §3.2; 04 §1.2; 05 §0 F6, §5; reference/notes-backend-spec.md; 09 §4.2, §5.3, §10 B2, §10 C1; D6, D8, D9, D16, D27, D38, D52.

### 5.1 Behaviour

1. The CLI daemon flushes up to 50 pending notes every 3 s to `POST /worker/notes/upload`. The api archives the batch as received to Blob `raw/{org_id}/notes/…` (D52, 09 §10 G36 item 10), then upserts each note: same content as current → nothing; new content → a new `note_versions` row and an updated `notes` row (subject to D9 precedence). Each new version is parsed with the pinned git-ai crate into `note_sessions` and `note_ranges`, and a `note_arrived` job is enqueued.
2. On pull, clone or fetch the CLI reads notes for up to 500 commits in chunks of 100 through `GET /worker/notes/?commits=`. The api returns the current version of each known SHA.
3. The reconciliation worker (`git-ai ci local merge/sync`, D27) runs the same CLI with the worker's service key. Its uploads carry scope `notes:reconcile` and are stored with `source = 'server_reconcile'`, which wins over later client versions for platform-created commits.

### 5.2 Requirements

#### NOT-001 Upload endpoint
- **Requirement:** When a principal with scope `notes:write` (or an OAuth user) posts `{"entries":[{commit_sha, content}]}` to `POST /worker/notes/upload`, the api shall store each entry and return 200 with `{"success_count", "failure_count"}` (both required).
- **Priority:** MVP-M2
- **Source:** reference/notes-backend-spec.md §3.1; 05 §5.1 #6; 09 §4.2
- **Acceptance criteria:**
  1. Given two valid entries, when uploaded, then 200 `{"success_count":2,"failure_count":0}`.
  2. Given `entries: []`, then 200 `{"success_count":0,"failure_count":0}`.
  3. Conformance items 1, 2, 5 of notes-backend-spec §9 pass.

#### NOT-002 Read endpoint
- **Requirement:** When an authenticated principal calls `GET /worker/notes/?commits=<sha>,…` with up to 100 SHAs, the api shall return 200 `{"notes":{sha: content}}` containing only known SHAs, or 200 or 404 with `{"notes":{}}` when none are known (both are valid for the client; the server returns 200).
- **Priority:** MVP-M2
- **Source:** reference/notes-backend-spec.md §3.2, §9; 05 §5.1 #4, #9
- **Acceptance criteria:**
  1. Given notes for A and B, when reading `A,B,C`, then 200 with keys A and B only, contents byte-for-byte equal to the current versions.
  2. Given no known SHA, then 200 or 404 with body `{"notes":{}}`.
  3. Given `commits=` empty, then 200 or 404 with `{"notes":{}}`.
  4. Given more than 100 SHAs, then the api does not crash and returns either 400 or the first 100 results.

#### NOT-003 Path forms
- **Requirement:** The api shall serve the notes endpoints with and without a trailing slash (`/worker/notes` and `/worker/notes/`) and with a doubled slash after the base (`//worker/notes/…`).
- **Priority:** MVP-M2
- **Source:** notes-backend-spec §3, §9 item 7; 05 §1.1; 09 §10 F1
- **Acceptance criteria:**
  1. `GET /worker/notes?commits=A` and `GET /worker/notes/?commits=A` return the same response.
  2. `POST //worker/notes/upload` behaves like `POST /worker/notes/upload`.

#### NOT-004 Content stored verbatim
- **Requirement:** The api shall store and return note content as an opaque UTF-8 string, byte-for-byte as uploaded, regardless of whether it parses.
- **Priority:** MVP-M2
- **Source:** notes-backend-spec §1, §9 item 2
- **Acceptance criteria:**
  1. Given content `"not a note ✓"`, when uploaded and read back, then the returned string is identical and `notes.parse_status = 'failed'`.

#### NOT-005 Key by org and SHA, case-sensitive
- **Requirement:** The api shall key notes by `(org_id, commit_sha)` with exact-string SHA comparison and no repository component.
- **Priority:** MVP-M2
- **Source:** D8; 05 §0 F5; notes-backend-spec §4.1
- **Acceptance criteria:**
  1. Given a note for SHA `abc…` uploaded once, when the same SHA is referenced by two repos, then one `notes` row exists.
  2. Given SHAs differing only in case, then they are different keys.

#### NOT-006 SHA validation
- **Requirement:** If an upload entry's `commit_sha` is not 4–64 hex characters, then the api shall count that entry in `failure_count` and store nothing for it, while storing the valid entries of the same batch.
- **Priority:** MVP-M2
- **Source:** notes-backend-spec §4.1; 05 §5.1 #1–#2 (client retries every error and re-sends the whole batch if `failure_count > 0`)
- **Acceptance criteria:**
  1. Given entries `[valid, "xyz"]`, then 200 `{"success_count":1,"failure_count":1}` and the valid note is readable.
- **Errors and edge cases:** a body that is not JSON or misses `entries` returns 400 `{"error": "<message>"}` (conformance item 6), knowing the client will retry it.

#### NOT-007 Size limits
- **Requirement:** The api shall accept a single note of at least 8 MB and an upload body of at least 64 MB, and return 413 with `{"error": …}` above its limits.
- **Priority:** MVP-M2
- **Source:** notes-backend-spec §4.2
- **Acceptance criteria:**
  1. Given one entry with 8 MB of content, then 200 and the note reads back intact.

#### NOT-008 Idempotent upsert
- **Requirement:** When an uploaded note's SHA-256 equals the current version's `content_sha256`, the api shall make no change (no new version, no job).
- **Priority:** MVP-M2
- **Source:** 04 §1.2; 06 M2 ("replaying the same upload creates no new version"); 09 §9 item 4
- **Acceptance criteria:**
  1. Given the same batch uploaded twice, then `note_versions` has one row per SHA and no second `note_arrived` job is enqueued.

#### NOT-009 Version history
- **Requirement:** When a note's content differs from its current version, the api shall insert a `note_versions` row (next version number, content, `content_sha256`, `uploaded_by_principal`, `principal_type`, `source`, `created_at`) and keep all earlier versions.
- **Priority:** MVP-M2
- **Source:** 01 F2; 04 §1.2; D9
- **Acceptance criteria:**
  1. Given content v1 then v2 for SHA S, then `note_versions` has versions 1 and 2 and a read returns v2 (conformance item 5).

#### NOT-010 Version source
- **Requirement:** The api shall set `note_versions.source` to `server_reconcile` when the uploading principal holds scope `notes:reconcile`, to `migration` when it holds scope `notes:migrate` (a service key an admin creates for bulk imports), and to `client` otherwise.
- **Priority:** MVP-M2
- **Source:** 04 §1.2; 09 §10 B2
- **Acceptance criteria:**
  1. Given an upload with the worker service key, then the new version has `source = 'server_reconcile'` and `principal_type = 'service'`.
  2. Given an upload with a user's bearer token, then `source = 'client'`, `principal_type = 'user'`. This includes notes a developer uploads with `git-ai notes migrate`, which the server cannot tell apart.
  3. Given an upload with a service key holding `notes:migrate`, then `source = 'migration'`; for precedence it ranks like `client` (a later `client` version replaces it; it never replaces a current `server_reconcile` version of a platform-created commit) (owner decision, §26.7).

#### NOT-011 (merged into REC-011)
Platform precedence: merged into REC-011 to keep one normative statement per behaviour; this ID is retired.

#### NOT-012 Parse into sessions and ranges
- **Requirement:** When a new current version is stored, the api shall parse it with the pinned git-ai crate (`parseNote` in `@gitai/compat`) and replace that SHA's `note_sessions` and `note_ranges` rows with the parsed result, setting `notes.parse_status` and `schema_version`.
- **Priority:** MVP-M2
- **Source:** 01 F2; 04 §1.2; 09 §5.4; D7, D16
- **Acceptance criteria:**
  1. Given a note with one AI session covering `src/a.rs` lines 1–10, then one `note_sessions` row (session_key `s_…`, agent, model, external_session_id) and one `note_ranges` row (start 1, end 10) exist.
  2. Given a human-only note (no attestation lines, `prompts: {}`), then `parse_status = 'ok'`, no `note_ranges` rows, and `core::notes::current_ranges` returns `Some([])` (D38).
  3. Given an unparsable note, then `parse_status = 'failed'`, the content is still stored and served, and no ranges exist.
  4. Given a legacy-schema note, then `parse_status = 'legacy'`.

#### NOT-013 Note arrival triggers reconciliation work
- **Requirement:** When a new current version is stored for a SHA, the api shall enqueue a `note_arrived {commit_sha}` job with dedupe key `note:{commit_sha}` in the same transaction.
- **Priority:** MVP-M2
- **Source:** 03 §3.2; 04 §1.5; 09 §6.2
- **Acceptance criteria:**
  1. Given a new note for S, then a queued `note_arrived` job with payload `{"commit_sha":S}` exists.

#### NOT-014 Durable notes ingest
- **Requirement:** When a notes upload is received, the api shall write the batch as received to Blob `raw/{org_id}/notes/{yyyy}/{mm}/{dd}/{batch_id}.json.gz` (09 §10 G36 item 10) and insert a `raw_batches` row before returning 200.
- **Priority:** MVP-M3
- **Source:** D52; 09 §3.6, §5.1 `RawArchive`, §10 C1 ("notes and logs batches are archived as received")
- **Acceptance criteria:**
  1. Given an upload, when the 200 is returned, then a `raw_batches` row with `kind = 'notes'` and its blob exist.
  2. Given the Blob store is unavailable, then the api returns 5xx and stores no notes.

#### NOT-015 Read-after-write and durability
- **Requirement:** When the api returns 200 to a notes upload, the written notes shall be durably committed in Postgres and visible to every subsequent read.
- **Priority:** MVP-M2
- **Source:** notes-backend-spec §6
- **Acceptance criteria:**
  1. Given a 200 upload, when a read follows immediately on another api replica, then the note is returned.

#### NOT-016 Authentication and scopes for notes
- **Requirement:** The api shall require an authenticated principal for both notes endpoints, with scope `notes:write` (upload) or `notes:read` (read) for API keys; OAuth users may read and write.
- **Priority:** MVP-M2
- **Source:** 05 §1.4, §5.1 #3; 09 §10 B2
- **Acceptance criteria:**
  1. Given no credentials, then 401 `{"error": …}`.
  2. Given a key with only `notes:read`, when uploading, then 403.

#### NOT-017 Cross-machine attribution
- **Requirement:** The server shall make a note written on one machine available to `git-ai blame` and `git-ai stats` on any other machine of the org through the read endpoint.
- **Priority:** MVP-M2
- **Source:** 06 M2 acceptance; 01 F2
- **Acceptance criteria:**
  1. E2E: with `notes_backend=http`, a commit made after a scripted fake-agent checkpoint on machine A produces a note on the server; on a fresh clone with a fresh `HOME` (machine B), `git-ai blame` and `git-ai stats` show the AI attribution (I1).

#### NOT-018 Reconciliation writes through the normal path
- **Requirement:** The worker shall deliver reconciled notes to the server only through the CLI daemon's normal upload path with the service key, never by writing `notes` tables directly.
- **Priority:** MVP-M5
- **Source:** 03 §2 worker; D7, D27; 09 §10 B2
- **Acceptance criteria:**
  1. Given a reconciled squash merge, then every resulting note has a `note_versions` row with `source = 'server_reconcile'` and a `raw_batches` notes row exists for its upload.

#### NOT-019 Repository access functions
- **Requirement:** `gitai-core::notes` shall expose `current_note`, `current_ranges` (None = no note; Some(empty) = human-only), `sessions` and `has_note` for other components.
- **Priority:** MVP-M2
- **Source:** 09 §5.3
- **Acceptance criteria:**
  1. Unit tests show `has_note` false and `current_ranges` None for an unknown SHA, and `Some(vec![])` for a human-only note.

### 5.3 Interfaces and data

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `POST /worker/notes/upload` | route | bulk note upsert | notes-backend-spec §3.1; 05 §5.1 |
| `GET /worker/notes/?commits=` (also without slash) | route | bulk note read | notes-backend-spec §3.2; 09 §10 F1 |
| `notes`, `note_versions` | table | current note and full history | 04 §1.2 |
| `note_sessions`, `note_ranges` | table | parsed sessions and AI line ranges | 04 §1.2 |
| `raw_batches`, Blob `raw/{org_id}/notes/…` | table, blob | durable copy of each upload | 09 §3.2, §3.6 |
| `note_arrived` | job | wake pending work for a SHA | 09 §6.2 |
| `gitai_core::notes::*` | TypeScript API | note access for other components | 09 §5.3 |

### 5.4 Open items
- Decided (owner, 2026-10-28, §26.7): `migration` is set only for uploads with a service key holding `notes:migrate` (NOT-010).
- Decided (owner, 2026-10-29, §26.7): erasure never changes notes (RET-008).

---

## 6. Metrics ingest, raw archive and replay (`ING`)

The CLI daemon sends every git-ai event (commits, checkpoints, agent usage, transcripts, token usage, install and anomaly events) through `POST /worker/metrics/upload` in a sparse positional format, and its own logs through `POST /worker/logs/upload`. The api decodes batches with the pinned git-ai crate, applies the server-side prompt exclusion, archives the post-exclusion batch to Blob, writes raw and typed rows to ClickHouse, and only then acknowledges. Every batch can be replayed from Blob. Sources: 01 F6; 03 §2 api `metrics`, `logs`, §3.2; 04 §2, §3.1, §3.5; 05 §1, §3, §4; 09 §3.4, §3.6, §4.2, §5.1, §5.4, §10 C1–C2; D11, D16, D25, D52.

### 6.1 Behaviour

1. The daemon posts `{"v":1,"events":[{t,e,v,a}]}` with up to 1,000 events (usually 250).
2. The api authenticates (IDN-031), decodes every event with `decodeMetricsBatch` in `@gitai/compat`, collects per-event errors for genuinely bad events, and empties SessionEvent payloads for repos matching `prompt_exclusion_patterns` (D25).
3. It writes the canonical post-exclusion batch to Blob `raw/{org_id}/metrics/…` with a `raw_batches` row, inserts `gitai_events_raw` plus typed facts (`fact_committed`, `fact_rewrite_committed`, `fact_checkpoint`, `fact_agent_usage`, `fact_token_usage`, and `fact_session_events` via the transcript path, §7), updates `client_installs`, then returns 200 `{"errors":[…]}`.
4. An admin can replay archived batches for a time range; replays de-duplicate in ClickHouse.

### 6.2 Requirements

#### ING-001 Metrics endpoint and envelope
- **Requirement:** When an authenticated principal posts `{"v":1,"events":[…]}` to `POST /worker/metrics/upload`, the api shall decode each event's `t` (unix s), `e` (event id), sparse `v` (string-keyed positions) and sparse `a` (attributes) per 05 §3.1–§3.4.
- **Priority:** MVP-M3
- **Source:** 05 §3.1–§3.4; 09 §4.2
- **Acceptance criteria:**
  1. Given a fixture batch produced by the pinned encoder (`tests/fixtures/metrics/`), then every event decodes to the same values the upstream decoder produces.
  2. Given a batch of 1,000 events, then it is accepted in one request.

#### ING-002 Success response shape
- **Requirement:** The api shall answer an accepted metrics batch with 200 and body `{"errors":[{"index","error"}]}`, where `errors` is always present (empty array when none) and every `index` is less than the batch length.
- **Priority:** MVP-M3
- **Source:** 05 §3.5
- **Acceptance criteria:**
  1. Given a valid batch, then 200 `{"errors":[]}`.
  2. Given a batch where event 3 is malformed, then 200 with exactly one error with `index: 3`.

#### ING-003 Per-event errors only for genuinely bad events
- **Requirement:** The api shall report a per-event error only when an event cannot be decoded at all (for example missing `e` or `t`), because the client marks listed events permanently undeliverable.
- **Priority:** MVP-M3
- **Source:** 05 §3.1, §3.5; 03 §2 api `metrics`
- **Acceptance criteria:**
  1. Given an event with an unknown position `"99"`, then it is accepted and the position ignored.
  2. Given a value of the wrong type at a known position, then that value is treated as not set and the event is accepted.
  3. Given an event with an unknown event id (e.g. `e: 42`), then it is stored in `gitai_events_raw` only and is not reported as an error.

#### ING-004 Whole-batch failures
- **Requirement:** If the request body is not valid JSON, lacks `events`, or the request is unauthenticated, then the api shall return a non-200 status (400 or 401) with `{"error": "<message>"}` and store nothing.
- **Priority:** MVP-M3
- **Source:** 05 §3.5; 09 §10 C4
- **Acceptance criteria:**
  1. Given body `not json`, then 400 `{"error": …}` and no `raw_batches` row.
  2. Given no credentials, then 401.

#### ING-005 Event ids 1–9 decoded into typed facts
- **Requirement:** The api shall write every decoded event to `gitai_events_raw` (with SessionEvent position 0, the transcript text, stored as null so transcript access and retention are governed by `fact_session_events` alone, 09 §10 G6) and also to its typed fact table: e=1 → `fact_committed`, e=2 → `fact_agent_usage`, e=4 → `fact_checkpoint`, e=5 → `fact_session_events` (§7), e=7 → `fact_rewrite_committed`, e=9 → `fact_token_usage`; e=3, e=6 and e=8 are stored in `gitai_events_raw` only.
- **Priority:** MVP-M3
- **Source:** 05 §3.3–§3.4; 04 §3.1; 09 §3.4
- **Acceptance criteria:**
  1. Given one fixture event of each id 1–9, then `gitai_events_raw` has 9 rows and each typed table has the rows listed above.

#### ING-006 Committed facts
- **Requirement:** When a Committed event (e=1) is ingested, the api shall write one `fact_committed` row per entry of the parallel arrays `tool_model_pairs`/`ai_additions`/`ai_accepted` with `commit_sha`, `repo`, `person_id`, `human_additions` and the commit's line totals.
- **Priority:** MVP-M3
- **Source:** 05 §3.4 e=1; 04 §3.1
- **Acceptance criteria:**
  1. E2E: a CLI commit produces `fact_committed` rows whose `ai_additions` and `ai_accepted` match `git-ai stats --json` for that commit (06 M3).
  2. Given a human-only commit (`tool_model_pairs = ["all"]`), then the stored row has `ai_additions = 0`.

#### ING-007 Checkpoint facts
- **Requirement:** When a Checkpoint event (e=4) is ingested, the api shall write one `fact_checkpoint` row with `checkpoint_ts`, `kind`, `file_path`, `lines_added`, `lines_deleted`, the SLOC counts, `edit_kind`, `checkpoint_type` and the session, tool, model, repo, branch and base-commit attributes.
- **Priority:** MVP-M3
- **Source:** 05 §0 F4, §3.4 e=4; 04 §3.1
- **Acceptance criteria:**
  1. Given a checkpoint with `kind = ai_agent` and `lines_added = 12`, then one row with those values and the event's `session_id` exists.

#### ING-008 RewriteCommitted is dispatched by event id
- **Requirement:** The api shall decode positions 15 and 16 of e=7 as `operation_kind` and `original_commit_shas`, not as Committed's `author_ts`/`commit_ts`.
- **Priority:** MVP-M3
- **Source:** 05 §3.4 e=7
- **Acceptance criteria:**
  1. Given an e=7 fixture with `15: "rebase"`, then `fact_rewrite_committed.operation_kind = 'rebase'`.

#### ING-009 TokenUsage upsert by highest sequence
- **Requirement:** The server shall keep exactly one logical `fact_token_usage` row per `(session_id, model, speed, bucket_ts)`, the one with the highest `emitted_seq`, replacing all values (including corrections downward and drops to zero) and never summing re-emissions.
- **Priority:** MVP-M3
- **Source:** 05 §3.4 e=9; 04 §3.1; 01 F6
- **Acceptance criteria:**
  1. Given two emissions for the same key with `emitted_seq` 5 (`total_tokens` 100) then 7 (`total_tokens` 80), when queried with `FINAL`, then one row with 80.
  2. Given the same key with `speed` 0 and 1, then two rows.

#### ING-010 Idempotent ingest
- **Requirement:** The server shall store each event at most once in every ClickHouse ingest table when the same batch is received or replayed more than once, using `ReplacingMergeTree` with an `event_hash` (or natural key) in the sort key.
- **Priority:** MVP-M3
- **Source:** 05 §3.5 ("retries resend identical events"); 09 §9 item 4, §10 C2; 06 ground rule 3
- **Acceptance criteria:**
  1. Given the same batch uploaded twice, when each table is queried with `FINAL`, then row counts equal those after one upload.

#### ING-011 Prompt exclusion before archive
- **Requirement:** When a SessionEvent (e=5) belongs to a repo whose normalized `repo_url` matches any pattern in the effective `prompt_exclusion_patterns` of the destination repo's org (or, when the event has no known repo, of the uploader's org; 09 §10 G37 item 7), the api shall replace its payload (`raw_json`) with null before archiving or storing the batch, keeping the metadata.
- **Priority:** MVP-M3
- **Source:** D25; 01 F3; 09 §10 C1, §10 G36 items 12, 14; 05 §0 F1 (client exclusion is a no-op)
- **Acceptance criteria:**
  1. Given pattern `https://github.com/acme/secret*` and a SessionEvent with that repo, then the `fact_session_events` row has empty `raw_json` but `session_id`, `external_event_id` and `tool` set (06 M3).
  2. The archived Blob batch for that upload contains no prompt text for that event.
  3. Given pattern `*/acme/secret*` and a SessionEvent whose `repo_url` is a personal fork `https://github.com/alice/secret` recorded in `repo_aliases` for `acme/secret`, then its payload is nulled too (the pattern is tried against the URL as sent and against the org repo it resolves to).
  4. Given a SessionEvent with no `repo_url`, then it is never excluded.
- **Errors and edge cases:** patterns are globs matched case-insensitively, where `*` matches any characters including `/` (owner decision, §26.7). A fork not yet recorded in `repo_aliases` matches only on its own URL.

#### ING-012 Durable metrics and logs ingest
- **Requirement:** When a metrics or logs batch is accepted, the api shall write it (metrics: post-exclusion canonical form; logs: as received) to Blob `raw/{org_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz` (the uploader's org) and insert a `raw_batches` row before writing ClickHouse rows and before returning 200.
- **Priority:** MVP-M3
- **Source:** D52; 09 §3.2, §3.6, §5.1, §10 C1, §10 G36 item 10; 03 §2 api
- **Acceptance criteria:**
  1. Given an accepted batch, then the blob and a `raw_batches` row (`kind`, `blob_key`, `size_bytes`, `principal_id`, `received_at`) exist when the 200 arrives.
  2. Given Blob unavailable, then the api returns 5xx and writes no ClickHouse rows (the client retries).

#### ING-013 Raw replay
- **Requirement:** When an admin calls `POST /v1/admin/raw/replay {kind, from, to}`, the api shall re-ingest every archived batch of that kind received in the range (in the request's org; the command-line replay takes `--org`, default all orgs), skipping held batches of pending people, without re-archiving it, set `raw_batches.replayed_at`, and return `{batches, events}`.
- **Priority:** MVP-M3
- **Source:** D52; 06 M3; 09 §4.2, §10 C1, §10 G36 item 10
- **Acceptance criteria:**
  1. Given a batch deleted from ClickHouse, when replayed, then its rows are restored exactly once (06 M3).
  2. Given the same range replayed twice, then ClickHouse counts (with `FINAL`) are unchanged by the second run.
  3. Given a member session, then 403.

#### ING-014 Logs endpoint
- **Requirement:** When an authenticated principal posts a logs batch (`{"version":1,…,"events":[…]}`) to `POST /worker/logs/upload`, the api shall store each event in `cli_logs` and return 200 with `{"accepted","dropped","enqueued"}` (all required).
- **Priority:** MVP-M3
- **Source:** 05 §4; 04 §3.5; 09 §4.2
- **Acceptance criteria:**
  1. Given 3 valid log events, then 200 `{"accepted":3,"dropped":0,"enqueued":true}` and 3 `cli_logs` rows.
  2. Given a heartbeat with `fields.os = "macos"`, then `client_installs.os` for that install is `macos`.

#### ING-015 Client install tracking
- **Requirement:** When any metrics, notes or logs upload is accepted, the api shall upsert `client_installs` for the `X-Distinct-ID` install id with `git_ai_version` (from `User-Agent: git-ai/<version>`, or from the batch's attribute 0 when the header is absent), the principal's person, `last_seen_at`, and `last_metrics_at` or `last_notes_at` as applicable.
- **Priority:** MVP-M3
- **Source:** 04 §1.6; 05 §1.2
- **Acceptance criteria:**
  1. Given a notes upload with `X-Distinct-ID: D` and `User-Agent: git-ai/1.7.7` by alice, then `client_installs(D)` has version `1.7.7`, `person_id` = alice and a fresh `last_notes_at`.

#### ING-016 Person attribution of events
- **Requirement:** The api shall set `person_id` on ingested rows from the authenticated user principal, and for service-key uploads from the event's `author` email via `person_emails` (IDN-003).
- **Priority:** MVP-M3
- **Source:** 04 §3.1 (`person_id`); 05 §1.2 (`X-Author-Identity`)
- **Acceptance criteria:**
  1. Given alice's bearer token, then rows from her batch carry her `person_id`.
  2. Given a service-key upload whose event `author` is `Ada <ada@x.test>` and `ada@x.test` is linked to Ada, then the rows carry Ada's `person_id`; an unknown author email leaves `person_id` NULL and adds the email to the identity queue (owner decision, §26.7).
- **Errors and edge cases:** `X-Author-Identity` is percent-decoded before use (05 §1.2).

#### ING-017 Repo resolution for events
- **Requirement:** The api shall resolve an event's `repo_url` to an org repo by its lowercase `url_key`, falling back to `repo_aliases`, and keep the raw URL when no repo matches.
- **Priority:** MVP-M3
- **Source:** 05 §0 F5; 09 §5.4 (`url_key`); D53
- **Acceptance criteria:**
  1. Given `https://github.com/Acme/Alpha` and repo `acme/alpha`, then the row's repo is `acme/alpha`.
  2. Given a personal-fork URL registered in `repo_aliases`, then it resolves to the org repo (I3 `test_I3_fork_alias`).

#### ING-018 Tolerant transport
- **Requirement:** The api shall accept CLI requests that carry both `X-API-Key` and `Authorization`, a doubled slash after the base URL, and a percent-encoded `X-Author-Identity`.
- **Priority:** MVP-M3
- **Source:** 05 §1.1, §1.2, §11
- **Acceptance criteria:**
  1. Given `POST //worker/metrics/upload` with both headers, then it is processed as normal.

#### ING-019 Metrics upload size limit
- **Requirement:** The api shall accept a metrics upload body of up to 64 MB and return 413 with `{"error": …}` above it.
- **Priority:** MVP-M3
- **Source:** owner decision 2026-10-28 (§26.7, resolves NC13); 05 §3; 03 §6
- **Acceptance criteria:**
  1. Given a 60 MB batch of 1,000 SessionEvents, when it is posted to `/worker/metrics/upload`, then the api returns 200 and stores every event.
  2. Given a 65 MB body, when it is posted, then the api returns 413 with a JSON `error` and writes no `raw_batches` row.

### 6.3 Interfaces and data

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `POST /worker/metrics/upload` | route | git-ai events (e=1–9) | 05 §3 |
| `POST /worker/logs/upload` | route | CLI logs and heartbeats | 05 §4 |
| `POST /v1/admin/raw/replay` | route | re-ingest archived batches | 09 §4.2 |
| `gitai_events_raw` (TTL 400 days), `fact_committed`, `fact_rewrite_committed`, `fact_checkpoint`, `fact_agent_usage`, `fact_token_usage`, `cli_logs` (TTL 30 days) | ClickHouse table | raw and typed events | 04 §3.1, §3.5; 09 §3.4 |
| `raw_batches`, Blob `raw/{org_id}/{kind}/…` | table, blob | durable copies (retention `retention_days.raw_uploads`, default 35); `held_for_person_id` and `held_until` mark held uploads of pending people | 09 §3.2, §3.6, §10 G36 item 10 |
| `client_installs` | table | coverage and client health | 04 §1.6 |
| `settings.prompt_exclusion_patterns` | setting | D25 exclusion list | 09 §5.1 |
| `decode_metrics_batch`, `normalize_repo_url`, `url_key` | TypeScript API | pinned decoder and URL rules | 09 §5.4 |

### 6.4 Open items
All open items in this section were decided by the owner on 2026-10-28 (§26.7, D55):
- `fact_committed` stores the index-0 `"all"` entry as its own row (`tool='all'`, `model=''`) carrying the commit totals; per-tool rows carry only AI counts (T16; M06 reads the `all` row).
- Service-key uploads take `person_id` from the event's `author` email (ING-016).
- Raw replay accepts an admin session or an API key with `admin:replay` (ADM-011, 09 §10 B2).
- Metrics upload body limit is 64 MB, the same as notes; 413 above it (ING-019).
- Exclusion patterns are case-insensitive globs, also matched through `repo_aliases`; sessions with no repo URL are kept (ING-011).

---

## 7. Transcripts and CAS (`TRN`)

Agent session transcripts reach the server only as SessionEvent (e=5) metrics events: one raw transcript line per event, secrets redacted on the device. They are stored in ClickHouse `fact_session_events`, de-duplicated, with prompts dropped for excluded repos, and are readable only by the session owner, org admins and platform superusers (D41, D63). The CAS and bundle endpoints are dormant in the client at the pinned commit and are implemented to contract at low priority. Sources: 01 F3; 03 §2 api `metrics`, `cas`, §4; 04 §1.3, §3.1; 05 §0 F2, §3.4 e=5/e=6, §6, §7; 09 §3.6, §4.2, §4.4 `Transcript`, §10 C2–C3, C5; D12, D25, D29, D41, D42.

### 7.2 Requirements

#### TRN-001 Transcript store
- **Requirement:** When a SessionEvent (e=5) is ingested, the api shall write one `fact_session_events` row with `session_id`, `external_session_id`, `parent_session_id`, `tool`, `repo_url`, `external_event_id`, `external_parent_event_id`, `external_tool_use_id`, `trace_id`, `event_ts`, `person_id` and `raw_json` (the transcript line).
- **Priority:** MVP-M3
- **Source:** 01 F3; 04 §3.1; 05 §3.4 e=5; 09 §10 C2
- **Acceptance criteria:**
  1. E2E: a scripted Claude Code session's transcript lines appear in `fact_session_events` with their `external_event_id` (06 M3).

#### TRN-002 Transcript de-duplication
- **Requirement:** The server shall keep one transcript row per `(org_id, session_id, event_key)`, where `event_key` is `external_event_id` or, when that is absent, `"h_" + event_hash`, however often the client re-sends it.
- **Priority:** MVP-M3
- **Source:** 01 F3; 04 §3.1 (`ReplacingMergeTree ORDER BY (org_id, session_id, external_event_id)`); 05 §3.4 e=5
- **Acceptance criteria:**
  1. Given the same SessionEvent sent 3 times, when queried with `FINAL`, then 1 row.
- **Errors and edge cases:** see ING-010 for `event_hash` (09 §10 G12).

#### TRN-003 Transcript read API
- **Requirement:** When a principal calls `GET /v1/sessions/{session_key}/transcript`, the api shall return a `Transcript` (`session_key`, `agent`, `repo_url`, `owner_person_id`, `events[{event_ts, external_event_id, kind, raw_json}]` ordered by `event_ts`), with `raw_json = null` for excluded repos.
- **Priority:** MVP-M3
- **Source:** 09 §4.2, §4.4; D25
- **Acceptance criteria:**
  1. Given alice owns session S, when she requests it, then 200 with all S's events.
  2. Given S belongs to an excluded repo, then each event's `raw_json` is null.
  3. Given an unknown session key, then 404.

#### TRN-004 Transcript access restricted to owner, org admins and platform superusers
- **Requirement:** If a principal other than the session owner, an org admin or a platform superuser (D63) requests a transcript, then the api shall return 403 `forbidden`, regardless of the `per_person_views` flag or the caller's manager role.
- **Priority:** MVP-M3
- **Source:** D41; 01 F3; 03 §4; 09 §5.2 `can_read_transcript`; 06 M3
- **Acceptance criteria:**
  1. Given bob (member, not owner), then 403 (06 M3).
  2. Given carol (manager) with the flag on, then 403.
  3. Given alice's session, when alice calls `GET /v1/sessions/{key}/transcript`, then it returns 200 with a `Transcript`.
  4. Given bob (member, not owner), when he calls it, then it returns 403 `forbidden`.
  5. Given bob is a manager and the flag is on, when he calls it, then it still returns 403.

#### TRN-005 Admin transcript reads are audited
- **Requirement:** When an org admin or platform superuser who is not the owner reads a transcript, the api shall write an `audit_log` row (actor, action `transcript.read`, target session key) before returning it.
- **Priority:** MVP-M3
- **Source:** D41; 03 §4; 06 M3
- **Acceptance criteria:**
  1. Given an admin read of alice's session, then exactly one new `audit_log` row names the admin and the session.

#### TRN-006 Session ownership
- **Requirement:** The server shall determine a session's owner as the person resolved for that session's events (`fact_session_events.person_id`, or the `note_sessions` human author when no event carries a person).
- **Priority:** MVP-M3
- **Source:** 09 §4.4 (`owner_person_id`), §10 C2
- **Acceptance criteria:**
  1. Given alice uploaded session S, then `Transcript.owner_person_id` = alice.

#### TRN-007 Transcript retention
- **Requirement:** Where `retention_days.transcripts` is set, the server shall delete transcript rows older than that many days, keeping all transcripts while the setting is null.
- **Priority:** MVP-M3 (setting), MVP-M8 (enforcement job)
- **Source:** D42; 06 M3; 09 §5.1 settings
- **Acceptance criteria:**
  1. Given `retention_days.transcripts = 1` and a 2-day-old transcript, when `retention_enforce` runs, then it is gone and newer ones remain (I5 `test_I5_retention`).

#### TRN-008 (merged into PRV-019)
No transcript text in logs: merged into PRV-019 to keep one normative statement per behaviour; this ID is retired.

#### TRN-009 CAS upload
- **Requirement:** When an authenticated principal with `cas:write` posts `{"objects":[{hash, content, metadata?}]}` (≤ 50 objects) to `POST /worker/cas/upload`, the api shall verify each `hash` equals SHA-256 hex of the RFC 8785 canonical JSON of `content`, store valid objects in Blob `cas/{org_id}/{hash[0:2]}/{hash}` with a `cas_objects` row, and return 200 `{results[{hash, status, error?}], success_count, failure_count}`.
- **Priority:** MVP-M3 (low priority; may slip to P2)
- **Source:** 05 §6; 04 §1.3; 09 §3.6, §10 C3; D29
- **Acceptance criteria:**
  1. Given one correct and one wrong-hash object, then 200 with statuses `ok` and `error`, `success_count = 1`, `failure_count = 1`.
  2. Given the same object uploaded twice, then one `cas_objects` row.

#### TRN-010 CAS read
- **Requirement:** When an authenticated principal calls `GET /worker/cas/?hashes=h1,h2` (≤ 100 hashes), the api shall return 200 `{results[{hash, status, content?, error?}], success_count, failure_count}`, or 404 when none exist.
- **Priority:** MVP-M3 (low priority)
- **Source:** 05 §6; 09 §10 F1
- **Acceptance criteria:**
  1. Given one stored and one unknown hash, then 200 with `status: "ok"` and content for the first and `status: "error"` for the second.
  2. Given only unknown hashes, then 404.

#### TRN-011 CAS and bundles require authentication
- **Requirement:** The api shall reject unauthenticated CAS and bundle requests with 401, deviating from 05's allowance for unauthenticated CAS uploads on custom base URLs.
- **Priority:** MVP-M3
- **Source:** 09 §10 C3; 03 §4
- **Acceptance criteria:**
  1. Given no credentials, when posting to `/worker/cas/upload`, then 401.

#### TRN-012 Bundles
- **Requirement:** When an authenticated principal posts `{title, data{prompts, files?}}` to `POST /api/bundles`, the api shall store it in the `cas` container under `bundles/{org_id}/{id}` and return 200 `{"success": true, "id", "url"}`.
- **Priority:** MVP-M3 (low priority; viewing is P2)
- **Source:** 05 §7; 09 §10 C3; D29
- **Acceptance criteria:**
  1. Given a valid bundle, then 200 with all three fields and the blob exists.
  2. Given `title: ""`, then 400 `{"error": …}`.

#### TRN-013 Normalized events via Cube are owner/admin only
- **Requirement:** The server shall return `public_v1_normalized_events` rows (transcript text through Cube) only for sessions owned by the caller, or to org admins and platform superusers (not analysts; D63).
- **Priority:** MVP-M7
- **Source:** 09 §10 C5; D41
- **Acceptance criteria:**
  1. Given bob's personal key, when he queries alice's session through `/api/cube/load`, then 0 rows (or 403).
  2. Given bob's personal key, when he queries `public_v1_normalized_events` for alice's session, then no rows are returned (or 403).
  3. Given alice's key, when she runs `git-ai analyze sessions next` on her own session, then her transcript is returned.

### 7.3 Interfaces and data

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `GET /v1/sessions/{session_key}/transcript` | route | transcript read (owner, org admin, platform superuser) | 09 §4.2, §4.4 |
| `POST /worker/cas/upload`, `GET /worker/cas/?hashes=` | route | CAS (dormant) | 05 §6 |
| `POST /api/bundles` | route | bundles (dormant) | 05 §7 |
| `fact_session_events` | ClickHouse table | transcript store | 04 §3.1; 09 §10 C2 |
| `cas_objects`, Blob `cas/…`, `cas/bundles/…` | table, blob | CAS and bundles | 04 §1.3; 09 §3.6, §10 C3 |
| `/sessions/[key]` (under `/o/{slug}/`, ORG-015) | web page | transcript view | 09 §4.3 |

### 7.4 Open items
- Decided (owner, 2026-10-29, §26.7): transcripts are kept (`retention_days.transcripts = null`); admins can set a period later.
- Decided (owner, 2026-10-28, §26.7): a bundle's `url` is `{PUBLIC_BASE_URL}/bundles/{id}`, which returns 404 until the P2 viewer exists.

---

## 8. OpenTelemetry ingest (`OTL`)

A stock OpenTelemetry Collector (contrib) receives OTLP from Claude Code and any other developer AI tool, authenticates it, stamps the org, routes it by `service.name`, keeps only allow-listed attributes for onboarded tools, and writes to ClickHouse. Tools not yet onboarded are kept unfiltered in an admin-only quarantine and replayed through their allow-list on onboarding. Materialized views project the Claude Code data into fact tables. Per-user tokens issued by the api replace the shared collector token. Sources: 01 F7, F15; 03 §1 routing, §2 OTel Collector, §3.9, §4; 04 §1.6 `otel_sources`, §3.4; 09 §3.4, §4.2, §6.2, §7, §10 B5, F1, F2; D3, D11, D12, D13, D19, D23, D34, D51.

### 8.1 Behaviour

1. Claude Code (configured by managed settings, CMP-009) sends OTLP to `{PUBLIC_BASE_URL}/v1/otlp/*` with an `Authorization` header produced by the OTel helper through `otelHeadersHelper`. During the pilot a shared token may be used.
2. By default the api's OTLP proxy validates the token and forwards the request to the collector with the token's identity (OTL-020); with the proxy off, the collector validates the token itself (`oidc` extension against the api's JWKS, or the shared token, OTL-021). The collector takes the user from the token, stamps `org_id`, routes by `service.name`: onboarded sources pass their allow-list into `otel_logs`, `otel_metrics_*`, `otel_traces`; everything else goes unfiltered into `otel_quarantine`.
3. Materialized views fill `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time` and `fact_cc_api_errors`.
4. An hourly job discovers new `service.name` values in quarantine and registers them as `pending` sources. When an admin onboards a source, a replay job moves its quarantined history through the allow-list into the main tables.

### 8.2 Requirements

#### OTL-001 OTLP receiver behind the public origin
- **Requirement:** The ingress shall route `/v1/otlp/*` to the api's OTLP proxy (default, OTL-020) or, with the proxy off, to the OTel Collector (OTL-021); the collector accepts OTLP over HTTP (and gRPC inside the cluster) for metrics, logs and traces.
- **Priority:** MVP-M3
- **Source:** 03 §1 routing, §2 OTel Collector; 01 F7
- **Acceptance criteria:**
  1. Given a recorded Claude Code OTLP/HTTP payload with a valid token, when posted to `{PUBLIC_BASE_URL}/v1/otlp/v1/metrics`, then the collector returns 2xx.

#### OTL-002 Collector authentication
- **Requirement:** The collector shall reject OTLP requests without a valid bearer token, accepting only `OTEL_PROXY_TOKEN` where `OTEL_AUTHENTICATOR=proxy` (the default; the api validates the per-user token, OTL-020), a per-user JWT issued by the api (validated against `/.well-known/jwks.json`) where it is `oidc`, or the pilot `OTEL_SHARED_TOKEN` where it is `shared`.
- **Priority:** MVP-M3
- **Source:** D19, D51; 03 §2; 09 §7, §10 F2
- **Acceptance criteria:**
  1. Given no token, then 401 and no rows.
  2. Given an expired JWT, then 401.
  3. Given the shared token in `shared` mode, then accepted.

#### OTL-003 Identity from the token
- **Requirement:** When an OTLP request carries a per-user JWT, the collector shall set the record's user identity from the token's email claim (passed by the api proxy in `X-Gitai-Subject`, or read from the token in `oidc` mode), overriding any `user.email` attribute the client sent.
- **Priority:** MVP-M3 (prototype and record the result), MVP-M8 (rollout)
- **Source:** D51; 03 §2, §3.9; 06 M3 "Resolve (D51)"
- **Acceptance criteria:**
  1. Given alice's token and a payload claiming `user.email = bob@…`, then stored rows carry alice's email.
  2. The M3 prototype result (whether the collector copies the proxy's `X-Gitai-Subject` header onto records, and whether it can stamp identity from claims in `oidc` mode) is recorded in 02.
- **Errors and edge cases:** with the shared token (email `shared`), the client's `user.email` is used (pilot only).

#### OTL-004 OTel token issuance
- **Requirement:** When the OTel helper calls `POST /v1/otel/token` with a valid git-ai OAuth bearer token (client `gitai-otel-helper` or `git-ai-cli`), the api shall return `{token, expires_at}` where `token` is an RS256 JWT with the person's email and a lifetime of `OTEL_TOKEN_TTL_SECONDS` (default 3600).
- **Priority:** MVP-M3 (prototype), MVP-M8 (rollout)
- **Source:** D51; 09 §4.2, §7, §10 B5
- **Acceptance criteria:**
  1. Given alice's bearer, then 200; the JWT's header `kid` is in the JWKS and its `exp - iat = 3600`.
  2. Given no bearer, then 401.
- **Errors and edge cases:** at most 120 tokens per person per hour; above that the api returns 429 (owner decision, §26.7).

#### OTL-005 Signing keys and discovery
- **Requirement:** The api shall publish the public keys of `signing_keys` (non-retired and recently retired) at `GET /.well-known/jwks.json` and an OIDC discovery document at `GET /.well-known/openid-configuration`, without authentication, and never store private keys in the database.
- **Priority:** MVP-M3
- **Source:** 09 §3.2 `signing_keys`, §4.2, §10 F1; 03 §1 routing
- **Acceptance criteria:**
  1. `GET /.well-known/jwks.json` returns a JWKS containing the active `kid`.
  2. `GET /.well-known/openid-configuration` returns `issuer` = `PUBLIC_BASE_URL` and `jwks_uri` pointing to the JWKS.
- **Errors and edge cases:** the signing key is rotated manually once a year and at once on suspected compromise (runbook `rotate-otel-signing-key.md`, T43); a retired key stays in JWKS for 2 h (owner decision, §26.7).

#### OTL-006 OTel helper
- **Requirement:** The project shall provide an OTel helper (`tools/otel-helper`) that signs the user in once, caches the refresh token in the OS keychain, and on each invocation prints an `Authorization: Bearer <otel JWT>` header for Claude Code's `otelHeadersHelper`.
- **Priority:** MVP-M3 (prototype), MVP-M8 (rollout via MDM)
- **Source:** D51; 03 §3.9; 09 §2
- **Acceptance criteria:**
  1. Given a signed-in helper, when invoked, then it prints a header whose token the OTLP ingest path accepts (the api proxy by default), without prompting.
  2. Given the cached token is near expiry, then the helper fetches a new one.

#### OTL-019 Helper binary downloads
- **Requirement:** The api shall serve published `gitai-otel-helper` binaries and their `SHA256SUMS` from Blob container `downloads` at `GET /downloads/gitai-otel-helper/{version}/{file}`, without authentication.
- **Priority:** MVP-M8
- **Source:** owner decision 2026-10-28 (§26.7, resolves OQ6); D51; 09 §10 G27
- **Acceptance criteria:**
  1. Given version `v0.1.0` published with `SHA256SUMS` and a macOS binary, when an installer downloads both, then the binary's SHA-256 matches its `SHA256SUMS` line and the response needs no credentials.
  2. Given an unknown version or a file not listed in that version's `SHA256SUMS`, when requested, then the api returns 404 `{"error": "not found"}`.
  3. Given a path with `..` or `/` inside `{file}`, when requested, then the api returns 404 without touching Blob.

#### OTL-020 OTLP ingest proxy
- **Requirement:** While `OTEL_AUTHENTICATOR=proxy` (the default), when a request arrives at `POST /v1/otlp/v1/{metrics,logs,traces}`, the api shall validate its bearer as an OTel JWT it issued, remove every `X-Gitai-*` header the client sent, and forward the body, `Content-Type` and `Content-Encoding` unchanged to `{OTEL_COLLECTOR_URL}/v1/{signal}` with `Authorization: Bearer <OTEL_PROXY_TOKEN>` and `X-Gitai-Subject` set to the token's email (omitted for the shared token), returning the collector's response (owner decision, §26.7).
- **Priority:** MVP-M3
- **Source:** D51, D62; 09 §10 G33
- **Acceptance criteria:**
  1. Given alice's OTel token and a payload claiming `user.email = bob@example.com`, when posted to `/v1/otlp/v1/metrics`, then 2xx and the stored rows carry alice's email.
  2. Given alice's token and a client-sent header `X-Gitai-Subject: bob@example.com`, then the stored rows carry alice's email.
  3. Given no token, an expired token or a git-ai OAuth access token, then 401 and nothing is forwarded.
  4. Given a request to the collector's OTLP port from inside the cluster without the proxy token, then 401 and no rows.
  5. Given the collector is down, then 503 with `Retry-After`.
- **Errors and edge cases:** bodies over 16 MB get 413; the upstream timeout is 10 s. The api logs person id, signal, size and status, never the token or the payload. OTLP is not archived to `raw/`, except held uploads of pending people (ORG-021). The pilot shared token is, in `proxy` and `oidc` mode, a JWT minted with `mint-otel-token --shared`; while more than one org exists the proxy rejects it with 401 `shared_token_single_org` (09 §10 G36 item 15).

#### OTL-021 OTLP ingest mode switch
- **Requirement:** The deployment shall select the OTLP ingest mode with `OTEL_AUTHENTICATOR` (`proxy` default, `oidc` or `shared`), set once for the api, the collector and the ingress: in `proxy` the ingress routes `/v1/otlp/*` to the api and the collector accepts only `OTEL_PROXY_TOKEN`; in `oidc` or `shared` the ingress routes `/v1/otlp/*` to the collector (OTL-002, OTL-003) and the api answers 404 on those paths.
- **Priority:** MVP-M3
- **Source:** D62; 09 §10 G33, §10 G36 items 15, 16
- **Acceptance criteria:**
  1. Given the Helm chart rendered with default values, then the `/v1/otlp` route targets the api and a NetworkPolicy admits only api pods to the collector's OTLP ports; rendered with `otel.authenticator=oidc`, the route targets the collector with the prefix stripped.
  2. Given the stack started with `OTEL_AUTHENTICATOR=oidc`, when the T18 and T19 OTel e2e tests run, then they pass (I6).
- **Errors and edge cases:** changing the mode is a redeploy, not an admin setting, because it changes ingress routing. The client configuration is the same in every mode.

#### OTL-007 Org stamping
- **Requirement:** The collector shall stamp every record with resource attribute `gitai.org_id`: the org passed by the OTLP proxy (ORG-014), or `ORG_ID` in `oidc` and `shared` mode, which are allowed only while one org exists.
- **Priority:** MVP-M3
- **Source:** 03 §2 (`resource` processor); D63; 09 §10 G34 item 12
- **Acceptance criteria:**
  1. Given one org and any accepted record, then the stored row has `gitai.org_id` = `ORG_ID`.
  2. Given two orgs, then each record carries the sender's home org (ORG-014).

#### OTL-008 Routing by service name
- **Requirement:** The collector shall route records whose `service.name` belongs to an onboarded source through that source's attribute allow-list into the main `otel_*` tables, and route every other source's records unfiltered into the `otel_quarantine` database.
- **Priority:** MVP-M3
- **Source:** D34; 03 §2; 04 §3.4
- **Acceptance criteria:**
  1. Given a payload from an unknown `service.name` (metrics, logs and traces, with prompt attributes), then it lands unfiltered in `otel_quarantine` and creates no `fact_*` rows (06 M3).
  2. Given a Claude Code payload, then it lands in the main tables.

#### OTL-009 Allow-list strips content
- **Requirement:** For onboarded sources the collector shall drop every attribute not on the source's allow-list, including prompt, response, raw body and tool-content attributes, even if the client enabled content logging.
- **Priority:** MVP-M3
- **Source:** D12, D34; 03 §2 Collector, §4; 01 F7; 06 M3
- **Acceptance criteria:**
  1. Given a Claude Code payload with a `prompt` attribute, then the stored row has no `prompt` attribute (06 M3).
  2. Given a Claude Code payload with `OTEL_LOG_ASSISTANT_RESPONSES`-style response and tool-content attributes, when ingested, then none of them is present in `otel_logs`.

#### OTL-010 Quarantine access
- **Requirement:** The server shall make `otel_quarantine` readable only by an admin-only ClickHouse role, with no grant to the Cube or api ClickHouse users, so that nothing in quarantine reaches Cube or dashboards. On Azure, where operator-defined ClickHouse users can't hold SQL roles, the worker's user `gitai_worker` (which runs the admin-triggered replay and the retention and erasure jobs, and is used by the OTel Collector) and the migrate Job's user `gitai_admin` are the only users with access to `otel_quarantine` (09 §10 G50 item 2).
- **Priority:** MVP-M3
- **Source:** D34; 04 §3.4; 03 §4; 06 M3; 09 §10 G50, G51
- **Acceptance criteria:**
  1. Given the Cube ClickHouse user, when it selects from `otel_quarantine.otel_logs`, then ClickHouse denies access (06 M3).
  2. Given the Cube ClickHouse user, when it runs `SELECT 1 FROM otel_quarantine.otel_logs LIMIT 1`, then ClickHouse returns an access-denied error.
  3. Given the api ClickHouse user, when it runs the same, then it is denied.
  4. Given the Helm chart's `ClickHouseInstallation`, when its users are inspected, then only `gitai_worker` has grants on `otel_quarantine`, and `gitai_admin` (access management) and its password secret `clickhouse-admin-password` are referenced only by the migrate Job and by the ClickHouse pod's own secret mount (`gitai-kv-clickhouse`, synced to `gitai-clickhouse-users`) (09 §10 G50 item 2, G51).

#### OTL-011 OTel TTL
- **Requirement:** The server shall keep raw OTel rows (main and quarantine) for 90 days.
- **Priority:** MVP-M3
- **Source:** D23, D34; 04 §3.4
- **Acceptance criteria:**
  1. `SHOW CREATE TABLE` for each `otel_*` table in both databases shows a 90-day TTL.

#### OTL-012 Claude Code fact projections
- **Requirement:** The server shall project Claude Code OTel data through materialized views into `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time` and `fact_cc_api_errors`, selecting by `ServiceName`.
- **Priority:** MVP-M3
- **Source:** 04 §3.4; 03 §3.9; 09 §3.4
- **Acceptance criteria:**
  1. Given a recorded Claude Code session payload, then rows appear in `fact_edit_decisions` and `fact_cc_cost` (06 M3).

#### OTL-013 Source discovery
- **Requirement:** The worker shall run `otel_source_discovery` every hour and create an `otel_sources` row with `status = 'pending'` and `first_seen_at` for each `service.name` seen in quarantine that has no row.
- **Priority:** MVP-M3
- **Source:** 04 §1.6; 09 §6.2, §6.4
- **Acceptance criteria:**
  1. Given quarantine rows for `codex-cli`, when the job runs, then `otel_sources` has `codex-cli` with status `pending`.

#### OTL-014 Onboarding and quarantine replay
- **Requirement:** When a platform superuser or operator onboards a source (`POST /v1/platform/otel-sources/{service_name}/onboard` with its allow-list, person attribute and cost source), the server shall set it `onboarded` and run `otel_quarantine_replay {service_name}`, which copies that source's quarantined rows into the main tables with non-allow-listed attributes removed, deletes the replayed rows from quarantine and sets `replayed_at`.
- **Priority:** MVP-M3
- **Source:** D34; 04 §3.4; 09 §6.2, §10 G36 item 12
- **Acceptance criteria:**
  1. Given quarantined history for a tool, when it is onboarded, then its history appears in the main tables without non-allow-listed attributes and no longer in quarantine (06 M3).
  2. Given the job runs twice, then the main tables contain each record once.
- **Errors and edge cases:** the collector routing for a newly onboarded tool is a config change plus deploy (04 §3.4); the job may run before that deploy.

#### OTL-015 One cost source per agent
- **Requirement:** The server shall record a `cost_source` of `otel` or `gitai_token_usage` on each `otel_sources` row, with `otel` for Claude Code.
- **Priority:** MVP-M3
- **Source:** D11, D34; 04 §1.6, §3.1
- **Acceptance criteria:**
  1. Given the seed data, then the Claude Code source has `cost_source = 'otel'`.

#### OTL-016 Traces for a pilot group only
- **Requirement:** The server shall accept traces from any authenticated client, while the client configuration enables trace export only for the pilot group.
- **Priority:** MVP-M3
- **Source:** D13; 01 F7
- **Acceptance criteria:**
  1. The default managed-settings template (CMP-009) has trace export disabled; the pilot variant enables it.

#### OTL-017 Session join keys
- **Requirement:** The server shall join OTel data to git-ai data on OTel `session.id` = git-ai `external_session_id` (or the derived `"s_" + sha256("claude:" + session.id)[0:14]` = `session_id`), on person by email, and on repo by `vcs.repository.url.full`.
- **Priority:** MVP-M3
- **Source:** 01 F7; 03 §3.9; 05 §0 F2
- **Acceptance criteria:**
  1. Given the same Claude Code session in both sources, then a join on these keys links them.
  2. The M3 answer to "does OTel `session.id` equal `external_session_id`?" is recorded in 02.
- **Errors and edge cases:** if they differ, fall back to joining on (person, repo, time window) (06 Known risks).

#### OTL-018 Other agents' OTel and Copilot metrics (Phase 2)
- **Requirement:** Where a further agent is onboarded in Phase 2 (Codex CLI, Gemini CLI and others), the server shall map its allow-listed OTel data into the same fact tables as Claude Code with its own identity mapping and cost source, taking GitHub Copilot usage from GitHub's Copilot metrics API rather than OTel.
- **Priority:** P2
- **Source:** 01 F15; 06 Phase 2 ("Other agent OTel sources"); D34
- **Acceptance criteria:**
  1. Given Codex CLI onboarded with an allow-list and identity mapping, when its quarantined history is replayed (OTL-014), then its rows appear in `fact_*` tables with the right person and agent.
  2. Given the Copilot metrics API returns usage for a day, when the import runs, then team-level Copilot usage for that day is queryable in Cube.
- **Errors and edge cases:** [NEEDS CLARIFICATION: the Copilot metrics import job, its table and its schedule are not specified. Blocks P2.]

### 8.3 Interfaces and data

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `/v1/otlp/*` | route (api OTLP proxy by default; the collector in `oidc` and `shared` mode) | OTLP ingest | 03 §1 routing; 09 §10 G33, G36 item 15 |
| `POST /v1/otel/token`, `GET /.well-known/jwks.json`, `GET /.well-known/openid-configuration` | route | per-user OTel tokens | 09 §4.2, §10 F1 |
| `GET /v1/platform/otel-sources`, `POST /v1/platform/otel-sources/{service_name}/onboard` | route | list and onboard sources (platform action) | 09 §4.2, §10 G36 item 12 |
| `otel_logs`, `otel_metrics_sum`, `otel_metrics_gauge`, `otel_metrics_histogram`, `otel_traces`; `otel_quarantine.*` | ClickHouse table | raw OTel | 04 §3.4 |
| `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors` | ClickHouse MV | Claude Code projections | 04 §3.4 |
| `otel_sources`, `signing_keys` | table | onboarding state, JWT keys | 04 §1.6; 09 §3.2 |
| `otel_source_discovery` (hourly), `otel_quarantine_replay` | job | discovery, replay | 09 §6.2 |
| `OTEL_AUTHENTICATOR`, `OTEL_SHARED_TOKEN`, `OTEL_JWT_PRIVATE_KEY_PATH`, `OTEL_TOKEN_TTL_SECONDS`, `OTEL_PROXY_TOKEN`, `OTEL_COLLECTOR_URL` | env | OTLP ingest mode and auth | 09 §7, §10 F2, G33 |
| `deploy/otel-collector/`, `tools/otel-helper/` | config, tool | collector config, helper | 09 §2 |

### 8.4 Open items
- Decided (owner, 2026-10-30, §26.7, D62): the api proxies OTLP by default and passes the identity to the collector (OTL-020, OTL-021); whether the collector copies it onto records is checked in M3 (VQ2).
- Whether Claude Code's OTel `session.id` equals the hook `session_id` is checked in M3 (VQ1, §26.2).

Decided by the owner on 2026-10-28 (§26.7, D56):
- The helper signs in with this server's OAuth and exchanges the token at `/v1/otel/token` (09 §10 G16), not with Entra directly.
- The OTel signing key is rotated manually once a year and on suspected compromise (OTL-005).
- The quarantine keeps unvetted tools' data unfiltered, admin-only, as D34 decided; its retention period is decided with the other retention periods (§21).
- `/v1/otel/token` allows 120 tokens per person per hour.
- Helper binaries are served from Blob container `downloads` (OTL-019).

---

## 9. Client compatibility, releases and configuration (`CMP`)

The server must work with the **stock, unmodified** git-ai CLI at the pinned commit `cb36be43183841dfb378921eeb167469732667ce` (crate 1.7.7). It controls which client version developers run by serving `/worker/releases` with only the pinned version, provides client configuration templates (git-ai `config.json`, Claude Code managed settings), uses the pinned crate for parsing and decoding, and runs a weekly job that tests upstream HEAD against the contract. Sources: 01 F11; 02 D1, D7, D16, D28, D50; 03 §2 api `releases`; 05 §0 F1, F7, §1, §9, §11; 06 M0, M3, M8, ground rules; 09 §1, §2, §4.1, §7, §10 C4, F3, F4.

### 9.2 Requirements

#### CMP-001 Wire compatibility with the stock CLI
- **Requirement:** The server shall implement every CLI-facing endpoint in 05 §11 with exactly the request fields, response fields, status codes and status semantics given in 05, so that the unmodified CLI at the pinned commit works against it.
- **Priority:** MVP-M1 to M8 (per endpoint)
- **Source:** D1; 05 §11; 06 ground rule 1; 09 §4.1
- **Acceptance criteria:**
  1. One contract test per 05 endpoint asserts the documented status-code handling (06 Test strategy).
  2. Every CLI-facing endpoint has an e2e test that runs the pinned `git-ai` binary against the stack.

#### CMP-002 Required JSON fields on 200
- **Requirement:** The api shall include every field that 05 marks required in each 200 response of a CLI-facing endpoint.
- **Priority:** MVP-M1
- **Source:** 05 §1.3, §11 ("server-side musts")
- **Acceptance criteria:**
  1. Contract tests deserialize every 200 body with the pinned crate's response types without error.

#### CMP-003 CLI error body
- **Requirement:** The api shall return non-2xx responses on `/worker/*` and `/api/*` with body `{"error": "<message>", "details"?: …}`, except where 05 prescribes another shape (OAuth errors `{"error", "error_description"?}`; notes 404 `{"notes":{}}`).
- **Priority:** MVP-M1
- **Source:** 05 §1.3, §2.2; 09 §10 C4
- **Acceptance criteria:**
  1. Given a bad API key on `/worker/metrics/upload`, then 401 with a JSON body whose `error` is a string.

#### CMP-004 Release channel list
- **Requirement:** When any client calls `GET /worker/releases`, the api shall return 200 `{"channels":{"latest","next","enterprise-latest","enterprise-next"}}` where every channel has `version` = `GITAI_PINNED_VERSION` and `checksum` = SHA-256 hex of that channel's `SHA256SUMS` file, without requiring authentication.
- **Priority:** MVP-M8 (05 lists it as MVP; built with T20)
- **Source:** D50; 05 §0 F7, §9; 09 §4.2, §7
- **Acceptance criteria:**
  1. Given `GITAI_PINNED_VERSION=v1.7.7`, then every channel reports `v1.7.7`.
  2. The response parses with the pinned client's types; the request needs no credentials.
  3. From a laptop, the daemon's update check against the stack offers only the pinned version (I6).

#### CMP-005 Release downloads
- **Requirement:** When a client calls `GET /worker/releases/{channel}/download/{SHA256SUMS|install.sh|install.ps1}`, the api shall return the file with 200, where `SHA256SUMS` lists `<sha256>␣␣<filename>` lines whose hashes match the served `install.sh` and `install.ps1`.
- **Priority:** MVP-M8
- **Source:** 05 §9; D50
- **Acceptance criteria:**
  1. SHA-256 of the served `SHA256SUMS` equals `channels[channel].checksum`, and SHA-256 of `install.sh` equals its line in `SHA256SUMS`.
  2. Given an unknown file name, then 404.
- **Errors and edge cases:** the served installer installs `GIT_AI_RELEASE_TAG` (= the pinned tag); files live in `deploy/client-config/releases/` and are built into the api image (09 §10 F3).

#### CMP-006 HTTPS everywhere
- **Requirement:** The server shall be reachable only over HTTPS, including in dev (mkcert CA via Caddy) and in e2e containers that trust that CA.
- **Priority:** MVP-M0
- **Source:** D28; 05 §0 F1 (OAuth panics on non-HTTPS); 06 M0; 03 §4
- **Acceptance criteria:**
  1. E2E: `git-ai login` against `https://gitai.localtest.me` succeeds in the test containers.

#### CMP-007 Pinned upstream for parsing and decoding
- **Requirement:** The server shall parse notes and decode metrics only through the git-ai crate pinned at commit `cb36be43183841dfb378921eeb167469732667ce`, and run reconciliation only through the pinned `git-ai` binary (`GITAI_BIN`), never through re-implemented logic.
- **Priority:** MVP-M0
- **Source:** D7, D16; 09 §1, §5.4; 06 ground rule 2
- **Acceptance criteria:**
  1. `server/packages/native/Cargo.toml` references the git-ai crate with that `rev`; `parseNote` and `decodeMetricsBatch` in `@gitai/compat` call upstream types through `@gitai/native`.
  2. The worker image contains the pinned binary and `GITAI_BIN` points to it.

#### CMP-008 git-ai client config template
- **Requirement:** The project shall provide a git-ai `~/.git-ai/config.json` template in `deploy/client-config/` setting `api_base_url` to the server's HTTPS origin and `notes_backend.kind` to `http`, with no API key.
- **Priority:** MVP-M3
- **Source:** 06 M3, M8; 01 F11; 05 §0 F1; D6, D28
- **Acceptance criteria:**
  1. Given a fresh `HOME` with the template and `git-ai login`, then notes upload over http and metrics reach the server (I1).
  2. The template contains no `api_key` (D28: no shared key on laptops).

#### CMP-009 Claude Code managed-settings template
- **Requirement:** The project shall provide a Claude Code `managed-settings.json` template whose `env` block sets `CLAUDE_CODE_ENABLE_TELEMETRY=1`, the OTLP endpoint and protocol, `OTEL_METRICS_INCLUDE_REPOSITORY=true`, the exporters, the `otelHeadersHelper` (or the pilot auth header), and sets `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES` and `OTEL_LOG_TOOL_CONTENT` to `0` or leaves them unset.
- **Priority:** MVP-M3
- **Source:** 01 F7; 06 M3; D12, D13, D51
- **Acceptance criteria:**
  1. A test parses the template and asserts each listed key and that no content flag is enabled.

#### CMP-010 Pinned installs
- **Requirement:** The rollout kit shall install git-ai with `GIT_AI_RELEASE_TAG` set to the pinned tag and configure `~/.git-ai/config.json` per CMP-008.
- **Priority:** MVP-M8
- **Source:** D50, D28; 05 §0 F7 (install.sh order: `PINNED_VERSION`, `GIT_AI_RELEASE_TAG`, latest); 06 M8
- **Acceptance criteria:**
  1. On a clean machine, the MDM script installs exactly `GITAI_PINNED_VERSION` (I6 step 3).

#### CMP-011 Upstream drift job
- **Requirement:** A weekly CI job (`upstream-drift.yml`) shall build upstream git-ai HEAD, regenerate metrics fixtures with it, run the contract tests and e2e `contract` marker against the stack with that client binary (`E2E_CLIENT_GITAI_BIN`), and open an issue when they fail.
- **Priority:** MVP-M0 (job), runs weekly from then on
- **Source:** D50; 06 M0; 09 §2, §10 F4; 06 M0, Known risks
- **Acceptance criteria:**
  1. A manual trigger against the pinned commit passes; a deliberately broken decoder fixture makes it fail and open an issue (I6 step 6).
  2. Given the workflow is triggered manually, when it runs, then it builds upstream HEAD and runs the contract-marked tests.
  3. Given a contract test fails against HEAD, when the job ends, then an issue is opened with the failing tests.
- **Errors and edge cases:** a failure against upstream HEAD is information, not a release blocker; a failure against the pinned commit is a blocker.

#### CMP-012 UNVERIFIED client behaviour is recorded, not papered over
- **Requirement:** If an item marked UNVERIFIED in 05 is found false during the build, then the finding shall be recorded in 02 and the build stopped for that item until the contract is updated.
- **Priority:** MVP (all milestones)
- **Source:** 06 ground rule 5
- **Acceptance criteria:**
  1. Every checkpoint report lists the UNVERIFIED items it exercised and their outcome.

#### CMP-013 Verified client behaviours are honoured
- **Requirement:** The server shall rely on these verified client behaviours (05 §0 F7) and not on alternatives: every non-merge commit gets a note (human-only included); clean merge commits get no note; Committed (e=1) is skipped for merge, large and rewritten commits; Checkpoint line counts are deltas; updates come from `{api_base_url}/worker/releases`; `git-ai analyze` sends only `x-api-key`.
- **Priority:** MVP-M2 to M7
- **Source:** 05 §0 F7; D37, D38, D39, D48, D50
- **Acceptance criteria:**
  1. No metric uses Committed events as the source of % AI (D37); the tracking signal is note existence (D38).
  2. Contract tests reproduce each listed behaviour with the pinned binary.

#### CMP-014 Client retry behaviour is respected
- **Requirement:** The server shall treat every CLI upload endpoint as receiving retries of identical content (metrics retried up to 6 times over about 1.9 days: 300 s, 1,800 s, 7,200 s, 21,600 s, 43,200 s, 86,400 s; notes retried on every error with whole-batch resend; logs re-queued in memory) and produce the same stored state however many times a batch arrives.
- **Priority:** MVP-M2, M3
- **Source:** 05 §3.5, §4, §5.1; 03 §3.2
- **Acceptance criteria:**
  1. For each upload endpoint, an idempotency test posts the same batch 3 times and asserts unchanged final state after the first.

#### CMP-015 (merged into PLT-013 and PLT-014)
Configuration surface: merged into PLT-013 (configuration from the environment) and PLT-014 (no secrets in git) to keep one normative statement per behaviour; this ID is retired.

### 9.3 Interfaces and data

| Name | Kind | Purpose | Contract reference |
|---|---|---|---|
| `GET /worker/releases`, `GET /worker/releases/{channel}/download/{file}` | route | pinned client version | 05 §9; 09 §4.2 |
| `deploy/client-config/` (git-ai config, managed settings, `releases/`) | files | client configuration and installer | 09 §2, §10 F3 |
| `.github/workflows/upstream-drift.yml`, `scripts/drift/` | CI | weekly drift check | 09 §2, §10 A6 |
| `gen-metrics-fixtures --out <dir>` | tool | fixtures from the pinned encoder | 09 §8.4, §10 F4 |
| `GITAI_PINNED_VERSION`, `GITAI_BIN`, `PUBLIC_BASE_URL` | env | version pin, binary, origin | 09 §7 |

### 9.4 Open items
Decided by the owner on 2026-10-28 (§26.7, D56):
- `/worker/releases` returns the pinned version on all four channels, so any `update_channel` resolves.
- The served install script downloads the CLI from upstream's GitHub release, verified by the checksums pinned in the script; if that release disappears, the runbook `mirror-gitai-release.md` (T43) mirrors it into the `downloads` container and re-points the script.
- The client config template sets `disable_version_checks` and `disable_auto_updates` to `false` explicitly, so the binary's built-in default doesn't matter (CMP-008).

---

## 10. GitHub integration (`GH`)

The server connects to GitHub through a GitHub App (GitHub only for the MVP, D21). GitHub sends webhooks for pushes, pull requests, reviews, review comments and threads, CI and deployments; the api verifies and stores each delivery and enqueues jobs, and the worker normalizes the payloads into Postgres, keeps a bare mirror of every repo, backfills 18 months of history on install, and links GitHub logins to people. Its output (repos, mirrors, pushes, PRs, reviews, comments, checks, deployments, identity links, repo aliases) feeds landed attribution (§11), reconciliation (§12), the funnel (§13), production marking (§14) and the analytics facts (§15). Sources: 01 F5, F16; 02 D21, D30, D31, D32, D45, D49, D53; 03 §3.3, §4; 04 §1.1, §1.4, §1.5; 06 M4; 09 §4.2, §5.7, §5.8, §6.2–§6.4, §10.

### 10.1 Behaviour
1. An org owner installs the GitHub App on the organisation. GitHub sends `installation` / `installation_repositories`; the api upserts the installation and its repos and enqueues `repo_sync` for each repo.
2. `repo_sync` creates or updates a bare mirror under `MIRROR_ROOT`, records repo aliases (forks, redirects), and after the first successful sync enqueues `github_backfill` and a backfill `landed_scan`.
3. From then on every subscribed event arrives at `POST /hooks/github`. The api verifies the HMAC, stores the delivery once (keyed by `X-GitHub-Delivery`), enqueues the mapped job and returns 202. It never calls GitHub inline.
4. Worker jobs normalize each payload with the shared normalization functions (the same functions the backfill uses), then trigger downstream jobs: `landed_scan` for default-branch pushes, `pr_snapshot` / `reconcile_sync` / `reconcile_merge` / `pr_final` for PR lifecycle events, `comment_attribution` for review comments, `production_mark` for production deployments.
5. `identity_sync` (daily, and on membership events) links GitHub logins to people: SAML external identities at org level, then enterprise level, then commit-email correlation; people can also link their own GitHub account from the dashboard. Unresolved logins go to an admin queue.

### 10.2 Requirements

#### GH-001 GitHub is the only git host
- **Requirement:** The server shall integrate with git hosting exclusively through a GitHub App in the MVP; other git hosts are out of scope until P2.
- **Priority:** MVP-M4 (other hosts: P2, F14)
- **Source:** D21; 01 F14; 06 M4
- **Acceptance criteria:**
  1. Given the MVP build, when the list of webhook endpoints is inspected, then the only git-host webhook route is `POST /hooks/github`.
  2. Given a `git_installations` row, when it is created by the MVP, then its `provider` is `github`.

#### GH-002 GitHub App permissions
- **Requirement:** The GitHub App shall request read-only permissions for Metadata, Contents, Pull requests, Checks, Actions, Commit statuses, Deployments and organization Members, and no write permission in the MVP.
- **Priority:** MVP-M4 (Checks: write is P2 only, F12)
- **Source:** 03 §3.3 "GitHub App configuration"; 09 §10 A6 (`deploy/github-app/`)
- **Acceptance criteria:**
  1. Given the App manifest in `deploy/github-app/`, when its permissions are read, then exactly the eight permissions above are present, each at `read`.
  2. Given the MVP manifest, when it is searched for `write`, then no permission has write access.

#### GH-003 Webhook subscriptions
- **Requirement:** The GitHub App shall subscribe to the events `push`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `check_suite`, `check_run`, `workflow_run`, `deployment`, `deployment_status`, `installation`, `installation_repositories`, `repository`, `organization` and `member`.
- **Priority:** MVP-M4
- **Source:** 03 §3.3; 01 F5; D30
- **Acceptance criteria:**
  1. Given the App manifest, when its event list is read, then it contains exactly the 14 events above other than `installation` (GitHub sends `installation` to every App and a manifest cannot list it).
  2. Given the App is installed, when `installation.created` is delivered, then it is accepted and processed (GH-009).

#### GH-004 Webhook signature verification
- **Requirement:** If a request to `POST /hooks/github` has a missing or invalid `X-Hub-Signature-256` HMAC (computed with `GITHUB_WEBHOOK_SECRET`), then the api shall reject it with 401 and neither store the delivery nor enqueue a job.
- **Priority:** MVP-M4
- **Source:** 03 §2 `hooks`, §4; 09 §6.3
- **Acceptance criteria:**
  1. Given a fixture payload signed with the wrong secret, when it is posted, then the response is 401, `webhook_deliveries` has no row for its delivery id, and `jobs` has no new row.
  2. Given the same payload correctly signed, when it is posted, then the response is 202 and one `webhook_deliveries` row exists.

#### GH-005 Webhook delivery idempotency
- **Requirement:** When a webhook arrives whose `X-GitHub-Delivery` id is already stored in `webhook_deliveries`, the api shall return 200 and do nothing else.
- **Priority:** MVP-M4
- **Source:** 03 §2 `hooks`; 09 §6.3; 06 M4 acceptance ("replaying a delivery twice is a no-op")
- **Acceptance criteria:**
  1. Given a delivery already accepted once, when the identical request is posted again, then the response is 200, the count of `webhook_deliveries` rows is unchanged, and no new job is enqueued.
  2. Given every recorded fixture replayed twice, when the normalized tables are compared after the first and second replay, then they are identical.

#### GH-006 Webhook endpoint does no inline work
- **Requirement:** The api shall respond to every verified webhook with 202 within 1 second, without calling GitHub and without performing normalization inline.
- **Priority:** MVP-M4
- **Source:** 03 §2 `hooks` ("Never do work inline"); 09 §6.3
- **Acceptance criteria:**
  1. Given mock GitHub configured to fail every request, when any fixture webhook is posted, then the response is 202 and arrives in under 1 s.
  2. Given a `pull_request` delivery, when the response is returned, then `pull_requests` is not yet changed and a `pr_upsert` job is queued.

#### GH-007 Webhook-to-job mapping
- **Requirement:** When a verified, new webhook is stored, the api shall enqueue exactly the job mapped from its `X-GitHub-Event` value as listed in §10.3 "Webhook-to-job mapping", with the dedupe key `delivery:{delivery_id}`.
- **Priority:** MVP-M4
- **Source:** 09 §6.2, §6.3; 03 §3.3
- **Acceptance criteria:**
  1. Given one fixture per subscribed event, when each is posted, then the job kind queued for it matches the mapping table.
  2. Given a `pull_request_review_thread` delivery, when it is posted, then a `review_comment_upsert` job is queued.
  3. Given an `organization`, `member` or `membership` delivery, when it is posted, then an `identity_sync` job with payload `{"scope":"all"}` is queued (or the existing queued one is reused through its dedupe key).

#### GH-008 Unknown webhook events
- **Requirement:** If a verified webhook carries an event type not in the mapping, then the api shall store the delivery and enqueue no job.
- **Priority:** MVP-M4
- **Source:** 09 §6.3
- **Acceptance criteria:**
  1. Given a signed delivery with `X-GitHub-Event: star`, when it is posted, then the response is 202, a `webhook_deliveries` row exists, and no job is queued.

#### GH-009 Installation and repository events
- **Requirement:** When an `installation`, `installation_repositories` or `repository` webhook arrives, the api shall upsert the matching `git_installations` and `repos` rows inline and enqueue `repo_sync` (dedupe `repo_sync:{repo_id}`) for each added or changed repo.
- **Priority:** MVP-M4
- **Source:** 09 §6.3; 03 §3.3; 04 §1.4
- **Acceptance criteria:**
  1. Given an `installation.created` fixture listing `acme/alpha`, `acme/beta` and `acme/gamma`, when it is posted, then 3 `repos` rows exist with `provider = github` and `url_normalized`, and 3 `repo_sync` jobs are queued. (`default_branch` holds the schema default `main` until the first `repo_sync` reads the real value, GH-010.)
  2. Given a `repository` event that archives a repo, when it is processed, then `repos.archived = true` for that repo.

#### GH-010 Repo mirrors
- **Requirement:** When `repo_sync` runs for a repo, the worker shall create (first run) or fetch (later runs) a bare mirror of the repo under `MIRROR_ROOT` and set `repos.mirror_path` and `repos.last_fetched_at`.
- **Priority:** MVP-M4
- **Source:** 03 §2 worker; 04 §1.4; 09 §5.5, §6.2, §10 D7
- **Acceptance criteria:**
  1. Given a new repo, when `repo_sync` completes, then a bare repository exists at `repos.mirror_path` containing the default branch tip and `refs/pull/*/head` refs.
  2. Given an existing mirror, when `repo_sync` runs again, then it fetches rather than re-clones and `last_fetched_at` advances.
  3. Given `repo_sync` run twice with no upstream change, when the second run finishes, then no row other than `last_fetched_at` changes.

#### GH-011 Daily repo sync schedule
- **Requirement:** The worker shall enqueue one `repo_sync` job every 86,400 seconds for every repo that is not archived and is still in the installation (`archived = false` and `active = true`).
- **Priority:** MVP-M4
- **Source:** 09 §6.4
- **Acceptance criteria:**
  1. Given 3 active repos and the test clock advanced by 24 h, when the scheduler ticks, then 3 `repo_sync` jobs are queued.
  2. Given a repo removed from the installation (`active = false`), when the scheduler ticks, then no `repo_sync` job is queued for it.

#### GH-012 Backfill and backfill scan after first sync
- **Requirement:** When the first `repo_sync` for a repo completes, the worker shall enqueue `github_backfill` with `since = now − github_backfill_days` and a `landed_scan` covering the repo's existing default-branch history.
- **Priority:** MVP-M4
- **Source:** 03 §3.3 diagram (repo_sync → github_backfill, landed_scan backfill); 09 §6.2; D45
- **Acceptance criteria:**
  1. Given `github_backfill_days = 540` and a new repo, when the first sync completes, then a `github_backfill` job exists with `since` equal to now minus 540 days and a `landed_scan` job exists for that repo.

#### GH-013 Repo aliases from GitHub
- **Requirement:** When `repo_sync` runs, the worker shall record in `repo_aliases` the URL key of every fork of the repo returned by the GitHub forks API (`source = fork`) and of every previous name GitHub redirects to the repo (`source = redirect`).
- **Priority:** MVP-M4
- **Source:** D53; 04 §1.4; 06 M4
- **Acceptance criteria:**
  1. Given mock GitHub returning a fork `alice/alpha` of `acme/alpha`, when `repo_sync` runs, then `repo_aliases` has a row with `url_key` for `https://github.com/alice/alpha` (lowercased), `repo_id` of `acme/alpha` and `source = fork`.
  2. Given `repo_sync` run twice, when the second run finishes, then no duplicate alias rows exist.

#### GH-014 Repo URL resolution through aliases
- **Requirement:** When any component resolves a `repo_url` (from git-ai events or OTel `vcs.repository.url.full`) to a repo, it shall compare case-insensitive URL keys, first against `repos.url_normalized` and then against `repo_aliases.url_key`.
- **Priority:** MVP-M4
- **Source:** D53; 04 conventions (`url_key`), §1.4; 05 Findings F5; 09 §5.4 (`url_key`)
- **Acceptance criteria:**
  1. Given a git-ai event whose `repo_url` is `https://github.com/alice/alpha` and an alias from GH-013, when it is ingested, then its repo resolves to `acme/alpha`.
  2. Given `repo_url` `https://github.com/ACME/Alpha`, when it is resolved, then it maps to `acme/alpha` without an alias.

#### GH-015 Push capture on all branches
- **Requirement:** When a `push` webhook is processed (`push_record`), the worker shall store one `pushes` row with `ref`, `before_sha`, `after_sha`, `forced`, `pusher_github_user_id`, `commit_count`, `distinct_commit_count` and `pushed_at`, and one `push_commits` row per commit, for pushes to any branch or tag.
- **Priority:** MVP-M4
- **Source:** 01 F5 (push, all branches); D30; 04 §1.4; 09 §6.2, §10 D5
- **Acceptance criteria:**
  1. Given a push fixture to `refs/heads/feature-x` with 2 commits and `forced = false`, when `push_record` runs, then one `pushes` row and 2 `push_commits` rows exist with the payload values.
  2. Given the same delivery processed twice, when the second run finishes, then row counts are unchanged.

#### GH-016 Push triggers
- **Requirement:** When `push_record` stores a push, the worker shall enqueue `landed_scan` (payload `{repo_id, before_sha, after_sha, push_id}`) if the ref is the repo's default branch, record the pushed commits as non-landed `repo_commits` rows if the ref is another branch, and call the production hook `production::on_push` for every push.
- **Priority:** MVP-M4
- **Source:** 03 §3.3 diagram; 09 §6.2, §10 D6
- **Acceptance criteria:**
  1. Given a push to `refs/heads/main` (default branch), when `push_record` runs, then a `landed_scan` job with dedupe key `landed:{repo_id}:{after_sha}` is queued.
  2. Given a push to `refs/heads/feature-x`, when `push_record` runs, then no `landed_scan` is queued and each pushed commit has a `repo_commits` row with `landed = false` and `first_pushed_at` set.
  3. Given any push, when `push_record` runs, then `production::on_push` is invoked once with that push.

#### GH-017 Pull request capture
- **Requirement:** When a `pull_request` webhook with any action is processed (`pr_upsert`), the worker shall upsert the `pull_requests` row (including `draft`, `author_github_user_id`, `additions`, `deletions`, `changed_files`, `first_commit_at`, `ready_for_review_at`, `labels`, `head_repo_full_name`, `base_ref`, `head_ref`, state and timestamps), refresh `pr_commits`, and append one `pr_events` row for the action.
- **Priority:** MVP-M4
- **Source:** 01 F5 (all actions); 04 §1.4; 09 §5.8, §6.2
- **Acceptance criteria:**
  1. Given `opened`, `edited`, `ready_for_review`, `synchronize` and `closed` fixtures for one PR, when they are processed in order, then one `pull_requests` row exists with the final state and 5 `pr_events` rows exist with those actions.
  2. Given a PR from a fork, when it is processed, then `head_repo_full_name` holds the fork's full name.
  3. Given `pr_upsert` run twice for the same delivery, then `pr_events` has no duplicate row.

#### GH-018 Pull request lifecycle triggers
- **Requirement:** When `pr_upsert` processes a `pull_request` action, the worker shall enqueue `pr_snapshot(pr_id, head_sha)` for `opened`, `reopened` and `ready_for_review`; `reconcile_sync(pr_id, previous_head_sha, head_sha)` for `synchronize`; `reconcile_merge(pr_id)` for `closed` with `merged = true`; and `pr_final(pr_id)` for `closed` with `merged = false`.
- **Priority:** MVP-M4 (jobs implemented in M5–M6)
- **Source:** 03 §3.3 diagram; 09 §6.2
- **Acceptance criteria:**
  1. Given each of the four action types, when processed, then exactly the listed job is queued with the dedupe key from 09 §6.2 (`snap:`, `rsync:`, `rmerge:`, `final:`).
  2. Given a `labeled` action, when processed, then none of these four jobs is queued.

#### GH-019 Review capture
- **Requirement:** When a `pull_request_review` webhook is processed (`review_upsert`), the worker shall upsert a `pr_reviews` row keyed by GitHub review id with reviewer, `state` (`approved`, `changes_requested`, `commented` or `dismissed`), `commit_id`, `body`, `submitted_at` and `dismissed_at`, and update `pull_requests.first_review_at` and `approved_at`.
- **Priority:** MVP-M4
- **Source:** 01 F5; 04 §1.4; 09 §5.8
- **Acceptance criteria:**
  1. Given a `submitted` review with state `changes_requested` then a later `dismissed` event for the same review, when both are processed, then one `pr_reviews` row exists with state `dismissed` and `dismissed_at` set.
  2. Given the first review on a PR, when processed, then `pull_requests.first_review_at` equals its `submitted_at`.

#### GH-020 Review comment and thread capture
- **Requirement:** When a `pull_request_review_comment` or `pull_request_review_thread` webhook is processed (`review_comment_upsert`), the worker shall upsert the `pr_review_comments` row (path, `commit_id`, `line`, `original_line`, `side`, `in_reply_to`, `body`) or the `pr_review_threads` row (path, line, side, `resolved`, `resolved_by`, `resolved_at`), and enqueue `comment_attribution {comment_id}` for each new or edited comment.
- **Priority:** MVP-M4
- **Source:** 01 F5; 04 §1.4; 09 §5.8, §6.2, §10 D4
- **Acceptance criteria:**
  1. Given a comment fixture, when processed, then a `pr_review_comments` row exists keyed by its GitHub id and a `comment_attribution` job with dedupe `cattr:{github_comment_id}` is queued, where `comment_id` is the GitHub comment id (an integer).
  2. Given a thread `resolved` event, when processed, then `pr_review_threads.resolved = true` with `resolved_at` set.

#### GH-021 Review and comment bodies are stored
- **Requirement:** The worker shall store the body text of reviews and review comments, subject to the retention setting `retention_days.review_bodies`.
- **Priority:** MVP-M4
- **Source:** 01 F5 ("bodies are stored"); 04 §1.4; D42
- **Acceptance criteria:**
  1. Given a review comment with body "nit: rename", when processed, then `pr_review_comments.body` equals "nit: rename".

#### GH-022 CI capture
- **Requirement:** When a `check_suite`, `check_run` or `workflow_run` webhook is processed (`check_upsert`), the worker shall upsert `check_runs` rows keyed by GitHub check run id with `head_sha`, `name`, `app_slug`, `status`, `conclusion`, `started_at`, `completed_at`, `check_suite_id`, `workflow_run_id` and `run_attempt`.
- **Priority:** MVP-M4
- **Source:** 01 F5; D30; 04 §1.4; 09 §5.8
- **Acceptance criteria:**
  1. Given a `check_run.completed` fixture with conclusion `failure`, when processed, then the row has `status = completed` and `conclusion = failure`.
  2. Given a `workflow_run` rerun with `run_attempt = 2`, when processed, then the stored `run_attempt` is 2 so reruns can be counted.

#### GH-023 Deployment capture
- **Requirement:** When a `deployment` or `deployment_status` webhook is processed (`deployment_upsert`), the worker shall upsert a `deployments` row with `provider = github_deployments`, `external_id` = GitHub deployment id, `sha`, `ref`, `environment` and `is_production` (true when the environment is listed in the `production_environments` setting), and a `deployment_statuses` row per status.
- **Priority:** MVP-M4
- **Source:** 01 F5; D30, D33; 03 §3.3; 04 §1.4
- **Acceptance criteria:**
  1. Given `production_environments = ["production","prod"]` and a deployment to `prod`, when processed, then `deployments.is_production = true`.
  2. Given a deployment to `staging`, when processed, then `is_production = false`.
  3. Given a `deployment_status` with state `success`, when processed, then `deployments.succeeded_at` is set and a `deployment_statuses` row exists.

#### GH-024 Shared normalization for webhooks and backfill
- **Requirement:** The worker shall normalize PRs, PR events, reviews, review comments, review threads, check runs, deployments, deployment statuses, pushes and PR commits through one shared set of normalization functions used by both webhook jobs and `github_backfill`.
- **Priority:** MVP-M4
- **Source:** 09 §5.8
- **Acceptance criteria:**
  1. Given the source tree, when webhook job handlers and the backfill are inspected, then both call the 09 §5.8 functions and neither writes these tables directly.

#### GH-025 GitHub history backfill
- **Requirement:** When `github_backfill` runs for a repo, the worker shall fetch through the GitHub REST/GraphQL APIs all PRs, PR commits, reviews, review comments, review threads, check runs and deployments updated since `since`, following pagination, and write them through the shared normalization functions.
- **Priority:** MVP-M4
- **Source:** 01 F5 (backfill); D30, D45; 04 §1.6 `github_backfill_days`; 09 §6.2
- **Acceptance criteria:**
  1. Given mock GitHub with 2 PRs spread over 3 pages of results, when the backfill runs, then both PRs and all their reviews and comments are stored.
  2. Given the backfill run twice, when the second run finishes, then no row counts change.

#### GH-026 Backfill matches live webhooks
- **Requirement:** The backfill shall produce the same normalized rows as live webhooks for the same PRs, apart from ingestion ids and ingestion timestamps.
- **Priority:** MVP-M4
- **Source:** 06 M4 acceptance ("backfill on a fresh install gives the same rows as live webhooks")
- **Acceptance criteria:**
  1. Given 2 PRs replayed as webhooks into org A and backfilled into a fresh org B from the same mock data, when `pull_requests`, `pr_commits`, `pr_reviews`, `pr_review_comments`, `pr_review_threads`, `check_runs` and `deployments` are compared excluding ids and ingestion timestamps, then they are identical.

#### GH-043 Missed-webhook catch-up
- **Requirement:** When the `sweep` job runs, the worker shall enqueue `repo_sync` for every active, unarchived repo whose mirror was last fetched more than 6 hours ago; that `repo_sync` shall enqueue a `landed_scan` from `landed_tip_sha` to the default-branch head when they differ and a `github_backfill` with `since = now − 2 days`, so pushes and PR, review, comment, check and deployment events that no webhook delivered are recovered within about 6 hours.
- **Priority:** MVP-M4
- **Source:** 03 §3.3; owner decision 2026-10-29 (§26.7, resolves NC30); D57
- **Acceptance criteria:**
  1. Given a repo last fetched 7 hours ago (test clock) and a commit pushed to `main` in the test remote with no `push` webhook, when the sweep runs and the queued jobs finish, then the commit has `repo_commits.landed = true`.
  2. Given a review created in mock GitHub with no webhook delivered, when the same catch-up runs, then a `pr_reviews` row exists for it.
  3. Given a repo fetched 1 hour ago, when the sweep runs, then no `repo_sync` is enqueued for it.
- **Errors and edge cases:** commits found by the catch-up have no push, so `landed_at` is the time of the scan. PR events older than 2 days that were missed (for example during a server outage longer than 2 days) come back only when an admin re-runs `github_backfill` with an earlier `since`.

#### GH-027 GitHub API rate limits
- **Requirement:** If a GitHub API call returns 403 or 429 with `x-ratelimit-remaining: 0` or a `retry-after` header, then the worker shall reschedule the job to run at the indicated reset time instead of failing it.
- **Priority:** MVP-M4
- **Source:** 09 §5.7
- **Acceptance criteria:**
  1. Given mock GitHub returning 429 with `retry-after: 120`, when a backfill job hits it, then the job is `queued` with `run_after` at least 120 s later and `status` is not `failed`.

#### GH-028 Installation token caching
- **Requirement:** The worker shall cache each GitHub App installation token and reuse it until 5 minutes before its expiry.
- **Priority:** MVP-M4
- **Source:** 09 §5.7
- **Acceptance criteria:**
  1. Given two API calls 1 minute apart for the same installation, when mock GitHub's token endpoint call count is read, then it is 1.
  2. Given a token expiring in 4 minutes, when the next call is made, then a new token is requested.

#### GH-029 Configurable GitHub endpoints
- **Requirement:** The worker shall take the GitHub REST base URL, GraphQL URL, git clone URL template and OAuth base URL from configuration (`GITHUB_API_URL`, `GITHUB_GRAPHQL_URL`, `GITHUB_GIT_URL_TEMPLATE`, `GITHUB_OAUTH_BASE_URL`), so tests can point them at the mock GitHub and local bare remotes.
- **Priority:** MVP-M4
- **Source:** 09 §7, §8.3, §10 F2
- **Acceptance criteria:**
  1. Given `GITHUB_API_URL` set to the mock GitHub and `GITHUB_GIT_URL_TEMPLATE = file:///remotes/{full_name}.git`, when a repo is installed, then all API calls go to the mock and the mirror is cloned from the local bare remote.

#### GH-030 Raw webhook retention
- **Requirement:** The server shall delete `webhook_deliveries` rows older than 14 days, once a day.
- **Priority:** MVP-M4
- **Source:** 03 §4, §6; 04 §1.5. Performed by `retention_enforce` (RET-002).
- **Acceptance criteria:**
  1. Given deliveries received 15 and 13 days ago (test clock), when the daily delete runs, then only the 13-day-old delivery remains.

#### GH-031 GitHub activity is keyed by GitHub user id
- **Requirement:** The worker shall store GitHub actors (PR authors, reviewers, commenters, pushers, deployers) as GitHub user ids and resolve them to people only through `github_accounts`, so a link added later applies to all earlier activity.
- **Priority:** MVP-M4
- **Source:** 04 §1.1 (last bullet)
- **Acceptance criteria:**
  1. Given a review by GitHub user 42 stored before any link exists, when a `github_accounts` row links 42 to alice, then after the next `facts_sync` the review's `reviewer_person_id` in `fact_pr_review` is alice.

#### GH-032 Email auto-linking
- **Requirement:** When an email (from git commits, GitHub or OTel) equals a person's primary email (the Entra email for people from `entra` orgs, the verified sign-in email otherwise; D64) under case-insensitive comparison, the server shall link it to that person.
- **Priority:** MVP-M4
- **Source:** D31; 04 §1.1; 06 M4
- **Acceptance criteria:**
  1. Given alice with primary (Entra) email `Alice@acme.example`, when a commit authored by `alice@acme.example` lands, then `repo_commits.author_person_id` is alice.
  2. Given a reviewer whose GitHub verified email equals their primary email, when identity sync runs, then their reviews and their git commits resolve to the same person.

#### GH-033 Unknown emails
- **Requirement:** When the server sees an email that matches no person, it shall create a `person_emails` row with `person_id = NULL` for admins to merge.
- **Priority:** MVP-M4
- **Source:** 04 §1.1
- **Acceptance criteria:**
  1. Given a commit by `contractor@example.com`, when it is processed, then `person_emails` has that email with `person_id` NULL.

#### GH-034 SAML identity linking at org level
- **Requirement:** When `identity_sync` runs with scope `saml` or `all`, the worker shall, for each GitHub installation, query GitHub GraphQL `organization(login: <installation account login>).samlIdentityProvider.externalIdentities` with `GITHUB_SAML_TOKEN` and upsert `github_accounts(github_user_id, login, person_id, link_source = saml)` for each identity whose SAML name id or email matches a person's primary email (09 §10 G34 item 15; `GITHUB_ORG_LOGIN` applies to the default org's first installation only). Where no SAML or SCIM is configured, it links nothing and GH-036 to GH-038 apply (09 §10 G35 item 13).
- **Priority:** MVP-M4
- **Source:** D31, D49; 03 §3.3 "Login → person mapping"; 09 §7
- **Acceptance criteria:**
  1. Given mock GraphQL returning an org-level identity mapping login `alice-gh` to `alice@acme.example`, when `identity_sync` runs, then `github_accounts` links `alice-gh` to alice with `link_source = saml`, and her reviews resolve to her.

#### GH-035 SAML identity linking at enterprise level
- **Requirement:** If the org-level SAML query returns no identity provider and `GITHUB_ENTERPRISE_SLUG` is set, then the worker shall query `enterprise(slug).ownerInfo.samlIdentityProvider.externalIdentities` (selecting `samlIdentity`, `scimIdentity` and `user`) and link identities the same way, trying the SAML emails and then the SCIM emails.
- **Priority:** MVP-M4
- **Source:** D49; 03 §3.3
- **Acceptance criteria:**
  1. Given mock GraphQL with an empty org-level provider and an enterprise-level identity for alice, when `identity_sync` runs, then alice is linked with `link_source = saml`.
  2. Given an empty org-level provider and no `GITHUB_ENTERPRISE_SLUG`, when `identity_sync` runs, then the job completes without error and links nothing through SAML.

#### GH-042 Identity linking under Enterprise Managed Users
- **Requirement:** If neither the org-level nor the enterprise-level `samlIdentityProvider` exists and `GITHUB_ENTERPRISE_SLUG` is set, then the worker shall query `enterprise(slug).ownerInfo.oidcProvider.externalIdentities` (Enterprise Managed Users signing in through Entra OIDC) and link each identity whose `scimIdentity` username or emails match a person's Entra email, with `link_source = saml`.
- **Priority:** MVP-M4
- **Source:** owner decision 2026-10-29 (§26.7, resolves OQ1); D49, D57; 09 §10 G28; VQ8
- **Acceptance criteria:**
  1. Given mock GraphQL with no org-level and no enterprise-level SAML provider, and an enterprise OIDC identity with `scimIdentity.username = alice@acme.example` for user `alice_acme` (id 501), when `identity_sync` runs, then `github_accounts(501)` links to alice with `link_source = saml`.
  2. Given an Enterprise Managed Users enterprise that signs in through SAML (the enterprise SAML provider exists and its identities carry `scimIdentity`), when `identity_sync` runs, then identities are linked through GH-035 using the SAML and SCIM emails.
  3. Given all three providers absent, when `identity_sync` runs, then the job completes, writes the `saml_unavailable` audit row at most once a day and continues with commit correlation.
- **Errors and edge cases:** managed-user logins carry the enterprise short code (`alice_acme`); they are never matched by name (GH-034 links only on evidence). The field names follow GitHub's public GraphQL schema; T27 checks them before M4 (VQ8).

#### GH-036 Commit-email correlation
- **Requirement:** When `identity_sync` runs with scope `commit_correlation` or `all`, the worker shall link a GitHub login to a person (`link_source = commit_email`) when GitHub returns that login as `author.login` for a commit whose author email equals the person's Entra email, unless the login is already linked.
- **Priority:** MVP-M4
- **Source:** D31; 03 §3.3
- **Acceptance criteria:**
  1. Given commit C authored by `bob@acme.example` and mock GitHub returning `author.login = bob-gh` for C, when identity sync runs, then `bob-gh` links to bob with `link_source = commit_email`.
  2. Given `bob-gh` already linked by SAML, when correlation runs, then the existing link is unchanged.

#### GH-037 User-initiated GitHub link
- **Requirement:** When a signed-in person completes the GitHub OAuth flow started at `GET /v1/github/link/start`, the api shall link the authenticated GitHub account to that person with `link_source = user_oauth`, rejecting callbacks to `GET /v1/github/link/callback` whose `state` is unknown, already used or expired.
- **Priority:** MVP-M4
- **Source:** D31; 03 §3.3; 09 §3.2 `oauth_link_states`, §4.2, §7
- **Acceptance criteria:**
  1. Given alice signed in, when she completes the flow with mock GitHub returning user 77, then `github_accounts(77).person_id` is alice with `link_source = user_oauth`.
  2. Given a callback with an unknown or expired `state`, when it is received, then the response is 400 and no link is written.

#### GH-038 Unresolved identity queue
- **Requirement:** The server shall list every GitHub login with no linked person and every `person_emails` row with no person in the admin identity queue (`GET /v1/admin/identity-queue`), and record an admin resolution as `link_source = manual`.
- **Priority:** MVP-M4
- **Source:** 03 §3.3 ("Unresolved logins go to an admin queue"); 04 §1.1; 06 M4; 09 §4.2
- **Acceptance criteria:**
  1. Given a reviewer login with no link, when an admin calls the queue endpoint, then that login is listed.
  2. Given the admin resolves it to carol, then `github_accounts.person_id` is carol with `link_source = manual` and the login leaves the queue.

#### GH-039 Identity sync schedule and triggers
- **Requirement:** The worker shall run `identity_sync {scope: "all"}` every 86,400 seconds and whenever an `organization`, `member` or `membership` webhook arrives.
- **Priority:** MVP-M4
- **Source:** 09 §6.2, §6.3, §6.4
- **Acceptance criteria:**
  1. Given the test clock advanced 24 h, when the scheduler ticks, then an `identity_sync` job is queued.

#### GH-040 PR check run and comment with attribution
- **Requirement:** Where PR checks are enabled (Phase 2), when `pr_snapshot` completes for a PR head, the worker shall publish a GitHub check run (or PR comment) on that head showing the PR's AI share, the models used and links to the sessions.
- **Priority:** P2
- **Source:** 01 F12; 06 Phase 2 ("GitHub check run on `pr_snapshot`"); GH-002 (requires Checks: write)
- **Acceptance criteria:**
  1. Given the P2 feature enabled and a PR whose snapshot shows 40% AI from one Claude model, when `pr_snapshot` completes, then the mock GitHub receives one check run on the head SHA whose summary states 40%, the model name and a session link.
  2. Given the MVP build, when any job runs, then no check run or PR comment is created (the MVP App has no write permission).
- **Errors and edge cases:** session links follow the transcript access rule (TRN-004); no person names appear (FUN-013). [NEEDS CLARIFICATION: check run vs comment, and the exact summary format, are not specified (F12). Blocks P2.]

#### GH-041 Other git hosts
- **Requirement:** Where another git host is added (Phase 2, GitLab first, then Bitbucket and Azure DevOps), the server shall ingest that host's webhooks and reconcile its merges with the same commit classes, attribution and funnel rules as for GitHub.
- **Priority:** P2
- **Source:** 01 F14; 06 Phase 2 ("GitLab first"); D21
- **Acceptance criteria:**
  1. Given a GitLab project connected in P2, when a merge request is squash-merged, then its squash commit gets a `server_reconcile` note and a `fact_landed_attribution` row exactly as REC and ATT require for GitHub.
  2. Given the MVP build, when `git_installations.provider` values are listed, then only `github` occurs (GH-001).
- **Errors and edge cases:** [NEEDS CLARIFICATION: the webhook endpoints, App/token model and identity linking for non-GitHub hosts are not specified (F14). Blocks P2.]

### 10.3 Interfaces and data

**Endpoints**

| Endpoint | Purpose | Contract |
|---|---|---|
| `POST /hooks/github` | Receive GitHub App webhooks (HMAC) | 09 §4.2, §6.3 |
| `GET /v1/github/link/start`, `GET /v1/github/link/callback` | Person links own GitHub account | 09 §4.2 |
| `GET /v1/admin/identity-queue`, `POST /v1/admin/identity-queue/resolve` | Unresolved identities (admin) | 09 §4.2 |

**Webhook-to-job mapping** (09 §6.3)

| `X-GitHub-Event` | Job |
|---|---|
| `push` | `push_record` |
| `pull_request` | `pr_upsert` |
| `pull_request_review` | `review_upsert` |
| `pull_request_review_comment`, `pull_request_review_thread` | `review_comment_upsert` |
| `check_suite`, `check_run`, `workflow_run` | `check_upsert` |
| `deployment`, `deployment_status` | `deployment_upsert` |
| `installation`, `installation_repositories`, `repository` | handled inline: upsert installation and repos, enqueue `repo_sync` |
| `organization`, `member`, `membership` | `identity_sync {scope: "all"}` |
| anything else | stored, no job |

**Jobs** (payloads and dedupe keys in 09 §6.2)

| Job | Purpose |
|---|---|
| `repo_sync` | Mirror clone/fetch, aliases, first-sync follow-ups (daily per repo) |
| `github_backfill` | History backfill for `github_backfill_days` |
| `push_record` | Store push, trigger landed scan and production hook |
| `pr_upsert` | Store PR, events, commits; trigger lifecycle jobs |
| `review_upsert` | Store review |
| `review_comment_upsert` | Store comment or thread; enqueue `comment_attribution` |
| `check_upsert` | Store CI runs |
| `deployment_upsert` | Store deployments and statuses; trigger production marking |
| `identity_sync` | SAML and commit-correlation linking (daily) |

**Tables:** `git_installations`, `repos`, `repo_aliases`, `pushes`, `push_commits`, `pull_requests`, `pr_commits`, `pr_events`, `pr_reviews`, `pr_review_threads`, `pr_review_comments`, `check_runs`, `deployments`, `deployment_statuses`, `github_accounts`, `person_emails`, `oauth_link_states`, `webhook_deliveries` (04 §1.1, §1.4, §1.5; 09 §3.2).

**Configuration:** `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_API_URL`, `GITHUB_GRAPHQL_URL`, `GITHUB_GIT_URL_TEMPLATE`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_BASE_URL`, `GITHUB_SAML_TOKEN`, `GITHUB_ORG_LOGIN`, `GITHUB_ENTERPRISE_SLUG`, `MIRROR_ROOT`; settings `github_backfill_days` (540), `production_environments`, `retention_days.review_bodies` (09 §5.1, §7).

`GITHUB_SAML_TOKEN` is a classic personal access token of a dedicated GitHub machine account, not a person's: an org owner for org-level SSO, an enterprise owner for enterprise-level SSO and Enterprise Managed Users, with read-only scopes (`read:org`, plus `read:enterprise` at enterprise level). It is kept in Key Vault with a one-year expiry and an alert 30 days before, and rotated with a runbook (owner decision, §26.7; 09 §10 G28).

### 10.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D57):
- SSO level: the identity sync supports all three GitHub setups (org-level SAML, enterprise-level SAML and Enterprise Managed Users), so the build does not depend on the answer (GH-034, GH-035, GH-042). The token belongs to a dedicated machine account (§10.3). The GitHub admin still confirms the setup before the pilot (OPS-016).
- Backfill: 540 days (18 months) on install (GH-025, D45).
- Missed webhooks: the sweep's 6-hour catch-up (GH-043).
- Raw webhook payloads are deleted after 14 days by `retention_enforce` (GH-030).
- Decided (owner, 2026-10-29, §26.7): review and comment bodies are kept (`retention_days.review_bodies = null`).

---

## 11. Landed attribution, commit classes and coverage (`ATT`)

Every commit that becomes reachable from a repo's default branch is "landed", gets exactly one commit class, and — if it is `tracked`, `bot` or `untracked` — gets attribution facts that split its added lines into AI (per session), human and untracked. These facts are the only source of the headline % AI (D37), and the commit classes drive coverage (M03). Review comments are attributed to the AI or human origin of the line they comment on. Sources: 01 F4, F5, F18; 02 D10, D36, D37, D38, D43; 03 §3.3, §3.5, §3.7; 04 §1.4, §3.2c; 05 §0 F7; 07 §1, §2.1; 09 §4.4 `CoverageRow`, §5.6, §6.2, §10 D1–D3, F6.

### 11.1 Behaviour
1. A default-branch push enqueues `landed_scan`. It lists every commit newly reachable from the new tip (full ancestry, not first-parent only), marks them `landed`, and records which push and PR landed each one.
2. Each landed commit is classified: `tracked` (a note exists), `merge` (2+ parents, no note, empty combined diff), `automation` (no note, non-AI automation identity), `bot` (no note, known agent identity), otherwise `pending`.
3. The 15-minute `sweep` turns `pending` commits older than the grace period (24 h) into `untracked`. A note arriving later (`note_arrived`) turns `pending`, `untracked` or `bot` into `tracked`.
4. Whenever a commit's class or note changes, `attribution_fact` diffs it against its first parent (combined diff for merge commits), drops ignored files, intersects the added lines with the note's ranges, and rewrites the commit's rows in `fact_landed_attribution`.
5. A force-push that drops commits from the default branch un-lands them and deletes their facts.
6. `comment_attribution` blames a review comment's line back to its origin commit and labels the comment `ai` (with session), `human`, `untracked` or `unknown`.
7. Coverage = (tracked + bot) ÷ (tracked + bot + untracked) over landed commits, served by `GET /v1/coverage`.

### 11.2 Requirements

#### ATT-001 Landed scan uses full ancestry
- **Requirement:** When `landed_scan` runs for a default-branch push, the worker shall mark as landed every commit returned by `git rev-list <after> --not <tips already landed>`, not only the first-parent chain.
- **Priority:** MVP-M4
- **Source:** D36; 03 §3.7; 07 §1.3; 09 §5.5 `rev_list_new`
- **Acceptance criteria:**
  1. Given a PR with 3 commits merged into `main` with a merge commit, when `landed_scan` runs for that push, then all 3 PR commits and the merge commit have `repo_commits.landed = true`.
  2. Given the same push scanned twice, when the second scan finishes, then no `repo_commits` row changes.

#### ATT-002 Landed commit metadata
- **Requirement:** When the landed scan marks a commit landed, the worker shall store `landed_at` (the time of the push or merge that made it reachable; for history landed by the first scan after install, the commit time of the default branch's first-parent commit that brought it in), `parent_count`, author and committer email, author and commit time, `subject`, parsed `trailers` and, for merge commits, `combined_diff_lines`.
- **Priority:** MVP-M4
- **Source:** 03 §3.7; 04 §1.4; 07 §1.3; 09 §3.2 (`subject`, `trailers`, `combined_diff_lines`)
- **Acceptance criteria:**
  1. Given a push at `2026-11-02T10:00:00Z` landing commit C authored on 2026-10-30, when scanned, then `landed_at = 2026-11-02T10:00:00Z` and `authored_at` is 2026-10-30.
  2. Given a commit with a `Co-authored-by: Copilot <...>` trailer, when scanned, then `trailers` contains that trailer.
  3. Given a repo's first scan after install, with feature commit F committed on 2026-03-02 and merged into `main` by merge commit M committed on 2026-03-05, when scanned, then F and M both have `landed_at` equal to M's commit time (owner decision, §26.7).

#### ATT-003 Which push and PR landed a commit
- **Requirement:** The worker shall use first-parent order of the default branch to record which push and which PR landed each commit, in `pr_landed_commits` and in `fact_landed_attribution.pr_id`.
- **Priority:** MVP-M4
- **Source:** D36; 03 §3.7; 04 §1.4 `pr_landed_commits`, §3.2c
- **Acceptance criteria:**
  1. Given PR #7 merged with a merge commit that lands commits A, B, C, when facts are computed, then `pr_landed_commits` for #7 holds A, B and C and their fact rows carry #7's `pr_id`.
  2. Given a direct push to `main` with no PR, when facts are computed, then `pr_id` is NULL.

#### ATT-004 Class `tracked`
- **Requirement:** When a landed commit that is not an `automation` commit has a note on the server, the worker shall set its class to `tracked` (this includes a merge commit that carries a note), with `tracking_source` = `server` if the current note version came from `server_reconcile` and `client` otherwise.
- **Priority:** MVP-M4
- **Source:** D38; 07 §1.1; 03 §3.5; 04 §1.2, §1.4
- **Acceptance criteria:**
  1. Given a commit whose note was uploaded by a developer, when classified, then `tracking = tracked` and `tracking_source = client`.
  2. Given a human-only commit from a git-ai user (note with no attestation lines), when classified, then `tracking = tracked` and its facts show 0 AI lines.
  3. Given a merge commit with a note (conflict resolution), when classified, then `tracking = tracked`; a merge commit without a note stays `merge`.
- **Errors and edge cases:** whether a note turns an `automation` commit into `tracked` is open (§11.4); the default is no, the commit stays `automation`.

#### ATT-005 Class `merge`
- **Requirement:** When a landed commit has 2 or more parents, no note, and an empty combined diff (`git diff --cc`), the worker shall set its class to `merge` and write no attribution facts for it.
- **Priority:** MVP-M4
- **Source:** D36; 07 §1.1; 03 §3.5, §3.7; 05 §0 F7
- **Acceptance criteria:**
  1. Given a clean GitHub "Create a merge commit" merge, when classified, then the merge commit has `tracking = merge` and no `fact_landed_attribution` rows.
  2. Given a merge commit with conflict-resolution lines and a note, when classified, then it is `tracked` and only its combined-diff lines are counted.

#### ATT-006 Class `automation`
- **Requirement:** When a landed commit has no note and its author or committer matches an enabled `agent_identities` entry whose `agent` is `automation`, the worker shall set its class to `automation` and write no attribution facts for it.
- **Priority:** MVP-M4
- **Source:** 09 §10 D1; 07 §1.1; D43
- **Acceptance criteria:**
  1. Given a commit authored by `49699333+dependabot[bot]@users.noreply.github.com` with no note, when classified, then `tracking = automation`, it has no fact rows, and it is excluded from both % AI and coverage.

#### ATT-007 Class `bot`
- **Requirement:** When a landed commit has no note and its author email, committer email, GitHub login or a GitHub-bot `Co-authored-by` trailer matches an enabled non-automation `agent_identities` entry, the worker shall set its class to `bot` and store the matched agent in `bot_identity`.
- **Priority:** MVP-M4
- **Source:** D43; 01 F18; 07 §1.1; 04 §1.4 `agent_identities`; 03 §3.5
- **Acceptance criteria:**
  1. Given a commit authored by `copilot-swe-agent[bot]` with no note, when classified, then `tracking = bot` and `bot_identity` names the Copilot coding agent.
  2. Given a commit with no note whose only match is a trailer `Co-authored-by: claude[bot] <...>`, when classified, then `tracking = bot`.

#### ATT-008 Local-agent trailers do not make a commit `bot`
- **Requirement:** The worker shall not match `Co-authored-by` trailers whose email is `noreply@anthropic.com` or `noreply@openai.com` (or any non-GitHub-bot account) against agent identities.
- **Priority:** MVP-M4
- **Source:** 09 §10 D2; D43
- **Acceptance criteria:**
  1. Given a commit with no note whose only agent signal is `Co-authored-by: Claude <noreply@anthropic.com>`, when classified, then it is `pending` (later `untracked`), not `bot`.

#### ATT-009 Agent identity seed list
- **Requirement:** The server shall seed `agent_identities` with the agent identities from upstream git-ai's `agent_detection.rs` (Cursor, Copilot, Devin, Anthropic, OpenAI, Roo), the GitHub bot accounts `copilot-swe-agent[bot]` and `claude[bot]`, and the automation identities Dependabot, Renovate and `github-actions[bot]` (with `agent = automation`), each `enabled = true` and editable by admins.
- **Priority:** MVP-M4
- **Source:** D43; 09 §10 D1; 06 M4
- **Acceptance criteria:**
  1. Given a fresh install, when `agent_identities` is listed, then entries exist for each named identity with `source` `upstream` or `github`.
  2. Given an admin disables `copilot-swe-agent[bot]`, when a new matching commit is classified, then it is not `bot`.

#### ATT-010 Class `pending`
- **Requirement:** When a landed commit has no note and is not `merge`, `automation` or `bot`, the worker shall set its class to `pending` and record `pending_since`.
- **Priority:** MVP-M4
- **Source:** 07 §1.1; 03 §3.5, §3.7
- **Acceptance criteria:**
  1. Given a commit made with git-ai not running, when it lands, then `tracking = pending` and `pending_since` is the scan time.

#### ATT-011 Pending becomes `untracked` after the grace period
- **Requirement:** When the `sweep` job runs (every 900 seconds), the worker shall change every `pending` commit whose `pending_since` is older than `untracked_grace_hours` (default 24) to `untracked` and enqueue `attribution_fact` for it.
- **Priority:** MVP-M4
- **Source:** 07 §1.1; 03 §3.3, §3.5; 04 §1.6; 09 §6.2, §6.4; 06 M4 acceptance; D24
- **Acceptance criteria:**
  1. Given a pending commit and the test clock advanced 25 h, when the sweep runs, then `tracking = untracked`.
  2. Given a pending commit and the clock advanced 23 h, when the sweep runs, then it is still `pending`.

#### ATT-012 `untracked` is never human
- **Requirement:** The server shall never count lines of `untracked` commits as human; they are excluded from % AI numerators and denominators and counted as "not covered" in coverage.
- **Priority:** MVP-M4
- **Source:** D10; 07 §1.1, M01, M03
- **Acceptance criteria:**
  1. Given one tracked commit with 10 AI and 10 human lines and one untracked commit with 50 lines, when M01 is computed, then it equals 0.5 and M03 equals 0.5.

#### ATT-013 A late note wins
- **Requirement:** When a note arrives for a commit (`note_arrived`), the worker shall set every `repo_commits` row with that SHA in any repo to `tracked` if it was `pending`, `untracked`, `bot` or `merge` (never `automation`, see ATT-004), enqueue `attribution_fact` for each, and wake every job parked on `note:<sha>`.
- **Priority:** MVP-M4
- **Source:** 03 §3.2, §3.5; 04 §1.5 (wake rule); D38, D43; 01 F18 ("A note always takes precedence over the bot class"); 09 §6.1 `wake`, §6.2
- **Acceptance criteria:**
  1. Given an untracked commit, when its note is uploaded, then within one job cycle it is `tracked` and its fact rows are recomputed from the note.
  2. Given a `bot` commit, when a note arrives, then it is `tracked` and its fact rows follow the note, not the bot rule.
  3. Given a job parked with `waiting_on = note:<sha>`, when that note arrives, then the job's status is `queued`.

#### ATT-014 Notes are matched by SHA across repos
- **Requirement:** The server shall key notes by commit SHA only (org-wide) and apply a note to every repo that contains that commit.
- **Priority:** MVP-M4
- **Source:** 05 Findings F5 (notes upload has no repo field); 04 §1.2, §1.4 index on `commit_sha`
- **Acceptance criteria:**
  1. Given commit C present in `acme/alpha` and in a fork-alias repo row, when C's note arrives, then both `repo_commits` rows become `tracked`.

#### ATT-015 Lines counted by attribution
- **Requirement:** When `attribution_fact` runs for a commit, the worker shall count as lines the added lines of the commit's diff against its first parent (the combined diff for merge commits), excluding files matched by git-ai's effective ignore patterns.
- **Priority:** MVP-M4
- **Source:** 07 §1.2; 03 §3.7; 09 §5.4 `default_ignore_patterns`, §5.5 `added_lines`, `combined_added_lines`; D37
- **Acceptance criteria:**
  1. Given a commit adding 20 lines to `src/a.rs` and 500 lines to `Cargo.lock`, when computed, then its total lines are 20.
  2. Given a conflicted merge commit whose combined diff adds 4 lines, when computed, then its total lines are 4.

#### ATT-016 AI and human lines from the note
- **Requirement:** For a `tracked` commit, the worker shall count as AI (per session, with that session's agent and model) every counted line covered by a `note_ranges` entry of the commit's current note, and count every other counted line as human.
- **Priority:** MVP-M4
- **Source:** D37; 07 §1.2; 03 §3.7; 04 §1.2; 09 §5.3, §5.6
- **Acceptance criteria:**
  1. Given a commit with 40 added lines, of which a note covers lines 1–30 for session `s_aaa` (Claude Code, model X), when computed, then fact rows are `ai / s_aaa / 30` and `human / '' / 10`.
  2. Given a tracked commit with 50 added lines of which a note range covers lines 1–40 with an AI session, when its attribution is computed, then AI lines = 40 and human lines = 10.
  3. Given the same commit's note is replaced by a new current version covering lines 1–20, when attribution is recomputed, then AI lines = 20.

#### ATT-017 Bot commit lines
- **Requirement:** For a `bot` commit, the worker shall count every counted line as AI with `agent` = the matched bot identity and an empty `session_key`.
- **Priority:** MVP-M4
- **Source:** D43; 07 §1.1; 03 §3.7
- **Acceptance criteria:**
  1. Given a `bot` commit by `copilot-swe-agent[bot]` adding 120 lines, when computed, then one fact row exists with `origin_kind = ai`, `commit_class = bot`, `lines = 120` and the Copilot agent.

#### ATT-018 Untracked commit lines
- **Requirement:** For an `untracked` commit, the worker shall record every counted line with `origin_kind = untracked` and `commit_class = untracked`.
- **Priority:** MVP-M4
- **Source:** 03 §3.7; 04 §3.2c
- **Acceptance criteria:**
  1. Given an untracked commit adding 50 lines, when computed, then one fact row exists with `origin_kind = untracked`, `lines = 50`.

#### ATT-019 Landed attribution fact shape
- **Requirement:** The worker shall write `fact_landed_attribution` with one row per (commit, `origin_kind`, `session_key`) carrying `repo_id`, `landed_at`, `pr_id`, `commit_class` (one of `tracked`, `bot`, `untracked`), `author_person_id`, `agent`, `model`, `lines`, `sloc` and `computed_at`.
- **Priority:** MVP-M4
- **Source:** D37; 04 §3.2c; 09 §3.4 (writer), §10 D3
- **Acceptance criteria:**
  1. Given any computed commit, when its rows are read, then `commit_class` is never `merge`, `pending` or `automation`.
  2. Given a human row, when read, then `session_key`, `agent` and `model` are empty strings.
  3. Given a line counted, when `sloc` is read, then it counts only the non-blank, non-comment lines among them.

#### ATT-020 Attribution is recomputed on change
- **Requirement:** When a commit's note version or class changes, the worker shall recompute its attribution so that afterwards the commit's rows (read with `FINAL`) reflect only the new computation, with rows from the previous computation removed.
- **Priority:** MVP-M4
- **Source:** 04 §3.2c ("Recomputed when the commit's note or class changes"); 03 §3.7
- **Acceptance criteria:**
  1. Given an untracked commit with one `untracked / 50` row, when its note arrives with 30 AI lines, then its rows are exactly `ai / s_x / 30` and `human / '' / 20` and no `untracked` row remains.
  2. Given `attribution_fact` run twice for the same commit and note, when rows are read, then they are unchanged.

#### ATT-021 Each line is counted once, where it landed
- **Requirement:** The server shall count each line once, on the commit that landed it on the default branch: the original commits for merge-commit PRs, the squash commit for squash merges, and the rewritten commits for rebase merges.
- **Priority:** MVP-M4 (squash/rebase notes: M5)
- **Source:** 07 §1.2; D36, D37
- **Acceptance criteria:**
  1. Given a PR whose 2 commits contain 35 AI lines merged with a merge commit, when M02 is computed for the repo, then it is 35.
  2. Given the same PR squash-merged, when M02 is computed, then it is 35 and comes only from the squash commit's rows.
  3. Given a PR whose 2 commits add 40 lines and is merged with a merge commit, when M02's line total for the repo is computed, then those 40 lines are counted once on the 2 original commits and 0 on the merge commit.
  4. Given the same PR squash-merged instead, when computed, then the 40 lines are counted once on the squash commit and the PR-branch commits contribute 0 (they are not landed).

#### ATT-022 Merge-commit PRs do not reduce coverage
- **Requirement:** The server shall exclude `merge`-class commits from coverage so that merging a fully tracked PR with a merge commit leaves the repo's commit coverage unchanged.
- **Priority:** MVP-M4
- **Source:** 06 M4 acceptance; D36; 07 M03
- **Acceptance criteria:**
  1. Given a repo with coverage 1.0 and a PR of 3 tracked commits merged with a merge commit, when coverage is recomputed, then it is still 1.0.

#### ATT-023 Force-push un-lands commits
- **Requirement:** When a default-branch push is forced, the worker shall set `landed = false` on every previously landed commit no longer reachable from the new tip and delete its `fact_landed_attribution` rows.
- **Priority:** MVP-M4
- **Source:** 03 §3.7; 01 F4; 04 §3.2c; 06 M4 acceptance
- **Acceptance criteria:**
  1. Given commits A–B–C landed and a force-push resetting `main` to B, when `landed_scan` runs, then C has `landed = false` and no fact rows, and A and B are unchanged.

#### ATT-024 Commit discovery before landing
- **Requirement:** When a commit is first seen on a non-default branch or a PR, the server shall record it in `repo_commits` with `landed = false` and its tracking state, so a later landing reuses the row.
- **Priority:** MVP-M4
- **Source:** 03 §3.3 diagram ("discover commits"), §3.5; 04 §1.4 `first_pushed_at`
- **Acceptance criteria:**
  1. Given commit C pushed to `feature-x` and later merged with a merge commit, when the merge lands, then C's single `repo_commits` row has `landed = true` and keeps its earlier `first_pushed_at`.

#### ATT-025 Review comment line attribution
- **Requirement:** When `comment_attribution` runs for a review comment, the worker shall blame the commented line `line` at the comment's `commit_id` with `-M -C` (or, when `line` is null, `original_line` at `original_commit_id` if that is stored, otherwise set `target_kind = unknown`, ATT-026), look the origin line up in the origin commit's note ranges, and set `target_origin_commit`, `target_kind` (`ai`, `human` or `untracked`) and, for `ai`, `target_session_key`.
- **Priority:** MVP-M4
- **Source:** 03 §3.3 "Commenting on AI lines"; 01 F5, F16; 04 §1.4; 09 §5.6 `classify_lines_via_blame`, §6.2
- **Acceptance criteria:**
  1. Given a comment on a line written by session `s_aaa`, when attributed, then `target_kind = ai` and `target_session_key = s_aaa`.
  2. Given a comment on a human-written line in a tracked commit, when attributed, then `target_kind = human`.
  3. Given a comment on a line whose origin commit has no note, when attributed, then `target_kind = untracked`.

#### ATT-026 Unresolvable comment lines
- **Requirement:** If a review comment's line cannot be blamed (no line number, file missing at `commit_id`, or commit missing from the mirror after a fetch), then the worker shall set `target_kind = unknown` and complete the job.
- **Priority:** MVP-M4
- **Source:** 04 §1.4 (`target_kind` includes `unknown`)
- **Acceptance criteria:**
  1. Given a file-level comment with `line` and `original_line` both null, when attributed, then `target_kind = unknown` and the job status is `done`.

#### ATT-027 Coverage definition
- **Requirement:** The server shall compute commit coverage as (`tracked` + `bot`) ÷ (`tracked` + `bot` + `untracked`) over landed commits, excluding `pending`, `merge` and `automation` commits, and report the `pending` count separately.
- **Priority:** MVP-M4
- **Source:** 07 M03, §1.1; 03 §3.5; D10; 09 §10 D1
- **Acceptance criteria:**
  1. Given landed commits 6 tracked, 1 bot, 3 untracked, 2 pending, 4 merge and 5 automation, when coverage is computed, then it is 0.7 and `pending = 2` is reported.

#### ATT-028 Coverage API
- **Requirement:** When a signed-in user calls `GET /v1/coverage`, the api shall return `CoverageRow` objects (`scope` `org`, `team` or `repo`; `id`; `name`; `tracked`; `bot`; `untracked`; `pending`; `coverage`) computed per ATT-027.
- **Priority:** MVP-M4
- **Source:** 09 §4.2, §4.4 `CoverageRow`; 06 M4 "Coverage view"; 01 F4
- **Acceptance criteria:**
  1. Given the ATT-027 data in repo `acme/alpha`, when `GET /v1/coverage` is called, then the `repo` row for `acme/alpha` has `tracked = 6, bot = 1, untracked = 3, pending = 2, coverage = 0.7`.
  2. Given no session cookie, when it is called, then the response is 401 with error code `unauthenticated`.

#### ATT-029 Coverage respects the per-person policy
- **Requirement:** While `per_person_views` is false, the api shall return no person-level coverage rows from `GET /v1/coverage` to members and managers (other than the caller's own); org admins and platform superusers and analysts may get them, audit-logged (PRV-005).
- **Priority:** MVP-M4
- **Source:** D14, D22, D47; 03 §4; 09 §4.2 (T31 row)
- **Acceptance criteria:**
  1. Given `per_person_views = false`, when a manager calls `GET /v1/coverage`, then no row identifies a person.
  2. Given a team of 3 people with parent team P and `min_team_size = 5`, when coverage is returned, then its counts are included in P's row and it has no row of its own (PRV-009, which applies whatever the flag's value).

#### ATT-030 Client health and coverage by environment
- **Requirement:** When a signed-in user calls `GET /v1/clients`, the api shall return client health from `client_installs` (git-ai version, OS, last seen, last metrics and last notes upload) aggregated at team level and grouped by `os`.
- **Priority:** MVP-M4
- **Source:** 06 M4 ("client health from `client_installs`"); 04 §1.6; 09 §4.2, §10 F6
- **Acceptance criteria:**
  1. Given 3 installs on macOS and 2 on Windows, when `GET /v1/clients` is called, then the response groups them into an `os = macos` group of 3 and `os = windows` group of 2, with no person identifiers in the grouped results.

#### ATT-031 Attribution performance benchmark
- **Requirement:** The project shall benchmark `landed_scan`, `attribution_fact` and `pr_snapshot` (blame `-M -C`) on the largest repo and record p50 and p95 timings in 02 before committing to the MVP schedule.
- **Priority:** MVP-M4
- **Source:** 03 §3.7; 06 M4 acceptance (benchmark); 09 §10 F5; VQ3 (§26.2)
- **Acceptance criteria:**
  1. Given the benchmark run, when 02 is read, then it contains p50 and p95 for each of the three jobs and the repo they were measured on.
  2. Given `pr_snapshot` p95 above 5 minutes, then a blocking issue is raised before M6 work starts.

#### ATT-032 Line survival on main (Phase 2)
- **Requirement:** Where Phase 2 line survival is delivered, the worker shall track the birth and death of every landed line on the default branch in `fact_line_birth` and `fact_line_death` through a `line_lifecycle` job per landed push and a one-off `backfill_lifecycle` over history, following moves and renames and recording reverts as the cause of death.
- **Priority:** P2
- **Source:** 01 F9; 06 Phase 2; 03 §3.7; 09 §3.4 (`fact_line_birth`, `fact_line_death` are Phase 2); D4
- **Acceptance criteria:**
  1. Given a moves/renames fixture where an AI-written function is moved to another file, when `line_lifecycle` runs, then no death is recorded for the moved lines.
  2. Given a revert fixture, when it runs, then the reverted lines' deaths have cause `revert`.
  3. Given the backfill over the fixture history, when compared with incremental runs over the same pushes, then the birth and death rows are identical.
- **Errors and edge cases:** M15 and M16 (§16) read these tables. [NEEDS CLARIFICATION: job names and payloads are not in 09 §6.2 (Phase 2 is outside the build plan). Blocks P2.]

### 11.3 Interfaces and data

| Item | Kind | Purpose | Contract |
|---|---|---|---|
| `landed_scan` | job | Full-ancestry landing, classification | 09 §6.2 |
| `attribution_fact` | job | Write `fact_landed_attribution` for one commit | 09 §6.2, §5.6 |
| `note_arrived` | job | Note received: reclassify, recompute, wake parked jobs | 09 §6.2 |
| `sweep` | job (every 900 s) | pending → untracked; re-queue parked jobs past deadline | 09 §6.1, §6.2 |
| `comment_attribution` | job | Attribute a review comment's line | 09 §6.2, §10 D4 |
| `GET /v1/coverage` | endpoint | `CoverageRow[]` | 09 §4.4 |
| `GET /v1/clients` | endpoint | Client health by OS | 09 §4.2, §10 F6 |
| `repo_commits` | Postgres table | landed flag, class, `bot_identity`, `pending_since`, `in_production_at` | 04 §1.4; 09 §3.2 |
| `agent_identities` | Postgres table | Agent and automation identity list | 04 §1.4 |
| `pr_landed_commits` | Postgres table | Commits each PR landed | 04 §1.4 |
| `pr_review_comments.target_*` | Postgres columns | Comment line attribution | 04 §1.4 |
| `fact_landed_attribution` | ClickHouse table | Source of % AI (D37) | 04 §3.2c |
| `untracked_grace_hours`, `min_team_size`, `per_person_views` | settings | Grace period, team roll-up, policy | 09 §5.1 |

Commit classes (07 §1.1, 09 §10 D1):

| Class | Condition | In % AI | In coverage |
|---|---|---|---|
| `tracked` | note exists | yes | covered |
| `bot` | no note; agent identity match | yes | covered |
| `pending` | no note; within grace period | no | reported separately |
| `untracked` | no note after grace period | no | not covered |
| `merge` | 2+ parents; no note; empty combined diff | no | no |
| `automation` | no note; non-AI automation identity | no | no |

### 11.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D57):
- Adding an agent identity turns matching `untracked` commits into `bot` on the next sweep; removing one never demotes existing `bot` commits (ADM-003 AC2).
- A late note does not change an `automation` commit (ATT-004, ATT-013).
- History landed by the first scan after install takes its `landed_at` from the first-parent commit of the default branch that brought it in, the same rule as live pushes (ATT-002).
- Per-person coverage is served only through the per-person policy: your own always; others to org admins and platform superusers and analysts always, and to managers for the teams they manage only with `per_person_views` on (ATT-029, PRV-005, 09 §10 G34 item 10).

---

## 12. Merge reconciliation (`REC`)

When a PR is merged in the GitHub UI by squash or rebase, GitHub creates new commits on the default branch that no developer's git-ai ever saw. The worker reproduces the CLI's own reconciliation headlessly: it runs the pinned `git-ai ci local merge` (and `ci local sync` on PR rebases) in a sandbox, which writes server notes for the new commits through the normal notes upload path. These server notes take precedence over client notes for platform-created commits. Merge-commit and fast-forward merges need no new notes because the original commits land through the full-ancestry scan. Sources: 01 F4; 02 D7, D9, D27, D36; 03 §3.4; 04 §1.2, §1.4, §1.5; 05 Findings F3, F7; 06 M5; 09 §6.1, §6.2, §10 B2, D5.

### 12.1 Behaviour
1. `pull_request.closed` with `merged = true` enqueues `reconcile_merge {pr_id}`.
2. The worker fetches the base branch, `refs/pull/N/head` and the merge commit into the mirror.
3. It checks the tracking state of the PR's source commits:
   - all `untracked` → mark the new commits `untracked`, done;
   - any `pending` → park the job on `note:<sha>` with a deadline (grace period); when the note arrives the job wakes; when the deadline passes, pending commits are treated as untracked;
   - otherwise (all tracked, or tracked and untracked mixed) → run reconciliation.
4. Reconciliation: throwaway clone of the mirror with remote `origin`, isolated `HOME`, git-ai config `notes_backend = http` pointing at the api, `GIT_AI_API_KEY` = the worker's service key; run `git-ai ci local merge --merge-commit-sha M --base-ref B --head-ref H --head-sha HS --base-sha BS --skip-push`.
5. The CLI detects the merge method: merge commit or fast-forward → no-op (fork PRs: copy fork notes); rebase → per-commit note mapping; squash → one merged note on the squash commit.
6. The daemon uploads the notes to `POST /worker/notes/upload`; they are stored as `server_reconcile` versions. The worker keeps the daemon alive until upload, then verifies every new commit has a note on the server, retrying until exhausted (then fail and alert).
7. The worker sets `merge_method`, `created_by_platform`, `pr_landed_commits`, and enqueues `pr_final`.
8. On `pull_request.synchronize`, `reconcile_sync` runs `git-ai ci local sync` the same way, then enqueues `pr_snapshot` for the new head.

### 12.2 Requirements

#### REC-001 Reconciliation is triggered by merge
- **Requirement:** When a `pull_request` webhook with action `closed` and `merged = true` is processed, the worker shall enqueue `reconcile_merge {pr_id}` with dedupe key `rmerge:{pr_id}`.
- **Priority:** MVP-M5
- **Source:** 01 F4; 03 §3.3; 09 §6.2
- **Acceptance criteria:**
  1. Given a merged PR fixture, when processed, then exactly one `reconcile_merge` job exists for that PR even if the delivery arrives twice.

#### REC-002 Mirror is fetched before reconciliation
- **Requirement:** When `reconcile_merge` starts, the worker shall fetch into the repo mirror the base branch, `refs/pull/<N>/head` and the merge commit before reading any commit.
- **Priority:** MVP-M5
- **Source:** 03 §3.4 diagram
- **Acceptance criteria:**
  1. Given a mirror last fetched before the merge, when `reconcile_merge` runs, then the merge commit and PR head are present in the mirror before the CLI is invoked.

#### REC-003 Park on pending source notes
- **Requirement:** If any source commit of the PR is `pending` when `reconcile_merge` runs, then the worker shall park the job with `waiting_on = note:<sha>` of a pending commit and `deadline = merged_at + untracked_grace_hours` (fixed from the merge time, so re-parking after a wake does not push it back).
- **Priority:** MVP-M5
- **Source:** 03 §3.4; 01 F4 (Pending); 04 §1.5; 09 §6.1 `Park`
- **Acceptance criteria:**
  1. Given a squash-merged PR whose second commit's note has not been uploaded, when `reconcile_merge` runs, then the job status is `parked` with `waiting_on = note:<that sha>` and a deadline 24 h later.

#### REC-004 Parked job wakes on note arrival
- **Requirement:** When the awaited note arrives, the worker shall re-queue the parked `reconcile_merge` job and re-evaluate the source commits' tracking states.
- **Priority:** MVP-M5
- **Source:** 03 §3.2, §3.4; 04 §1.5; 06 M5 acceptance ("a source note uploaded after the merge triggers reconciliation")
- **Acceptance criteria:**
  1. Given the parked job from REC-003, when the missing note is uploaded, then the job runs again and its final result equals that of a squash merge where all notes were present beforehand.

#### REC-005 Deadline treats pending as untracked
- **Requirement:** When a parked reconciliation job's deadline passes and the sweep re-queues it with `deadline_passed = true`, the worker shall treat still-pending source commits as untracked and proceed.
- **Priority:** MVP-M5
- **Source:** 03 §3.4; 09 §6.1 (sweep re-queues parked jobs past deadline)
- **Acceptance criteria:**
  1. Given a parked job and the test clock advanced past its deadline, when the sweep runs, then the job is queued with `deadline_passed = true` and completes without waiting again.

#### REC-006 Untracked PRs stay untracked
- **Requirement:** If every source commit of a merged PR is `untracked`, then the worker shall finish reconciliation without running the CLI and without writing a server note, so the commits the merge created become `untracked` through the sweep (ATT-011) once the grace period ends.
- **Priority:** MVP-M5
- **Source:** 03 §3.4; 06 M5 acceptance; D10
- **Acceptance criteria:**
  1. Given a squash-merged PR whose commits never had notes, when reconciliation finishes after the deadline, then the squash commit is `untracked` and no fact row has `origin_kind = human`.

#### REC-021 Late source notes re-run reconciliation
- **Requirement:** When the first note for a commit arrives (`note_arrived`) and that commit is in `pr_commits` of a PR with `merge_method` `squash` or `rebase` merged within the last `late_note_reconcile_days` (default 30), the worker shall enqueue `reconcile_merge {pr_id}` for that PR, so the late note is carried into the commits the merge created and the newer `server_reconcile` version becomes current.
- **Priority:** MVP-M5
- **Source:** owner decision 2026-10-29 (§26.7, resolves NC38); D57; 09 §10 G28
- **Acceptance criteria:**
  1. Given a squash-merged PR whose author's notes were all missing at the deadline (squash commit `untracked`), when those notes are uploaded 10 days after the merge, then `reconcile_merge` runs again, the squash commit gets a `server_reconcile` note and becomes `tracked`, and `fact_landed_attribution` shows its AI lines.
  2. Given the same PR with the notes uploaded 31 days after the merge, when `note_arrived` runs, then no `reconcile_merge` is enqueued.
  3. Given a PR merged with a merge commit, when a late note arrives for one of its commits, then no `reconcile_merge` is enqueued (the note applies directly, ATT-013).
  4. Given a new version of a note that already existed, when `note_arrived` runs, then no `reconcile_merge` is enqueued.
- **Errors and edge cases:** if reconciliation already wrote a server note for the merge (some source notes were present at the deadline), the pinned CLI reports `authorship already exists`; T33 re-runs it so that it does not see that note and uploads the result as a new version, which wins under D9 (owner decision, §26.7; checked in M5, VQ9). If the pinned CLI can't be made to do that, T33 logs `late_note_not_applied` with the PR id and the PR keeps its earlier attribution. A queued, parked or running `reconcile_merge` for the PR is not duplicated (dedupe key `rmerge:{pr_id}`).

#### REC-007 Reconciliation runs the pinned upstream CLI
- **Requirement:** The worker shall derive notes for squash and rebase merge results only by running the pinned git-ai binary's `ci local merge` (and `ci local sync`) command, never by reimplementing the rewrite logic.
- **Priority:** MVP-M5
- **Source:** D7, D27; 03 §2 worker, §3.4; 05 Findings F3
- **Acceptance criteria:**
  1. Given a squash merge, when reconciliation runs, then the worker logs show one invocation of `GITAI_BIN ci local merge` with `--merge-commit-sha`, `--base-ref`, `--head-ref`, `--head-sha`, `--base-sha` and `--skip-push`.
  2. Given the worker source, when searched, then no code computes note ranges for rewritten commits itself.

#### REC-008 Reconciliation sandbox
- **Requirement:** The worker shall run git-ai for reconciliation in a throwaway clone whose remote is named `origin`, with an isolated `HOME`, git-ai configured with `notes_backend = http` pointing at the api and `GIT_AI_API_KEY` set to the worker's service key, with network access limited to the api and GitHub, the mirror read-only, and CPU, memory and time limits: the CLI run is limited to 10 minutes and the job fails after 3 attempts; CPU and memory are capped by the worker pod's resource limits and network by Kubernetes NetworkPolicy (owner decision, §26.7).
- **Priority:** MVP-M5
- **Source:** 03 §3.4, §4 "Sandbox"; 05 Findings F3 (remote `origin` hard-coded); 09 §10 B2
- **Acceptance criteria:**
  1. Given a reconciliation run, when the sandbox is inspected, then `HOME` is a fresh temporary directory, `git remote` lists only `origin`, and the mirror directory is not writable from the sandbox.
  2. Given a run exceeding the time limit, when it is killed, then the job is retried rather than marked done.
  3. Given the job finishes, when the filesystem is inspected, then the throwaway clone and `HOME` have been removed.

#### REC-009 Notes upload is confirmed before completion
- **Requirement:** The worker shall keep the git-ai daemon running until it has uploaded the notes (`git-ai await` or polling the server), and mark the job done only after the server holds a note for every commit the merge created.
- **Priority:** MVP-M5
- **Source:** D27; 03 §3.4; 05 Findings F3 (async daemon upload)
- **Acceptance criteria:**
  1. Given a rebase merge creating 3 commits, when the job is `done`, then `notes` has a row for each of the 3 SHAs.
  2. Given the notes upload failing on every retry, when the job's attempts are exhausted, then its status is `failed` with a `last_error` naming the missing SHAs and an alert is raised.

#### REC-010 Server notes are versioned as `server_reconcile`
- **Requirement:** When a note is uploaded by a principal holding scope `notes:reconcile`, the api shall store it as a new `note_versions` row with `source = server_reconcile`, and set `created_by_platform = true` and `tracking_source = server` on the commits the merge created.
- **Priority:** MVP-M5
- **Source:** 09 §10 B2; 04 §1.2, §1.4; D9; 03 §3.4
- **Acceptance criteria:**
  1. Given a squash merge, when reconciliation completes, then the squash commit's current `note_versions.source` is `server_reconcile`, `created_by_platform = true` and `tracking = tracked`.

#### REC-011 Platform notes take precedence
- **Requirement:** While a commit has `created_by_platform = true`, the server shall keep its newest `server_reconcile` note version as current even when a later `client` version is uploaded, and retain every version.
- **Priority:** MVP-M5
- **Source:** D9; 04 §1.2; 01 F4 (Conflicting writers)
- **Acceptance criteria:**
  1. Given a squash commit with a server note, when a developer uploads a different client note for the same SHA, then `GET /worker/notes/` returns the server note and `note_versions` holds both versions.
  2. Given a squash commit created by the platform with a `server_reconcile` note, when a client uploads a different note for the same SHA, then `note_versions` gains a row but `GET /worker/notes/` still returns the server version (I4 `test_I4_platform_precedence`).
  3. Given a commit not created by the platform, then the newest version is current.

#### REC-012 Merge-commit and fast-forward merges
- **Requirement:** When the CLI classifies a merge as a merge commit (2+ parents) or a fast-forward, the worker shall write no new notes, rely on the full-ancestry landed scan for the PR's own commits, and leave the merge commit to be classed `merge` (or by its note if it has conflict-resolution lines).
- **Priority:** MVP-M5
- **Source:** 03 §3.4 (N1); D36; 05 Findings F3, F7
- **Acceptance criteria:**
  1. Given a PR with 2 commits (40 AI lines, then −5 AI +5 human) merged with a merge commit on `acme/alpha`, when the merge completes, then `git-ai blame` on `main` in a fresh clone (notes from the server) attributes 35 AI lines to the PR author's session, `fact_landed_attribution` AI lines = 35, and the merge commit is class `merge`.

#### REC-013 Fork PRs copy fork notes
- **Requirement:** When a merge-commit-merged PR comes from a fork (`head_repo_full_name` differs from the base repo), the worker shall pass `--fork-clone-url` so the CLI copies the fork's notes.
- **Priority:** MVP-M5
- **Source:** 03 §3.4 (fork PR: copy fork notes); 05 Findings F3
- **Acceptance criteria:**
  1. Given a merged fork PR, when reconciliation runs, then the CLI invocation includes `--fork-clone-url` with the fork's clone URL.

#### REC-014 Squash merges
- **Requirement:** When the CLI classifies a merge as a squash, the server shall end with one note on the squash commit that attributes to the PR's sessions the AI lines present at the PR head.
- **Priority:** MVP-M5
- **Source:** 03 §3.4 (N3); 05 Findings F3; 06 M5 acceptance; 06 M4 acceptance (squash facts without Committed)
- **Acceptance criteria:**
  1. Given the REC-012 PR squash-merged on `acme/beta`, when reconciliation completes, then the squash commit has a `server_reconcile` note, class `tracked`, `fact_landed_attribution` AI = 35, and `git-ai blame` on `main` matches blame at the PR head.
  2. Given that squash, when ClickHouse is queried, then no `fact_committed` row exists for the squash commit and its facts still exist.

#### REC-015 Rebase merges
- **Requirement:** When the CLI classifies a merge as a rebase, the server shall end with a note on each rebased commit, mapped from the corresponding original commit.
- **Priority:** MVP-M5
- **Source:** 03 §3.4 (N2); 05 Findings F3; 06 M5 acceptance
- **Acceptance criteria:**
  1. Given the REC-012 PR rebase-merged on `acme/gamma`, when reconciliation completes, then each rebased commit has a `server_reconcile` note and the AI total across them is 35.

#### REC-016 Merge method and landed commits are recorded
- **Requirement:** When reconciliation completes, the worker shall set `pull_requests.merge_method` (`merge`, `squash` or `rebase`) from the merge commit's parent count and the commits the merge created (a fast-forward merge is recorded as `rebase` with no new commits; owner decision, §26.7), and fill `pr_landed_commits` with the commits the PR landed.
- **Priority:** MVP-M5
- **Source:** 09 §10 D5; 04 §1.4
- **Acceptance criteria:**
  1. Given the three strategies from REC-012, REC-014 and REC-015, when each completes, then `merge_method` is `merge`, `squash` and `rebase` respectively.
  2. Given the squash case, then `pr_landed_commits` holds only the squash commit; given the merge-commit case, it holds the PR's original commits.
  3. Given a fast-forward merge, then `merge_method` is `rebase` and `pr_landed_commits` holds the PR's original commits.

#### REC-017 Follow-up jobs after reconciliation
- **Requirement:** When `reconcile_merge` completes, the worker shall enqueue `pr_final {pr_id}` and, through `note_arrived`, `attribution_fact` for each commit that received a server note.
- **Priority:** MVP-M5
- **Source:** 03 §3.3 diagram; 09 §6.2
- **Acceptance criteria:**
  1. Given a completed squash reconciliation, when jobs are listed, then a `pr_final` job with dedupe `final:{pr_id}` exists and the squash commit has `fact_landed_attribution` rows.

#### REC-018 PR rebase (synchronize) reconciliation
- **Requirement:** When `reconcile_sync {pr_id, previous_head_sha, head_sha}` runs, the worker shall run `git-ai ci local sync --previous-head-sha <prev> --head-sha <head> --base-ref <base>` in the same sandbox as REC-008, verify the notes reached the server, and then enqueue `pr_snapshot {pr_id, head_sha}`.
- **Priority:** MVP-M5
- **Source:** 03 §3.3, §3.4 notes; 01 F4; 05 Findings F3; 09 §6.2
- **Acceptance criteria:**
  1. Given a PR branch force-pushed after a rebase, when `reconcile_sync` runs, then the rewritten head commits have notes on the server and a `pr_snapshot` for the new head is queued.
  2. Given an ordinary push whose new head extends the previous head, when `reconcile_sync` runs, then it queues `pr_snapshot` for the new head without creating a sandbox or parking, even if earlier commits have no notes yet (owner decision, §26.7).

#### REC-019 Reconciliation emits no metrics
- **Requirement:** The server shall compute % AI for squash and rebase results from the notes on the landed commits only, without requiring any git-ai metrics event for those commits.
- **Priority:** MVP-M5
- **Source:** 03 §3.4 notes ("`ci` emits no metrics"); D37; 05 Findings F3, F7
- **Acceptance criteria:**
  1. Given REC-014's squash, when M01 is computed for the repo, then the squash commit contributes 35 AI lines.

#### REC-020 Reconciliation is idempotent
- **Requirement:** When `reconcile_merge` or `reconcile_sync` runs again for the same input, the worker shall not create new note versions or change any row.
- **Priority:** MVP-M5
- **Source:** 09 §9 item 4; 04 §1.2 (content-hash upsert rule)
- **Acceptance criteria:**
  1. Given a completed squash reconciliation, when the job is run again, then the count of `note_versions` rows for the squash commit is unchanged.

### 12.3 Interfaces and data

| Item | Kind | Purpose | Contract |
|---|---|---|---|
| `reconcile_merge {pr_id}` | job | Reconcile a merged PR | 09 §6.2 |
| `reconcile_sync {pr_id, previous_head_sha, head_sha}` | job | Reconcile a rebased PR branch | 09 §6.2 |
| `git-ai ci local merge`, `git-ai ci local sync` | pinned CLI | Rewrite logic (D7) | 05 Findings F3 |
| `POST /worker/notes/upload` | endpoint | Server notes arrive through the normal path | 05 §5 |
| `GITAI_BIN`, `GITAI_SERVICE_API_KEY` | config | Pinned binary, service key with `notes:read`, `notes:write`, `notes:reconcile` | 09 §7, §10 B2 |
| `note_versions.source` | column | `client`, `server_reconcile` or `migration` | 04 §1.2 |
| `repo_commits.created_by_platform`, `tracking_source` | columns | Platform precedence | 04 §1.4 |
| `pull_requests.merge_method`, `pr_landed_commits` | column, table | Merge outcome | 04 §1.4 |
| `jobs.waiting_on`, `deadline`, `deadline_passed` | columns | Parking on notes | 04 §1.5; 09 §6.1 |

### 12.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D57):
- A first note for a source commit of a squash or rebase PR merged in the last 30 days re-runs reconciliation (REC-021).
- A fast-forward merge is recorded as `rebase` with no new commits (REC-016).
- Sandbox: 10-minute CLI timeout, 3 attempts before the job fails, notes verification for up to 120 s; CPU and memory capped by the worker pod's limits, network by NetworkPolicy (REC-008).
- Whether the daemon finishes its async upload before the process exits is checked in M5 (VQ4, §26.2); REC-009's verification loop is the mitigation.

---

## 13. PR snapshots and the funnel (`FUN`)

The rejection funnel measures how many AI lines are lost between being written and landing. This section covers the server-computed stages: PR head snapshots (stage 3, AI lines at the PR's peak), the final outcome per PR (landed and review-rejected AI lines), the PR-level AI share, and the per-line PR attribution view. Stages 0 (edit decisions, OTel), 1 (gross agent output from checkpoints) and 2 (committed unedited, from Committed events) are computed from ingested data and defined as metrics in 07 §2.2. Sources: 01 F8; 02 D39, D41; 03 §3.3, §3.6; 04 §3.2; 06 M6; 07 §2.2, §2.3; 09 §4.2, §4.4 `PrAttribution`, §6.2, §10 D5, E1–E3.

### 13.1 Behaviour
1. `pr_snapshot(pr, head_sha)` runs when a PR is opened, reopened or marked ready for review, and after every `reconcile_sync`. It computes the net diff `merge_base(base, head)..head`, blames each added line at `head` with `-M -C`, looks the origin line up in `note_ranges`, and stores per-session AI, human and untracked line counts for that head.
2. `pr_final(pr)` runs after `reconcile_merge` (merged) or on close without merge. For a merged PR, landed AI lines per session are the attribution of the reconciled result on the base branch over `base_before..base_after`; for an unmerged PR they are 0. Peak per session is the maximum over the PR's snapshots; review-rejected AI lines = Σ max(0, peak − landed).
3. `GET /v1/prs/{id}/attribution` returns the PR's files with a kind (`ai`, `human`, `untracked`) and session for every line, rendered by `pr_attribution_render` and cached in Blob.

### 13.2 Requirements

#### FUN-001 Snapshot triggers
- **Requirement:** The worker shall run `pr_snapshot {pr_id, head_sha}` (dedupe `snap:{pr_id}:{head_sha}`) when a PR is opened, reopened or marked ready for review, and after each completed `reconcile_sync`.
- **Priority:** MVP-M6
- **Source:** 03 §3.3 diagram; 09 §6.2
- **Acceptance criteria:**
  1. Given a PR opened at head H1 and rebased to H2, when both events are processed, then snapshots exist for (pr, H1) and (pr, H2).

#### FUN-002 Snapshot computation
- **Requirement:** When `pr_snapshot` runs, the worker shall classify every added line of the net diff `merge_base(base, head)..head` (ignore patterns applied) by blaming it at `head` with `-M -C --porcelain` and looking up the origin commit's note ranges, as `ai` (with session), `human` or `untracked`.
- **Priority:** MVP-M6
- **Source:** 03 §3.6; 09 §5.5 `net_added_lines`, `blame`; §5.6 `classify_lines_via_blame`
- **Acceptance criteria:**
  1. Given a PR whose head adds 100 lines, 80 from session `s_a` and 20 by a human in tracked commits, when snapshotted, then the snapshot has `s_a: ai 80` and human 20.
  2. Given a PR containing one untracked commit adding 10 lines, then those 10 lines are counted as `untracked_lines`.

#### FUN-003 Snapshot storage
- **Requirement:** The worker shall write exactly one `fact_pr_snapshot` row per (pr, head_sha, session) with `snapshot_at`, `session_key`, `agent`, `model`, `ai_lines`, `human_lines` and `untracked_lines`, adding no rows when the same snapshot runs again.
- **Priority:** MVP-M6
- **Source:** 04 §3.2; 09 §3.4 (writer), §9 item 4
- **Acceptance criteria:**
  1. Given `pr_snapshot` run twice for the same (pr, head_sha), when `fact_pr_snapshot` is read with `FINAL`, then the row count is the same as after the first run.

#### FUN-004 Peak AI lines per session
- **Requirement:** When `pr_final` runs, the worker shall set each session's `peak_ai_lines` to the maximum `ai_lines` of that session across all of the PR's snapshots.
- **Priority:** MVP-M6
- **Source:** 03 §3.6; 07 M14
- **Acceptance criteria:**
  1. Given snapshots with `s_a` at 100 then 70 AI lines, when `pr_final` runs, then `peak_ai_lines` for `s_a` is 100.

#### FUN-005 Landed AI lines for a merged PR
- **Requirement:** When `pr_final` runs for a merged PR, the worker shall set each session's `landed_ai_lines` (and `landed_human_lines`) from the attribution of the reconciled result on the base branch over `base_before..base_after` of the merge push.
- **Priority:** MVP-M6
- **Source:** 03 §3.6; 09 §10 D5 (push `before_sha`/`after_sha`)
- **Acceptance criteria:**
  1. Given the scripted PR (AI writes 100 lines; a human deletes 30 of them in a later PR commit; merge), when `pr_final` runs, then for that session peak = 100, landed = 70, rejected = 30.

#### FUN-006 Closed-unmerged PRs
- **Requirement:** When `pr_final` runs for a PR closed without merging, the worker shall set `outcome = closed`, `landed_ai_lines = 0` and `rejected_ai_lines = peak_ai_lines` for every session.
- **Priority:** MVP-M6
- **Source:** 03 §3.6; 07 M14; 06 M6 acceptance; 01 F8
- **Acceptance criteria:**
  1. Given a PR with 50 AI lines at peak closed without merge, when `pr_final` runs, then landed = 0 and rejected = 50.

#### FUN-007 Review-rejected AI lines
- **Requirement:** The worker shall compute `rejected_ai_lines` per session as max(0, `peak_ai_lines` − `landed_ai_lines`).
- **Priority:** MVP-M6
- **Source:** 03 §3.6; 07 M14
- **Acceptance criteria:**
  1. Given a session with peak 40 and landed 45 (lines added after the last snapshot), when computed, then rejected = 0.

#### FUN-008 Final fact storage
- **Requirement:** The worker shall write `fact_pr_final` with one row per (pr, session) carrying `outcome` (`merged` or `closed`), `merge_method`, `closed_at`, `agent`, `model`, `peak_ai_lines`, `landed_ai_lines`, `rejected_ai_lines` and `landed_human_lines`, replacing earlier rows for the same PR on recomputation, and deleting them when the PR is reopened.
- **Priority:** MVP-M6
- **Source:** 04 §3.2; 09 §3.4
- **Acceptance criteria:**
  1. Given `pr_final` run twice for the same PR, when read with `FINAL`, then exactly one row per session exists with the latest values.
  2. Given a PR closed without merging and then reopened, when the `reopened` webhook is processed, then `fact_pr_final` has no rows for it and its `ai_share_landed`, `ai_share_peak`, `landed_lines` and `landed_ai_lines` are NULL; when it is closed again, the rows are recomputed (owner decision, §26.7).

#### FUN-009 PR-level AI share
- **Requirement:** When `pr_final` runs, the worker shall store on `pull_requests` the PR's `landed_lines`, `landed_ai_lines`, `ai_share_landed` (07 M01 at PR grain: landed AI lines ÷ (landed AI lines + landed human lines), untracked lines excluded from both; NULL if no tracked or bot lines landed) and `ai_share_peak`.
- **Priority:** MVP-M6
- **Source:** 07 §2.3 (PR AI share, bands 0–25 / 25–75 / 75–100 %); 09 §10 E3
- **Acceptance criteria:**
  1. Given a merged PR landing 70 AI and 30 human lines, when `pr_final` runs, then `ai_share_landed = 0.7`.
  2. Given a merged PR landing 70 AI, 30 human and 50 untracked lines, when `pr_final` runs, then `ai_share_landed = 0.7`.
  3. Given a PR closed unmerged, then `ai_share_landed` is NULL.

#### FUN-010 Stage 1 is reported as churn, not rejection
- **Requirement:** The server shall label funnel stage 1 (Σ checkpoint `lines_added` for `kind = ai_agent`, M11) and its ratio to committed AI lines (M12) as gross agent output and agent churn, and not present either as a rejection measure.
- **Priority:** MVP-M6
- **Source:** D39; 07 M11, M12; 01 F8; 05 §0 F7 (checkpoint counts are deltas)
- **Acceptance criteria:**
  1. Given an agent that rewrites one file 5 times before committing 20 lines, when the funnel is shown, then M11 for that session is at least 5 × its committed AI lines, M14 is unaffected, and no label on stage 1 contains "reject".

#### FUN-011 (merged into NFR-004)
Snapshot performance target: merged into NFR-004 to keep one normative statement per behaviour; this ID is retired.

#### FUN-012 PR attribution endpoint
- **Requirement:** When a signed-in user calls `GET /v1/prs/{id}/attribution`, the api shall return a `PrAttribution` object listing, for each file of the PR, every added line with `kind` (`ai`, `human` or `untracked`), `session_key`, `agent` and `model`, plus `merge_method`, `state` and `ai_share_landed`.
- **Priority:** MVP-M7
- **Source:** 09 §4.2, §4.4 `PrAttribution`
- **Acceptance criteria:**
  1. Given the FUN-002 PR, when the endpoint is called, then the AI lines carry `kind = ai` and `session_key = s_a`, and the human lines carry `kind = human` with null session fields.
  2. Given an unknown PR id, then the response is 404 with code `not_found`.

#### FUN-013 PR attribution contains no person fields
- **Requirement:** The api shall include no person identifier (name, email or person id) in `PrAttribution`, with session links that resolve to transcripts only for the session owner, org admins and platform superusers.
- **Priority:** MVP-M7
- **Source:** D41; 09 §4.4 (comment on `PrAttribution`)
- **Acceptance criteria:**
  1. Given any `PrAttribution` response, when its JSON keys are listed, then none of them is `person_id`, `email`, `author` or `display_name`.
  2. Given a member who does not own session `s_a`, when they open `/v1/sessions/s_a/transcript`, then the response is 403.

#### FUN-014 PR attribution rendering and cache
- **Requirement:** The worker shall render PR attribution in job `pr_attribution_render {pr_id, head_sha}` (dedupe `pra:{pr_id}:{head_sha}`) and store the result in Blob container `cache` under `pr-attribution/{org_id}/{pr_id}/{head_sha}.json`, setting `truncated = true` when the result was cut short.
- **Priority:** MVP-M7
- **Source:** 09 §10 E1, E2
- **Acceptance criteria:**
  1. Given a rendered PR, when the `cache` container is listed, then the object exists at the stated key and the api serves it without re-rendering.
  2. Given the cache container, when its lifecycle policy is read, then objects expire after 30 days.
  3. Given an uncached PR, when its attribution is requested, then a `pr_attribution_render` job is enqueued (dedupe key `pra:{pr_id}:{head_sha}`) and, after it completes, the blob exists and the endpoint returns it.
  4. Given the job runs twice for the same PR and head, when it completes, then the blob content is identical and only one blob exists.
- **Errors and edge cases:** while the job is pending the endpoint returns a "rendering" state the page can poll; see Open items for the exact status code.

### 13.3 Interfaces and data

| Item | Kind | Purpose | Contract |
|---|---|---|---|
| `pr_snapshot {pr_id, head_sha}` | job | Stage 3 snapshot | 09 §6.2 |
| `pr_final {pr_id}` | job | Peak, landed, rejected per session | 09 §6.2 |
| `pr_attribution_render {pr_id, head_sha}` | job | Per-line PR attribution, cached | 09 §10 E1 |
| `GET /v1/prs/{id}`, `GET /v1/prs/{id}/attribution` | endpoints | PR detail and `PrAttribution` | 09 §4.2, §4.4 |
| `fact_pr_snapshot`, `fact_pr_final` | ClickHouse tables | Funnel facts | 04 §3.2 |
| `pull_requests.{landed_lines, landed_ai_lines, ai_share_landed, ai_share_peak}` | columns | PR AI share | 09 §10 E3 |
| `cache` container | Blob | PR attribution cache, 30-day lifecycle | 09 §10 E2 |

Funnel stages (07 §2.2): stage 0 M10 (edit acceptance, OTel); stage 1 M11, M12 (gross output, churn; D39); stage 2 M13 (committed unedited); stage 3 M14 (review rejection, this section); stage 4 M15, M16 (survival, revert rate; P2).

### 13.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D58):
- When no cached render exists, `GET /v1/prs/{id}/attribution` queues `pr_attribution_render` and returns 202 with a retry hint (DSH-018).
- A merged PR's attribution shows the lines it landed; above 20,000 lines the per-line detail is dropped and `truncated` is set (T36).
- When a closed PR is reopened, its `fact_pr_final` rows are deleted and its PR-level shares cleared; `pr_final` recomputes them at the next close (FUN-008).
- A push that only extends the PR head takes its snapshot straight away, without the sandbox or the wait for notes; only rebased or force-pushed heads run `ci local sync` (REC-018).

---

## 14. Production marking (`PRD`)

"In production" is computed by a pluggable provider configured per repo (an org default plus per-repo overrides): GitHub deployment statuses, release tags, a production branch, or an API call from a CD pipeline. Each production event is recorded as a deployment, and `production_mark` stamps `in_production_at` on every landed commit reachable from the deployed SHA. This feeds lead time to production (M27), change-failure rate (M28) and `public_v1_sessions.total_production_lines`. Repos with no working provider show "not configured", never zero. Sources: 01 F5, F16; 02 D33; 03 §3.3 "Production lines"; 04 §1.4; 06 M4, M7; 07 M27, M28; 09 §4.2, §6.2, §10 D6, E3, E4.

### 14.1 Behaviour
1. Production events arrive from four providers: `github_deployments` (a successful `deployment_status` in a production environment), `release_tag` (a push creating a tag matching the repo's pattern), `branch` (a push to the repo's production branch) and `api` (`POST /v1/deployments`).
2. Each event becomes a `deployments` row `(repo, provider, external_id, sha, environment, is_production, succeeded_at)`.
3. If the repo's configured provider matches, `production_mark {repo_id, deployment_id}` marks every landed commit reachable from the SHA that is not yet marked with `in_production_at`, and records how many commits and AI lines the deployment released.
4. A ClickHouse dictionary exposes each repo's production status so dashboards can show "not configured".

### 14.2 Requirements

#### PRD-001 Production provider configuration
- **Requirement:** The server shall determine each repo's production provider from `repo_production_config`, using the repo's own row if present and otherwise the org default row (`repo_id` NULL), with provider one of `github_deployments`, `release_tag`, `branch` or `api` and provider parameters in `params`.
- **Priority:** MVP-M7 (`github_deployments` path in M4)
- **Source:** D33; 03 §3.3; 04 §1.4
- **Acceptance criteria:**
  1. Given an org default `github_deployments` and an override `release_tag {"tag_pattern":"v*"}` on `acme/alpha`, when the provider is resolved, then `acme/alpha` uses `release_tag` and `acme/beta` uses `github_deployments`.

#### PRD-002 Only the configured provider marks production
- **Requirement:** The server shall record production events from every provider in `deployments` but mark commits as in production only for events from the provider configured for that repo (09 §10 G16: `production_mark` decides inside the job and completes as a no-op for other providers).
- **Priority:** MVP-M7
- **Source:** 03 §3.3 ("Only the providers configured for the repo are acted on")
- **Acceptance criteria:**
  1. Given `acme/alpha` configured for `release_tag`, when a successful GitHub `deployment_status` to `production` arrives and its `production_mark` job has run, then a `deployments` row exists and no commit's `in_production_at` changed.

#### PRD-003 `github_deployments` provider
- **Requirement:** When a `deployment_status` with state `success` arrives for a deployment whose environment is in `production_environments` and the repo's provider is `github_deployments`, the worker shall enqueue `production_mark {repo_id, deployment_id}` (dedupe `prod:{deployment_id}`).
- **Priority:** MVP-M4
- **Source:** D33; 03 §3.3; 06 M4 acceptance; 09 §6.2
- **Acceptance criteria:**
  1. Given a successful deployment of SHA S to `production`, when processed, then every landed commit reachable from S has `in_production_at` set and a `fact_deployment` row exists after the next `facts_sync`.

#### PRD-004 `release_tag` provider
- **Requirement:** When a push creates a tag matching the repo's configured `tag_pattern` and the repo's provider is `release_tag`, the worker shall record a production deployment (`provider = release_tag`, `external_id` = tag name, `sha` = tagged commit) and enqueue `production_mark`.
- **Priority:** MVP-M7
- **Source:** D33; 03 §3.3 provider table; 09 §10 D6
- **Acceptance criteria:**
  1. Given `acme/alpha` configured with `tag_pattern = v*`, when tag `v1.0.0` is pushed, then `in_production_at` is set on the commits reachable from the tag and M27 has a value for them.
  2. Given tag `nightly-5` pushed to the same repo, then no deployment is recorded.

#### PRD-005 `branch` provider
- **Requirement:** When a push updates the repo's configured production branch and the repo's provider is `branch`, the worker shall record a production deployment (`provider = branch`, `external_id` = push id, `sha` = the push's `after`) and enqueue `production_mark`.
- **Priority:** MVP-M7
- **Source:** D33; 03 §3.3 provider table
- **Acceptance criteria:**
  1. Given `{"branch":"release"}` configured, when `release` is pushed to commit R, then commits reachable from R are marked in production.

#### PRD-006 Production hook on pushes
- **Requirement:** The worker shall implement `production::on_push(stores, repo_id, push)`, called by `push_record` for every push, as the entry point for the `release_tag` and `branch` providers.
- **Priority:** MVP-M7 (placeholder from M4)
- **Source:** 09 §10 D6
- **Acceptance criteria:**
  1. Given a repo with no `release_tag` or `branch` configuration, when any push is processed, then `on_push` records nothing and returns without error.

#### PRD-007 `api` provider
- **Requirement:** When a caller with a service API key holding scope `deployments:write` posts `{repo, sha, environment, at}` to `POST /v1/deployments`, the api shall record a deployment with `provider = api` and, if the environment is a production environment and the repo's provider is `api`, enqueue `production_mark`.
- **Priority:** MVP-M7
- **Source:** D33; 03 §3.3 provider table; 09 §4.2, §10 B2
- **Acceptance criteria:**
  1. Given a valid key with `deployments:write`, when it posts a production deployment for `acme/alpha`, then the response is 2xx, a `deployments` row with `provider = api` exists, and the commits reachable from `sha` get `in_production_at = at`.
  2. Given a key without `deployments:write`, then the response is 403 and nothing is recorded.
  3. Given no key, then the response is 401.
  4. Given a service key with `deployments:write` and a repo configured with provider `api`, when a deployment to `production` is posted, then the commits reachable from `sha` get `in_production_at = at`.
  5. Given a key without that scope, when posted, then it returns 403.

#### PRD-008 Deployment records are idempotent
- **Requirement:** The server shall keep at most one `deployments` row per (`provider`, `external_id`).
- **Priority:** MVP-M4
- **Source:** 04 §1.4 (`UNIQUE (org_id, provider, external_id)`)
- **Acceptance criteria:**
  1. Given the same tag push or `deployment_status` processed twice, when `deployments` is read, then one row exists for it.

#### PRD-009 Production marking
- **Requirement:** When `production_mark` runs, the worker shall set `in_production_at` (to the deployment's success time) on every landed commit reachable from the deployment's SHA whose `in_production_at` is NULL, and leave already-marked commits unchanged.
- **Priority:** MVP-M4
- **Source:** 03 §3.3 "Production lines"; 04 §1.4
- **Acceptance criteria:**
  1. Given commits A, B, C landed and deployment D1 at B, then D2 at C, when both are marked, then A and B carry D1's time and C carries D2's time.
  2. Given `production_mark` run twice for D1, then no `in_production_at` value changes.

#### PRD-010 Release counts per deployment
- **Requirement:** When `production_mark` runs, the worker shall store on the deployment the number of commits it newly marked (`commits_released`) and their AI lines from `fact_landed_attribution` (`ai_lines_released`).
- **Priority:** MVP-M7
- **Source:** 09 §10 E3; 04 §3.2b `fact_deployment`
- **Acceptance criteria:**
  1. Given a deployment newly releasing 2 commits with 30 and 10 AI lines, then `commits_released = 2` and `ai_lines_released = 40`.

#### PRD-011 "Not configured" is never shown as zero
- **Requirement:** While a repo has no working production provider (its effective provider has produced no successful production deployment yet; owner decision, §26.7), the server shall report its production metrics (M27, M28, `total_production_lines`) as "not configured" (null), never as zero, exposing the status through Postgres view `v_repo_production_status` and ClickHouse dictionary `dict_repo_production`.
- **Priority:** MVP-M7
- **Source:** D33; 03 §3.3; 07 M27; 09 §10 E4
- **Acceptance criteria:**
  1. Given a repo with no provider configuration and no production deployments, when M27 is queried through Cube, then the result for the repo is null with status "not configured", not 0.

#### PRD-012 Lead time data
- **Requirement:** The server shall make `in_production_at` and the PR `merged_at` of every landed commit available in ClickHouse so lead time to production (`in_production_at − merged_at`, M27) can be computed.
- **Priority:** MVP-M7
- **Source:** 07 M27; 04 §1.4, §3.2d
- **Acceptance criteria:**
  1. Given a commit merged at 10:00 and marked in production at 14:00, when M27 is computed for it, then it is 4 hours.

### 14.3 Interfaces and data

| Item | Kind | Purpose | Contract |
|---|---|---|---|
| `POST /v1/deployments {repo, sha, environment, at}` | endpoint | `api` provider; service key with `deployments:write` | 09 §4.2 |
| `production_mark {repo_id, deployment_id}` | job | Stamp `in_production_at` | 09 §6.2 |
| `production::on_push` | TypeScript hook | `release_tag` and `branch` providers | 09 §10 D6 |
| `deployments`, `deployment_statuses`, `repo_production_config` | Postgres tables | Production events and config | 04 §1.4 |
| `repo_commits.in_production_at` | column | Production timestamp | 04 §1.4 |
| `deployments.{commits_released, ai_lines_released}` | columns | Release counts | 09 §10 E3 |
| `v_repo_production_status`, `dict_repo_production` | view, dictionary | "Not configured" status for Cube | 09 §10 E4 |
| `fact_deployment` | ClickHouse table | Deployment facts | 04 §3.2b |
| `production_environments` | setting | Default `["production","prod"]` | 04 §1.6 |
| `GET/PUT /v1/admin/production-config` | endpoint | Admin configuration (see §19) | 09 §4.2 |

### 14.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D58):
- The org default provider is `github_deployments`; admins set per-repo overrides during pilot onboarding, and the pilot checklist records which repos use which (OPS-016).
- A repo counts as configured once its effective provider has produced at least one successful production deployment (PRD-011).
- `POST /v1/deployments` takes `repo` as `owner/name` or a URL, returns 201 with the deployment id, and uses the caller's `id` (else `sha:environment:time`) as the idempotency key (T38).

---

## 15. Facts sync and analytics stores (`FCT`)

Postgres holds the GitHub activity and commit state as the source of truth (D32); ClickHouse holds every analytics fact. `facts_sync` copies changed Postgres rows into ClickHouse fact tables and Postgres copies every 2 minutes using `updated_at` watermarks, so every Cube model reads only ClickHouse (D46). Dimension data (people, teams, repos) reaches ClickHouse through dictionaries refreshed from Postgres every 5 minutes. Sources: 02 D32, D35, D46; 03 §2 Cube, §5; 04 §3, §3.2b, §3.2d, §3.6; 09 §3.1, §3.4, §6.2, §6.4, §10 C2, E3, E4.

### 15.1 Behaviour
1. Every Postgres table has `updated_at`, maintained by a trigger.
2. Every 120 seconds `facts_sync` reads, per source table, rows with `updated_at` greater than the table's watermark, transforms them (resolving GitHub user ids to people, deriving PR-level counts), inserts them into ClickHouse ReplacingMergeTree tables, and advances the watermark.
3. ClickHouse dictionaries re-read people, teams, team members, repos and production status from Postgres every 5 minutes.
4. Cube queries ClickHouse only.

### 15.2 Requirements

#### FCT-001 Facts sync schedule
- **Requirement:** The worker shall run `facts_sync` (dedupe key `facts_sync`) every 120 seconds.
- **Priority:** MVP-M4
- **Source:** 09 §6.2, §6.4
- **Acceptance criteria:**
  1. Given the test clock advanced 120 s, when the scheduler ticks, then one `facts_sync` job is queued, and never two at once.

#### FCT-002 Incremental copy by watermark
- **Requirement:** When `facts_sync` runs, the worker shall copy, for each source table, every row whose `updated_at` is later than that table's watermark in `facts_sync_watermarks`, and advance the watermark only after the ClickHouse insert succeeds.
- **Priority:** MVP-M4
- **Source:** 09 §3.1 (`updated_at` trigger), §3.2 `facts_sync_watermarks`
- **Acceptance criteria:**
  1. Given 3 changed `pull_requests` rows, when `facts_sync` runs, then 3 rows are inserted into `fact_pr` and the watermark equals the greatest copied `updated_at`.
  2. Given ClickHouse unavailable during a run, when the run fails, then the watermark is unchanged and the next run copies the rows.

#### FCT-003 Every Postgres table carries `updated_at`
- **Requirement:** Every Postgres table shall have a non-null `updated_at` column maintained by the shared trigger `set_updated_at()` on every insert and update.
- **Priority:** MVP-M0
- **Source:** 09 §3.1
- **Acceptance criteria:**
  1. Given any table, when a row is updated, then its `updated_at` is later than before.

#### FCT-004 Tables copied
- **Requirement:** `facts_sync` shall populate `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_check_run`, `fact_push` and `fact_deployment` from their Postgres sources, and ClickHouse copies named `repo_commits`, `note_sessions` and `note_ranges` from the Postgres tables of the same name.
- **Priority:** MVP-M4
- **Source:** D32, D46; 04 §3.2b, §3.2d; 09 §3.4
- **Acceptance criteria:**
  1. Given the M4 scenarios have run, when one `facts_sync` cycle completes, then the row counts of each fact table and copy match the corresponding Postgres counts.

#### FCT-005 Person resolution at copy time
- **Requirement:** The worker shall fill `person_id` columns of GitHub activity facts through `github_accounts` at copy time, and re-copy the affected rows when a `github_accounts` link is added or changed.
- **Priority:** MVP-M4
- **Source:** 04 §3.2b ("recomputed by facts_sync when links change")
- **Acceptance criteria:**
  1. Given reviews by an unlinked GitHub user already in `fact_pr_review` with null `reviewer_person_id`, when the user is linked to alice, then after the next `facts_sync` those rows carry alice's id.

#### FCT-006 Derived PR fields
- **Requirement:** When copying a PR, `facts_sync` shall compute `fact_pr.review_rounds` (count of `changes_requested` reviews + 1), `ci_failures`, `ci_reruns`, `draft_seconds`, and copy `ai_share_landed`, `ai_share_peak`, `landed_lines` and `landed_ai_lines` from `pull_requests`.
- **Priority:** MVP-M4 (AI share columns M6)
- **Source:** 04 §3.2b; 07 M22; 09 §10 E3
- **Acceptance criteria:**
  1. Given a PR with 2 `changes_requested` reviews and 1 approval, when copied, then `review_rounds = 3`.
  2. Given a PR with no landed result, then `ai_share_landed` is NULL in `fact_pr`.

#### FCT-007 Review comment agent and model
- **Requirement:** When copying a review comment, `facts_sync` shall fill `agent` and `model` in `fact_pr_review_comment` by joining `note_sessions` on `target_session_key`.
- **Priority:** MVP-M4
- **Source:** 09 §10 E3; 04 §3.2b
- **Acceptance criteria:**
  1. Given a comment with `target_kind = ai` and session `s_a` (agent `claude_code`, model X), when copied, then the fact row has agent `claude_code` and model X.

#### FCT-008 Deployment facts
- **Requirement:** When copying a deployment, `facts_sync` shall write `fact_deployment` with environment, `is_production`, `sha`, status, `created_at`, `succeeded_at`, `commits_released` and `ai_lines_released`.
- **Priority:** MVP-M4 (release counts M7)
- **Source:** 04 §3.2b; 09 §10 E3
- **Acceptance criteria:**
  1. Given the PRD-010 deployment, when copied, then `fact_deployment.commits_released = 2` and `ai_lines_released = 40`.

#### FCT-009 Replays de-duplicate in ClickHouse
- **Requirement:** ClickHouse fact tables and Postgres copies shall use ReplacingMergeTree engines with a version column (`updated_at` for synced facts and copies, `computed_at` for worker facts; `synced_at` is an informational column, 09 §10 G12), so copying the same row twice leaves one logical row when read with `FINAL` or `argMax`.
- **Priority:** MVP-M4
- **Source:** 04 §3.2b, §3.2c, §3.2d; 09 §10 C2, E3
- **Acceptance criteria:**
  1. Given a watermark reset to the epoch and `facts_sync` run again, when `SELECT count() FROM fact_pr FINAL` is run, then the count equals the Postgres `pull_requests` count.

#### FCT-010 Cube reads ClickHouse only
- **Requirement:** Every Cube model shall read only ClickHouse tables, views and dictionaries, with no Cube data source pointing at Postgres.
- **Priority:** MVP-M7
- **Source:** D46; 03 §2 Cube; 04 §4; D17, D18
- **Acceptance criteria:**
  1. Given the Cube configuration in `deploy/cube/`, when its data sources are listed, then the only driver is ClickHouse.
  2. Given the Cube configuration in `deploy/cube/`, when its data sources are listed, then the only driver is ClickHouse.
  3. Given every cube's `sql`/`sql_table`, when inspected, then each references only ClickHouse tables, views or `dict_*` dictionaries.

#### FCT-011 Dimension dictionaries
- **Requirement:** ClickHouse shall expose dictionaries `dict_person_by_email`, `dict_person`, `dict_team_members`, `dict_team`, `dict_repo_by_url`, `dict_repo` and `dict_repo_production`, sourced from Postgres and refreshed at least every 5 minutes.
- **Priority:** MVP-M4 (`dict_team`, `dict_repo_production`: M7)
- **Source:** 04 §3.6; 09 §3.4, §10 E4; 03 §2 Cube; 09 §10 E4
- **Acceptance criteria:**
  1. Given a new person added in Postgres, when 5 minutes pass, then `dictGet('dict_person', ...)` returns them.
  2. Given an email merged into a person, then OTel facts for that email resolve to the person at query time after the next refresh.
  3. Given a person renamed in Postgres, when 5 minutes have passed, then `dictGet` on `dict_person` returns the new name.
  4. Given the dictionaries `dict_person_by_email`, `dict_person`, `dict_team_members`, `dict_repo_by_url`, `dict_repo`, `dict_team` and `dict_repo_production`, when ClickHouse is queried, then each exists and returns rows for the fixture data.

#### FCT-012 ClickHouse storage conventions
- **Requirement:** ClickHouse analytics tables shall live in database `gitai`, use MergeTree-family engines partitioned by month where the partition column never changes (small `ReplacingMergeTree` tables keyed on mutable columns stay unpartitioned, 09 §10 G12), `DateTime64(3, 'UTC')` timestamps, `UUID` ids and `LowCardinality(String)` enumerations.
- **Priority:** MVP-M0
- **Source:** 04 §3; 09 §3.4
- **Acceptance criteria:**
  1. Given the ClickHouse schema, when `system.tables` is queried for database `gitai`, then every fact table has a MergeTree-family engine, and every append-only fact table (events, checkpoints, landed attribution) has a monthly partition key. The OTel exporter tables are exempt (09 §10 G11).

#### FCT-013 Rebuild after ClickHouse loss
- **Requirement:** The server shall be able to rebuild every ClickHouse fact copied from Postgres by resetting the `facts_sync` watermarks, without data loss.
- **Priority:** MVP-M8
- **Source:** D35 ("worker facts are rebuilt from Postgres"); 03 §5 ClickHouse row
- **Acceptance criteria:**
  1. Given ClickHouse fact tables truncated and all watermarks reset, when `facts_sync` completes, then every copied table's count matches Postgres again.
  2. Given a restore from a backup taken at `T_backup`, when the restore runbook re-queues `attribution_fact` for commits landed since `T_backup`, `pr_snapshot` for open PRs updated since then and `pr_final` for PRs closed since then, then `fact_landed_attribution`, `fact_pr_snapshot` and `fact_pr_final` match a stack that never lost data (owner decision, §26.7).

#### FCT-014 Facts freshness
- **Requirement:** The server shall make a Postgres change to a copied table visible in ClickHouse after the next completed `facts_sync` run (scheduled every 120 seconds).
- **Priority:** MVP-M4
- **Source:** 09 §6.4
- **Acceptance criteria:**
  1. Given a new review stored at time T, when the first `facts_sync` started after T completes, then `fact_pr_review` contains it.

### 15.3 Interfaces and data

| Postgres source | ClickHouse target | Notes |
|---|---|---|
| `pull_requests` (+ reviews, checks for derived counts) | `fact_pr` | review rounds, CI failures and reruns, AI share (09 §10 E3) |
| `pr_reviews` | `fact_pr_review` | `comment_count`, `ai_share_at_review` |
| `pr_review_comments` (+ threads, `note_sessions`) | `fact_pr_review_comment` | `target_kind`, agent, model, `is_reply`, `thread_resolved` |
| `check_runs` | `fact_check_run` | conclusion, `run_attempt` |
| `pushes` | `fact_push` | `is_default_branch`, `forced` |
| `deployments` | `fact_deployment` | release counts (09 §10 E3) |
| `repo_commits`, `note_sessions`, `note_ranges` | copies of the same name | D46 |

| Item | Kind | Contract |
|---|---|---|
| `facts_sync {}` | job, every 120 s | 09 §6.2, §6.4 |
| `facts_sync_watermarks` | Postgres table | 09 §3.2 |
| `dict_*` | ClickHouse dictionaries, 5-minute refresh | 04 §3.6; 09 §10 E4 |
| `fact_landed_attribution`, `fact_pr_snapshot`, `fact_pr_final` | worker-written facts (not synced) | §11, §13 |

### 15.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D58):
- Deletions reach ClickHouse as `is_deleted` rows (superseded note ranges, deleted review comments) or are deleted directly by erasure (T30, T41).
- Copies are versioned on `updated_at` (09 §10 G12); `note_ranges` is keyed `(org_id, commit_sha, file_path, session_key, start_line)` (T04).
- Worker-computed facts are rebuilt by the ClickHouse restore runbook, which re-queues `attribution_fact`, `pr_snapshot` and `pr_final` for everything changed since the backup, or since install when no backup is usable (FCT-013).

---

## 16. Metrics (`MET`)

Every number the product shows (a dashboard tile, a Cube measure, an API field) implements exactly one metric from the metrics dictionary, with the dictionary's formula and source (D40). The dictionary in 07 is the contract: this section restates it as testable requirements and does not change it. Metrics are computed from ClickHouse fact tables written by the ingest (§6, §8), the worker (§11, §13) and `facts_sync` (§15). Sources: 07 §1–§3; 01 "Sources of truth", F8, F10, F16; 02 D10, D11, D36–D40, D43–D45; 03 §3.5; 04 §3, §4; 09 §10 D1, D3.

### 16.1 Behaviour
1. Commits on the default branch are classified into exactly one commit class (`tracked`, `bot`, `pending`, `untracked`, `merge`, `automation`; §11). The class decides whether a commit counts in % AI and in coverage (table below).
2. For every landed commit the worker writes `fact_landed_attribution` rows (one per commit, origin kind and session). % AI and landed AI lines are computed from these rows only, never from client Committed events (D37).
3. Coverage is computed from the ClickHouse copy of `repo_commits` and is shown next to every % AI figure.
4. Funnel, review, delivery, cost and adoption metrics are computed from their fact tables per the formulas below.
5. Cube measures implement the metrics; each measure names its metric ID. Dashboards and `git-ai analyze` read the measures (§17).

Commit-class inclusion (07 §1.1, 09 §10 D1):

| Class | In % AI (M01, M02) | In coverage (M03, M04) |
|---|---|---|
| `tracked` | yes | yes, as covered |
| `bot` | yes (all added lines AI, agent = the bot identity) | yes, as covered |
| `pending` | no | no (shown separately) |
| `untracked` | no (never counted as human) | yes, as not covered |
| `merge` | no (its lines are counted on the commits it merged) | no |
| `automation` | no | no |

### 16.2 Requirements

#### MET-001 Single metric definition
- **Requirement:** The server shall compute every user-visible number (dashboard tile, Cube measure, `/v1/*` metric field) from exactly one metric ID defined in 07, using that metric's formula and source table.
- **Priority:** MVP-M7
- **Source:** 07 preamble; D40; 06 ground rule 6
- **Acceptance criteria:**
  1. Given the deployed Cube schema, when `/api/cube/meta` is read, then every measure of every internal cube carries a metric ID (e.g. in its title, description or `meta`) that exists in 07 §2.
  2. Given the web app source, when every dashboard tile is listed, then each one references a Cube measure whose metric ID exists in 07 §2.
  3. Given a measure with no metric ID, when the Cube conformance test runs, then the test fails.
- **Errors and edge cases:** a needed number that is not in 07 is added to 07 first; it is not shipped without an ID.

#### MET-002 Metric dimensions
- **Requirement:** The server shall allow every metric in 07 §2 to be cut by repo, team, agent, model and landing week.
- **Priority:** MVP-M7
- **Source:** 07 §1.4
- **Acceptance criteria:**
  1. Given the fixture dataset, when M01 is queried grouped by each of repo, team, agent, model and landing week, then each query returns rows and the per-group values sum (for counts) or recompute (for ratios) to the ungrouped total.
- **Errors and edge cases:** person-level cuts are governed by §18 (PRV), not by this requirement. Metrics marked "team level" in 07 (M29, M31, M33, M40–M43) are not cut below team.

#### MET-003 (merged into ATT-015)
Line definition: merged into ATT-015 to keep one normative statement per behaviour; this ID is retired.

#### MET-004 (merged into ATT-016)
AI line definition: merged into ATT-016 to keep one normative statement per behaviour; this ID is retired.

#### MET-005 SLOC variants
- **Requirement:** The server shall provide an SLOC variant (non-blank, non-comment lines) for every line metric, while defaulting every line metric to lines.
- **Priority:** MVP-M7
- **Source:** 07 §1.2
- **Acceptance criteria:**
  1. Given a commit whose 10 added AI lines include 2 blank lines and 1 comment line, when M02 and its SLOC variant are queried, then they return 10 and 7.
  2. Given no variant is selected in a query, when a line metric is returned, then it uses lines.
- **Errors and edge cases:** a comment line is a trimmed line starting with `//`, `#`, `--`, `/*`, `*`, `*/` or `<!--`; this is an approximation and is labelled as one (owner decision, §26.7).

#### MET-006 (merged into ATT-021)
Count each line once on its landing commit: merged into ATT-021 to keep one normative statement per behaviour; this ID is retired.

#### MET-007 Landed definition
- **Requirement:** The server shall treat a commit as landed when it becomes reachable from the default branch through full ancestry, with `landed_at` equal to the time of the push or merge that made it reachable.
- **Priority:** MVP-M4
- **Source:** 07 §1.3; D36
- **Acceptance criteria:**
  1. Given a PR with 3 commits merged with a merge commit at time T, when the landed scan runs, then all 3 commits and the merge commit have `landed = true` and `landed_at = T`.
- **Errors and edge cases:** commits that stop being reachable (force-push) stop being landed and their facts are removed (§11).

#### MET-008 M01 % AI (landed)
- **Requirement:** The server shall compute M01 as AI lines ÷ all lines over landed commits in class `tracked` or `bot`, from `fact_landed_attribution`.
- **Priority:** MVP-M7
- **Source:** 07 §2.1 M01; D37
- **Acceptance criteria:**
  1. Given landed commits: tracked A (40 AI, 10 human), bot B (20 lines, all AI), untracked C (30 lines), merge commit D, automation E (15 lines), when M01 is queried, then M01 = (40 + 20) ÷ (50 + 20) = 0.857142857 (to 1e-9).
  2. Given a fixture repo, when a test recomputes M01 directly from `fact_landed_attribution` and compares with the Cube measure and the dashboard value, then all three are equal.
- **Errors and edge cases:** if the denominator is 0 the value is null (shown as "no data"), never 0%.

#### MET-009 M02 landed AI lines
- **Requirement:** The server shall compute M02 as Σ AI lines over landed `tracked` and `bot` commits, from `fact_landed_attribution`.
- **Priority:** MVP-M7
- **Source:** 07 §2.1 M02
- **Acceptance criteria:**
  1. Given the MET-008 fixture, when M02 is queried, then M02 = 60.

#### MET-010 M03 coverage (commits)
- **Requirement:** The server shall compute M03 as (`tracked` + `bot`) ÷ (`tracked` + `bot` + `untracked`) over landed commits, from the ClickHouse copy of `repo_commits`.
- **Priority:** MVP-M4 (API), MVP-M7 (dashboard)
- **Source:** 07 §2.1 M03; 03 §3.5; D10; D46; 09 §10 D1
- **Acceptance criteria:**
  1. Given landed commits 6 tracked, 2 bot, 2 untracked, 3 pending, 4 merge, 1 automation, when M03 is queried, then M03 = 8 ÷ 10 = 0.8.
  2. Given a fixture repo, when a test recomputes M03 from `repo_commits` and compares with the Cube measure and the dashboard, then all are equal.
- **Errors and edge cases:** `pending`, `merge` and `automation` commits appear in neither numerator nor denominator; pending is shown as a separate count.

#### MET-011 M04 coverage (lines)
- **Requirement:** The server shall compute M04 as lines in `tracked` + `bot` commits ÷ lines in `tracked` + `bot` + `untracked` commits, over landed commits, from `fact_landed_attribution`.
- **Priority:** MVP-M7
- **Source:** 07 §2.1 M04
- **Acceptance criteria:**
  1. Given the MET-008 fixture, when M04 is queried, then M04 = 70 ÷ 100 = 0.7.

#### MET-012 M05 agent-authored commit share
- **Requirement:** The server shall compute M05 as `bot` commits ÷ (`tracked` + `bot`) landed commits, from `repo_commits`.
- **Priority:** MVP-M7
- **Source:** 07 §2.1 M05; D43
- **Acceptance criteria:**
  1. Given landed commits 6 tracked and 2 bot, when M05 is queried, then M05 = 0.25.

#### MET-013 M06 % AI at commit time is diagnostic only
- **Requirement:** The server shall compute M06 as Σ `ai_additions` ÷ (Σ `ai_additions` + Σ `human_additions`) from `fact_committed`, and present it only as a diagnostic, never as the headline % AI.
- **Priority:** MVP-M7
- **Source:** 07 §2.1 M06; D37; 05 §0 F7
- **Acceptance criteria:**
  1. Given Committed events with (ai 30, human 10) and (ai 0, human 20), when M06 is queried, then M06 = 0.5.
  2. Given the org overview, team and repo pages, when they render, then the headline % AI tile uses M01, and M06 appears, if at all, labelled as "at commit time (diagnostic)".

#### MET-014 Coverage shown with every % AI
- **Requirement:** Wherever the web app or API shows a % AI value (M01, or a PR's AI share), the web app shall show M03 for the same scope next to it.
- **Priority:** MVP-M7
- **Source:** 07 §2.1; D10; 01 "Sources of truth"; 06 M7
- **Acceptance criteria:**
  1. Given the org overview, team, repo and PR pages, when they render with data, then every % AI tile has an adjacent coverage value for the same scope and period.
  2. Given a `/v1/*` response that returns a % AI value for a scope, when it is inspected, then it also contains the coverage value for that scope, or the page fetches it from `/v1/coverage` for the same scope.

#### MET-015 Low-coverage marker
- **Requirement:** If M03 for the scope of a % AI tile is below the `low_coverage_threshold` setting (default 0.8), then the web app shall mark that tile "low coverage".
- **Priority:** MVP-M7
- **Source:** 07 §2.1; 09 §5.1 settings
- **Acceptance criteria:**
  1. Given a repo with coverage 0.79, when its page renders, then its % AI tile shows the "low coverage" marker.
  2. Given coverage 0.80, when rendered, then no marker is shown.
  3. Given an admin sets `low_coverage_threshold` to 0.9 and a repo has coverage 0.85, when rendered, then the marker is shown.

#### MET-016 Untracked is never human
- **Requirement:** The server shall never count a line of an `untracked` or `pending` commit as a human line in any metric.
- **Priority:** MVP-M4
- **Source:** D10; 07 §1.1; 06 ground rule 4
- **Acceptance criteria:**
  1. Given a landed untracked commit with 30 lines, when M01's human-line component and M24's human-line denominator are computed, then that commit contributes 0 to both.
  2. Given `fact_landed_attribution` rows for an untracked commit, when inspected, then `origin_kind = 'untracked'` for all of them.

#### MET-017 M10 edit acceptance
- **Requirement:** The server shall compute M10 as accepted ÷ (accepted + rejected) edit decisions from `fact_edit_decisions`, for Claude Code only.
- **Priority:** MVP-M6 (fact), MVP-M7 (dashboard)
- **Source:** 07 §2.2 M10; 01 F8 stage 0
- **Acceptance criteria:**
  1. Given 8 accept and 2 reject Claude Code edit-decision records, when M10 is queried, then M10 = 0.8.
  2. Given edit-decision records from a non-Claude-Code `service.name`, when M10 is queried, then they are not included.

#### MET-018 M11 gross agent output
- **Requirement:** The server shall compute M11 as Σ `lines_added` over `fact_checkpoint` rows with `kind = ai_agent`, and label it as gross agent output (churn), never as a rejection measure.
- **Priority:** MVP-M6
- **Source:** 07 §2.2 M11; D39; 05 §0 F7
- **Acceptance criteria:**
  1. Given an agent that writes one file 5 times (20 lines each checkpoint) and then commits 20 lines, when M11 is queried for that session, then M11 = 100.
  2. Given the funnel view, when it renders stage 1, then its label contains "gross agent output" or "churn" and does not contain "rejected".

#### MET-019 M12 agent churn ratio
- **Requirement:** The server shall compute M12 as M11 ÷ AI lines committed by the same sessions, using `fact_checkpoint` and `fact_landed_attribution` plus PR-branch notes.
- **Priority:** MVP-M6
- **Source:** 07 §2.2 M12; D39
- **Acceptance criteria:**
  1. Given the MET-018 session whose committed note attributes 20 AI lines, when M12 is queried, then M12 = 5.0.
- **Errors and edge cases:** "AI lines committed by the same sessions" is Σ note-range lines over every commit with a note from those sessions, on any branch, merged or not (owner decision, §26.7).

#### MET-020 M13 committed unedited
- **Requirement:** The server shall compute M13 as Σ `ai_accepted` ÷ Σ `ai_additions` over commits for which a Committed event was emitted, and show the share of landed commits that had a Committed event next to it.
- **Priority:** MVP-M6
- **Source:** 07 §2.2 M13; 01 F8 stage 2
- **Acceptance criteria:**
  1. Given Committed events with (ai_additions 40, ai_accepted 30) and (ai_additions 10, ai_accepted 10), when M13 is queried, then M13 = 0.8.
  2. Given 10 landed commits of which 7 had Committed events, when M13 is displayed, then its coverage "7 of 10" (0.7) is shown with it.

#### MET-021 M14 review rejection
- **Requirement:** The server shall compute M14 as Σ max(0, peak − landed) ÷ Σ peak, per session per PR, from `fact_pr_final`, with a PR closed without merging landing 0.
- **Priority:** MVP-M6
- **Source:** 07 §2.2 M14; 03 §3.6; 06 M6
- **Acceptance criteria:**
  1. Given a scripted PR where the agent writes 100 lines, a human deletes 30 in a later PR commit, and the PR is merged, when M14 is computed, then peak = 100, landed = 70, rejected = 30 and M14 = 0.3.
  2. Given a PR with 50 AI lines closed without merging, when computed, then landed = 0, rejected = 50 and M14 = 1.0 for that PR.
  3. Given a fixture repo, when a test recomputes M14 from `fact_pr_final` and compares with the Cube measure and the dashboard, then they are equal.

#### MET-022 M15 survival
- **Requirement:** The server shall compute M15 as AI lines still present h days after landing ÷ AI lines landed, for h ∈ {7, 30, 90}, by landing week, and the same for human lines, from `fact_line_birth` and `fact_line_death`.
- **Priority:** P2
- **Source:** 07 §2.2 M15; 01 F9; D4; 04 §3.3
- **Acceptance criteria:**
  1. Given 100 AI lines landed in week W of which 20 die within 7 days and 10 more within 30 days, when M15 is queried, then survival(7) = 0.8 and survival(30) = 0.7.
  2. Given a commit that moves a file without changing it, when lifecycle is computed, then no deaths are recorded for the moved lines.

#### MET-023 M16 revert rate
- **Requirement:** The server shall compute M16 as lines whose death cause is `revert` ÷ lines landed, from `fact_line_death`.
- **Priority:** P2
- **Source:** 07 §2.2 M16; D4
- **Acceptance criteria:**
  1. Given 200 lines landed and a later commit "This reverts commit …" that removes 50 of them, when M16 is queried, then M16 = 0.25.

#### MET-024 PR AI share and bands
- **Requirement:** The server shall compute a PR's AI share as landed AI lines ÷ landed lines of the PR (M01 restricted to the PR) and assign each PR to one of the bands 0–25 %, 25–75 % or 75–100 %.
- **Priority:** MVP-M6 (value), P2 (band splits in dashboards)
- **Source:** 07 §2.3; 01 F16; 09 §4.4 `PrAttribution.ai_share_landed`
- **Acceptance criteria:**
  1. Given a merged PR with 35 landed AI lines out of 50 landed lines, when its AI share is computed, then it is 0.7 and its band is 25–75 %.
  2. Given a PR with nothing landed, when computed, then `ai_share_landed` is null and the PR has no band.
- **Errors and edge cases:** boundary values (exactly 25 % or 75 %) need a rule; see Open items.

#### MET-025 M20 PR cycle time
- **Requirement:** The server shall compute M20 as `merged_at − first_commit_at` per merged PR, reported as median and p90, from `fact_pr`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M20; 01 F16
- **Acceptance criteria:**
  1. Given 3 merged PRs with cycle times 2 h, 4 h and 10 h, when M20 is queried, then the median is 4 h.

#### MET-026 M21 time to first review
- **Requirement:** The server shall compute M21 as `first_review_at − ready_for_review_at`, using `opened_at` when the PR was never a draft, from `fact_pr`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M21
- **Acceptance criteria:**
  1. Given a PR opened as draft at 09:00, marked ready at 10:00 and first reviewed at 12:00, when M21 is computed, then it is 2 h.
  2. Given a non-draft PR opened at 09:00 and first reviewed at 10:30, when computed, then it is 1.5 h.

#### MET-027 M22 review rounds
- **Requirement:** The server shall compute M22 per PR as the count of `changes_requested` reviews + 1, from `fact_pr_review`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M22
- **Acceptance criteria:**
  1. Given a PR with reviews `changes_requested`, `commented`, `changes_requested`, `approved`, when M22 is computed, then it is 3.

#### MET-028 M23 review comments per 100 lines
- **Requirement:** The server shall compute M23 as review comments ÷ landed lines × 100, from `fact_pr_review_comment` and `fact_pr`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M23
- **Acceptance criteria:**
  1. Given a PR with 6 review comments and 200 landed lines, when M23 is computed, then it is 3.0.

#### MET-029 M24 comments on AI vs human lines
- **Requirement:** The server shall compute M24 as two rates: comments with `target_kind = ai` ÷ AI lines, and comments with `target_kind = human` ÷ human lines, from `fact_pr_review_comment`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M24; 01 F16
- **Acceptance criteria:**
  1. Given a PR with 100 AI lines, 50 human lines, 4 comments on AI lines and 1 on a human line, when M24 is computed, then the AI rate is 0.04 and the human rate is 0.02.
- **Errors and edge cases:** comments whose target is `untracked` are excluded from both rates.

#### MET-030 M25 rubber-stamp rate
- **Requirement:** The server shall compute M25 as PRs approved with zero review comments ÷ PRs approved, restricted to PRs with at least 200 changed lines (additions + deletions), from `fact_pr` and `fact_pr_review`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M25
- **Acceptance criteria:**
  1. Given 4 approved PRs of ≥ 200 lines, 1 of which had zero review comments, and 1 approved PR of 150 lines with zero comments, when M25 is computed, then it is 0.25.
- **Errors and edge cases:** see Open items for whether "lines" means landed lines or additions + deletions.

#### MET-031 M26 CI failure rate
- **Requirement:** The server shall compute M26 as check runs with conclusion `failure` ÷ completed check runs, per PR head, from `fact_check_run`.
- **Priority:** MVP-M4 (capture), P2 (dashboard)
- **Source:** 07 §2.3 M26
- **Acceptance criteria:**
  1. Given a PR head with 10 completed check runs of which 2 failed, when M26 is computed, then it is 0.2.

#### MET-032 M27 lead time to production
- **Requirement:** The server shall compute M27 as `in_production_at − merged_at` from `fact_deployment` and `repo_commits`, showing "not configured" instead of a value for a repo with no configured production provider.
- **Priority:** MVP-M7 (provider), P2 (dashboard)
- **Source:** 07 §2.3 M27; D33
- **Acceptance criteria:**
  1. Given a PR merged at 10:00 whose commits are marked in production at 16:00, when M27 is computed, then it is 6 h.
  2. Given a repo with no production provider configured, when M27 is requested for it, then the response says "not configured" and never returns 0.

#### MET-033 M28 change-failure rate
- **Requirement:** The server shall compute M28 as production deployments followed within 7 days by a revert or hotfix PR ÷ production deployments, from `fact_deployment` and `fact_pr`, where a hotfix PR has a label or head-branch prefix from setting `hotfix_patterns` and a revert PR contains a revert commit.
- **Priority:** P2
- **Source:** 07 §2.3 M28; 01 F16
- **Acceptance criteria:**
  1. Given 10 production deployments of which 2 are followed within 7 days by a revert PR, when M28 is computed, then it is 0.2.
- **Errors and edge cases:** the rule that identifies a "hotfix PR" is not defined; see Open items.

#### MET-034 M29 throughput
- **Requirement:** The server shall compute M29 as merged PRs per active engineer-week, at team level only, from `fact_pr` and team membership, where an active engineer has at least one authored commit or PR event (opened, reviewed or merged) in the week.
- **Priority:** P2
- **Source:** 07 §2.3 M29
- **Acceptance criteria:**
  1. Given a team with 5 active engineers that merged 20 PRs in a week, when M29 is computed, then it is 4.0.
  2. Given a request for M29 grouped by person, when made, then it is rejected (team level only).
- **Errors and edge cases:** "active engineer" is not defined in 07; see Open items.

#### MET-035 M30 API-equivalent cost, one source per agent
- **Requirement:** The server shall compute M30 as Σ OTel `cost.usage` for Claude Code plus Σ `est_cost_micro_usd` from TokenUsage for all other agents, never summing both sources for the same agent.
- **Priority:** MVP-M7
- **Source:** 07 §2.4 M30; D11; D44; 04 §3.1
- **Acceptance criteria:**
  1. Given a Claude Code session with OTel cost 1.20 USD and TokenUsage cost 1.10 USD, and a Codex session with TokenUsage cost 0.50 USD, when M30 is computed, then it is 1.70 USD.
  2. Given `fact_token_usage` rows with several `emitted_seq` values for one bucket, when M30 is computed, then only the highest `emitted_seq` row counts (query with `FINAL` or argMax).
- **Errors and edge cases:** a tool switched to OTel at onboarding (D34) is summed from OTel only.

#### MET-036 API-equivalent labelling
- **Requirement:** The web app shall label every M30 value "API-equivalent" and never label it spend or cost paid.
- **Priority:** MVP-M7
- **Source:** 07 §2.4 M30; D44; 01 "Sources of truth"
- **Acceptance criteria:**
  1. Given any page showing M30, when its DOM is inspected, then the tile title or caption contains "API-equivalent".
  2. Given the cost section, when it renders, then API-equivalent cost and actual spend (M31, M32) are in separate tiles and are never added together.

#### MET-037 M31 seat cost (allocated)
- **Requirement:** The server shall compute M31 as monthly seat price × seat holders, allocated to teams by membership of the licence group.
- **Priority:** MVP-M7
- **Source:** 07 §2.4 M31; D44
- **Acceptance criteria:**
  1. Given a seat price of 100 USD/month and a licence group with 3 members in team X, when M31 is computed for team X for that month, then it is 300 USD.
- **Errors and edge cases:** allocation for a person in several teams is not defined; see §20 Open items.

#### MET-038 M32 Foundry API spend
- **Requirement:** The server shall compute M32 as Azure Cost Management actual cost for Claude models on Foundry, by subscription, resource group or tag, from `fact_foundry_cost`.
- **Priority:** P2
- **Source:** 07 §2.4 M32; F17; D44
- **Acceptance criteria:**
  1. Given an imported cost export with 3 rows for Claude models totalling 420.50 USD in subscription S, when M32 is queried for S, then it is 420.50 USD.

#### MET-039 M33 cost per landed AI line
- **Requirement:** The server shall compute M33 at team level as (M31 + M32 for developer-tool use) ÷ M02.
- **Priority:** MVP-M7 (with M32 = 0 until P2)
- **Source:** 07 §2.4 M33
- **Acceptance criteria:**
  1. Given team X with M31 = 300 USD, no Foundry data and M02 = 1,500 lines in the month, when M33 is computed, then it is 0.20 USD per line.
  2. Given M02 = 0, when M33 is computed, then it is null, not infinity or 0.

#### MET-040 M40 active AI users
- **Requirement:** The server shall compute M40 per team and week as distinct people with at least one agent session in the week ÷ team size, from `note_sessions` and `fact_active_time`.
- **Priority:** MVP-M7 (Cube measure)
- **Source:** 07 §2.5 M40
- **Acceptance criteria:**
  1. Given a 10-person team where 6 people have at least one agent session in week W, when M40 is computed for W, then it is 0.6.

#### MET-041 M41 active time
- **Requirement:** The server shall compute M41 as Σ OTel active time (user and CLI) from `fact_active_time`, at team level.
- **Priority:** MVP-M7 (Cube measure), P2 (OTel dashboards)
- **Source:** 07 §2.5 M41; 06 Phase 2
- **Acceptance criteria:**
  1. Given active-time records of 1,800 s (user) and 600 s (cli) for team X, when M41 is computed, then it is 2,400 s.

#### MET-042 M42 sessions with no code
- **Requirement:** The server shall compute M42 as sessions with no AI lines in any note ÷ sessions, from `fact_active_time` and `note_sessions`.
- **Priority:** MVP-M7 (Cube measure), P2 (OTel dashboards)
- **Source:** 07 §2.5 M42; 01 F7
- **Acceptance criteria:**
  1. Given 10 sessions seen in OTel of which 4 never appear with AI lines in any note, when M42 is computed, then it is 0.4.

#### MET-043 M43 team adoption week
- **Requirement:** The server shall compute M43 per team as the first week in which M40 ≥ 0.5 and M40 stays ≥ 0.5 for that week and the following 3 weeks.
- **Priority:** MVP-M7 (Cube measure)
- **Source:** 07 §2.5 M43
- **Acceptance criteria:**
  1. Given weekly M40 values 0.3, 0.55, 0.6, 0.4, 0.5, 0.6, 0.7, 0.8 for weeks 1–8, when M43 is computed, then it is week 5.
  2. Given a team that never holds M40 ≥ 0.5 for 4 consecutive weeks, when computed, then M43 is null ("not yet adopted").

#### MET-044 Impact questions
- **Requirement:** The server shall provide an impact view for each of the impact questions Q1–Q5 in 07 §3, built from the metrics and comparison method listed for that question.
- **Priority:** Q1: MVP-M7; Q2–Q5: P2
- **Source:** 07 §3; D45
- **Acceptance criteria:**
  1. Given the Q1 view, when it renders, then it shows M01, M02, M03, M05 and M40 as weekly trends by team and repo, each % AI with its coverage.
  2. Given the Q2 view, when it renders, then AI and human survival curves (M15) are shown side by side for lines landing in the same repo and week, with M16 and M14.
  3. Given the Q3 view, when it renders, then each team's M20, M21, M27 and M29 are compared against its own pre-adoption baseline (before its M43 week) and against not-yet-adopted teams in the same period (staggered difference-in-differences).
  4. Given the Q4 view, when it renders, then M22–M26 are compared across AI-share bands only between PRs matched on size, repo and file type, and no raw AI-vs-human PR average is shown.
  5. Given the Q5 view, when it renders, then cost per team (M31, M32) is shown against landed (M02) and surviving (M15) AI lines monthly, with M30 in a separate, labelled tile.

#### MET-045 Associations, not causes
- **Requirement:** The web app shall show, on every impact view, a statement that the view reports associations, not causal effects.
- **Priority:** MVP-M7 (Q1 view), P2 (other views)
- **Source:** 07 §3; D45
- **Acceptance criteria:**
  1. Given each impact view, when its DOM is inspected, then it contains the text "associations, not causes" (or the agreed equivalent wording) in a visible note.

#### MET-046 Pre-adoption baseline data
- **Requirement:** The server shall backfill GitHub activity for `github_backfill_days` (default 540 days, 18 months) on installation so that Q3 has pre-adoption data.
- **Priority:** MVP-M4
- **Source:** 07 §3; D45; 09 §5.1 settings
- **Acceptance criteria:**
  1. Given a fresh install on a repo with merged PRs 17 months old, when the backfill completes, then those PRs are present in `pull_requests` and `fact_pr`.
  2. Given a PR merged 19 months before install, when the backfill completes, then it is not imported.
- **Errors and edge cases:** git-ai and OTel data cannot be backfilled; Q2 and Q5 start at rollout. The backfill mechanism itself is specified in §10.

#### MET-047 M34 cost per commit
- **Requirement:** The worker shall allocate each session's API-equivalent cost and tokens to the commits whose current note lists the session, in proportion to the session's AI lines in each commit, and the server shall report M34 per commit from `fact_commit_cost`.
- **Priority:** MVP-M7
- **Source:** D67; 07 M34; 09 §10 G40 items 1–2
- **Acceptance criteria:**
  1. Given session S costing 10.00 USD with 30 AI lines in commit A and 10 in commit B, when `cost_allocation` runs, then A carries 7.50 USD and B 2.50 USD, and running it again changes nothing.
  2. Given a session with no AI lines in any note, then it has no `fact_commit_cost` rows.

#### MET-048 M35 cost and tokens per PR
- **Requirement:** The server shall compute M35 for each PR as the sum of M34 and tokens over the PR's commits, with the sessions behind it, from `fact_commit_cost`.
- **Priority:** MVP-M7
- **Source:** D67; 07 M35; 09 §10 G40 items 2, 5
- **Acceptance criteria:**
  1. Given a merged PR whose landed commits carry 4.10, 5.80 and 1.90 USD from three sessions, then M35 is 11.80 USD and the PR's `cost.sessions` lists the three sessions with agent, model, tokens and cost.

#### MET-049 M36 and M37 per merged PR
- **Requirement:** The server shall compute M36 (average cost per merged PR) and M37 (average tokens per merged PR) over merged PRs in a period, cut by repo, team, agent and model.
- **Priority:** MVP-M7
- **Source:** D67; 07 M36, M37
- **Acceptance criteria:**
  1. Given 4 merged PRs costing 10, 20, 0 and 30 USD in the period, then M36 is 15 USD.
- **Errors and edge cases:** a period with no merged PRs returns null, never 0.

#### MET-050 M38 unlanded spend share
- **Requirement:** The server shall compute M38 as the cost of sessions older than `unlanded_settle_days` with no AI lines in any landed commit, divided by the cost of all those sessions.
- **Priority:** MVP-M7
- **Source:** D67; 07 M38; 09 §10 G40 item 3
- **Acceptance criteria:**
  1. Given sessions costing 60 USD whose lines landed and 40 USD whose lines are only on an unmerged branch, all older than 14 days, then M38 is 0.40.
  2. Given a session younger than `unlanded_settle_days`, then it is not counted.

#### MET-051 M39 generated : production ratio
- **Requirement:** The server shall compute M39 as M11 divided by the AI lines in production (or, for repos with no production provider, AI lines landed, labelled so), by repo, team and model.
- **Priority:** MVP-M7
- **Source:** D67; 07 M39
- **Acceptance criteria:**
  1. Given 1,200 lines of gross agent output and 100 AI lines in production for a repo, then M39 is 12 (shown as 12:1).

#### MET-052 M44 spend against budget
- **Requirement:** The server shall compute M44 as the calendar month's M30 for an org, team or person divided by that scope's monthly budget.
- **Priority:** MVP-M7
- **Source:** D67; 07 M44; 09 §10 G40 item 4
- **Acceptance criteria:**
  1. Given a team budget of 2,880 USD and 2,690 USD of API-equivalent cost so far this month, then M44 is 0.934.
- **Errors and edge cases:** a scope without a budget returns null.

### 16.3 Interfaces and data

Metric catalogue (07 §2; "Milestone" is when the value is first exposed through Cube or the dashboard):

| ID | Name | Definition (one line) | Unit | Grain | Milestone |
|---|---|---|---|---|---|
| M01 | % AI (landed) | AI lines ÷ all lines, landed `tracked` + `bot` commits | ratio | repo, team, agent, model, week | MVP-M7 |
| M02 | Landed AI lines | Σ AI lines, landed `tracked` + `bot` commits | lines | repo, team, agent, model, week | MVP-M7 |
| M03 | Coverage (commits) | (`tracked` + `bot`) ÷ (`tracked` + `bot` + `untracked`) landed commits | ratio | repo, team, week | MVP-M4 API, M7 UI |
| M04 | Coverage (lines) | lines in `tracked` + `bot` ÷ lines in `tracked` + `bot` + `untracked` | ratio | repo, team, week | MVP-M7 |
| M05 | Agent-authored commit share | `bot` ÷ (`tracked` + `bot`) landed commits | ratio | repo, team, agent, week | MVP-M7 |
| M06 | % AI at commit time | Σ ai_additions ÷ (Σ ai_additions + Σ human_additions), Committed events; diagnostic | ratio | repo, team, tool, model, week | MVP-M7 |
| M10 | Edit acceptance | accepted ÷ (accepted + rejected) edit decisions, Claude Code | ratio | team, repo, week | MVP-M7 |
| M11 | Gross agent output | Σ lines_added of `ai_agent` checkpoints (churn) | lines | session, team, agent, week | MVP-M6 |
| M12 | Agent churn ratio | M11 ÷ AI lines committed by the same sessions | ratio | session, team, agent | MVP-M6 |
| M13 | Committed unedited | Σ ai_accepted ÷ Σ ai_additions where Committed emitted | ratio | team, repo, week | MVP-M6 |
| M14 | Review rejection | Σ max(0, peak − landed) ÷ Σ peak, per session per PR | ratio | PR, repo, team, agent, week | MVP-M6 |
| M15 | Survival 7/30/90 d | AI (and human) lines present at h days ÷ landed, by landing week | ratio | repo, team, week | P2 |
| M16 | Revert rate | lines with death cause `revert` ÷ lines landed | ratio | repo, team, week | P2 |
| M20 | PR cycle time | merged_at − first_commit_at, median and p90 | duration | repo, team, AI-share band | P2 |
| M21 | Time to first review | first_review_at − ready_for_review_at (or opened_at) | duration | repo, team, band | P2 |
| M22 | Review rounds | changes_requested reviews + 1 | count | PR, repo, band | P2 |
| M23 | Review comments per 100 lines | comments ÷ landed lines × 100 | rate | PR, repo, band | P2 |
| M24 | Comments on AI vs human lines | ai-target comments ÷ AI lines vs human-target ÷ human lines | rate | repo, team, agent | P2 |
| M25 | Rubber-stamp rate | approved with 0 comments ÷ approved, PRs ≥ 200 changed lines (additions + deletions) | ratio | repo, team, band | P2 |
| M26 | CI failure rate | failed ÷ completed check runs, per PR head | ratio | repo, band | P2 |
| M27 | Lead time to production | in_production_at − merged_at; "not configured" without provider | duration | repo, team, band | P2 |
| M28 | Change-failure rate | prod deployments followed ≤ 7 d by revert or hotfix PR ÷ prod deployments | ratio | repo, team | P2 |
| M29 | Throughput | merged PRs per active engineer-week | rate | team only | P2 |
| M30 | API-equivalent cost | OTel cost.usage (Claude Code) + TokenUsage est. cost (others) | USD | team, tool, model, skill, MCP | MVP-M7 |
| M31 | Seat cost (allocated) | monthly seat price × seat holders, by licence-group membership | USD per month | team only | MVP-M7 |
| M32 | Foundry API spend | Cost Management actual cost, Claude models on Foundry | USD | subscription, RG, tag, team | P2 |
| M33 | Cost per landed AI line | (M31 + developer M32) ÷ M02 | USD per line | team only | MVP-M7 |
| M40 | Active AI users | people with ≥ 1 agent session in week ÷ team size | ratio | team, week | MVP-M7 |
| M41 | Active time | Σ OTel active time (user, CLI) | seconds | team, week | MVP-M7 Cube, P2 UI |
| M42 | Sessions with no code | sessions with no AI lines in any note ÷ sessions | ratio | team, week | MVP-M7 Cube, P2 UI |
| M43 | Team adoption week | first week with M40 ≥ 50 % held 4 weeks | week | team | MVP-M7 |

Fact tables read by metrics (definitions in 04 §3 and 09 §3.4): `fact_landed_attribution`, `repo_commits` (copy), `note_sessions` (copy), `note_ranges` (copy), `fact_committed`, `fact_checkpoint`, `fact_edit_decisions`, `fact_cc_cost`, `fact_token_usage`, `fact_active_time`, `fact_pr_final`, `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_check_run`, `fact_deployment`, `fact_seat_cost`, `fact_foundry_cost` (P2), `fact_line_birth` and `fact_line_death` (P2).

Settings used: `low_coverage_threshold` (0.8), `github_backfill_days` (540), `seat_costs` (09 §5.1).

### 16.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D58):
- SLOC treats a trimmed line starting with `//`, `#`, `--`, `/*`, `*`, `*/` or `<!--` as a comment, an approximation labelled as such (MET-005).
- M12's denominator counts the AI lines of every commit with a note from the session, on any branch (MET-019).
- AI-share bands: exactly 25 % is in 25–75 %, exactly 75 % in 75–100 % (MET-024).

Decided by the owner on 2026-10-30 (§26.7, D62):
- M25's PR size is additions + deletions, as GitHub shows it (MET-030).
- M28's hotfix PR has a label or head-branch prefix listed in the admin-editable setting `hotfix_patterns` (default label `hotfix`, prefix `hotfix/`); a revert is found by its revert commit (MET-033).
- M29's active engineer has at least one authored commit or PR event (opened, reviewed or merged) in the week (MET-034).
- [NEEDS CLARIFICATION: D45 comparison methods (Q3 staggered difference-in-differences, Q4 matching) are deferred to Phase 2 (D62); exact matching keys and statistical output format are not specified. Blocks P2 impact views.]

---

## 17. Dashboards, Cube and analyze (`DSH`)

The analytics surface: Cube data models over ClickHouse (including the `public_v1_*` cubes the stock `git-ai analyze` command needs), the CLI-facing Cube proxy (`/api/cube/*`, `x-api-key`), the session-authenticated proxy for the web app (`/v1/cube/*`), the dashboard read API (`/v1/prs`, `/v1/repos`, `/v1/teams`, `/v1/me`) and the Next.js pages. Cube reads only ClickHouse (D46); people, teams and repos come in through ClickHouse dictionaries sourced from Postgres. Access rules are in §18. Sources: 01 F6, F10; 02 D18, D26, D40, D41, D46, D47; 03 §1 Routing, §2 (web, Cube); 04 §3.6, §4; 05 §2.6, §8; 06 M7; 09 §4.2–§4.4, §10 C5, E1, E2, E4.

### 17.1 Behaviour
1. A developer runs `git-ai analyze query …` or `git-ai analyze sessions pull/next` with `x-api-key` set to a personal analyze key (or a service key). The api resolves the key, applies the access policy (§18), signs a Cube JWT carrying the security context, proxies the query to Cube and blocks until the result is ready, then returns Cube's top-level `data` array.
2. A browser user opens a dashboard page. The web app calls `/v1/*` endpoints with the session cookie; metric tiles are loaded through `/v1/cube/load`, which applies the same policy as `/api/cube/load`.
3. The PR detail page loads `GET /v1/prs/{id}/attribution`, which returns per-line attribution computed by the `pr_attribution_render` job and cached in Blob container `cache`.
4. `/me` shows the caller's own data in every mode.

### 17.2 Requirements

#### DSH-001 (merged into FCT-010)
Cube reads ClickHouse only: merged into FCT-010 to keep one normative statement per behaviour; this ID is retired.

#### DSH-002 (merged into FCT-011)
Dimension dictionaries: merged into FCT-011 to keep one normative statement per behaviour; this ID is retired.

#### DSH-003 Public v1 cubes and members
- **Requirement:** The server shall provide the cubes `public_v1_sessions`, `public_v1_token_usage`, `public_v1_session_models`, `public_v1_pr_sessions`, `public_v1_normalized_events`, `public_v1_user_status`, `public_v1_pull_requests`, `public_v1_production_hunks`, `public_v1_ai_checkpoint_events` and `public_v1_repos`, with exactly the member names listed in 05 §8.
- **Priority:** MVP-M7
- **Source:** D26; 05 §8; 04 §4
- **Acceptance criteria:**
  1. Given `/api/cube/meta`, when read, then every cube and every dimension and measure named in the 05 §8 tables is present with that exact name (e.g. `public_v1_sessions.total_production_lines`, `public_v1_token_usage.total_cache_creation_tokens`, `public_v1_pr_sessions.pr_number`).
  2. Given `public_v1_pr_sessions.pr_number`, when returned, then every value parses as an integer.
  3. Given `public_v1_sessions.session_start_time`, when queried with a `timeDimensions` entry, then it behaves as a time dimension.

#### DSH-004 Internal cubes
- **Requirement:** The server shall provide internal cubes `Commits`, `PullRequests`, `Funnel`, `Cost` and `Sessions` in the MVP, and `Reviews`, `Delivery` and `Survival` in P2, each implementing the 07 metrics listed for it in 04 §4.
- **Priority:** MVP-M7 (first five), P2 (rest)
- **Source:** 04 §4; 06 M7, Phase 2
- **Acceptance criteria:**
  1. Given the Cube meta, when read, then `Commits` exposes measures for M01–M06, `PullRequests` and `Funnel` for M10–M14, `Cost` for M30, the cost cubes `SeatCost` (M31) and `Spend` (M32, M33) owned by the cost views, and `Sessions` for M40–M43.
  2. Given every internal cube, when its source is inspected, then it reads only ClickHouse tables (e.g. `PullRequests` reads `fact_pr_final` and `fact_pr`, not Postgres `pull_requests`).

#### DSH-005 CLI Cube proxy auth
- **Requirement:** The api shall accept `POST /api/cube/load` and `GET /api/cube/meta` only with a valid `x-api-key` header carrying scope `analyze:read`, and derive the org from the key.
- **Priority:** MVP-M7
- **Source:** 05 §8; 09 §4.2, §10 B2; D48; D18
- **Acceptance criteria:**
  1. Given a valid personal key with `analyze:read`, when `/api/cube/load` is called, then it returns 200 with a `data` array.
  2. Given no `x-api-key` (even with a valid Bearer token), when called, then it returns 401.
  3. Given a revoked or expired key, when called, then it returns 401.
  4. Given a valid key without `analyze:read`, when called, then it returns 403.

#### DSH-006 Blocking load with top-level data
- **Requirement:** When `/api/cube/load` receives a query, the api shall block until Cube's result is ready (up to 120 s) and return a JSON body whose top-level `data` field is an array of flat row objects keyed `"<cube>.<member>"`.
- **Priority:** MVP-M7
- **Source:** 05 §8; 04 §4
- **Acceptance criteria:**
  1. Given a query that Cube answers only after an internal "Continue wait", when `/api/cube/load` is called, then the api keeps polling Cube internally and returns the final `data`, never a "Continue wait" body.
  2. Given any successful query, when the response is parsed, then it has a top-level `data` array and no `results` wrapper.
  3. Given a query that does not finish within 120 s, when it times out, then the response body has an `"error"` string field.
- **Errors and edge cases:** any error is returned as a body with an `"error"` string (the CLI fails hard on it); 401 and 403 keep their status codes.

#### DSH-007 Cube query shapes from the CLI
- **Requirement:** The api shall accept Cube queries in the shape the CLI emits: a single-element `timeDimensions`, `dateRange` as a string or 2-element array, `order` as an array of `[member, "asc" or "desc"]` pairs, numeric `limit` and `offset`, and filters whose `values` may include `""`.
- **Priority:** MVP-M7
- **Source:** 05 §8
- **Acceptance criteria:**
  1. Given the query `git-ai analyze sessions pull` sends (limit 50, offset 0, order `[["public_v1_sessions.session_start_time","desc"]]`, filter `parent_session_id equals [""]`), when proxied, then it returns top-level sessions only, newest first.
  2. Given `dateRange: "last 30 days"`, when proxied, then rows are restricted to the last 30 days.

#### DSH-008 Cube meta
- **Requirement:** The api shall return standard Cube meta (`{cubes: [{name, measures[], dimensions[]}]}`) from `GET /api/cube/meta`, filtered to the cubes and members the caller may use.
- **Priority:** MVP-M7
- **Source:** 05 §8; 09 §10 C5
- **Acceptance criteria:**
  1. Given a personal key, when `/api/cube/meta` is called, then the response is valid JSON with a `cubes` array containing the `public_v1_*` cubes.
  2. Given `git-ai analyze docs`, when run against the stack, then it prints the meta without error.

#### DSH-009 git-ai analyze works end to end
- **Requirement:** The server shall support `git-ai analyze query`, `git-ai analyze sessions pull` and `git-ai analyze sessions next` from the pinned CLI using a personal analyze key.
- **Priority:** MVP-M7
- **Source:** 06 M7; 05 §8; D26; D48
- **Acceptance criteria:**
  1. Given a stack with ingested sessions for alice and alice's personal key, when `git-ai analyze query` is run, then it exits 0 and prints rows.
  2. Given the same, when `git-ai analyze sessions pull` and then `sessions next` are run, then pull lists alice's top-level sessions (paging with limit ≤ 50 until a short page) and next prints that session's transcript ordered by `event_time`, `output_seq`, with at most 2,000 events per call.
  3. Given the 3 enrichment queries per page, when one fails, then the CLI shows a warning and the command still exits 0.

#### DSH-010 Session-authenticated Cube proxy
- **Requirement:** The api shall serve `POST /v1/cube/load` and `GET /v1/cube/meta` for web-session users, applying the same access policy as `/api/cube/*`.
- **Priority:** MVP-M7
- **Source:** 09 §4.2; D14; 06 M7
- **Acceptance criteria:**
  1. Given a logged-in member, when `/v1/cube/load` requests M01 by team, then it returns 200 with data.
  2. Given no session cookie, when called, then it returns 401 with error code `unauthenticated`.
  3. Given the flag off, when a member requests a person-level grouping through `/v1/cube/load`, then it returns 403 `per_person_disabled` (see PRV-003).

#### DSH-011 Measures name their metric ID
- **Requirement:** Each Cube measure shall name the 07 metric ID it implements.
- **Priority:** MVP-M7
- **Source:** 06 ground rule 6; D40; 03 §2 Cube
- **Acceptance criteria:**
  1. Given a test that walks the Cube meta, when it finds an internal-cube measure without a metric ID, then the test fails.

#### DSH-012 Metrics conformance test
- **Requirement:** The test suite shall recompute M01, M03 and M14 from the ClickHouse fact tables for a fixture repo and assert that the Cube measures and dashboard tiles return the same values.
- **Priority:** MVP-M7
- **Source:** 06 M7
- **Acceptance criteria:**
  1. Given the fixture repo, when the conformance test runs, then counts match exactly and ratios match within 1e-9.

#### DSH-013 Org overview page
- **Requirement:** The web app shall provide an org overview page (`/`) showing % AI (M01) with coverage (M03), the funnel, cost (seat cost and API-equivalent cost, clearly labelled) and weekly trends.
- **Priority:** MVP-M7
- **Source:** 06 M7; 01 F10; 09 §4.3
- **Acceptance criteria:**
  1. Given fixture data, when `/` renders, then it shows an M01 tile with M03 next to it, a funnel section, a cost section with "API-equivalent" and "seat" tiles, and a weekly trend chart.
  2. Given no data, when `/` renders, then tiles show "no data", not 0 %.

#### DSH-014 Team page
- **Requirement:** The web app shall provide a team page (`/teams/[id]`) with the same content as the org overview restricted to that team and its sub-teams.
- **Priority:** MVP-M7
- **Source:** 06 M7; D47; 09 §4.3
- **Acceptance criteria:**
  1. Given team X with child team Y, when `/teams/X` renders, then its values include Y's data.
- **Errors and edge cases:** see Open items on whether a parent team includes child-team data.

#### DSH-015 Repo pages
- **Requirement:** The web app shall provide a repo list (`/repos`) and a repo page (`/repos/[id]`) showing the org-overview content for that repo plus a table of its PRs.
- **Priority:** MVP-M7
- **Source:** 06 M7; 09 §4.3
- **Acceptance criteria:**
  1. Given repo `acme/alpha` with 3 PRs, when `/repos/<id>` renders, then it shows M01 with M03 and a PR table with 3 rows, each with its AI share (M01 restricted to the PR) and state.

#### DSH-016 Funnel view
- **Requirement:** The web app shall show funnel stages 0 (M10), 2 (M13) and 3 (M14), and label M11 and M12 as gross agent output and churn wherever it shows stage 1.
- **Priority:** MVP-M7
- **Source:** 01 F8, F10; 06 M6, M7; D39
- **Acceptance criteria:**
  1. Given fixture data, when the funnel renders, then stages 0, 2 and 3 show M10, M13 (with its coverage) and M14.
  2. Given stage 1 is shown, when inspected, then it is labelled as churn, not rejection.

#### DSH-017 Cost view
- **Requirement:** The web app shall show cost by tool and model with API-equivalent cost (M30) and actual spend (M31, plus M32 in P2) in separate, labelled tiles.
- **Priority:** MVP-M7
- **Source:** 01 F10; D44; 06 M7
- **Acceptance criteria:**
  1. Given fixture data for 2 tools and 3 models, when the cost section renders, then M30 is broken down by tool and model and labelled "API-equivalent", and M31 is shown as a separate "seat cost" tile.

#### DSH-018 PR attribution endpoint
- **Requirement:** The api shall return `GET /v1/prs/{id}/attribution` as a `PrAttribution` object (09 §4.4) with per-line kind `ai`, `human` or `untracked` for each changed file, and no person fields.
- **Priority:** MVP-M7
- **Source:** 09 §4.4, §10 E2; D41; 01 F10
- **Acceptance criteria:**
  1. Given a squash-merged fixture PR with 35 AI lines from one session and 15 human lines, when the endpoint is called, then the response has 35 lines with `kind = "ai"` and that `session_key`, 15 with `kind = "human"`, and `ai_share_landed = 0.7`.
  2. Given any response, when its JSON keys are listed, then none of `person_id`, `email`, `author`, `login` or `display_name` appear.
  3. Given a PR too large to render fully, when called, then `truncated = true` is set.

#### DSH-019 (merged into FUN-014)
PR attribution render job and cache: merged into FUN-014 to keep one normative statement per behaviour; this ID is retired.

#### DSH-020 PR detail page
- **Requirement:** The web app shall provide a PR detail page (`/prs/[id]`) showing the PR diff with AI attribution per line and, for each AI session, a link to its transcript that is shown only to the session owner, org admins and platform superusers.
- **Priority:** MVP-M7
- **Source:** 01 F10; 06 M7; D41
- **Acceptance criteria:**
  1. Given the M5 fixture PR, when `/prs/<id>` renders, then AI lines are visibly marked and the PR's AI share and coverage are shown.
  2. Given a member who does not own the session, when the page renders, then no transcript link is shown for that session.
  3. Given the session owner, an org admin or a platform superuser, when the page renders, then the link opens `/sessions/[key]`.

#### DSH-021 Session transcript page
- **Requirement:** The web app shall provide `/sessions/[key]` that shows the session's transcript from `GET /v1/sessions/{session_key}/transcript` to the session owner, org admins and platform superusers.
- **Priority:** MVP-M7
- **Source:** 09 §4.3, §4.2; D41; 06 M7
- **Acceptance criteria:**
  1. Given the owner, when the page loads, then transcript events are listed in event order.
  2. Given a session in an excluded repo, when the page loads, then events show metadata only (`raw_json` null) with a note that content is excluded.
  3. Given a non-owner member, when the page loads, then it shows a 403 message and no content.

#### DSH-022 /me page
- **Requirement:** The web app shall serve `/me` showing the caller's own metrics in every mode of `per_person_views`, backed by `GET /v1/me`.
- **Priority:** MVP-M7
- **Source:** 05 §2.6; 01 F10; 07 §1.4; D14
- **Acceptance criteria:**
  1. Given `git-ai personal-dashboard`, when run, then it opens `{api_base_url}/me` and the page renders for the logged-in user.
  2. Given the flag off and the flag on, when alice opens `/me`, then she sees her own values (e.g. her landed AI lines and sessions) in both cases.
  3. Given `GET /v1/me`, when called by alice, then it returns only alice's data.

#### DSH-023 Repos and teams lists
- **Requirement:** The api shall serve `GET /v1/repos` and `GET /v1/teams` for session users, returning repos and teams with team hierarchy (`parent_team_id`).
- **Priority:** MVP-M7
- **Source:** 09 §4.2; D47
- **Acceptance criteria:**
  1. Given 3 repos and teams X (parent of Y), when called, then 3 repos are returned and Y's `parent_team_id` is X.

#### DSH-024 PR summary endpoint
- **Requirement:** The api shall serve `GET /v1/prs/{id}` with the PR's number, title, repo, state, merge method, AI share and coverage, without person fields beyond what §18 permits.
- **Priority:** MVP-M7
- **Source:** 09 §4.2; D41
- **Acceptance criteria:**
  1. Given a merged fixture PR, when called, then it returns 200 with `state = "merged"` and a `merge_method` of `merge`, `squash` or `rebase`.
  2. Given an unknown id, when called, then it returns 404 `not_found`.

#### DSH-025 Web app calls only the api
- **Requirement:** The web app shall call only the api (`/v1/*`, `/auth/*`) through one client module that adds `X-Requested-With: gitai-web` and redirects to `/login` on 401.
- **Priority:** MVP-M1 (shell), MVP-M7 (pages)
- **Source:** 09 §4.1, §4.3
- **Acceptance criteria:**
  1. Given a mutating `/v1/*` request without `X-Requested-With: gitai-web`, when sent with a valid session cookie, then the api rejects it with 403.
  2. Given an expired session, when a page loads data, then the browser is redirected to `/login`.

#### DSH-026 Phase 2 dashboards
- **Requirement:** Where Phase 2 is delivered, the web app shall add survival charts (M15, M16), OTel behaviour dashboards (active time, errors and retries, skill, MCP and plugin cost, autonomy from traces), and review and delivery dashboards (M20–M29) split by AI-share band, agent and model.
- **Priority:** P2
- **Source:** 01 F10, F16; 06 Phase 2
- **Acceptance criteria:**
  1. Given P2 fixture data, when the review and delivery dashboard renders, then each of M20–M29 is shown split by the three AI-share bands.
  2. Given the survival chart, when rendered, then AI and human curves for 7, 30 and 90 days are shown side by side by landing week.

#### DSH-027 Incident tracing
- **Requirement:** Where Phase 2 incident tracing is delivered, the server shall return, for an input file and line range or a commit, the AI session, prompt and author behind those lines, subject to the transcript access rules in §18.
- **Priority:** P2
- **Source:** 01 F13; 06 Phase 2
- **Acceptance criteria:**
  1. Given a file and line range written by alice's session S, when an admin queries it, then the response names session S, links its transcript and names the commit author.
  2. Given a non-owner member, when they query the same lines, then the session is named but the prompt is not returned.

#### DSH-028 Share bundles
- **Requirement:** Where Phase 2 share bundles are delivered, the server shall serve `/api/bundles` share bundles from the dashboard.
- **Priority:** P2
- **Source:** 01 F10, F11; D29
- **Acceptance criteria:**
  1. Given a dashboard view, when a user creates a share bundle, then a bundle is stored and retrievable through its id. (The CLI-facing bundles contract is in §7.)

#### DSH-029 PR list with cost
- **Requirement:** The api shall serve `GET /v1/prs` returning, per PR, title, state, % AI landed, M35 cost and tokens, agents and models, and the author only when the caller may see that person, and the web app shall show it as a sortable, filterable table.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 5
- **Acceptance criteria:**
  1. Given merged PRs in `acme/alpha`, when a member opens the PR list, then each row has % AI, cost, agents and models and no author; when an org admin opens it, then the author is shown and an `audit_log` row is written.

#### DSH-030 PR cost on the PR page
- **Requirement:** The PR page shall show the PR's M35 cost and tokens and the sessions that shaped it, each with agent, model, tokens and cost, with session links following the transcript rule.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 5
- **Acceptance criteria:**
  1. Given a PR with three sessions, then the page lists them with their costs and the total equals M35.

#### DSH-031 CSV download of table views
- **Requirement:** Every table view in the web app shall offer "Download CSV" containing exactly the rows and columns the viewer sees.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 6
- **Acceptance criteria:**
  1. Given a member on the PR list, when they download CSV, then the file has no author column.

#### DSH-032 Bulk export
- **Requirement:** The api shall serve `GET /v1/export/{dataset}.csv` for datasets `prs`, `commits`, `sessions`, `costs` and `coverage` to org admins and platform superusers and analysts, streamed, at most 1,000,000 rows, with person columns only when the caller may see people, never transcript text, and audit-logged.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 6
- **Acceptance criteria:**
  1. Given an org admin, when they export `costs` for a month, then the CSV totals equal M30 for that month and an `audit_log` row is written.
  2. Given a member, then 403.

#### DSH-033 BI access through Cube's SQL API
- **Requirement:** The deployment shall expose Cube's SQL API on an internal endpoint only, authenticating with the org slug and an API key (personal `analyze:read`, or org `bi:read`) and applying the same security context as `/api/cube/load`.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 7
- **Acceptance criteria:**
  1. Given an org key with `bi:read`, when a Postgres client runs `SELECT` on a team-level cube, then rows of that org only are returned; a person-level member is refused.
  2. Given the Azure deployment, when the public address is probed on port 15432, then nothing answers.

### 17.3 Interfaces and data

| Interface | Purpose | Contract |
|---|---|---|
| `POST /api/cube/load`, `GET /api/cube/meta` | CLI analytics (`git-ai analyze`), `x-api-key` only | 05 §8; 09 §4.2 |
| `POST /v1/cube/load`, `GET /v1/cube/meta` | Web analytics, session cookie | 09 §4.2 |
| `GET /v1/prs/{id}`, `GET /v1/prs/{id}/attribution` | PR summary and `PrAttribution` | 09 §4.2, §4.4, §10 E2 |
| `GET /v1/repos`, `GET /v1/teams`, `GET /v1/me` | Lists and own data | 09 §4.2 |
| `GET /v1/sessions/{session_key}/transcript` | `Transcript` (owner, org admins, platform superusers) | 09 §4.4; §7 |
| Job `pr_attribution_render` | Compute and cache PR attribution | 09 §10 E1 |
| Blob container `cache` | `pr-attribution/{org_id}/{pr_id}/{head_sha}.json`, 30-day lifecycle | 09 §10 E2 |
| Pages `/`, `/teams/[id]`, `/repos`, `/repos/[id]`, `/prs/[id]`, `/me`, `/sessions/[key]` (under `/o/{slug}/`, ORG-015) | Dashboard | 09 §4.3 |
| Cubes `public_v1_*` (10) | CLI-compatible schema | 05 §8; 04 §4 |
| Cubes `Commits`, `PullRequests`, `Funnel`, `Cost`, `Sessions` (MVP); `Reviews`, `Delivery`, `Survival` (P2) | Dashboard | 04 §4 |
| Dictionaries `dict_person_by_email`, `dict_person`, `dict_team_members`, `dict_team`, `dict_repo_by_url`, `dict_repo`, `dict_repo_production` | Dimensions | 04 §3.6; 09 §10 E4 |

### 17.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D58):
- A parent team's page includes its sub-teams' data.
- While a PR's attribution is rendering, the route returns 202 with a retry hint.
- Dashboard latency: p95 ≤ 3 s for the org overview and ≤ 2 s for a PR detail page with cached attribution (NFR-027).
- The `/api/cube/meta` shape is confirmed with the pinned CLI in the e2e test (VQ5, §26.2).

---

## 18. Privacy and access policy (`PRV`)

What each kind of caller may see. Dashboards are team-level by default; per-person views and filters are built in the MVP but ship disabled behind the org flag `per_person_views` (default off), which is enabled only after the D22 sign-off. While the flag is off, members and managers have no per-person side door (Cube person members, PR pages, transcripts, `git-ai analyze`) beyond their own data; org admins and platform superusers and analysts with data access always see person-level data, audit-logged (D41, D63). The rules are enforced in the api and in the Cube security context, not just in the UI. Sources: 01 F3, F7, F10; 02 D12, D14, D22, D25, D34, D41, D47, D48; 03 §2 Cube, §4; 04 §1.6, §3.4; 06 M3, M7; 09 §5.2, §9, §10 C1, C3, C5; legal brief §4–§5.

### 18.1 Behaviour
1. Every request is resolved to a principal: `User` (web session or CLI OAuth token; no global role, its role comes from the membership in the request's org, or from a platform grant), `Pending` (awaiting join approval), `Personal` (personal analyze key bound to a person), or `Service` (org key) (09 §10 G36 item 1, G39 item 2).
2. A request for data about a person is allowed when the person is the caller. For anyone else it is allowed when the caller is an org admin or a platform superuser or analyst with data access (D63), or when `per_person_views` is on and the caller manages a team (or an ancestor team) the person belongs to; every such access is written to `audit_log`.
3. Requests from members and managers that group or filter by a person-level member while the flag is off get 403 `per_person_disabled`, except personal-key Cube queries filtered to the caller's own person.
4. Transcripts (and their Cube view `public_v1_normalized_events`) are readable only by the session owner, org admins and platform superusers; their reads are audit-logged.
5. Teams below `min_team_size` are merged into their parent team in team-level results.

### 18.2 Requirements

#### PRV-001 Per-person flag defaults off
- **Requirement:** The server shall store the org setting `per_person_views` with default `false`.
- **Priority:** MVP-M1
- **Source:** D14; D22; 04 §1.6; 09 §5.1
- **Acceptance criteria:**
  1. Given a freshly migrated deployment, when `GET /v1/admin/settings/per_person_views` is called by an admin, then it returns `false`.
  2. Given `GET /v1/session`, when called by any user, then `per_person_views` is `false`.

#### PRV-002 Only admins change the flag, and every change is audited
- **Requirement:** When an admin changes `per_person_views`, the server shall write an `audit_log` row with the actor, the old value and the new value.
- **Priority:** MVP-M7
- **Source:** D14; D22; 03 §4 "flag changes"
- **Acceptance criteria:**
  1. Given an admin, when `PUT /v1/admin/settings/per_person_views` sets `true`, then it returns 200 and one `audit_log` row with action naming the setting exists.
  2. Given a manager or member, when the same request is made, then it returns 403 and the value is unchanged.

#### PRV-003 Flag off: person-level queries rejected
- **Requirement:** While `per_person_views` is off, the api shall reject with 403 `per_person_disabled` every `/v1/*` request and every `/v1/cube/load` or `/api/cube/load` query from a member, a manager, a service key or a personal key that groups by or filters on a person-level member for a person other than the caller.
- **Priority:** MVP-M7
- **Source:** D14; D41; 03 §2 Cube, §4; 06 M7
- **Acceptance criteria:**
  1. Given the flag off and a member or manager session, when `/v1/cube/load` requests M01 grouped by a person dimension (e.g. `people.email`), then it returns 403 with `{"error": {"code": "per_person_disabled", …}}`; given an org admin session, it returns 200 and writes an `audit_log` row (PRV-005).
  2. Given the flag off and a service key, when `/api/cube/load` requests `public_v1_sessions.user_id` without a person filter, then the request is rejected.
  3. Given the flag off and a member or manager session, when `/v1/coverage` is requested, then it returns no person-scope rows.

#### PRV-004 Flag off: personal key sees only own person-level rows
- **Requirement:** While `per_person_views` is off, when a personal analyze key queries a person-level member (e.g. `public_v1_sessions.user_id`), the Cube security context shall restrict the rows to the key's own person.
- **Priority:** MVP-M7
- **Source:** D41; D48; 03 §2 Cube; 06 M7
- **Acceptance criteria:**
  1. Given sessions for alice and bob and alice's personal key, when `git-ai analyze sessions pull` runs, then only rows with alice's `user_id` are returned.
  2. Given alice's key and a query filtering `public_v1_sessions.user_id equals [bob]`, when run, then it returns 0 rows or 403, never bob's rows.

#### PRV-005 Admins always; managers for their teams while the flag is on; audited
- **Requirement:** The api shall allow person-level views of other people to org admins and to platform superusers and analysts with data access (anyone in their orgs) in both flag states, and, while `per_person_views` is on, to managers (only people in the teams they manage and those teams' sub-teams), and write an `audit_log` row for every such access (D63).
- **Priority:** MVP-M7
- **Source:** D14; 03 §4; 06 M7
- **Acceptance criteria:**
  1. Given the flag on, when manager carol queries M01 grouped by person, then it returns 200 and an `audit_log` row records carol, the query scope and the time.
  2. Given the flag on, when member alice requests another person's view, then it returns 403.
  3. Given the flag on and manager carol, manager of team X only (IDN-041), when she queries M01 grouped by person, then only people in X and X's sub-teams appear; when she requests the view of a person outside them, it returns 403.
  4. Given either flag state and an org admin, when they query M01 grouped by person, then every person in the org can appear and an `audit_log` row is written.
- **Errors and edge cases:** "the manager's teams" are the teams in `team_managers` for that manager (IDN-041), plus their sub-teams through `teams.parent_team_id` (owner decisions, §26.7; D63).

#### PRV-006 Own data always available
- **Requirement:** The server shall always allow a principal to view their own person-level data, in both flag states, without an audit-log entry.
- **Priority:** MVP-M7
- **Source:** D14; 07 §1.4; 09 §5.2 `can_view_person`
- **Acceptance criteria:**
  1. Given either flag state, when alice calls `GET /v1/me`, then it returns 200 with her data.

#### PRV-007 Enforcement is server-side
- **Requirement:** The server shall enforce PRV-003 to PRV-005 in the api and in the Cube security context, independently of the web UI.
- **Priority:** MVP-M7
- **Source:** 01 F10; 06 M7; 03 §2 Cube
- **Acceptance criteria:**
  1. Given the flag off and a member or manager principal, when a test sends person-level queries directly (curl) to `/v1/*`, `/v1/cube/load` and `/api/cube/load`, then each is rejected as in PRV-003.
  2. Given the flag off and a Cube JWT signed with the security context for a member, when a person-level query reaches Cube directly, then Cube refuses it.

#### PRV-008 No per-person UI for members and managers while the flag is off
- **Requirement:** While `per_person_views` is off, the web app shall render no per-person filter, column or link on any page other than `/me` for members and managers; org admins and platform superusers and analysts with data access see them (D63).
- **Priority:** MVP-M7
- **Source:** 01 F10; D14
- **Acceptance criteria:**
  1. Given the flag off and a member or manager session, when a Playwright test inspects the org, team, repo and PR pages, then no element offers a person filter, person column or link to a person view.
  2. Given the flag off and a member or manager session, when the user navigates directly to a per-person URL, then the page shows a "not available" message and the underlying API returns 403; given an org admin session, the per-person view is shown.

#### PRV-009 Minimum team size merge
- **Requirement:** The server shall merge any team with fewer members than `min_team_size` (default 5) into its parent team in every team-level result.
- **Priority:** MVP-M7
- **Source:** D47; 03 §4; 06 M7; legal brief §4
- **Acceptance criteria:**
  1. Given team Y with 3 members and parent X, when M01 is queried grouped by team, then no row for Y is returned and Y's data is included in X's row.
  2. Given `min_team_size` set to 2, when queried again, then Y has its own row.
  3. Given an admin, when they change `min_team_size` on the web app's `/admin/settings` page or with `PUT /v1/admin/settings/min_team_size`, then team results use the new value within 30 s and one `audit_log` row records the old and new values; when the new value is lower than the current one, the web page asks for confirmation first, warning that smaller teams become visible on their own (owner decision, §26.7).
- **Errors and edge cases:** a team below the minimum with no large-enough ancestor is left out of team results and counted only in the org total (owner decision, §26.7). `min_team_size` must be an integer ≥ 1. Sources disagree on whether the merge applies only while the flag is off (03 §4, 06 M7) or always (D47, legal brief); this spec follows D47 (always).

#### PRV-010 (merged into TRN-004)
Transcript access: owner and admins: merged into TRN-004 to keep one normative statement per behaviour; this ID is retired.

#### PRV-011 (merged into TRN-005)
Admin transcript reads audited: merged into TRN-005 to keep one normative statement per behaviour; this ID is retired.

#### PRV-012 (merged into TRN-013)
Transcript text through Cube restricted: merged into TRN-013 to keep one normative statement per behaviour; this ID is retired.

#### PRV-013 PR pages have no per-person rollups
- **Requirement:** The api and web app shall show per-line attribution on PR pages without per-person rollups or person fields.
- **Priority:** MVP-M7
- **Source:** D41; 01 F10; 09 §4.4 `PrAttribution`
- **Acceptance criteria:**
  1. Given any PR attribution response, when inspected, then it has no person fields and no per-person totals (see DSH-018).

#### PRV-014 OTel content flags off
- **Requirement:** The Claude Code managed-settings template shall set the content flags `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES` and `OTEL_LOG_TOOL_CONTENT` off (`0` or unset).
- **Priority:** MVP-M3
- **Source:** D12; 01 F7; 06 M3
- **Acceptance criteria:**
  1. Given `deploy/client-config/` managed-settings template, when parsed, then each of the 4 flags is absent or `"0"`.

#### PRV-015 (merged into OTL-009)
Collector strips content for onboarded tools: merged into OTL-009 to keep one normative statement per behaviour; this ID is retired.

#### PRV-016 (merged into OTL-010)
Quarantine is admin-only: merged into OTL-010 to keep one normative statement per behaviour; this ID is retired.

#### PRV-017 Server-side prompt exclusion policy
- **Requirement:** The server shall drop SessionEvent payloads (keeping metadata) for every repo whose URL matches an entry in the admin-managed `prompt_exclusion_patterns` setting, both in ClickHouse and in the raw archive.
- **Priority:** MVP-M3
- **Source:** D25; 01 F3; 09 §10 C1
- **Acceptance criteria:**
  1. Given `prompt_exclusion_patterns = ["*/secret-*"]` and a session in `acme/secret-x`, when its SessionEvents are ingested, then `fact_session_events.raw_json` is empty for them and the archived raw batch contains no payload text for them.
  2. Given an admin updates the list, when it is saved, then the change is audit-logged.
- **Errors and edge cases:** mechanism and pattern syntax in ING-011 (globs, also matched through `repo_aliases`; sessions with no repo URL are kept).

#### PRV-018 Audit log coverage
- **Requirement:** The server shall write an `audit_log` row (actor, action, target, details, time) for every per-person view access, admin transcript read, admin action, settings or flag change, API key create or revoke, and erasure run.
- **Priority:** MVP-M7
- **Source:** 03 §4; D14; D41; D42
- **Acceptance criteria:**
  1. Given a test that performs one of each listed action, when `audit_log` is read, then there is one row per action with the correct actor and action.

#### PRV-019 Secrets and content never in logs
- **Requirement:** The server shall never write tokens, API keys or transcript text to application logs.
- **Priority:** MVP-M1
- **Source:** 09 §9.5; 09 §9 item 5
- **Acceptance criteria:**
  1. Given an e2e run that logs in, uploads transcripts and uses API keys, when all service logs are scanned for the issued token, key and a known transcript string, then none is found.
  2. Given an e2e run that ingests a transcript containing a marker string, then the marker does not appear in api or worker logs.

#### PRV-020 Per-repo prompt ACLs
- **Requirement:** Where Phase 2 per-repo prompt ACLs are delivered, the server shall restrict transcript reads per repo according to admin-configured ACLs in addition to PRV-010.
- **Priority:** P2
- **Source:** 01 F3, F11; 03 §4; 06 Phase 2
- **Acceptance criteria:**
  1. Given an ACL that denies admins outside group G for repo R, when such an admin reads a transcript from R, then it returns 403.

### 18.3 Interfaces and data

| Item | Purpose | Contract |
|---|---|---|
| Setting `per_person_views` | Flag (default false) | 04 §1.6; 09 §5.1 |
| Setting `min_team_size` | Team merge threshold (default 5) | 04 §1.6; 09 §5.1 |
| Setting `prompt_exclusion_patterns` | Server-side exclusion list | 09 §5.1 |
| `core::auth::policy` | `per_person_enabled`, `can_view_person`, `can_read_transcript` | 09 §5.2 |
| Error code `per_person_disabled` (403) | Rejected person-level request | 09 §4.1 |
| `audit_log` table | Access and admin trail | 04 §1.6 |
| Cube security context | Person-member denial and own-person filter | 03 §2 Cube |
| ClickHouse roles | admin-only `otel_quarantine` | 04 §3.4 |

### 18.4 Open items
- Decided (owner, 2026-10-29, §26.7, D59): with the flag on, managers see only people in their own teams and sub-teams (PRV-005).
- Decided (owner, 2026-10-30, §26.7, D63): org admins and platform superusers and analysts see person-level data in both flag states, audit-logged; the flag controls managers; a manager's teams come from `team_managers` (PRV-005, IDN-041).
- Decided (owner, 2026-10-29, §26.7, D59): a small team with no large-enough ancestor counts only in the org total; admins change `min_team_size` in the web app or through the API (PRV-009).
- Decided (owner, 2026-10-28, §26.7): exclusion patterns are globs matched against the normalised `repo_url` and its alias-resolved org repo (ING-011).

---

## 19. Administration (`ADM`)

Admin-only functions for running the deployment: settings, agent and bot identities, repo aliases, the identity queue, production-signal configuration, seat settings, raw replay, audit-log viewing and client health. All admin routes require the admin role in the request's org (`RequireOrgAdmin`, 09 §10 G36 item 1); the settings routes also accept an org key with scope `admin:settings` (09 §10 G37 item 2). Every admin write is audit-logged. Sources: 01 F11; 02 D25, D33, D34, D42–D44, D47, D53; 03 §2 api `admin`; 04 §1.6; 06 M4, M7, M8; 09 §4.2, §4.3, §10 B2, F1.

### 19.1 Behaviour
1. An org admin signs in to the web app (role from the org's Entra admin group, or set manually) and uses the org's admin pages under `/o/{slug}/admin/*`. Deployment-wide functions (orgs, installations, OIDC providers, deployment-wide agent identities, OTel source onboarding, locked defaults) are platform actions under `/v1/platform/*` (§4.5).
2. Each page calls an admin route; the api checks the admin role in the request org (`RequireOrgAdmin`: an org admin, or a platform superuser with data access), applies the change, and writes `audit_log` (09 §10 G36 item 1).
3. Changes that affect classification or attribution (agent identities, repo aliases, production config) take effect for new data immediately and for existing data on the next run of the relevant job (sweep, `production_mark`, `facts_sync`).

### 19.2 Requirements

#### ADM-001 Admin routes require the admin role
- **Requirement:** The api shall reject every `/v1/admin/*` request from a caller who is neither an admin of the request org nor a platform superuser with data access with 403 `forbidden` (and with 401 when unauthenticated, and 403 `pending_approval` for a pending person).
- **Priority:** MVP-M1 (guard), per route milestone below
- **Source:** 09 §4.2, §5.2 `RequireAdmin`, §10 G36 item 1 `RequireOrgAdmin`
- **Acceptance criteria:**
  1. Given a member session, when `GET /v1/admin/settings/min_team_size` is called, then it returns 403 `forbidden`.
  2. Given no session, when called, then it returns 401 `unauthenticated`.
  3. Given a platform operator or analyst who is not an admin of the org, when called, then it returns 403.

#### ADM-002 Settings read and write
- **Requirement:** The api shall let org admins read and update every setting key in 09 §5.1 (and the keys added in 09 §10 G36 item 14) for their org through `GET` and `PUT /v1/admin/settings/{key}`, validating the value's type, returning each key's `source` (org, deployment or builtin) and `locked` flag, and audit-log every update (layering in ORG-011).
- **Priority:** MVP-M7
- **Source:** 09 §4.2, §5.1, §10 G34 item 9, G36 item 14; 04 §1.6
- **Acceptance criteria:**
  1. Given `PUT /v1/admin/settings/min_team_size` with `7`, when called by an admin, then it returns 200, `GET` returns 7 and one `audit_log` row is written.
  2. Given `PUT /v1/admin/settings/min_team_size` with `"seven"`, when called, then it returns 400 `invalid_request` and the value is unchanged.
  3. Given an unknown key, when `GET` or `PUT` is called, then it returns 404 `not_found`.
  4. Given a key never set, when `GET` is called, then it returns the default from 09 §5.1.

#### ADM-003 Agent and bot identity list
- **Requirement:** The api shall let org admins list the effective agent, bot and automation identities of their org, add and delete org identities, and disable deployment-wide identities for their org through `GET`, `POST` and `DELETE /v1/admin/agent-identities`, and shall let platform superusers and operators manage the deployment-wide identities through `/v1/platform/agent-identities`.
- **Priority:** MVP-M4 (seed), MVP-M7 (admin UI)
- **Source:** D43; 01 F18, F11; 09 §4.2, §10 D1, §10 G34 item 9, §10 G36 item 12
- **Acceptance criteria:**
  1. Given a fresh deployment, when the list is read, then it contains the upstream `agent_detection.rs` identities (Cursor, Copilot, Devin, Anthropic, OpenAI, Roo), the GitHub bot accounts `copilot-swe-agent[bot]` and `claude[bot]`, and automation identities Dependabot, Renovate and `github-actions[bot]` with `agent = 'automation'`.
  2. Given an admin adds identity `acme-agent[bot]`, when a later untracked landed commit by that author is re-evaluated by the sweep, then its class becomes `bot`.
  3. Given an admin deletes an identity, when called, then it returns 200 with `result` `deleted` (or `disabled` for a seeded identity) and the action is audit-logged.
- **Errors and edge cases:** a note always takes precedence over the `bot` class (§11).

#### ADM-004 Repo aliases
- **Requirement:** The api shall let admins list, add and delete repo aliases (other URL → org repo) through `GET`, `POST` and `DELETE /v1/admin/repo-aliases`.
- **Priority:** MVP-M4 (automatic), MVP-M7 (admin UI)
- **Source:** D53; 01 F5; 09 §4.2
- **Acceptance criteria:**
  1. Given an admin adds alias `https://github.com/alice/alpha-fork` → `acme/alpha`, when events arrive with that `repo_url`, then they resolve to `acme/alpha`.
  2. Given an alias URL already mapped, when added again, then it returns 409 `conflict`.

#### ADM-005 Identity queue
- **Requirement:** The api shall list the unresolved GitHub logins and unknown emails that appear in the request org's data in `GET /v1/admin/identity-queue` and let org admins link them, through `POST /v1/admin/identity-queue/resolve`, only to people with a membership in that org (platform superusers: any person).
- **Priority:** MVP-M4
- **Source:** 01 F1; 04 §1.1; 06 M4; 09 §4.2, §10 G36 item 12
- **Acceptance criteria:**
  1. Given a git author email `alice@personal.example` with no person, when the queue is read, then the email is listed.
  2. Given an admin resolves it to alice, when `facts_sync` next runs, then alice's commits with that email are attributed to her (links apply retroactively).
  3. Given the resolve action, when completed, then an `audit_log` row is written.

#### ADM-006 People search
- **Requirement:** The api shall provide `GET /v1/admin/people?q=` returning the request org's members and external contributors matching a name or email substring, for admin pickers.
- **Priority:** MVP-M7
- **Source:** 09 §10 F1, §10 G36 item 12
- **Acceptance criteria:**
  1. Given people alice and alfred, when `q=al` is requested, then both are returned; with `q=alice@` only alice.

#### ADM-007 Production provider configuration
- **Requirement:** The api shall let admins read and set each repo's production provider (`github_deployments` default, `release_tag` with a tag pattern, `branch` with a branch name, or `api`) through `GET` and `PUT /v1/admin/production-config`.
- **Priority:** MVP-M7
- **Source:** D33; 06 M7; 09 §4.2
- **Acceptance criteria:**
  1. Given `acme/alpha` set to `release_tag` with pattern `v*`, when tag `v1.0.0` is pushed, then the commits reachable from it get `in_production_at` (mechanism in §14).
  2. Given a repo with no configured provider and no deployment events, when production metrics are requested, then they show "not configured".
  3. Given an invalid provider name, when `PUT` is called, then it returns 400.

#### ADM-008 (merged into PRD-007)
Deployments API for CD pipelines: merged into PRD-007 to keep one normative statement per behaviour; this ID is retired.

#### ADM-009 OTel source onboarding
- **Requirement:** The api shall list OTel sources (`pending` and `onboarded`) to platform superusers and operators through `GET /v1/platform/otel-sources` and, on `POST /v1/platform/otel-sources/{service_name}/onboard` with an allow-list, person attribute and cost source, mark the source onboarded and enqueue `otel_quarantine_replay {service_name}`.
- **Priority:** MVP-M3
- **Source:** D34; 04 §1.6, §3.4; 06 M3; 09 §4.2, §6.2, §10 G36 item 12
- **Acceptance criteria:**
  1. Given an unknown `service.name` `codex-cli` sending OTLP, when `otel_source_discovery` has run, then `GET /v1/platform/otel-sources` lists it as `pending`.
  2. Given a platform operator onboards it, when the replay job completes, then its quarantined history is in the main tables with non-allow-listed attributes removed, and `replayed_at` is set.
  3. Given an allow-list that includes a known prompt or content attribute, when submitted, then it returns 400.
- **Errors and edge cases:** collector routing and allow-list deployment are specified in §8 (OTL).

#### ADM-010 Prompt exclusion list management
- **Requirement:** The api shall let admins manage the prompt exclusion list as the `prompt_exclusion_patterns` setting.
- **Priority:** MVP-M3
- **Source:** D25; 01 F11; 09 §5.1
- **Acceptance criteria:**
  1. Given an admin sets two patterns, when `GET` is called, then both are returned and the change is audit-logged.
  2. Given patterns typed on `/admin/settings`, when the admin previews them (`POST /v1/admin/prompt-exclusion/preview`), then the page lists the known repos each pattern matches, including repos matched only through an alias, and a pattern that matches nothing is flagged before saving.

#### ADM-011 Raw replay
- **Requirement:** The api shall let admins (or a service key with scope `admin:replay`) re-ingest archived raw batches of a kind and date range through `POST /v1/admin/raw/replay {kind, from, to}`, returning `{batches, events}`.
- **Priority:** MVP-M3
- **Source:** D52; 06 M3; 09 §4.2, §10 B2
- **Acceptance criteria:**
  1. Given a test batch deleted from ClickHouse, when replay is called for its date, then the rows are restored exactly once and a second replay adds nothing.
- **Errors and edge cases:** mechanism in §6 (ING).

#### ADM-012 Audit log view
- **Requirement:** The api shall return the request org's audit-log entries to its admins through `GET /v1/admin/audit-log`, newest first, filterable by actor, action and time range (platform actions have `org_id` NULL and are visible only in platform scope, 09 §10 G36 item 6).
- **Priority:** MVP-M7 (API), P2 (full audit UI)
- **Source:** 09 §4.2; 01 F11 P2; 03 §4
- **Acceptance criteria:**
  1. Given 3 audit rows, when called with no filter, then they are returned newest first.
  2. Given `action` filter, when called, then only matching rows are returned.

#### ADM-013 Client health and coverage view
- **Requirement:** The web app shall show admins client health (who has stale or missing uploads, by `client_installs.last_metrics_at` and `last_notes_at`) and coverage broken down by OS, on `/admin/coverage`.
- **Priority:** MVP-M4 (API), MVP-M7 (page)
- **Source:** 01 F11; 06 M4, M8; 09 §4.2 `/v1/clients`, §10 F6; VQ7 (§26.2)
- **Acceptance criteria:**
  1. Given a client whose last upload was 8 days ago, when `/admin/coverage` renders, then it is listed as stale.
  2. Given installs on macOS and Linux, when rendered, then coverage is grouped by OS.
- **Errors and edge cases:** a client is stale when it has not uploaded for 3 days (09 §10 G4; owner decision, §26.7). The coverage API itself is §11.

#### ADM-014 Team hierarchy administration
- **Requirement:** The api shall let an admin set or clear a team's parent through `PUT /v1/admin/teams/{id}/parent` `{parent_team_id: uuid or null}`, recording `teams.parent_source = 'admin'` (Entra-derived parents are IDN-005).
- **Priority:** MVP-M1 (Entra), MVP-M7 (admin)
- **Source:** D47; 01 F1; 06 M1
- **Acceptance criteria:**
  1. Given Entra group Y nested in X, when directory sync runs, then team Y's `parent_team_id` is X.
  2. Given an admin sets a team's parent, when saved, then the change is audit-logged and is not overwritten by the next sync.
  3. Given a member, when calling the route, then 403.
- **Errors and edge cases:** a parent that would create a cycle returns 409 `conflict`; an unknown team id returns 404 (09 §10 G13).

#### ADM-015 (merged into IDN-024)
Org API keys: merged into IDN-024 to keep one normative statement per behaviour; this ID is retired.

#### ADM-016 Admin pages
- **Requirement:** The web app shall provide admin pages `/admin`, `/admin/settings`, `/admin/identity`, `/admin/agents`, `/admin/repos`, `/admin/otel`, `/admin/audit`, `/admin/erasure` and `/admin/coverage` under each org's `/o/{slug}/` prefix, visible only to that org's admins (OTel onboarding itself is a platform action, ADM-009).
- **Priority:** MVP-M7
- **Source:** 09 §4.3, §10 G34 item 14, §10 G36 item 18
- **Acceptance criteria:**
  1. Given an admin, when each page loads, then it renders and its data calls succeed.
  2. Given a member, when any `/admin/*` page is opened, then it shows a 403 message and the admin navigation is not rendered.

#### ADM-017 SCIM, retention UI, data residency controls
- **Requirement:** Where Phase 2 full governance is delivered, the server shall add SCIM provisioning for teams, a retention policy UI, an audit-log UI and data residency controls.
- **Priority:** P2
- **Source:** 01 F1, F11; 06 Phase 2
- **Acceptance criteria:**
  1. Given SCIM is enabled, when a team is created in Entra, then it appears in `teams` without a manual step.

### 19.3 Interfaces and data

| Route or page | Purpose | Contract |
|---|---|---|
| `GET/PUT /v1/admin/settings/{key}` | Settings (keys and defaults in 09 §5.1) | 09 §4.2 |
| `GET/POST/DELETE /v1/admin/agent-identities`; `GET/POST/DELETE /v1/platform/agent-identities` | Bot, agent and automation identities (org rows; deployment-wide rows) | 09 §4.2, §10 D1, §10 G36 item 12 |
| `GET/POST/DELETE /v1/admin/repo-aliases` | Fork and rename aliases | 09 §4.2; D53 |
| `GET /v1/admin/identity-queue`, `POST /v1/admin/identity-queue/resolve` | Unresolved logins and emails | 09 §4.2 |
| `GET /v1/admin/people?q=` | People search | 09 §10 F1 |
| `GET /v1/admin/audit-log` | Audit trail | 09 §4.2 |
| `GET /v1/platform/otel-sources`, `POST /v1/platform/otel-sources/{service_name}/onboard` | OTel onboarding (platform action) | 09 §4.2, §10 G36 item 12; D34 |
| `GET/PUT /v1/admin/production-config` | Production provider per repo | 09 §4.2; D33 |
| `POST /v1/deployments` | `api` production provider | 09 §4.2 |
| `POST /v1/admin/raw/replay` | Raw replay | 09 §4.2 |
| `POST /v1/admin/erasure`, `GET /v1/admin/erasure`, `GET /v1/admin/erasure/{id}` | Erasure (§21) | 09 §4.2, §10 F1 |
| `GET /v1/clients` | Client health | 09 §4.2 |
| Tables `settings`, `audit_log`, `agent_identities`, `repo_aliases`, `otel_sources`, `client_installs`, `repo_production_config` | Admin state | 04 §1.4, §1.6 |
| Pages `/admin/*` (under `/o/{slug}/`, ORG-015) | Admin UI | 09 §4.3 |

### 19.4 Open items
- Settled: admins set team parents with `PUT /v1/admin/teams/{id}/parent` (ADM-014, 09 §10 G13).
- Decided (owner, 2026-10-29, §26.7): a client is stale after 3 days without an upload (ADM-013).
- Decided (owner, 2026-10-29, §26.7): adding an agent identity reclassifies matching `untracked` commits on the next sweep; removing one never demotes existing `bot` commits (ADM-003 AC2).
- Decided (owner, 2026-10-29, §26.7, D58): production provider, see §14.4.

---

## 20. Cost (`CST`)

Actual spend and API-equivalent estimates. Claude Code is licensed per seat (confirmed); actual spend is seat cost allocated to teams plus, in Phase 2, Azure Foundry API spend. OTel and TokenUsage costs are API-equivalent estimates and are always labelled as such. Seat holders come from an Entra licence group, synced daily by `seat_sync` into `seat_assignments`, and costs are written to ClickHouse `fact_seat_cost`. Sources: 01 "Sources of truth", F17; 02 D11, D44; 04 §1.6, §2, §3.2e, §4 `Cost`; 06 Prerequisites, M7, Phase 2; 07 §2.4; 09 §3.2, §5.1, §7, §10 B4, E1, E5.

### 20.1 Behaviour
1. An admin enters seat prices in `seat_costs` (`{product, monthly_price, licence_group_id}[]`).
2. Daily, in `entra` orgs, `seat_sync` reads the licence group's members from Entra through the shared Graph client and writes `seat_assignments` (source `entra_group`) and `fact_seat_cost`. In any org, an admin can set seat holders by hand (`PUT /v1/admin/seats/{product}`, source `manual`; 09 §10 G36 item 12).
3. Cube's `Cost` cube computes M30 (API-equivalent), M31 (seat cost), M33 and, in P2, M32 (Foundry).
4. In P2, a daily Azure Cost Management export lands in Blob `foundry/`; `foundry_cost_import` loads `fact_foundry_cost` and attributes it to teams by admin-configured mapping.

### 20.2 Requirements

#### CST-001 Seat price settings
- **Requirement:** The server shall store seat prices as the `seat_costs` setting, a list of `{product, monthly_price, licence_group_id}` entries, editable by admins.
- **Priority:** MVP-M7
- **Source:** D44; 04 §1.6; 09 §5.1
- **Acceptance criteria:**
  1. Given an admin sets `[{"product": "claude_code", "monthly_price": 100, "licence_group_id": "<guid>"}]`, when `GET /v1/admin/settings/seat_costs` is called, then the same value is returned and the change is audit-logged.
  2. Given an entry with a negative price, when saved, then it returns 400.

#### CST-002 Seat sync from the licence group
- **Requirement:** For orgs with directory source `entra`, the worker shall run `seat_sync` daily and set `seat_assignments` (source `entra_group`) to the current members of each configured licence group, using the shared Entra Graph client; manual orgs make no Graph calls and use `manual` rows set through `PUT /v1/admin/seats/{product}` (09 §10 G36 item 12).
- **Priority:** MVP-M7
- **Source:** D44; 09 §3.2, §7 `ENTRA_CLAUDE_LICENCE_GROUP_ID` (default org only), §10 B4, E1, §10 G36 item 12
- **Acceptance criteria:**
  1. Given a licence group with members alice, bob and carol, when `seat_sync` runs, then `seat_assignments` has 3 rows with source `entra_group` for that product.
  2. Given bob is removed from the group, when it runs again, then bob's `entra_group` row is removed and `manual` rows are untouched.
  3. Given the job runs twice with no change, when compared, then the rows are identical.
- **Errors and edge cases:** manual seat holders are set through `PUT /v1/admin/seats/{product}` `{person_ids}` (source `manual`) in any org; the sync never changes them (09 §10 G36 item 12).

#### CST-003 Seat cost facts
- **Requirement:** The worker shall write seat cost per team and month to ClickHouse `fact_seat_cost`, allocating each seat holder's monthly price to the teams they are a member of.
- **Priority:** MVP-M7
- **Source:** D44; 07 M31; 09 §10 E5
- **Acceptance criteria:**
  1. Given price 100, and 3 seat holders all in team X, when `fact_seat_cost` is computed for the month, then team X's row is 300.
- **Errors and edge cases:** allocation for people in several teams, and part-month seats, are not defined; see Open items.

#### CST-004 Seat cost is actual spend
- **Requirement:** The web app shall present M31 as actual spend (seat cost) and show it separately from M30.
- **Priority:** MVP-M7
- **Source:** D44; 06 M7
- **Acceptance criteria:**
  1. Given the cost section, when rendered, then "seat cost" and "API-equivalent" values are in separate tiles and no tile sums them.

#### CST-005 Seat prices not entered
- **Requirement:** If `seat_costs` is empty, then the web app shall show seat cost and M33 as "not configured" rather than 0.
- **Priority:** MVP-M7
- **Source:** D44; 06 Prerequisites (seat prices before M7)
- **Acceptance criteria:**
  1. Given an empty `seat_costs`, when the cost section renders, then the seat-cost tile reads "not configured".
- **Errors and edge cases:** the sources only state that prices are entered before M7; the "not configured" wording follows the D33 pattern (see Open items).

#### CST-006 One cost source per agent
- **Requirement:** The server shall take API-equivalent cost for Claude Code only from OTel `claude_code.cost.usage` and for every other agent only from git-ai TokenUsage (unless its D34 onboarding switches it to OTel).
- **Priority:** MVP-M7
- **Source:** D11; 01 "Sources of truth"; 04 §3.1
- **Acceptance criteria:**
  1. Given TokenUsage rows with `tool = 'claude_code'`, when M30 is computed, then they are excluded.
  2. (P2, with OTL-018) Given `otel_sources.cost_source = 'otel'` for `codex-cli`, when M30 is computed, then Codex cost comes from OTel only. Not testable in the MVP: no fact table holds OTel cost for tools other than Claude Code.

#### CST-007 Foundry cost import
- **Requirement:** Where Phase 2 Foundry cost is delivered, the worker shall import the daily Azure Cost Management export (actual cost, in Blob `foundry/`) filtered to Claude models on Foundry into `fact_foundry_cost` through a `foundry_cost_import` job.
- **Priority:** P2
- **Source:** F17; D44; 04 §2, §3.2e, §1.5
- **Acceptance criteria:**
  1. Given an export file with 5 rows of which 3 are Claude models, when the import runs, then `fact_foundry_cost` has 3 rows with the export's cost and currency.
  2. Given the same file imported twice, when counted, then there are still 3 rows.

#### CST-008 Foundry team attribution
- **Requirement:** Where Phase 2 Foundry cost is delivered, the server shall attribute Foundry cost to teams by an admin-configured mapping of subscription, resource group, Foundry project or tag, at team level only.
- **Priority:** P2
- **Source:** F17
- **Acceptance criteria:**
  1. Given a mapping resource group `rg-team-x` → team X, when the import runs, then those rows have `team_id = X`.
  2. Given a row with no mapping, when imported, then `team_id` is null and it appears in an "unallocated" bucket.

#### CST-009 Non-developer Foundry usage
- **Requirement:** Where Phase 2 Foundry cost is delivered, the server shall show Foundry usage outside developer tools as a separate "non-developer" bucket, or exclude it by tag if the admin configures that.
- **Priority:** P2
- **Source:** F17; 04 §3.2e `is_developer_tool`
- **Acceptance criteria:**
  1. Given rows tagged as non-developer, when M33 is computed, then they are excluded from its numerator and shown in the "non-developer" bucket.

#### CST-010 Foundry-backed Claude Code sessions
- **Requirement:** Where Phase 2 Foundry cost is delivered, the server shall show Claude Code sessions that use Foundry as their provider under Foundry spend, not seat cost.
- **Priority:** P2
- **Source:** F17; D44
- **Acceptance criteria:**
  1. Given a Claude Code session configured with Foundry as provider, when the cost view renders, then its spend is included in M32 and not in M31.
- **Errors and edge cases:** how such sessions are identified is not specified; see Open items.

#### CST-011 Token budgets
- **Requirement:** The api shall let org admins set, change and remove monthly API-equivalent budgets for the org, a team or a person, and shall report spend against budget (M44) to each caller for the scopes they may see.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 4
- **Acceptance criteria:**
  1. Given an admin sets a 2,880 USD budget for team Platform, when a member of Platform calls `GET /v1/budgets/status`, then the team row shows spend and budget; person rows appear only under the person-level rule.
  2. Given a member calls `PUT /v1/admin/budgets`, then 403.

#### CST-012 Budget alerts
- **Requirement:** When a scope's month-to-date spend first crosses one of its `alert_percents`, the worker shall email, once per budget, month and threshold, the org admins, the team's managers for a team budget, and the person for their own budget.
- **Priority:** MVP-M7
- **Source:** D67; 09 §10 G40 item 4
- **Acceptance criteria:**
  1. Given a team at 79 % that reaches 81 %, when `budget_check` runs twice, then one 80 % email per recipient is sent and `budget_alerts` has one row.
- **Errors and edge cases:** a manager is never emailed about one person's budget, only about the team's.

### 20.3 Interfaces and data

| Item | Purpose | Contract |
|---|---|---|
| Setting `seat_costs` | Prices and licence groups | 04 §1.6; 09 §5.1 |
| Table `seat_assignments` (Postgres) | Seat holders, source `entra_group` or `manual` | 09 §3.2 |
| Job `seat_sync` | Daily licence-group sync (`entra` orgs) | 09 §10 E1 |
| `PUT /v1/admin/seats/{product}` | Manual seat holders | 09 §10 G36 item 12 |
| Table `fact_seat_cost` (ClickHouse) | Seat cost per team and month | 09 §10 E5 |
| Table `fact_foundry_cost` (ClickHouse, P2) | Foundry cost | 04 §3.2e |
| Job `foundry_cost_import` (P2) | Import Cost Management export | 04 §1.5 |
| Blob prefix `foundry/` (P2) | Cost exports | 04 §2 |
| Cube `Cost` | M30–M33 | 04 §4 |
| Env `ENTRA_CLAUDE_LICENCE_GROUP_ID` | Default licence group (default org only) | 09 §7, §10 G36 item 12 |

### 20.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D59):
- Seat prices and the licence group are entered by an admin on `/admin/settings` before the pilot (pilot checklist, OPS-016); until then cost pages show "Seat prices not configured".
- A person in several teams is split equally between them; a seat is charged for each month in which it was held (whole months).
- `seat_costs[].licence_group_id` wins over `ENTRA_CLAUDE_LICENCE_GROUP_ID`; the env var is the fallback for the default org only (09 §10 G36 item 12).
- Foundry cost meters and Azure Monitor token metrics are checked against the deployment's Foundry setup before P2 (VQ6, §26.8).
- [NEEDS CLARIFICATION: how a Claude Code session using Foundry is identified (OTel attribute, model id, or endpoint). Blocks P2.]

---

## 21. Retention and erasure (`RET`)

Every data store has a retention period; some are fixed by D23, others are admin settings (D42) whose pilot values the owner decided on 2026-10-29: transcripts and review bodies are kept, raw upload copies 35 days, quarantine 90 days (D60). A daily `retention_enforce` job applies the configurable periods. A `person_erasure` job runs in `leaver` mode (revoke credentials only; started by an admin or automatically after `leaver_processing_days`) or `erasure` mode (delete or pseudonymise the person's rows across Postgres, ClickHouse and Blob) and produces a report. Note content is never changed by erasure (D60). Sources: 01 F3, F5, F11; 02 D23, D42, D52; 03 §4, §6; 04 §1.5, §1.6, §2, §3; 06 M3, M8; 09 §3.2, §4.2, §5.1, §6.2, §10 F1.

### 21.1 Behaviour
1. Fixed TTLs are set in ClickHouse table definitions and in daily delete jobs; configurable periods are read from `retention_days.*` settings.
2. Daily, `retention_enforce` deletes data older than each configured period.
3. An admin of the person's home org posts `POST /v1/admin/erasure {person_id, mode, scope}`. With scope `org` (the default) the api creates an `erasure_requests` row (`queued`), enqueues `person_erasure`, and audit-logs the request; with scope `all` the row waits as `awaiting_platform` until a platform superuser approves or rejects it (09 §10 G37 item 6).
4. The job processes each store, records rows touched per store in the request's `report`, and sets the status to `done` (or `failed`).

Retention periods:

| Data | Period | Status | Mechanism |
|---|---|---|---|
| OTel raw tables (`otel_*`) | 90 days | fixed (D23) | ClickHouse TTL |
| `otel_quarantine.*` | 90 days (`retention_days.quarantine`) | DECIDED (D60) | ClickHouse TTL or `retention_enforce` |
| `gitai_events_raw` | 400 days | fixed (04 §3.1) | ClickHouse TTL |
| `cli_logs` | 30 days | fixed (04 §3.5) | ClickHouse TTL |
| `webhook_deliveries` | 14 days | fixed (03 §4, 04 §1.5) | daily delete job |
| Blob `raw/` | 35 days (`retention_days.raw_uploads`) | DECIDED (D60) | `retention_enforce` or Blob lifecycle |
| Transcripts (`fact_session_events`) | `retention_days.transcripts`, default null (keep) | DECIDED: keep (D60) | `retention_enforce` |
| Review and comment bodies | `retention_days.review_bodies`, default null (keep) | DECIDED: keep (D60) | `retention_enforce` |
| Rollups and fact aggregates | indefinite | fixed (D23) | none |
| Notes, CAS | indefinite | fixed (D23) | none |
| Blob `cache/` (PR attribution) | 30 days | fixed (09 §10 E2) | Blob lifecycle rule |

### 21.2 Requirements

#### RET-001 Configurable retention settings
- **Requirement:** The server shall provide a `retention_days.<store>` setting for each store with a configurable period, with defaults `transcripts = null`, `review_bodies = null`, `raw_uploads = 35` and `quarantine = 90`, where null means keep indefinitely.
- **Priority:** MVP-M8
- **Source:** D42; D23; 09 §5.1; 04 §1.6
- **Acceptance criteria:**
  1. Given a fresh deployment, when each `retention_days.*` setting is read, then it returns the listed default.
  2. Given an admin sets `retention_days.transcripts = 180`, when saved, then the change is audit-logged.

#### RET-002 Fixed TTLs
- **Requirement:** The server shall apply fixed retention of 90 days to the OTel raw tables, 400 days to `gitai_events_raw`, 30 days to `cli_logs` and 14 days to `webhook_deliveries`.
- **Priority:** MVP-M3 (ClickHouse TTLs), MVP-M4 (webhook deliveries)
- **Source:** D23; 03 §4, §6; 04 §1.5, §3.1, §3.4, §3.5
- **Acceptance criteria:**
  1. Given the ClickHouse schema, when `SHOW CREATE TABLE` is run for `otel_logs`, `gitai_events_raw` and `cli_logs`, then their TTL clauses are 90, 400 and 30 days.
  2. Given a `webhook_deliveries` row received 15 days ago (test clock), when the daily delete runs, then it is gone, and a 13-day-old row remains.

#### RET-003 Daily retention enforcement
- **Requirement:** The worker shall run `retention_enforce` daily and delete, for each configurable store with a non-null period, the rows or blobs older than that period.
- **Priority:** MVP-M8
- **Source:** D42; 09 §6.2, §6.4
- **Acceptance criteria:**
  1. Given `retention_days.transcripts = 1` and transcript rows 2 days and 12 hours old, when the clock advances and `retention_enforce` runs, then the 2-day-old rows are gone and the 12-hour-old rows remain.
  2. Given `retention_days.raw_uploads = 35` and raw batches 36 and 34 days old, when it runs, then the 36-day-old blob and its `raw_batches` row are gone and the other remains.
  3. Given a null period, when it runs, then nothing is deleted for that store.
  4. Given the job runs twice in a row, when the second run finishes, then it deletes nothing.

#### RET-004 Review and comment body retention
- **Requirement:** Where `retention_days.review_bodies` is set, the `retention_enforce` job shall remove the `body` text of reviews and review comments older than the period while keeping their metadata rows.
- **Priority:** MVP-M8
- **Source:** 04 §1.4 ("body fields follow retention_days.review_bodies"); D42
- **Acceptance criteria:**
  1. Given `retention_days.review_bodies = 30` and a review comment 31 days old, when the job runs, then its `body` is null and its row (file, line, `target_kind`) remains.

#### RET-005 Erasure request API
- **Requirement:** When an admin of the person's home org posts `POST /v1/admin/erasure {person_id, mode, scope}` with mode `leaver` or `erasure` and scope `org` (default) or `all`, the api shall create an `erasure_requests` row (status `queued` for scope `org`, `awaiting_platform` for scope `all`), enqueue `person_erasure {erasure_request_id}` for scope `org`, write an `audit_log` row and return the request id.
- **Priority:** MVP-M8
- **Source:** D42; 09 §3.2, §4.2, §6.2, §10 G37 item 6
- **Acceptance criteria:**
  1. Given an admin and bob's person id, when posted with mode `leaver`, then it returns 2xx with an id, `GET /v1/admin/erasure/{id}` shows `queued` or later, and one `audit_log` row exists.
  2. Given mode `delete-all`, when posted, then it returns 400 `invalid_request`.
  3. Given a non-admin, or an admin of an org that is not the person's home org, when posted, then it returns 403.
  4. Given an unknown person id, when posted, then it returns 404.

#### RET-006 Erasure request status and list
- **Requirement:** The api shall return an erasure request's scope, status (`queued`, `awaiting_platform`, `running`, `done`, `failed`) and report through `GET /v1/admin/erasure/{id}`, and list all requests through `GET /v1/admin/erasure`.
- **Priority:** MVP-M8
- **Source:** 09 §3.2, §4.2, §10 F1
- **Acceptance criteria:**
  1. Given a completed request, when `GET /v1/admin/erasure/{id}` is called, then `status = "done"`, `completed_at` is set and `report` lists, per store, the number of rows deleted or pseudonymised.
  2. Given 2 requests, when the list is called, then both are returned.

#### RET-007 Erasure across stores
- **Requirement:** The `person_erasure` job shall delete or pseudonymise the person's rows in Postgres, ClickHouse (lightweight deletes by person id and email) and Blob, and record the rows touched per store in the request's report.
- **Priority:** MVP-M8
- **Source:** D42; 03 §4; 06 M8
- **Acceptance criteria:**
  1. Given bob with transcripts, OTel rows, git-ai events and a `person_emails` entry, when an `erasure`-mode request completes, then bob's transcripts and OTel rows are removed or pseudonymised, the report lists counts for each store, and no ClickHouse row outside the note-derived copies (`note_sessions`, `note_ranges`, which follow notes and stay untouched under RET-008) still carries bob's email.
  2. Given bob's raw upload copies in Blob `raw/`, when an `erasure`-mode request completes, then they are deleted and the report says so.
  3. Given bob and a completed `leaver` request, when the stores are inspected, then his credentials are revoked and no other row has changed.
  4. Given bob, home org Acme, also a member of Globex, when an Acme admin runs an `erasure` request with scope `org`, then bob's Acme rows are removed or pseudonymised and his Globex rows, `people` row and identities are unchanged (09 §10 G37 item 6).
  5. Given an Acme admin requests scope `all`, then the request is `awaiting_platform` and superusers are emailed; when a superuser approves it, the deployment-wide erasure runs.
- **Errors and edge cases:** `leaver` mode only revokes the person's credentials (web sessions, OAuth tokens, personal API keys, pending device codes and install nonces) and changes no other row; the person's name, emails, GitHub link, transcripts and activity stay as they were. `erasure` mode does the full procedure (T41): delete transcripts and OTel raw rows, pseudonymise identifiers in Postgres and ClickHouse (except note-derived copies, RET-008), unlink GitHub accounts while keeping their activity rows, delete raw upload copies, team memberships and seat rows (owner decision, §26.7). Scope `org` (run by an admin of the person's home org) works only in that org: the person's rows with that `org_id`, that org's Blob objects and held uploads, and their membership, team, team-manager and join-request rows there; deployment-level rows and other orgs are untouched. Scope `all` (approved or started by a platform superuser) covers every org plus `people`, `person_identities`, `person_emails`, `github_accounts`, `org_memberships`, `team_managers`, `team_members`, `org_join_requests`, `platform_role_grants`, `email_login_codes` and `raw/pending/{person_id}/` (09 §10 G36 item 8, G37 item 6, G39 item 9).

#### RET-008 Notes content untouched
- **Requirement:** The `person_erasure` job shall leave note content (`note_versions` and the git metadata in notes) and their ClickHouse copies (`note_sessions`, `note_ranges`) unchanged in both modes, like git commit authors (owner decision, §26.7).
- **Priority:** MVP-M8
- **Source:** D42, D60; owner decision 2026-10-29 (§26.7, resolves OQ5)
- **Acceptance criteria:**
  1. Given bob authored commits with notes, when erasure completes, then the stored note content for those commits is byte-identical to before.

#### RET-009 Erasure is idempotent and audited
- **Requirement:** The `person_erasure` job shall be idempotent (a second run for the same request changes nothing) and audit-logged.
- **Priority:** MVP-M8
- **Source:** 09 §9.4; 03 §4
- **Acceptance criteria:**
  1. Given a completed erasure, when the job is run again for the same request id, then its report shows 0 rows touched in every store.
  2. Given an erasure run, when `audit_log` is read, then the request and its completion are recorded.

#### RET-010 Erasure failure handling
- **Requirement:** If the `person_erasure` job fails in any store, then the server shall set the request's status to `failed` with the error in its report, so that a retry resumes without double-counting.
- **Priority:** MVP-M8
- **Source:** 09 §3.2 (status values), §6.1
- **Acceptance criteria:**
  1. Given ClickHouse is unreachable during erasure, when the job's attempts are exhausted, then `status = "failed"` and `report` contains the error.

#### RET-012 Automatic and on-demand leaver processing
- **Requirement:** While `leaver_processing_days` is set (an integer from 1 to 60; `null` means never), the daily `retention_enforce` job shall create a `leaver` request (`trigger = auto`) for every person whose `people.deactivated_at` is older than that many days, who is still inactive and who has no earlier erasure request; admins shall be able to change the setting, see the people awaiting processing and start `leaver` processing for one person at any time, both in the web app and through the API.
- **Priority:** MVP-M8
- **Source:** owner decision 2026-10-29 (§26.7); D60; 09 §10 G31, §10 G36 item 8
- **Acceptance criteria:**
  1. Given `leaver_processing_days = 30` (in bob's home org, the only org where automatic processing runs) and bob deactivated by the directory sync 31 days ago (test clock), when `retention_enforce` runs, then one `erasure_requests` row exists for bob with `mode = leaver`, `trigger = auto`, `requested_by` NULL, the job completes and an `audit_log` row `erasure.auto_request` exists; a second run creates no other request.
  2. Given bob deactivated 29 days ago, when it runs, then no request is created; given `leaver_processing_days = null`, no request is ever created.
  3. Given an admin, when they set `leaver_processing_days` on `/admin/settings` (a "Never" option or a number from 1 to 60) or with `PUT /v1/admin/settings/leaver_processing_days`, then the value is saved and audit-logged; 0, 61 and non-integers return 400 `invalid_request`.
  4. Given an admin, when they call `GET /v1/admin/erasure/pending`, then it lists deactivated people with no request yet and the date each one is due (null when the setting is `null`); the `/admin/erasure` page shows the same list with a "Run now" button that posts `POST /v1/admin/erasure {person_id, mode: "leaver"}`.
  5. Given bob re-enabled in Entra before his automatic request runs, when the job starts, then it changes nothing and completes with `report.skipped = "person active"`.
  6. Given dana in a manual org, when an admin of that org removes her membership with `DELETE /v1/admin/memberships/{person_id}`, then an org-scoped `leaver` request with `trigger = admin` exists in that org, her membership, team and team-manager rows there are gone, and her credentials are revoked only when she has no membership left (09 §10 G36 item 8, G39 item 9).

#### RET-011 Retention policy UI
- **Requirement:** Where Phase 2 governance is delivered, the web app shall provide a retention policy UI over the `retention_days.*` settings.
- **Priority:** P2
- **Source:** 01 F11 P2
- **Acceptance criteria:**
  1. Given an admin, when they change a period in the UI, then the setting is updated and audit-logged.

### 21.3 Interfaces and data

| Item | Purpose | Contract |
|---|---|---|
| Settings `retention_days.transcripts`, `.review_bodies`, `.raw_uploads`, `.quarantine` | Configurable periods | 09 §5.1 |
| Job `retention_enforce` | Daily enforcement | 09 §6.2, §6.4 |
| Job `person_erasure {erasure_request_id}` | Erasure | 09 §6.2 |
| Table `erasure_requests` | `mode` leaver or erasure; `scope` org or all; `status` queued, awaiting_platform, running, done, failed; `report` | 09 §3.2, §10 G37 item 6 |
| `POST /v1/admin/erasure`, `GET /v1/admin/erasure`, `GET /v1/admin/erasure/{id}` | Admin API | 09 §4.2, §10 F1 |
| `GET /v1/platform/erasure-requests`, `POST /v1/platform/erasure-requests/{id}/approve`, `POST /v1/platform/erasure-requests/{id}/reject`, `POST /v1/platform/erasure`; page `/platform/erasure` | Platform approval of deployment-wide erasure | 09 §4.2, §4.3, §10 G37 item 6 |
| Page `/admin/erasure` (under `/o/{slug}/`, ORG-015) | Admin UI | 09 §4.3 |

### 21.4 Open items
Decided by the owner on 2026-10-29 (§26.7, D60):
- Retention for the pilot: transcripts and review and comment bodies are kept (`null`), raw upload copies 35 days, OTel quarantine 90 days, `gitai_events_raw` 400 days (fixed). Admins can change the configurable ones on the settings page.
- Notes and their ClickHouse copies are never changed by erasure (RET-008).
- `leaver` mode only revokes credentials; `erasure` mode deletes or pseudonymises (RET-007).
- Leaver processing runs automatically `leaver_processing_days` (default 30, 1 to 60, or never) after Entra deactivation, and admins can start it at any time in the web app or through the API (RET-012).
- A person's GitHub activity rows are kept for team metrics in both modes; `erasure` mode unlinks the GitHub account from the person (RET-007).

---

## 22. Non-functional requirements (`NFR`)

Scale, performance, availability, durability, security and observability targets for the whole system. The design is sized for up to 1,000 engineers per deployment across all its orgs (D63), on Azure, with ClickHouse as a single node (D35). Sources: 02 D15, D20, D23, D28, D35, D52; 03 §2, §4, §5, §6; 05 §8; 06 ground rules, M0, M4, M8, Test strategy, Known risks; 09 §3.5, §4.1, §6.3, §7, §9; legal brief §1, §5.

### 22.1 Requirements

#### NFR-001 Scale target
- **Requirement:** The system shall support up to 1,000 engineers on one deployment sized per D35, without horizontal sharding of repos or workers.
- **Priority:** MVP-M8
- **Source:** D35; 03 §6
- **Acceptance criteria:**
  1. Given the D35 sizing, when the M8 load test (NFR-003) runs, then it passes with no change to pod counts or node pools.

#### NFR-002 One or more orgs per deployment
- **Requirement:** The system shall serve one or more orgs per deployment, with the default org identified by `ORG_ID`, and store `org_id` on every table except the deployment-level tables in 09 §10 G34 item 2, for up to 1,000 engineers across all orgs.
- **Priority:** MVP-M0
- **Source:** D63; 09 §3.1, §10 G34
- **Acceptance criteria:**
  1. Given `api migrate`, when run, then the default org exists with id `ORG_ID`.
  2. Given every Postgres table except the deployment-level tables and every ClickHouse table except the OTel exporter tables (which carry the org as resource attribute `gitai.org_id`, 09 §10 G11), when their columns are listed, then each has `org_id`.

#### NFR-003 Ingest load
- **Requirement:** The system shall ingest a sustained rate equivalent to 3M git-ai events per day into metrics ingest plus 5M OTel records per day, together with normal webhook traffic, without ingest errors and with the worker queue draining.
- **Priority:** MVP-M8
- **Source:** 06 Test strategy (load), M8; D35
- **Acceptance criteria:**
  1. Given the load-test harness at those rates for 1 hour, when it finishes, then no upload got a 5xx response, no events were lost (row counts equal sent counts), and the job queue returns to its pre-test depth.
  2. Given the run, when ClickHouse disk growth is measured, then it is recorded and extrapolated to 12 months.
  3. Given the run, with notes also uploaded at 100,000 notes per day in batches of 10, when ingest latency is measured, then `POST /worker/metrics/upload` p95 < 1,000 ms, `POST /worker/notes/upload` p95 < 1,000 ms and OTLP ingest p95 < 500 ms (owner decision, §26.7).

#### NFR-004 Reconciliation and snapshot performance
- **Requirement:** The worker shall complete `pr_snapshot` with p95 duration ≤ 5 minutes on the largest repo.
- **Priority:** MVP-M4 (benchmark), MVP-M6
- **Source:** 06 M4 benchmark; 03 §3.7; VQ3 (§26.2)
- **Acceptance criteria:**
  1. Given the benchmark over the largest repo mirror, when `landed_scan`, `attribution_fact` and `pr_snapshot` are timed, then p50 and p95 are recorded in 02, and `pr_snapshot` p95 ≤ 5 minutes; otherwise the issue is raised before M6.

#### NFR-005 (merged into GH-006)
Webhook acknowledgement: merged into GH-006 to keep one normative statement per behaviour; this ID is retired.

#### NFR-006 Cube load timeout
- **Requirement:** The api shall return `/api/cube/load` results or an error within 120 s.
- **Priority:** MVP-M7
- **Source:** 05 §8
- **Acceptance criteria:**
  1. Given a query that Cube cannot finish, when called, then the api returns an `"error"` body by 120 s.

#### NFR-007 Idempotent ingest and jobs
- **Requirement:** The system shall make every ingest endpoint, webhook handler and job idempotent, so that a replayed upload, redelivered webhook or re-run job changes nothing the second time.
- **Priority:** MVP-M2 onward (every milestone)
- **Source:** 06 ground rule 3; 09 §9.4
- **Acceptance criteria:**
  1. Given any ingest endpoint or job, when its test sends the same input twice, then row counts and contents after the second run equal those after the first.

#### NFR-008 Availability posture
- **Requirement:** The deployment shall run Postgres as Azure Flexible Server with zone-redundant HA, api with 2 pods, OTel collector with 2 pods, and web, Cube, worker and ClickHouse with 1 each (worker may scale to 2).
- **Priority:** MVP-M8
- **Source:** D35; 03 §5
- **Acceptance criteria:**
  1. Given the deployed Helm release, when pods are listed, then the replica counts match.
  2. Given the Postgres server, when its configuration is read, then HA mode is zone-redundant.
- **Errors and edge cases:** OTel data sent while ClickHouse is down is lost (accepted, D35); git-ai uploads are retried by the client.

#### NFR-009 Durable ingest before acknowledgement
- **Requirement:** The api shall write every metrics, notes and logs upload batch to Blob `raw/` before returning 2xx.
- **Priority:** MVP-M3
- **Source:** D52; 03 §2 api
- **Acceptance criteria:**
  1. Given Blob is unavailable, when a metrics upload is sent, then the api does not return 2xx.
- **Errors and edge cases:** mechanism and replay in §6 (ING).

#### NFR-010 Recovery point and time
- **Requirement:** The system shall lose no git-ai upload data received within the `raw/` retention window after a ClickHouse disk loss, lose at most 1 hour of ClickHouse-only data (OTel), and be back in service within 4 hours (RTO).
- **Priority:** MVP-M8
- **Source:** D35; D52; 03 §5
- **Acceptance criteria:**
  1. Given a restore drill (backup, delete the ClickHouse volume, restore, replay `raw/` since the backup), when it completes, then git-ai-derived fact counts equal pre-drill counts and the measured RPO and RTO are recorded.
  2. Given the drill's timings, when the RTO is measured and extrapolated to a 1 TB ClickHouse data set from the measured restore throughput, then both values are ≤ 4 h (owner decision, §26.7).
- **Errors and edge cases:** the RTO runs from the start of the restore runbook until `/readyz` returns 200 and the `raw/` replay since the backup has finished; fact jobs the runbook re-queues (FCT-013) may finish later. While ClickHouse is down, dashboards are unavailable and the git-ai client retries its uploads.

#### NFR-011 Backups
- **Requirement:** The deployment shall back up Postgres with Flexible Server PITR (35 days), ClickHouse with hourly incremental `clickhouse-backup` to Blob plus Azure disk snapshots, and Blob with soft delete.
- **Priority:** MVP-M8
- **Source:** D35; 03 §5; 06 M8
- **Acceptance criteria:**
  1. Given the deployment, when backups are listed after 3 hours, then there are at least 3 ClickHouse backups in `backups/clickhouse/`.
  2. Given the Postgres and Blob resources, when their settings are read, then PITR retention is 35 days and soft delete is enabled.

#### NFR-012 TLS everywhere
- **Requirement:** The system shall serve every endpoint over HTTPS, including in development and tests.
- **Priority:** MVP-M0
- **Source:** D28; 03 §4; 06 M0; 01 F11
- **Acceptance criteria:**
  1. Given the dev compose stack, when the e2e harness runs `git-ai login`, then it succeeds over HTTPS with the mkcert CA trusted, and plain HTTP is not served on the public name.

#### NFR-013 Network exposure
- **Requirement:** The production deployment shall expose only the ingress publicly, with Postgres and Blob reachable only through private endpoints.
- **Priority:** MVP-M8
- **Source:** 03 §5 Networking; 06 M8
- **Acceptance criteria:**
  1. Given the deployed resources, when public network access is checked, then Postgres and Blob have public access disabled and only the ingress has a public IP.

#### NFR-014 Secrets management
- **Requirement:** The production deployment shall load secrets (GitHub App key, Entra client secret, database credentials, OTLP proxy token (`otel-proxy-token`) and shared pilot token, OTel signing key, `secrets-encryption-key`, SMTP credentials) from Azure Key Vault through the Secrets Store CSI driver and access Azure resources with workload identity, never storing secrets in git or images.
- **Priority:** MVP-M8
- **Source:** 03 §4, §5; 09 §7
- **Acceptance criteria:**
  1. Given the repo, when scanned for secrets, then none are found.
  2. Given the Helm chart, when rendered, then secrets are mounted from a `SecretProviderClass` and pods use a workload identity service account.

#### NFR-015 (merged into IDN-012 and PLT-010)
Dev-only features refused in production: merged into IDN-012 (DEV_AUTH) and PLT-010 (test clock) to keep one normative statement per behaviour; this ID is retired.

#### NFR-016 (merged into GH-004)
Webhook authenticity: merged into GH-004 to keep one normative statement per behaviour; this ID is retired.

#### NFR-017 Worker sandbox
- **Requirement:** The worker shall run the git-ai binary in a sandbox with no network except the api and GitHub, a read-only mirror plus a throwaway clone, and CPU, memory and time limits.
- **Priority:** MVP-M5
- **Source:** 03 §4; D7; D27
- **Acceptance criteria:**
  1. Given a reconciliation run, when the sandboxed process tries to reach a host other than the api or GitHub, then the connection fails.
  2. Given a run exceeding its time limit, when it times out, then it is killed and the job is retried.

#### NFR-018 Data stays in the tenant
- **Requirement:** The system shall store and process all collected data inside the deployment's Azure tenant (the deploying organisation's) and not send collected data to Anthropic, GitHub or any other third party.
- **Priority:** MVP-M8
- **Source:** legal brief §1, §5; D61; 09 §10 G32 item 3, §10 G36 item 16
- **Acceptance criteria:**
  1. Given the deployment, when its egress path is inspected, then all AKS outbound traffic is routed through an Azure Firewall whose policy allows only GitHub (`github.com`, `api.github.com`, `codeload.github.com`, `*.githubusercontent.com`), Entra and Microsoft Graph (`login.microsoftonline.com`, `graph.microsoft.com`), Azure Monitor, AKS's own required endpoints, the Azure Communication Services SMTP endpoint (`smtp.azurecomm.net`, TCP 587, api pods only) and denies everything else, except that the api pods, on their own node pool in subnet `aks-api`, may reach any HTTPS host, which the api itself limits to the fixed hosts and the configured OIDC providers' hosts (owner decisions, §26.7; 09 §10 G36 item 16, G37 item 4). NetworkPolicy additionally limits pods to port 443 (plus 587 for the api) and in-cluster services.
  2. Given the worker's GitHub calls, when inspected, then none upload collected data (no PR comments or checks in the MVP).
  3. Given a non-api pod in namespace `gitai` (e.g. the worker), when it calls `https://example.com` and then `https://api.github.com`, then the first is refused and logged by the firewall and the second succeeds.
  4. Given the api, when its outbound client is asked to call `https://example.com`, then the api's own allow-list refuses the call and logs it (09 §10 G37 item 4).
- **Errors and edge cases:** adding an OIDC provider needs no infrastructure change; an api call to a host outside its allow-list fails and is logged (09 §10 G37 item 4). Sign-in codes and notices sent through ACS carry no collected data.

#### NFR-019 Encryption
- **Requirement:** The system shall encrypt data in transit (TLS) and at rest (Azure-managed encryption for Postgres, Blob and the ClickHouse disk).
- **Priority:** MVP-M8
- **Source:** legal brief §5; 03 §4
- **Acceptance criteria:**
  1. Given the deployed resources, when their encryption settings are read, then encryption at rest is enabled for each.

#### NFR-020 Structured logs
- **Requirement:** The api and worker shall write structured JSON logs that include `org_id` and a `request_id` or `job_id`.
- **Priority:** MVP-M0
- **Source:** 09 §9.5
- **Acceptance criteria:**
  1. Given one request and one job, when their log lines are parsed, then each is valid JSON with `org_id` and the matching id.

#### NFR-021 Health endpoints
- **Requirement:** The api shall serve `GET /healthz` (200 while the process runs) and `GET /readyz` (200 only when Postgres, ClickHouse and Blob all answer, otherwise 503).
- **Priority:** MVP-M0
- **Source:** 06 M0; 09 §4.2, §10 G10
- **Acceptance criteria:**
  1. Given the stack, when `/healthz` is called, then it returns 200.
  2. Given ClickHouse is stopped, when `/readyz` is called, then it returns 503; after ClickHouse is back, 200.
- **Errors and edge cases:** platform monitoring is NFR-024.

#### NFR-022 Storage growth alert
- **Requirement:** The deployment shall alert when the ClickHouse disk (1 TB at start) is more than 80 % full.
- **Priority:** MVP-M8
- **Source:** D35
- **Acceptance criteria:**
  1. Given the alert rule, when disk usage is simulated above the threshold, then an alert fires.
- **Errors and edge cases:** the threshold is a parameter of the infrastructure code (`clickhouseDiskAlertPercent`, default 80; owner decision, §26.7).

#### NFR-023 CLI wire compatibility
- **Requirement:** The server shall be wire-compatible with the stock git-ai CLI at the pinned commit, so that clients work by configuration only, without a fork.
- **Priority:** MVP-M1 onward
- **Source:** D1; 06 ground rule 1
- **Acceptance criteria:**
  1. Given the e2e suite, when it runs the pinned `git-ai` binary unmodified against the stack, then every CLI-facing endpoint test passes.

#### NFR-024 Platform monitoring
- **Requirement:** The production deployment shall send platform logs and metrics to Azure Monitor / Log Analytics and Prometheus, keeping product telemetry in ClickHouse.
- **Priority:** MVP-M8
- **Source:** 03 §5; 06 M8 (split from NFR-021)
- **Acceptance criteria:**
  1. Given AKS, when Container Insights is queried, then api and worker logs are present.
  2. Given ClickHouse disk use above the alert threshold (80 %, NFR-022), when the alert rule evaluates, then an alert fires.

#### NFR-025 Least-privilege dictionary login
- **Requirement:** ClickHouse dictionaries shall read Postgres through a dedicated login that can select only the views the dictionaries read (the `ch_dict_*` views and `v_repo_production_status`). Those views run with their owner's rights, so they return every org's rows without a grant on any base table, and only that login may read them; the runtime login can't (09 §10 G49).
- **Priority:** MVP-M0
- **Source:** 09 §10 G23, G49
- **Acceptance criteria:**
  1. Given a migrated stack, when the `CLICKHOUSE_PG_USER` login selects from `ch_dict_person`, then it succeeds; when it selects from `people`, inserts into any table, or reads `oauth_tokens`, then Postgres refuses with permission denied.
  2. Given a migrated stack, when a ClickHouse dictionary is reloaded, then it loads using that login.
  3. Given `APP_ENV=prod` and `CLICKHOUSE_PG_USER` equal to the `DATABASE_URL` user, when the api or worker starts, then it exits with a configuration error.
  4. Given `migrate` is run again with a new `CLICKHOUSE_PG_PASSWORD`, when ClickHouse reloads a dictionary with the new password, then it loads.
  5. Given a migrated stack, when the `DATABASE_URL` runtime login selects from `ch_dict_person`, then Postgres refuses with permission denied (09 §10 G49).

#### NFR-026 Runtime database login without schema rights
- **Requirement:** The api and worker shall connect to Postgres with a login that can read and write rows but cannot create or alter schema objects or roles; only the migration step shall use the schema-owner login.
- **Priority:** MVP-M0
- **Source:** 09 §10 G24
- **Acceptance criteria:**
  1. Given a migrated stack, when the `DATABASE_URL` login inserts, updates, deletes and selects rows in any application table, then each succeeds; when it runs `CREATE TABLE`, `ALTER TABLE`, `DROP TABLE` or `CREATE ROLE`, then Postgres refuses.
  2. Given a later task migration adds a table, when `migrate` has run, then the `DATABASE_URL` login can read and write that table without a new grant.
  3. Given `APP_ENV=prod` and a `DATABASE_URL` login that is a superuser or has `CREATEROLE` or `CREATEDB`, when the api or worker starts, then it exits with status 1 and names the problem.
  4. Given the production deployment, when the api, worker and other pod specs are inspected, then only the migrate Job receives `MIGRATE_DATABASE_URL`.

#### NFR-027 Dashboard latency
- **Requirement:** The web app shall render the org overview with p95 ≤ 3 s, and a PR detail page whose attribution is already cached with p95 ≤ 2 s, on the I5 reference dataset.
- **Priority:** MVP-M7
- **Source:** owner decision 2026-10-29 (§26.7, resolves NC63, NC82); D58
- **Acceptance criteria:**
  1. Given the I5 reference dataset and a warm stack, when the org overview is loaded 50 times, then p95 time to a fully rendered page is ≤ 3 s.
  2. Given a PR whose attribution render is cached, when its detail page is loaded 50 times, then p95 is ≤ 2 s.
- **Errors and edge cases:** a miss is recorded at I5 as a defect against T35 (Cube queries) or T36 (api). The targets can be revised from the I5 measurements.

### 22.2 Interfaces and data

| Item | Value | Source |
|---|---|---|
| Engineers | ≤ 1,000 | D35 |
| git-ai events | ~0.3–1M per day expected; load test 3M per day | 03 §6; 06 |
| OTel records | ~1–5M per day expected; load test 5M per day | 03 §6; 06 |
| Transcript lines | ~0.5–3M per day, ~0.5 TB per year | 03 §6 |
| ClickHouse rows | ~1–2 billion per year, one node | 03 §6 |
| Pod counts | api 2, worker 1 (max 2), web 1, Cube 1, collector 2, ClickHouse 1 | D35 |
| Node pools | app: 2 general-purpose; clickhouse: 1 memory-optimised (~64 GB) | D35 |
| Backups | PG PITR 35 days; ClickHouse hourly incremental + snapshots; Blob soft delete | 03 §5 |

### 22.3 Open items
None. Decided by the owner (§26.7): ingest latency (NFR-003 AC3), the 4-hour RTO (NFR-010), the egress firewall (NFR-018), the 80 % disk alert (NFR-022) and dashboard latency (NFR-027).

---

## 23. Deployment, operations and rollout (`OPS`)

How the system is built, deployed, run and rolled out: the dev compose stack, CI and the weekly upstream-drift job, the Azure deployment (AKS, Postgres Flexible Server, Blob, Key Vault, ACR, Entra) from infrastructure as code and Helm, backups and the restore drill, runbooks, the load test, the MDM rollout kit (git-ai config, pinned release, Claude Code managed settings, OTel helper), and the pilot. Sources: 01 F7, F11; 02 D20, D28, D35, D50, D51; 03 §5, §7; 06 Prerequisites, M0, M3, M8, Test strategy, Known risks; 09 §1, §2, §7.

### 23.1 Behaviour
1. Developers run the full stack locally with Docker Compose behind a mkcert TLS proxy.
2. CI builds, tests and runs the e2e suite in compose on every change; a weekly job tests upstream git-ai HEAD.
3. Production is provisioned in Azure from infrastructure as code, kept in both Bicep and Terraform, and deployed to AKS with Helm.
4. MDM installs the pinned git-ai, writes its config, pushes Claude Code managed settings and the OTel helper; each developer runs `git-ai login`.
5. A pilot team of 10–20 developers runs for 2 weeks; the pilot passes when coverage is ≥ 90 % of landed commits.

### 23.2 Requirements

#### OPS-001 Dev stack
- **Requirement:** The repo shall provide a Docker Compose stack (`deploy/compose`) with Postgres, ClickHouse, Azurite, the OTel collector, Cube, api, worker, web and a mkcert TLS proxy, in which `task stack:up` (Docker Compose with profiles) brings every service to healthy.
- **Priority:** MVP-M0
- **Source:** 06 M0; 03 §5 Dev; 09 §1
- **Acceptance criteria:**
  1. Given a clean checkout, when `task stack:up` runs, then every service reports healthy and `https://gitai.localtest.me/healthz` returns 200.
  2. Given an empty database, when `task migrate` runs, then Postgres and ClickHouse migrations apply cleanly.

#### OPS-002 Pinned versions
- **Requirement:** The build shall pin every toolchain, image and the upstream git-ai commit to the versions in 09 §1, never using `latest`.
- **Priority:** MVP-M0
- **Source:** 09 §1; D1; D7
- **Acceptance criteria:**
  1. Given the compose files, Helm chart and Cargo manifests, when scanned, then no image uses `latest` and git-ai is pinned to commit `cb36be43183841dfb378921eeb167469732667ce`.
  2. Given a substituted patch version, when checked, then it is recorded in `deploy/versions.md`.

#### OPS-003 CI pipeline
- **Requirement:** CI shall build, lint, unit-test, integration-test and run the e2e suite against the compose stack with the pinned git-ai binary on every change to code. A change only to documentation or the build orchestrator runs the docs lint and the secret scan only (D71).
- **Priority:** MVP-M0
- **Source:** 06 M0, Test strategy; 09 §8, §9
- **Acceptance criteria:**
  1. Given a pull request that changes code, when CI runs, then the build, lint, unit, integration and e2e jobs all run and their results gate the merge.
  2. Given a pull request that changes only files under `docs/` or `orchestrator/` or Markdown files, when CI runs, then the docs and secrets jobs run and the others are skipped.

#### OPS-004 (merged into CMP-011)
Weekly upstream drift job: merged into CMP-011 to keep one normative statement per behaviour; this ID is retired.

#### OPS-005 Azure infrastructure as code
- **Requirement:** The repo shall define the Azure resources in 03 §5 (AKS with node pools per D35, Postgres Flexible Server 16, zone-redundant Blob, Key Vault, ACR, ingress with WAF, egress firewall, Azure Monitor, private VNet and endpoints) as both Bicep and Terraform, each deployable on its own with no undocumented manual steps beyond secrets and DNS (owner decision, §26.7).
- **Priority:** MVP-M8
- **Source:** D20; D35; 03 §5; 06 M0, M8
- **Acceptance criteria:**
  1. Given an empty resource group, when either the Bicep or the Terraform definition is applied, then all listed resources are created with the D35 sizes.
  2. Given the IaC, when the validation workflows run, then both pass.

#### OPS-006 Helm chart
- **Requirement:** The repo shall provide a Helm chart that deploys api, worker (with a persistent volume for mirrors), web, Cube, the OTel collector and ClickHouse (Altinity operator, single node) to AKS, with Key Vault CSI secrets and workload identity.
- **Priority:** MVP-M8
- **Source:** 03 §5; D35; 06 M8
- **Acceptance criteria:**
  1. Given the chart installed into a staging namespace, when pods settle, then every workload is ready with the D35 replica counts.

#### OPS-007 Staging environment
- **Requirement:** The deployment shall be reproducible as a staging environment in a separate resource group with production SKUs.
- **Priority:** MVP-M8
- **Source:** 06 M8; D35
- **Acceptance criteria:**
  1. Given the IaC and chart, when staging is deployed, then the I1 cross-machine attribution and I3 merge-commit scenarios pass against it from a developer laptop with the MDM-installed pinned git-ai.

#### OPS-008 Restore drill
- **Requirement:** Before the pilot, the operators shall run a ClickHouse restore drill (restore the latest backup, then replay Blob `raw/` since the backup) and record RPO and RTO.
- **Priority:** MVP-M8
- **Source:** 06 M8, Known risks; D52
- **Acceptance criteria:**
  1. Given staging with data, when the drill is run per the runbook, then git-ai-derived fact counts equal the pre-drill counts (plus data received during the drill), and RPO and RTO are written to the report; RTO meets NFR-010 (≤ 4 h).

#### OPS-009 Runbooks
- **Requirement:** The repo shall contain runbooks for rotating the GitHub App key, re-running reconciliation for a PR, replaying webhooks, and restoring ClickHouse.
- **Priority:** MVP-M8
- **Source:** 06 M8
- **Acceptance criteria:**
  1. Given `docs/runbooks/`, when listed, then each of the 4 runbooks exists with numbered steps and a verification step, and the on-call owner has reviewed them.

#### OPS-010 Load test
- **Requirement:** Before the pilot, the operators shall run the NFR-003 load test against staging and record the results.
- **Priority:** MVP-M8
- **Source:** 06 Test strategy, M8
- **Acceptance criteria:**
  1. Given the load-test harness, when run against staging for 1 hour at the NFR-003 rates, then the results (errors, queue depth, disk growth) are recorded and NFR-003's criteria pass.

#### OPS-011 Pinned client release
- **Requirement:** The rollout kit's install command shall set `GIT_AI_RELEASE_TAG` to `GITAI_PINNED_VERSION`, the only version `/worker/releases` offers (CMP-004).
- **Priority:** MVP-M3 (endpoint), MVP-M8 (MDM)
- **Source:** D50; 01 F11; 06 M8
- **Acceptance criteria:**
  1. Given a laptop with the MDM-installed git-ai pointed at staging, when the daemon's update check runs, then it is offered only `GITAI_PINNED_VERSION`.
- **Errors and edge cases:** the releases endpoint contract is in §9 (CMP).

#### OPS-012 MDM rollout kit
- **Requirement:** The repo shall provide an MDM rollout kit that installs the pinned git-ai and runs `git-ai install`, includes the upstream login-start scripts, writes `~/.git-ai/config.json` with `api_base_url` and `notes_backend.kind = http`, and tells users to run `git-ai login`.
- **Priority:** MVP-M8
- **Source:** D28; 01 F11; 06 M8
- **Acceptance criteria:**
  1. Given a clean macOS or Linux test machine, when the kit runs, then `git-ai --version` prints the pinned version and `~/.git-ai/config.json` contains the server URL and `notes_backend.kind = "http"`.
  2. Given the config, when `git-ai login` is run, then the device flow completes against the server.
- **Errors and edge cases:** no shared API key is placed on laptops (D28).

#### OPS-013 Claude Code managed settings
- **Requirement:** The rollout kit shall push the managed-settings template defined in CMP-009 to every pilot developer's machine through MDM, unchanged except for the deployment's endpoint values.
- **Priority:** MVP-M8
- **Source:** 01 F7; D12; D51; 06 M3, M8
- **Acceptance criteria:**
  1. Given the MDM package, when inspected, then its managed-settings file equals the CMP-009 template with only the endpoint values substituted and the 4 content flags absent or `0` (PRV-014).
  2. Given a laptop with the settings, when Claude Code runs a session, then OTel records arrive at the collector with the developer's identity.

#### OPS-014 Per-user OTel helper rollout
- **Requirement:** Where the M3 prototype of per-user OTel tokens passed, the rollout kit shall install the OTel helper and wire it in through Claude Code's `otelHeadersHelper`, using the shared collector token for the pilot otherwise.
- **Priority:** MVP-M8
- **Source:** D51; 06 M3, M8, Known risks
- **Acceptance criteria:**
  1. Given the helper installed, when Claude Code starts, then the helper prints a bearer header and the collector attributes records to the signed-in user, not to `user.email`.

#### OPS-015 Coverage beyond laptops
- **Requirement:** The rollout kit shall include install guidance for WSL, devcontainers and remote dev boxes.
- **Priority:** MVP-M8
- **Source:** 01 F11; 06 M8; VQ7 (§26.2)
- **Acceptance criteria:**
  1. Given the guidance, when followed on a devcontainer, then the developer's commits get notes on the server and appear as `tracked`.

#### OPS-016 Pilot prerequisites
- **Requirement:** Before the pilot starts, the pilot checklist shall confirm: the GitHub SSO setup and the identity-sync machine-account token in Key Vault (D49, GH-042), seat prices and licence group (D44), the production signal configured or shown as "not configured" (D33), the prompt exclusion list configured, the GitHub App installed on pilot repos with the backfill complete, MDM and managed settings pushed, the coverage view reachable, and runbooks reviewed.
- **Priority:** MVP-M8
- **Source:** 06 Prerequisites, M8, Known risks; D33; D44; D49
- **Acceptance criteria:**
  1. Given `docs/integration/pilot-checklist.md`, when reviewed, then every item is ticked with evidence and signed off by the owner.

#### OPS-017 Pilot exit criterion
- **Requirement:** The pilot shall run with a team of 10–20 developers for 2 weeks and pass when coverage (M03) is at least 90 % of landed commits over those 2 weeks.
- **Priority:** Owner acceptance after M8 (a pilot outcome: no build task delivers it; I6 sets up the coverage view and the owner signs it off)
- **Source:** 06 M8
- **Acceptance criteria:**
  1. Given the pilot team's repos, when M03 is computed over the 2-week pilot window, then it is ≥ 0.90.
  2. Given coverage below 0.90, when reviewed, then the client health view (ADM-013) identifies the developers with stale or missing uploads.

#### OPS-018 Upstream fork contingency
- **Requirement:** If upstream git-ai stalls or changes direction, then the project shall be able to fork upstream at the pinned commit under Apache-2.0 without server changes.
- **Priority:** Later
- **Source:** D50; 06 Known risks
- **Acceptance criteria:**
  1. Given the build, when the git-ai dependency URL is switched to a fork at the same commit, then the build and test suites pass unchanged.

#### OPS-020 Tests run without Azure or real integrations
- **Requirement:** The repo shall run every unit, integration, e2e and checkpoint suite except I6's Azure steps with no Azure credentials and with real GitHub, Entra and Anthropic endpoints unreachable, blocking outbound traffic from app services during tests and failing the run if one is reached.
- **Priority:** MVP-M0
- **Source:** owner decision 2026-10-30 (D66); 09 §10 G38 items 1–4
- **Acceptance criteria:**
  1. Given the test stack with no Azure credentials and no internet route from app services, when `task test:e2e` runs, then it passes.
  2. Given the guard test, when the api and worker containers call `https://api.github.com`, `https://login.microsoftonline.com`, `https://graph.microsoft.com` and `https://api.anthropic.com`, then every call is refused and logged by the egress proxy.
  3. Given the test stack, when a person signs in through `entra-default` and the directory sync runs, then both use `mock-entra` and succeed.

#### OPS-021 Local Kubernetes profile
- **Requirement:** The repo shall provide `task kind:up`, `task kind:smoke` and `task kind:down`, which deploy the real Helm chart to a local kind cluster with Calico NetworkPolicies, Envoy Gateway serving the chart's HTTPRoutes, Kubernetes Secrets in place of Key Vault, a local image registry and the compose mocks, and run a smoke suite there.
- **Priority:** MVP-M8
- **Source:** D66; 09 §10 G38 items 6–7
- **Acceptance criteria:**
  1. Given a machine with Docker, when `task kind:up && task kind:smoke` runs, then the smoke suite passes without Azure.
  2. Given the cluster, when a worker pod calls `https://example.com`, then it is refused, and when the web pod calls ClickHouse directly, then the NetworkPolicy refuses it.

#### OPS-022 WAF compatibility check
- **Requirement:** The repo shall provide a compose profile `waf` that puts the OWASP Core Rule Set in front of the local proxy with the same paranoia level and anomaly threshold as the WAF policy, and `task test:e2e:waf`, so that WAF false positives on CLI uploads and OTLP are found before staging.
- **Priority:** MVP-M8
- **Source:** D66; 09 §10 G38 item 5
- **Acceptance criteria:**
  1. Given the `waf` profile, when the upload and OTLP e2e tests run, then they pass, and every rule exclusion needed is recorded in T42's WAF policy with its reason.

#### OPS-023 Custom agent guide
- **Requirement:** The rollout kit shall include a guide to instrumenting an in-house coding agent, covering git-ai checkpoints from the agent's write hooks and OTel through the proxy with source onboarding.
- **Priority:** MVP-M8
- **Source:** D67; 09 §10 G40 item 8
- **Acceptance criteria:**
  1. Given the guide and T09's fake agent, when its steps are followed, then the agent's commits are `tracked` with its name as agent.

#### OPS-019 Infrastructure parity between Bicep and Terraform
- **Requirement:** The repo shall keep one inventory of the Azure resources (`deploy/infra/inventory.json`: resource types, names, SKUs, key settings, the firewall allow-list and the outputs) and check both the Bicep and the Terraform definitions against it, so that either tool creates the same environment.
- **Priority:** MVP-M8
- **Source:** owner decision 2026-10-29 (D61)
- **Acceptance criteria:**
  1. Given a pull request that adds a resource to one definition only, or to the inventory only, when the infrastructure validation workflows run, then at least one fails.
  2. Given `az deployment sub what-if` and `terraform plan` for staging, when each is compared with the inventory, then every inventory resource appears with its SKU and settings and nothing else is created.
  3. Given staging deployed once with each tool (I6), when the I6 infrastructure checks run against each, then they pass for both.
- **Errors and edge cases:** where Terraform's `azurerm` provider can't express a setting, the Terraform side uses `azapi` for that resource (T46); approximating a setting is not allowed.

### 23.3 Interfaces and data

| Item | Purpose | Contract |
|---|---|---|
| `deploy/compose/`, `.env.example` | Dev stack | 09 §2, §7 |
| `deploy/infra/`, `deploy/helm/` | Azure IaC and AKS chart | 09 §2 |
| `deploy/client-config/` | git-ai config template, managed-settings template, pinned install command | 09 §2; 03 §7 |
| `deploy/rollout/` | MDM kit | 09 §10 A6 |
| `deploy/backup/` | Backup configuration | 09 §10 A6 |
| `tools/otel-helper/` | Per-user OTel token helper | 09 §2; D51 |
| `.github/workflows/ci.yml`, `upstream-drift.yml`, `infra-validate.yml` | CI | 09 §2, §10 A6 |
| `tests/load/`, `scripts/drift/` | Load test and drift scripts | 09 §10 A6 |
| `docs/runbooks/` | Runbooks | 09 §2 |
| `deploy/versions.md` | Version substitutions | 09 §1 |

### 23.4 Open items
None. Decided by the owner (§26.7): both Bicep and Terraform (OPS-005, OPS-019), and Application Gateway for Containers as the ingress. The production signal provider was decided in D58 (§14.4). Per-user OTel tokens depend on the M3 prototype, tracked as VQ2 (§26.2).

## 24. Platform services (`PLT`)

The shared machinery every feature relies on: the Postgres job queue and its worker runtime, the scheduler, the HTTP conventions shared by all routes, the test clock, configuration through environment variables, migrations and the org bootstrap, typed settings, the audit service, and the Blob containers. These requirements hold for every job, route and store named in §4–§23. Sources: 09 §3.1–§3.6, §4.1–§4.2, §5.1, §6.1–§6.4, §7, §10 A2, A3, C4, E1, E2, F1, F2; 03 §2; 04 §1.5, §1.6; D15, D52.

### 24.1 Behaviour
1. A producer (a route handler, another job, or the scheduler) calls `enqueue` with a job kind, a JSON payload, an optional dedupe key, an optional `run_after` and a priority. If a queued, running or parked job with the same dedupe key exists, nothing is inserted.
2. Each worker process claims jobs with `FOR UPDATE SKIP LOCKED`, highest priority first, then oldest `run_after`, up to `WORKER_CONCURRENCY` at a time, and runs the handler registered for the kind.
3. The handler returns one of `Done`, `Retry {after, reason}`, `Park {waiting_on, deadline}` or `Fail(reason)`. A parked job waits until another component calls `wake(waiting_on)` (for example a note arriving for `note:<sha>`) or until the sweep finds it past its deadline and re-queues it with `deadline_passed = true`.
4. Every 10 s the runtime reads `job_schedules` and enqueues each schedule that is due, using the schedule's dedupe key, then advances `next_run_at`.
5. All time-dependent code takes "now" from the injected clock. In `APP_ENV=test` that clock is settable through `/v1/test/clock`, so tests can move past grace periods and deadlines without waiting.

### 24.2 Requirements

#### PLT-001 Job enqueue with de-duplication
- **Requirement:** When a producer enqueues a job whose dedupe key matches a job in status `queued`, `running` or `parked`, the server shall insert nothing and return no job id.
- **Priority:** MVP-M0
- **Source:** 09 §6.1 `enqueue`, §6.2 dedupe keys; D17
- **Acceptance criteria:**
  1. Given a queued job with dedupe key `repo_sync:R1`, when `repo_sync {repo_id: R1}` is enqueued again, then `enqueue` returns `None` and the `jobs` table still has one such row.
  2. Given that job has completed (`done`), when it is enqueued again, then a new row is inserted and its id is returned.
- **Errors and edge cases:** dedupe is per org: the unique index is `(org_id, dedupe_key)` with NULLs not distinct, and deployment-level jobs have `org_id` NULL (09 §10 G36 item 5).

#### PLT-002 Claim order and concurrency
- **Requirement:** The worker shall claim jobs with `FOR UPDATE SKIP LOCKED`, ordered by `priority` descending then `run_after` ascending, only when `run_after` ≤ now, and run at most `WORKER_CONCURRENCY` (default 4) jobs at once per process.
- **Priority:** MVP-M0
- **Source:** 09 §6.1, §7
- **Acceptance criteria:**
  1. Given jobs A (priority 0, older) and B (priority 5, newer) both due, when one slot is free, then B is claimed first.
  2. Given two worker processes and 20 due jobs, when both run, then each job is executed exactly once.
  3. Given a job with `run_after` 10 minutes in the future (test clock), when the worker polls, then it is not claimed until the clock passes `run_after`.

#### PLT-003 Retry with backoff and a permanent-failure limit
- **Requirement:** When a handler returns `Retry {after}`, the worker shall set `run_after = now + after`, increment `attempts`, and mark the job permanently `failed` once `attempts` reaches `max_attempts` (default 10).
- **Priority:** MVP-M0
- **Source:** 09 §6.1
- **Acceptance criteria:**
  1. Given a handler that returns `Retry {after: 30 s}`, when it runs at time T, then the row has `attempts = 1` and `run_after = T + 30 s`.
  2. Given a job at `attempts = 9` with `max_attempts = 10`, when the handler returns `Retry` again, then its status becomes `failed` and it is never claimed again.
- **Errors and edge cases:** when a handler has no better value, the default backoff is 30 s × 2^attempt, capped at 1 h.

#### PLT-004 Handler panics are retried
- **Requirement:** If a job handler panics, then the worker shall treat the run as `Retry` with `after = 60 s` and keep processing other jobs.
- **Priority:** MVP-M0
- **Source:** 09 §6.1
- **Acceptance criteria:**
  1. Given a test handler that panics, when it runs, then the job's `attempts` increases by 1, `run_after` = now + 60 s, and a second queued job of another kind still completes.

#### PLT-005 Parking and waking
- **Requirement:** When a handler returns `Park {waiting_on, deadline}`, the worker shall set the job's status to `parked` with those values and return it to `queued` when `wake(waiting_on)` is later called with the same value.
- **Priority:** MVP-M0
- **Source:** 09 §6.1 `wake`, `JobOutcome::Park`; 03 §3.4
- **Acceptance criteria:**
  1. Given a job parked with `waiting_on = note:abc`, when `wake("note:abc")` is called, then it returns 1 and the job is `queued`.
  2. Given a job parked on `note:abc`, when `wake("note:def")` is called, then the job stays `parked`.

#### PLT-006 Parked jobs past their deadline
- **Requirement:** When the `sweep` job finds a parked job whose `deadline` is earlier than now, the worker shall re-queue it with `deadline_passed = true` so the handler can apply its after-deadline behaviour.
- **Priority:** MVP-M4
- **Source:** 09 §6.1, §6.2 `sweep`; 04 §1.5 (`jobs.deadline_passed`)
- **Acceptance criteria:**
  1. Given a job parked with `deadline = T`, when the test clock is set to T + 1 min and `sweep` runs, then the job is `queued` and the next run sees `JobCtx.deadline_passed = true`.

#### PLT-007 Every job kind has a registered handler
- **Requirement:** The worker shall register a handler for every job kind in 09 §6.2 and §10 E1 (`repo_sync`, `github_backfill`, `push_record`, `landed_scan`, `attribution_fact`, `note_arrived`, `pr_upsert`, `review_upsert`, `review_comment_upsert`, `comment_attribution`, `check_upsert`, `deployment_upsert`, `production_mark`, `identity_sync`, `reconcile_sync`, `reconcile_merge`, `pr_snapshot`, `pr_final`, `facts_sync`, `sweep`, `otel_quarantine_replay`, `otel_source_discovery`, `person_erasure`, `retention_enforce`, `pr_attribution_render`, `seat_sync`, `org_remap`, `platform_rollup`, `pending_release`, `pending_purge`, `join_request_expiry`), running each job in its org (`with_org(job.org_id)`) or, for deployment-level jobs (`org_remap`, `platform_rollup`, `otel_source_discovery`, `otel_quarantine_replay`, `facts_sync`), with `with_platform`.
- **Priority:** MVP-M0 (stubs); each kind's behaviour by its milestone
- **Source:** 09 §6.2, §10 E1, §10 G36 item 5
- **Acceptance criteria:**
  1. Given the worker starts, when its registry is listed, then it contains exactly the 31 kinds above.
  2. Given the MVP release build, when every scenario in the integration checkpoints has run, then no job has failed with the reason `not implemented`.
- **Errors and edge cases:** a job whose kind has no handler fails permanently with a reason naming the kind.

#### PLT-008 Scheduler
- **Requirement:** The worker shall check `job_schedules` every 10 s and enqueue each due schedule with its dedupe key, using these intervals: `sweep` 900 s, `facts_sync` 120 s, `identity_sync` 86,400 s, `otel_source_discovery` 3,600 s, `retention_enforce` 86,400 s, `seat_sync` 86,400 s, `platform_rollup` 3,600 s (deployment-level), `join_request_expiry` 3,600 s per org, and one `repo_sync` per active repo every 86,400 s; `facts_sync`, `otel_source_discovery` and `platform_rollup` have one deployment-level row (NULL `org_id`), and every other schedule has one row per org, created with the org.
- **Priority:** MVP-M0
- **Source:** 09 §6.4, §10 E1, §10 G36 item 5, G39 item 10
- **Acceptance criteria:**
  1. Given a fresh database with only the default org and the worker started once (the worker seeds the rows at startup, 09 §10 G8), when `job_schedules` is read, then it has one row per schedule above with the stated `interval_seconds`; after a second org is created, the per-org schedules have a second row each.
  2. Given `facts_sync` last ran at T, when the test clock reaches T + 120 s, then a `facts_sync` job is enqueued within 10 s of wall time.
  3. Given two worker replicas, when a schedule falls due, then exactly one job is enqueued (dedupe key).

#### PLT-009 Injected clock
- **Requirement:** The api and worker shall obtain the current time only from the injected `Clock` (system clock in `dev` and `prod`, settable test clock in `test`), passing it as an explicit `now` argument to queue functions.
- **Priority:** MVP-M0
- **Source:** 09 §5.1 `Clock`, §10 A2, A3
- **Acceptance criteria:**
  1. Given `APP_ENV=test` and the test clock set to 2026-01-01T00:00:00Z, when a job is enqueued with `run_after = None`, then its `created_at` and `run_after` equal that time.

#### PLT-010 Test clock route only in test
- **Requirement:** The api shall serve `POST /v1/test/clock {"now": "<rfc3339>" or null}` and `GET /v1/test/clock` (set, clear and read the shared test clock) only while `APP_ENV=test`, and answer both routes with 404 in every other environment.
- **Priority:** MVP-M0
- **Source:** 09 §4.2, §10 F1; 06 M8; 03 §4
- **Acceptance criteria:**
  1. Given `APP_ENV=test`, when `POST /v1/test/clock {"now": "2026-02-01T00:00:00Z"}` is called, then `GET /v1/test/clock` returns that time and the worker's next job run sees it (the api writes `deployment_settings` key `test.clock_now`, which the worker reads before each claim and scheduler tick, 09 §10 G2, G36 item 4).
  2. Given `{"now": null}`, when posted, then the clock returns to system time.
  3. Given `APP_ENV=prod` or `dev`, when either route is called, then it returns 404.

#### PLT-011 Shared HTTP conventions
- **Requirement:** The api shall use JSON bodies in UTF-8, RFC 3339 UTC timestamps and UUID strings for ids on every `/v1/*` and `/auth/*` route, with the error body in IDN-035 (CLI-facing routes use CMP-003), including the error codes `org_forbidden`, `no_org`, `pending_approval`, `setting_locked`, `otel_proxy_required`, `code_invalid`, `email_not_configured` and `shared_token_single_org`.
- **Priority:** MVP-M0
- **Source:** 09 §4.1, §10 G36 item 13
- **Acceptance criteria:**
  1. Given any `/v1/*` response containing a timestamp, when parsed, then it is RFC 3339 with a `Z` offset.
  2. Given any `/v1/*` response containing an id, when parsed, then it is a UUID string.

#### PLT-012 Every route exists from the skeleton
- **Requirement:** The api shall route every path in 09 §4.2 and §10 F1, returning 501 `not_implemented` from any handler whose feature is not yet built.
- **Priority:** MVP-M0
- **Source:** 09 §4.2, §10 F1
- **Acceptance criteria:**
  1. Given the M0 skeleton, when each listed route is called with the right method, then none returns 404 (except the test-clock routes outside `APP_ENV=test`).
  2. Given the MVP release build, when the route audit of the integration checkpoints runs, then no route returns 501.

#### PLT-013 Configuration from the environment
- **Requirement:** The api and worker shall read their configuration once at startup from the environment variables in 09 §7 and §10 F2, exiting non-zero with a message naming the variable when a required one is missing or malformed.
- **Priority:** MVP-M0
- **Source:** 09 §5.1 `Config::from_env`, §7, §10 F2
- **Acceptance criteria:**
  1. Given `DATABASE_URL` unset, when the api starts, then it exits non-zero and the log names `DATABASE_URL`.
  2. Given `WORKER_CONCURRENCY` unset, when the worker starts, then it runs with 4.
  3. Given `APP_ENV=prod` and several required variables unset, when the api starts, then it exits non-zero with one message naming every missing variable, and `GITHUB_ENTERPRISE_SLUG` is not among them.
- **Errors and edge cases:** the full variable list and defaults are in 24.3. In `prod`, every variable without a default is required except `GITHUB_ENTERPRISE_SLUG` (enterprise SSO or EMU only), `MIGRATE_DATABASE_URL` (migrate Job only), `CLICKHOUSE_PG_HOST` and `ENTRA_AUTHORITY_URL` (derived when unset), and the Blob pair, where exactly one of `BLOB_ACCOUNT_URL` and `BLOB_CONNECTION_STRING` is set. Since D64 the `ENTRA_*` variables (all or none of `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`), the optional platform groups, `SMTP_URL` and `EMAIL_FROM` (both or neither) are optional, and at least one of `PLATFORM_SUPERUSER_EMAILS` and `ENTRA_PLATFORM_SUPERUSER_GROUP_ID` is required (ORG-025). In `dev` and `test`, only variables that the code can't run without are required; the compose files set the rest (owner decision, §26.7). `APP_ENV=prod` with `DEV_AUTH=1` is refused (IDN-012).

#### PLT-014 Secrets are not committed
- **Requirement:** The repository shall contain only non-secret development configuration values (in `deploy/compose/.env.example`) and no secret values.
- **Priority:** MVP-M0
- **Source:** 09 §7; NFR-014
- **Acceptance criteria:**
  1. Given the repository, when the secret scanner runs in CI (gitleaks, `task secrets:scan`, CI job `secrets`; test fixtures under `tests/fixtures/` and the documentation placeholder values in 09 §10 G43 item 1 are allow-listed), then it reports no findings.
  2. Given `deploy/compose/.env.example`, when read, then every variable in 24.3 that the dev stack needs is present with a dev value.

#### PLT-015 Migrations and org bootstrap
- **Requirement:** When `api migrate` runs, the api shall apply all pending Postgres migrations (in-house runner, 09 §10.0) and ClickHouse migrations (recorded in `gitai._migrations`), then upsert the default org from `ORG_ID` and `ORG_NAME`.
- **Priority:** MVP-M0
- **Source:** 09 §3.3; D63; 09 §10 G34
- **Acceptance criteria:**
  1. Given empty databases, when `api migrate` runs, then it exits 0, every table in 04, 09 §3.2 and 09 §10 G34 exists, and `orgs` has one row, the default org, with id `ORG_ID`.
  2. Given it runs a second time, when it finishes, then nothing changes and it exits 0.
  3. Given `ORG_NAME` changed, when it runs again, then the default org's name is updated and other orgs are untouched.

#### PLT-016 The request's org on every row
- **Requirement:** The server shall write the org of the request or job (ORG-003, ORG-004) into the `org_id` column of every row it creates in an org-owned table, inside a transaction that sets `app.org_id` (ORG-007).
- **Priority:** MVP-M0
- **Source:** 09 §3.1; D63; 09 §10 G34
- **Acceptance criteria:**
  1. Given a test run that creates no extra org, when every org-owned Postgres table is queried for `org_id <> ORG_ID`, then every count is 0 (rows with a nullable `org_id` in `jobs`, `job_schedules`, `agent_identities` and `audit_log` are excluded).
  2. Given the two-org scenarios in I5, then each row carries the org of the request or job that wrote it.

#### PLT-017 Common table rules
- **Requirement:** Every Postgres table shall have `org_id uuid NOT NULL` (except the deployment-level tables in 09 §10 G34 item 2 and G36 item 7, and the nullable `org_id` of `jobs`, `job_schedules`, `audit_log` and `agent_identities`, 09 §10 G34 item 3 and G36 items 5–6), `updated_at timestamptz NOT NULL DEFAULT now()` maintained by the shared trigger `set_updated_at()`, `CHECK` constraints for enumerations with exactly the values in 04 and 09, and an index on every foreign-key column.
- **Priority:** MVP-M0
- **Source:** 09 §3.1
- **Acceptance criteria:**
  1. Given a row updated in any table, when re-read, then `updated_at` has advanced.
  2. Given an insert with an enumeration value not in the list (e.g. `repo_commits.tracking = 'foo'`), when executed, then Postgres rejects it.
  3. Given the catalog, when foreign-key columns without an index are listed, then the list is empty.

#### PLT-018 ClickHouse conventions
- **Requirement:** The server shall store analytics in ClickHouse database `gitai` (quarantine in `otel_quarantine`) using `DateTime64(3, 'UTC')` for timestamps, `UUID` for ids and `LowCardinality(String)` for enumerations, and insert with `async_insert=1, wait_for_async_insert=1`.
- **Priority:** MVP-M0
- **Source:** 09 §3.4, §5.1 `ch`
- **Acceptance criteria:**
  1. Given the ClickHouse schema after migration, when `system.columns` is queried for timestamp columns in `gitai`, then each has type `DateTime64(3, 'UTC')` (or its Nullable form), except the OTel exporter tables, which keep the exporter's `DateTime64(9)` (09 §10 G11).
  2. Given an insert through the shared helper returns, when the table is queried immediately, then the rows are visible.

#### PLT-019 Typed settings with defaults
- **Requirement:** When a setting has no row in `settings`, the server shall use its default from the table in 24.3, and record an `audit_log` row for every write through the settings service.
- **Priority:** MVP-M0
- **Source:** 09 §5.1 `settings`; 04 §1.6
- **Acceptance criteria:**
  1. Given an empty `settings` table, when `per_person_views` is read, then it is `false`; `min_team_size` is 5; `github_backfill_days` is 540.
  2. Given an admin sets `untracked_grace_hours` to 48, when read back, then it is 48 and one `audit_log` row exists for the change.

#### PLT-020 Audit service
- **Requirement:** The server shall write every audited action (PRV-018, admin changes, key lifecycle, erasure) through one audit function that stores org (null for platform actions), actor (null for system actions), action, target, a JSON details object and the time in `audit_log`.
- **Priority:** MVP-M1
- **Source:** 09 §5.1 `audit::record`, §10 G36 item 6; 04 §1.6; PRV-018
- **Acceptance criteria:**
  1. Given an admin revokes a key, when `audit_log` is read, then one row has the admin as actor, an action naming key revocation, the key id as target and the time.
  2. Given `GET /v1/admin/audit-log` by an admin, when called, then the row is returned; by a member, 403.

#### PLT-021 Blob containers
- **Requirement:** The server shall use the Blob containers `raw` (`raw/{org_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz`, and `raw/pending/{person_id}/{kind}/…` for held uploads), `cas` (`cas/{org_id}/{hash[0:2]}/{hash}` and `bundles/{org_id}/{id}`), `backups` (`clickhouse/{yyyy-mm-dd-hh}/…`), `cache` (`pr-attribution/{org_id}/{pr_id}/{head_sha}.json`, 30-day lifecycle) and `downloads` (OTel helper binaries, D56), with container names taken from `BLOB_CONTAINER_RAW`, `BLOB_CONTAINER_CAS`, `BLOB_CONTAINER_BACKUPS`, `BLOB_CONTAINER_CACHE` and `BLOB_CONTAINER_DOWNLOADS` (09 §10 G7, G27).
- **Priority:** MVP-M0 (containers); each writer by its milestone
- **Source:** 09 §3.6, §7, §10 C3, E2, G27, G35 item 8, G36 item 10
- **Acceptance criteria:**
  1. Given the dev stack after startup, when Azurite is listed, then the five containers exist.
  2. Given a metrics upload, when it is acknowledged, then a blob exists under `raw/{org_id}/metrics/` with today's date path (ING-012).

#### PLT-022 Identifiers
- **Requirement:** The server shall generate new primary-key ids as UUID version 7.
- **Priority:** MVP-M0
- **Source:** 09 §5.1 `new_id`
- **Acceptance criteria:**
  1. Given two ids generated one after another, when compared, then both have version nibble 7 and the second sorts after the first.

### 24.3 Interfaces and data

| Item | Purpose | Contract reference |
|---|---|---|
| `jobs`, `job_schedules` | Queue and schedules | 04 §1.5; 09 §3.2, §6 |
| `enqueue`, `wake`, `JobOutcome`, `JobHandler`, `JobCtx` | Queue API | 09 §6.1, §10 A2 |
| `GET /healthz`, `GET /readyz` | Liveness and readiness (NFR-021) | 09 §4.2 |
| `POST /v1/test/clock`, `GET /v1/test/clock` | Test clock (test only) | 09 §4.2, §10 F1 |
| `settings`, `deployment_settings`, `audit_log`, `orgs` | Settings (org and deployment layers), audit, orgs | 04 §1.6; 09 §5.1, §10 G34 items 1 and 9, G36 items 4, 6, 14 |
| `api migrate` | Migrations and org bootstrap | 09 §3.3, §3.5 |
| Blob `raw`, `cas`, `backups`, `cache`, `downloads` | Object storage | 09 §3.6, §10 E2, G27 |

Settings and defaults (09 §5.1):

| Key | Default |
|---|---|
| `per_person_views` | `false` |
| `min_team_size` | 5 |
| `production_environments` | `["production","prod"]` |
| `github_backfill_days` | 540 |
| `prompt_exclusion_patterns` | `[]` |
| `untracked_grace_hours` | 24 |
| `late_note_reconcile_days` | 30 |
| `seat_costs` | `[]` |
| `low_coverage_threshold` | 0.8 |
| `retention_days.transcripts` | null (keep) |
| `retention_days.review_bodies` | null (keep) |
| `retention_days.raw_uploads` | 35 |
| `retention_days.quarantine` | 90 |
| `leaver_processing_days` | 30 (1 to 60, or null = never) |
| `personal_key_days` | 90 |
| `pending_upload_hold_days` | 7 (0 to 60; 0 disables holding) |
| `pending_upload_quota_mb` | 500 (1 to 10,000) |
| `join_request_retry_days` | 30 (1 to 365) |

Environment variables (09 §7 and §10 F2; complete list):

| Group | Variables |
|---|---|
| General | `APP_ENV` (`dev`, `test` or `prod`), `PUBLIC_BASE_URL`, `ORG_ID`, `ORG_NAME` (the default org), `PLATFORM_DATA_ACCESS` (`full` default or `none`), `ENTRA_PLATFORM_SUPERUSER_GROUP_ID`, `ENTRA_PLATFORM_OPERATOR_GROUP_ID`, `ENTRA_PLATFORM_ANALYST_GROUP_ID`, `PLATFORM_SUPERUSER_EMAILS`, `SECRETS_ENCRYPTION_KEY`, `SECRETS_ENCRYPTION_KEY_PREVIOUS` (rotation only), `SMTP_URL`, `EMAIL_FROM`, `LOG_LEVEL`, `TEST_CLOCK_ENABLED` (implied by `APP_ENV=test`) |
| Postgres and ClickHouse | `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DB` (default `gitai`), `CLICKHOUSE_TCP_ENDPOINT`, `CLICKHOUSE_PG_HOST`, `CLICKHOUSE_PG_USER`, `CLICKHOUSE_PG_PASSWORD` |
| Blob | `BLOB_ACCOUNT_URL` or `BLOB_CONNECTION_STRING`, `BLOB_CONTAINER_RAW` (`raw`), `BLOB_CONTAINER_CAS` (`cas`), `BLOB_CONTAINER_BACKUPS` (`backups`), `BLOB_CONTAINER_CACHE` (`cache`), `BLOB_CONTAINER_DOWNLOADS` (`downloads`) |
| Entra and auth | `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `ENTRA_ADMIN_GROUP_ID`, `ENTRA_MANAGER_GROUP_ID`, `ENTRA_TEAM_GROUP_PREFIX`, `ENTRA_CLAUDE_LICENCE_GROUP_ID`, `ENTRA_AUTHORITY_URL`, `GRAPH_API_URL`, `DEV_AUTH`, `NEXT_PUBLIC_DEV_AUTH`, `OAUTH_TOKEN_SIGNING_SECRET` |
| GitHub | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_API_URL`, `GITHUB_GRAPHQL_URL`, `GITHUB_GIT_URL_TEMPLATE`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_BASE_URL`, `GITHUB_SAML_TOKEN`, `GITHUB_ORG_LOGIN`, `GITHUB_ENTERPRISE_SLUG` |
| Cube | `CUBE_URL`, `CUBE_API_SECRET` |
| OTel | `OTEL_AUTHENTICATOR` (`proxy` default, `oidc` or `shared`), `OTEL_SHARED_TOKEN`, `OTEL_JWT_PRIVATE_KEY_PATH`, `OTEL_TOKEN_TTL_SECONDS` (default 3600), `OTEL_PROXY_TOKEN`, `OTEL_COLLECTOR_URL` (default `http://otel-collector:4318`). `OTEL_PROXY_TOKEN` is required only in `proxy` mode and `OTEL_SHARED_TOKEN` only in `shared` mode (09 §10 G36 item 15). |
| Test only | `EGRESS_PROFILE` (`dev` or `test`, compose egress allow-list), `MOCK_OIDC_ISSUER` (T09's mock OIDC provider in the test stack; 09 §10 G36 item 19) |
| Worker and client | `MIRROR_ROOT` (default `/var/lib/gitai/mirrors`), `GITAI_BIN`, `GITAI_SERVICE_API_KEY`, `GITAI_PINNED_VERSION`, `WORKER_CONCURRENCY` (default 4) |

### 24.4 Open items
None. Which variables are required in each `APP_ENV` was decided by the owner (§26.7; PLT-013).

## 25. Constraints and assumptions

### 25.1 Constraints
| ID | Constraint | Source |
|---|---|---|
| C1 | The stock git-ai CLI must work unmodified; the server implements the HTTP contract the CLI already speaks. Where 05 and another document disagree on wire format, 05 wins. | D1, 05, 06 |
| C2 | The server pins git-ai at commit `cb36be43183841dfb378921eeb167469732667ce`; upgrading requires re-running the contract extraction (05) and the contract tests. | README, D50 |
| C3 | Rewrite and attribution logic is never reimplemented; reconciliation runs the pinned binary, and parsing and decoding use the pinned crate. | D7, D16 |
| C4 | One or more organisations per deployment, with `org_id` on every org-owned row and Postgres row-level security. | D63 |
| C5 | GitHub is the only git host in the MVP. | D21 |
| C6 | Production runs on Azure (AKS, PostgreSQL Flexible Server, Blob, Entra ID (optional per org), Azure Communication Services Email, Key Vault, ACR); development runs on Docker Compose (with Mailpit for email). | D20, D64 |
| C7 | HTTPS everywhere, including development and e2e (the CLI panics on non-HTTPS OAuth). | D28 |
| C8 | The CLI has no org-pushed configuration; MDM writes `~/.git-ai/config.json`, whose `api_base_url` wins over the environment variable. | F11, D28 |
| C9 | Sizing targets up to 1,000 engineers: single-node ClickHouse, Cube without Cube Store, api 2 pods, worker 1, web 1, collector 2. | D35 |
| C10 | Every number shown implements a metric from 07; adding a metric means adding it to 07 first. | D40 |
| C11 | OTel content flags stay off for Claude Code; transcripts arrive only through git-ai SessionEvents. | D12 |
| C12 | `per_person_views` stays off until enabled under D22; it controls managers only, while org admins and platform superusers and analysts always see person-level data, audit-logged. | D14, D22, D63 |
| C13 | Cube reads ClickHouse only; dimensions come from Postgres through ClickHouse dictionaries. | D46 |
| C14 | All git operations go through the `git` CLI, not libgit2. | 09 §5.5 |
| C15 | Every ingest is idempotent: replayed uploads and redelivered webhooks create no duplicates. | 06 ground rule 3 |

### 25.2 Assumptions
| ID | Assumption | Consequence if false | Source |
|---|---|---|---|
| A1 | For `entra` orgs, GitHub user emails equal Entra ID emails (confirmed by the owner), so the Entra email is the canonical person key; in other orgs the verified sign-in email is the primary email (D64). | Identity linking needs an extra mapping step; unmatched emails go to the admin merge queue. | F1, D31 |
| A2 | The GitHub org uses Entra SSO (SAML), believed to be configured at org level. | None for the build: the identity sync tries the org level, then the enterprise level, then Enterprise Managed Users (GH-035, GH-042). | D31, D49, D57 |
| A3 | Claude Code's OTel `session.id` equals the hook `session_id` that git-ai records as `external_session_id` (UNVERIFIED). | Join OTel to sessions on (person, repo, time window). | F7, 05 F2, 06 risks |
| A4 | Claude Code is licensed per seat; part of Claude spend runs through Azure Foundry. | Cost model changes. | D44 |
| A5 | Volumes per 03 §6 (e.g. 3–10k commits/day, 0.5–3M transcript lines/day, 1–5M OTel records/day); the pilot measures the real rates. | Resize per measured rates. | 03 §6, D35 |
| A6 | git-ai writes a note for every commit it sees, including human-only commits, and none for clean merge commits (verified in source). | Coverage and class logic must change. | D38, 05 §0 F7 |
| A7 | Losing OTel data sent while the single ClickHouse node is down is acceptable. | Add a ClickHouse replica. | D35 |
| A8 | The git-ai daemon flushes uploads every 3 s in batches of 50 and retries every error up to 6 times, re-sending whole batches on partial failure. | Ingest error handling changes. | 03 §3.2, 05 |
| A9 | Upstream git-ai remains available under Apache-2.0; if it stalls, the owner forks at the pinned commit. | Fork and maintain. | D50 |

---

## 26. Open questions and pending decisions

### 26.1 Open decisions (need an owner answer before the milestone shown)
None. Every open decision (OQ1–OQ9) has been answered by the owner; see §26.7.

### 26.2 Facts to verify during the build
| # | Item | How it is resolved | Blocks |
|---|---|---|---|
| VQ1 | Does Claude Code's OTel `session.id` equal git-ai's `external_session_id` for the same session? (UNVERIFIED; expected equal) | Record the answer from the M3 test; fall back to joining on person, repo and time window | MVP-M3 |
| VQ2 | Does the collector copy the api proxy's `X-Gitai-Subject` header onto records (`include_metadata`, the default `proxy` mode), and can it take identity from token claims in `oidc` mode? (D51, D62) | T18 step 2 checks both; if the header copy fails, the api rewrites `user.email` itself (09 §10 G33 item 5) | MVP-M3; per-user tokens before broad rollout (MVP-M8) |
| VQ3 | `landed_scan`, `attribution_fact` and `pr_snapshot` timings on the largest repo; is `pr_snapshot` p95 ≤ 5 minutes? | Benchmark, recorded with p50/p95 | MVP-M4 (raise before MVP-M6 if exceeded) |
| VQ4 | Does the daemon complete its async upload before a short-lived worker exits after `git-ai ci`? (UNVERIFIED) | Keep the daemon alive and verify the notes are on the server before completing the job (D27) | MVP-M5 |
| VQ5 | Shape of `/api/cube/meta` beyond what `git-ai analyze docs` prints; client response size cap (likely 10 MB, UNVERIFIED); metrics `metadata` keys; SHA case on all upload paths | Contract tests with the pinned binary | MVP-M2, MVP-M3, MVP-M7 |
| VQ7 | Whether the client reports its environment (WSL, devcontainer, remote box); until it does, coverage by environment groups by `client_installs.os` | 09 §10 F6 | MVP-M8 |
| VQ8 | Under Enterprise Managed Users with Entra OIDC, does `enterprise.ownerInfo.oidcProvider.externalIdentities` return each managed user's `scimIdentity` and `user`, and which token scopes does it need? | T27 checks GitHub's public GraphQL schema and docs and adapts the query; the GitHub admin confirms the setup (GH-042) | MVP-M4 |
| VQ9 | Can a re-run of the pinned `git-ai ci local merge` be made not to see a server note it wrote earlier (it reports `authorship already exists`)? | T33 re-runs in a fresh sandbox; if the CLI reads the note from the server, I4 raises the contract change for T14; failing both, late notes are logged as `late_note_not_applied` (REC-021; D62) | MVP-M5 |
| VQ10 | Does Cube v1.3's SQL API support TLS itself, and does `checkSqlAuth` receive the password so an API key can be checked? | T35 checks the pinned Cube; if not, a TLS proxy sidecar terminates TLS in front of port 15432 and the key is passed as the password through the proxy (09 §10 G40 item 7) | MVP-M7 |

VQ6 (Foundry meters and metrics) moved to §26.8 because it blocks only Phase 2.

### 26.3 Proposed decisions (none remain)
The owner confirmed every proposed decision on 2026-10-30 (D62), except:
- D15 (single org per deployment): superseded by D63, multiple orgs per deployment (2026-10-30).
- D44 (Foundry design) and D45 (comparison methods): Phase 2, listed in §26.8.

### 26.4 Source gaps found while compiling this spec
| # | Gap | Treatment |
|---|---|---|
| G1 | D30 states a 180-day backfill; D45 and F5 raise it to 18 months (`github_backfill_days = 540`). | Follow D45 (later decision). |
| G2 | F5 and 06 M4 list commit classes without `automation`; 07 §1.1 and 09 §10 D1 add it. | Follow 07 and 09 §10. |
| G3 | 09 §3.2 says access tokens are opaque; 09 §10 B1 makes them HS256 JWTs. | Follow 09 §10 B1. |
| G4 | D19 specifies one shared collector token; D51 replaces it with per-user tokens, keeping the shared token for the pilot. | Follow D51 as amended by D62: the api OTLP proxy by default (OTL-020); the shared token only for the pilot and, with more than one org, refused (09 §10 G36 item 15). |
| G5 | 04 §3.1 sets a 400-day TTL on `gitai_events_raw`; D23 doesn't list it. | Keep 400 days as specified in 04 (confirmed by the owner, §26.7). |
| G6 | F1 mentions Okta as an alternative IdP; D20 and D31 fix Entra ID. | Entra by default; any OIDC provider or email codes per org (D64, IDN-042). |
| G7 | 03 §4 and 06 M7 apply the small-team merge only while `per_person_views` is off; D47 and the data-collection brief apply it always. | Always (PRV-009); ATT-029 aligned. |
| G8 | 05 §6 and §11 allow unauthenticated CAS uploads on custom base URLs; 09 §10 C3 requires auth. | Auth required (TRN-011). |
| G9 | The 03 §3.2 diagram archives a metrics batch before prompt exclusion; 09 §10 C1 excludes first. | Exclude first, then archive (ING-011, ING-012). |
| G10 | `reference/notes-backend-spec.md` says the client treats 400 as permanent; 05 §5.1 says it retries every error. | Follow 05 (CMP-014). |
| G11 | 04 §4 sources the `PullRequests` cube from Postgres; D46 says Cube reads ClickHouse only. | ClickHouse only (FCT-010, DSH-004). |
| G12 | 05 §8 help text names `organization:admin:read` for analyze keys; D48 and 09 §10 B2 use `analyze:read`. | `analyze:read` (DSH-005). |
| G13 | 06 M4 asks for coverage per person; `CoverageRow` in 09 §4.4 has no person scope. | Team, repo and org rows only for members and managers while the flag is off (ATT-029; admins per PRV-005). |
| G14 | 09 §6.3 maps a `membership` webhook that is not in 03's subscription list. | Keep 03's subscriptions (GH-003) and 09's mapping. |
| G15 | 01 F1 says teams are assigned manually in the MVP; 09 §10 B4 syncs them from Entra. | Entra directory sync for `entra` orgs (IDN-005, IDN-006); manual teams in any org (ORG-024, D64). |
| G16 | D51 has the OTel helper sign in to Entra; 09 §4.2 and §10 B5 use this server's OAuth (`gitai-otel-helper`) and `/v1/otel/token`. | Follow 09 (OTL-004, OTL-006). |
| G17 | 05 §11 and D50 put `/worker/releases` in the MVP; 06 lists it under M8. | Built by M8 (CMP-004). |

### 26.5 Index of inline clarification markers
Every `[NEEDS CLARIFICATION]` marker in §4–§24 that blocks the MVP. The marker in its section stays authoritative.

None remain. The owner settled NC56–NC58 (§26.7); NC19, NC20, NC41, NC62 and NC74 duplicated VQ2, VQ1, VQ4, VQ5 and VQ6 and now point to them; the Phase 2 markers are listed in §26.8.

### 26.6 Defaults and resolutions from the task review
The task review (2026-10-28) settled these markers. A **default** is what the build implements until the owner says otherwise (owner-confirmable); a **resolution** follows from a contract amendment and needs no owner action.

None remain: the owner has decided every default that was listed here (§26.7).

### 26.7 Owner decisions
Decisions the owner made while closing this section, in the order they were taken. Each one is applied in the requirements, in 09 (where a contract changed), in `docs/02-decisions.md` and in the task files; its markers are removed from §26.5 and §26.6.

| Date | Items | Decision | Recorded in |
|---|---|---|---|
| 2026-10-28 | NC1 | Device code valid 900 s, polling 5 s, `user_code` `XXXX-XXXX` from `BCDFGHJKLMNPQRSTVWXZ`, install nonce valid 1 h | IDN-013, IDN-021; T11; D54 |
| 2026-10-28 | NC2 | Web sessions last 12 h absolute, with no idle timeout | IDN-007; T10; D54 |
| 2026-10-28 | NC3 | Entra directory sync every hour, plus at each login | IDN-005; T10; 09 §10 G25; D54 |
| 2026-10-28 | NC4 | Teams come from Entra groups (09 §10 B4), not manual assignment | IDN-005; D54 |
| 2026-10-28 | NC5 | Dev-login `parent_teams` maps team name to parent team name (test harness only) | T10 |
| 2026-10-28 | NC6 | The CLI access token carries `orgs: [{org_id, org_name, org_slug: null, role}]` (superseded on 2026-10-30: real slugs and `personal_org_id`, home org first; IDN-016, 09 §10 G39 item 4) | IDN-016; 09 §10 B1; T11; D54 |
| 2026-10-28 | NC7 | When Entra disables a person, the sync revokes their web sessions, OAuth tokens and personal keys permanently and audit-logs it; org keys they created stay valid and are flagged "creator left" | IDN-039; 09 §10 G25; T10, T12, T13; D54 |
| 2026-10-28 | NC8 | `note_versions.source = 'migration'` only for uploads with a service key holding the new scope `notes:migrate`; it ranks like `client` for precedence | NOT-010; 09 §10 G26; T12, T14; D55 |
| 2026-10-28 | NC10 | `fact_committed` keeps the `"all"` entry as its own row carrying commit totals | §6.4; T16; D55 |
| 2026-10-28 | NC11 | Service-key metrics uploads take `person_id` from the event's `author` email | ING-016; T16; D55 |
| 2026-10-28 | NC12 | Raw replay accepts an admin session or an API key with `admin:replay` | ADM-011; T15; D55 |
| 2026-10-28 | NC13 | Metrics upload body limit 64 MB | ING-019; 09 §10 G26; T16; D55 |
| 2026-10-28 | NC14, NC66 | Exclusion patterns are case-insensitive globs (`*` crosses `/`), tried against the URL as sent and the org repo it resolves to through `repo_aliases`; sessions with no repo URL are kept; admins preview matches before saving | ING-011, PRV-017, ADM-010; 09 §10 G26; T16, T40; D55 |
| 2026-10-28 | NC16 | A bundle's `url` is `{PUBLIC_BASE_URL}/bundles/{id}`, 404 until P2 | §7.4; T21; D55 |
| 2026-10-28 | OQ6 | The api serves `gitai-otel-helper` binaries and `SHA256SUMS` from a new Blob container `downloads` at `GET /downloads/gitai-otel-helper/{version}/{file}`, no auth; T19's publish script uploads them | OTL-019; 09 §10 G27 (reverses G20); T02, T03, T19, T20, T42, T45; D56 |
| 2026-10-28 | NC24 | The install script keeps downloading the CLI from upstream GitHub releases, verified by pinned checksums; a runbook mirrors a release into `downloads` if upstream removes it | §9.4; T43; D56 |
| 2026-10-28 | OQ7 | `serde_json_canonicalizer 0.3` approved (already in the build through upstream). `rsa`/`pkcs8` not approved: dev/test keys come from T02's cert script and the JWKS numbers from `ring`; fall back to `rsa` for public-key use only if `ring` can't provide them. `serde_yaml` not approved: the allow-list lives in `deploy/otel-collector/allowlist.json`, embedded by Rust and checked against the collector config by a Python test | 09 §10 A7, G19, G27; T18, T19, T21; D56 |
| 2026-10-28 | NC21 | OTel signing key rotated manually once a year and on suspected compromise; Key Vault secret expiry plus an alert 30 days before | OTL-005; T42, T43; D56 |
| 2026-10-28 | NC22 | The quarantine keeps unvetted tools' data unfiltered, admin-only (D34 unchanged); its period is set with retention | §8.4; D56 |
| 2026-10-28 | — | `/v1/otel/token` limited to 120 tokens per person per hour | OTL-004 area; T19; D56 |
| 2026-10-28 | NC18 | The helper uses this server's OAuth and `/v1/otel/token`, not Entra directly (09 §10 G16) | §3, §8.4; D56 |
| 2026-10-28 | NC23 | All four release channels return the pinned version | CMP-004; T20; D56 |
| 2026-10-28 | NC25 | The client config sets `disable_version_checks` and `disable_auto_updates` to `false` explicitly | CMP-008; T20; D56 |
| 2026-10-29 | OQ1, NC28, NC85 | The identity sync supports org-level SAML, enterprise-level SAML and Enterprise Managed Users (Entra OIDC). `GITHUB_SAML_TOKEN` is a read-only classic PAT of a dedicated machine account (org or enterprise owner), in Key Vault with a one-year expiry and an alert 30 days before. The GitHub admin confirms the setup before the pilot | GH-035, GH-042, §10.3, OPS-016; 09 §10 G28; T27, T42, T43; D49, D57 |
| 2026-10-29 | NC29 | GitHub backfill on install: 540 days (18 months) | GH-025; D45, D57 |
| 2026-10-29 | NC30 | Missed webhooks: the sweep queues `repo_sync` for repos not fetched in 6 h, which re-scans the default branch from the last tip and re-imports the last 2 days of PR events | GH-043; T23, T24; D57 |
| 2026-10-29 | NC32 | `retention_enforce` deletes `webhook_deliveries` older than 14 days | GH-030; T41 |
| 2026-10-29 | NC34, NC69 | Adding an agent identity reclassifies matching `untracked` commits on the next sweep; removing one never demotes `bot` commits | ADM-003; T24, T40 |
| 2026-10-29 | NC35 | A late note does not change an `automation` commit | ATT-004, ATT-013; T24; D57 |
| 2026-10-29 | NC36 | `landed_at` for history landed by the first scan is the commit time of the default branch's first-parent commit that brought it in | ATT-002; 09 §10 G28; T24; D57 |
| 2026-10-29 | NC37 | Per-person coverage only through the per-person policy (09 §10 G4) | ATT-029; T31 |
| 2026-10-29 | NC38 | The first note for a source commit of a squash or rebase PR merged in the last 30 days (`late_note_reconcile_days`) re-queues `reconcile_merge` | REC-021; 09 §10 G28; T03, T24, T33, T40; D57 |
| 2026-10-29 | NC39 | A fast-forward merge is recorded as `rebase` with no new commits | REC-016; T33; D57 |
| 2026-10-29 | NC40 | Sandbox: 10-minute CLI timeout, 3 attempts, notes verification up to 120 s, worker pod CPU and memory limits, NetworkPolicy | REC-008; T33, T42; D57 |
| 2026-10-29 | OQ2, NC46 | Org default production provider `github_deployments`; admins set per-repo overrides during pilot onboarding and the pilot checklist records them | §14.4, OPS-016; D33, D58 |
| 2026-10-29 | NC47 | A repo is "configured" for production once its effective provider has produced a successful production deployment | PRD-011; T38; D58 |
| 2026-10-29 | NC45 | `reconcile_sync` on a push that extends the previous head queues `pr_snapshot` directly, with no sandbox and no wait for notes | REC-018; 09 §10 G29; T33; D58 |
| 2026-10-29 | NC44 | Reopening a closed PR deletes its `fact_pr_final` rows and clears its PR-level shares; the next close recomputes them | FUN-008; 09 §10 G29; T25, T34; D58 |
| 2026-10-29 | NC51 | The ClickHouse restore runbook also re-queues `pr_snapshot` and `pr_final` since the backup (or since install when no backup is usable) | FCT-013; T43; D58 |
| 2026-10-29 | NC54 | M12's denominator: AI lines of every commit with a note from the session, on any branch | MET-019; T35; D58 |
| 2026-10-29 | NC53 | SLOC comment lines by prefix (`//`, `#`, `--`, `/*`, `*`, `*/`, `<!--`), labelled an approximation | MET-005; T24; D58 |
| 2026-10-29 | NC63, NC82 | Dashboard p95: org overview ≤ 3 s, PR detail with cached attribution ≤ 2 s, on the I5 reference dataset | NFR-027; T35, T36, I5; D58 |
| 2026-10-29 | NC42, NC61 | Uncached PR attribution: 202 with a retry hint while `pr_attribution_render` runs | DSH-018; T36 |
| 2026-10-29 | NC55 | AI-share bands: exactly 25 % in 25–75 %, exactly 75 % in 75–100 % | MET-024; T35 |
| 2026-10-29 | NC60 | A parent team's page includes its sub-teams' data | §17; T37 |
| 2026-10-29 | NC43, NC48, NC49, NC50, NC52 | Confirmed as the task files and contracts define them (merged-PR render and 20,000-line limit; `POST /v1/deployments` shape; `is_deleted` tombstones; `updated_at` versions; `note_ranges` key) | §13.4, §14.4, §15.4; T04, T30, T36, T38 |
| 2026-10-29 | NC64 | With `per_person_views` on, managers see only people in the teams they belong to and those teams' sub-teams; admins see everyone; everyone sees their own data | PRV-005; 09 §10 G30; T12, T31, T35, I5; D59 |
| 2026-10-29 | NC65 | A team below `min_team_size` with no large-enough ancestor counts only in the org total. Admins change `min_team_size` in the web app (with a confirmation when lowering it) or through `PUT /v1/admin/settings/min_team_size` | PRV-009; T31, T35, T40; D59 |
| 2026-10-29 | NC68 | A client is stale after 3 days without an upload | ADM-013; 09 §10 G4; T31 |
| 2026-10-29 | OQ3, NC71 | Seat prices and the licence group are entered by an admin before the pilot, not recorded in the docs | §20.4, OPS-016; D44, D59 |
| 2026-10-29 | NC72 | Seat cost split equally across a person's teams, charged by whole months | §20.4; T39; D59 |
| 2026-10-29 | NC73 | `seat_costs[].licence_group_id` wins over `ENTRA_CLAUDE_LICENCE_GROUP_ID` | §20.4; T39; D59 |
| 2026-10-29 | NC67, NC70 | Already settled: team parents through `PUT /v1/admin/teams/{id}/parent` (09 §10 G13); production provider in D58 | ADM-014; §14.4 |
| 2026-10-29 | OQ4, NC15, NC31, NC76, G5 | Pilot retention: transcripts and review and comment bodies kept (`null`), raw upload copies 35 days, OTel quarantine 90 days, `gitai_events_raw` 400 days | RET-001, §21.4; D23, D42, D60 |
| 2026-10-29 | OQ5, NC9, NC77 | Erasure never changes notes or their ClickHouse copies | RET-008; T41; D60 |
| 2026-10-29 | NC78 | `leaver` mode only revokes credentials; `erasure` mode deletes or pseudonymises the person's rows | RET-007; T41, I5; D60 |
| 2026-10-29 | — | Leaver processing runs automatically `leaver_processing_days` (default 30; 1 to 60, or never) after Entra deactivation; admins set the value and start processing on demand in the web app and through the API | RET-012; 09 §10 G31; T03, T04, T10, T40, T41; D60 |
| 2026-10-29 | NC79 | A person's GitHub activity rows are kept for team metrics; `erasure` mode unlinks the GitHub account, `leaver` mode leaves it linked | RET-007; T41; D60 |
| 2026-10-29 | OQ8 | Egress goes through an Azure Firewall (Basic) whose policy allows only GitHub, Entra and Graph, Azure Monitor and AKS's required endpoints; AKS uses user-defined routing to it; third-party images are imported into ACR | NFR-018; 09 §10 G32; T42, T46, I6; D35, D61 |
| 2026-10-29 | OQ9, NC81 | ClickHouse restore RTO ≤ 4 h, measured in the I6 drill and extrapolated to 1 TB | NFR-010, OPS-008; 09 §10 G32; T43, I6; D61 |
| 2026-10-29 | NC80 | Ingest p95 under the load test: metrics upload < 1,000 ms, notes upload < 1,000 ms (100,000 notes per day in batches of 10), OTLP < 500 ms | NFR-003; 09 §10 G32; T44, I6; D61 |
| 2026-10-29 | NC83 | ClickHouse disk alert at 80 % | NFR-022, NFR-024; T42, T46; D61 |
| 2026-10-29 | NC84 | Infrastructure as code in both Bicep (T42) and Terraform (new task T46), checked against one resource inventory | OPS-005, OPS-019; 09 §10 G32; T42, T46, I6; D20, D61 |
| 2026-10-29 | NC88 | Ingress: Application Gateway for Containers with WAF (NGINX dropped) | §23; T42; D61 |
| 2026-10-29 | NC89 | In `prod` every variable without a default is required except `GITHUB_ENTERPRISE_SLUG`, `MIGRATE_DATABASE_URL`, the derived `CLICKHOUSE_PG_HOST` and `ENTRA_AUTHORITY_URL`, and the Blob pair (exactly one); startup names every missing variable in one error | PLT-013; 09 §10 G32; T03; D61 |
| 2026-10-29 | NC86, NC87 | Already settled or moved: production provider in D58; per-user OTel tokens tracked as VQ2 | §23.4 |
| 2026-10-30 | §26.3 | Every remaining proposed decision is decided as written, except D15 (multiple orgs under review) and the Phase 2 parts of D44 and D45; D13 and D43 confirmed | 02; Appendix C; D62 |
| 2026-10-30 | VQ2, NC19 | The api proxies OTLP by default (validates the per-user token, passes its identity to the collector); `OTEL_AUTHENTICATOR` switches it off | OTL-020, OTL-021; 09 §10 G33; T02, T03, T08, T18, T19, T42; D62 |
| 2026-10-30 | VQ9 | A late-note re-run is made not to see the earlier server note and uploads a new version; logging is the fallback | REC-021; T33; D62 |
| 2026-10-30 | NC56, NC57, NC58 | M25 size = additions + deletions; M28 hotfix by label or branch prefix (`hotfix_patterns`); M29 active engineer = an authored commit or PR event in the week | MET-030, MET-033, MET-034; 07; D62 |
| 2026-10-30 | NC17, NC26, NC27, NC33, NC59, NC74, NC75 | Moved to the Phase 2 list; NC20, NC41, NC62 point to VQ1, VQ4, VQ5 | §26.8 |
| 2026-10-30 | D15 | Multiple orgs per deployment: home org per person, repo-bound data to the repo's org, notes readable across orgs that own the commit, external contributors, settings layering with locks, Postgres row-level security, `org_remap`, org slug in web URLs, 1,000 engineers per deployment | §4.5 (ORG-001 to ORG-015); NFR-002, PLT-015, PLT-016; 09 §10 G34; T47; D63 |
| 2026-10-30 | D63 | Platform roles superuser, operator and analyst (optionally limited to some orgs); `PLATFORM_DATA_ACCESS` `full` by default, `none` at deploy time; platform dashboard covers every org | ORG-009, ORG-010, ORG-012; T47 |
| 2026-10-30 | D14, D22 | Org admins and platform superusers and analysts always see person-level data, audit-logged; `per_person_views` controls managers | PRV-003, PRV-005, PRV-008, TRN-004; D63 |
| 2026-10-30 | D41, D59 | Transcripts are readable by their owner, org admins and platform superusers (reads by others audit-logged); a manager's scope is the teams in `team_managers` and their sub-teams | TRN-004, PRV-005; 09 §10 G34 item 10; D63 |
| 2026-10-30 | IDN-004 (D63) | Manager role from Entra plus a manual override; the teams a manager covers from Entra group owners plus manual entries (UI and API) | IDN-040, IDN-041; T10, T40 |
| 2026-10-30 | §4 (D64) | Onboarding without directory sync: directory source per org (`entra` or `manual`), Entra optional; sign-in by any OIDC provider or email code per org (email codes can be refused for admins); invites by email, CSV and API; allowed domains with admin approval; manual teams; superusers by email | IDN-042 to IDN-047, ORG-016 to ORG-025; 09 §10 G35; T48; D64 |
| 2026-10-30 | §4 (D64) | Pending people can sign in but see nothing; their uploads are held for 7 days (500 MB quota), replayed on approval and deleted on rejection or expiry | ORG-020 to ORG-023; D64 |
| 2026-10-30 | Review | Cross-document consistency resolutions: principals and extractors, `SessionInfo`, dev-login body, jobs and audit with nullable org, raw key per org, notes fan-out across orgs, org-scoped admin views, platform OTel onboarding, manual seats, egress for SMTP and OIDC providers, orgs from other companies in scope, leaver trigger in manual orgs, platform overview tiles M01, M03 and M31 | 09 §10 G36 |
| 2026-10-30 | D65 | Leaver mode kept; `admin:settings` key scope; other companies' orgs confirmed; api egress open for sign-in from its own subnet with an in-app host allow-list; OTel onboarding stays a platform action; erasure by home-org admins is org-scoped, deployment-wide erasure is requested from a superuser; prompt exclusion uses the repo's org list | IDN-029, ING-011, NFR-018, RET-007; 09 §10 G37 |
| 2026-10-30 | D66 | Tests run without Azure or real integrations (egress proxy, mock GitHub and Entra, recorded telemetry); local kind profile with Envoy Gateway and Calico; optional OWASP CRS WAF check; no Lowkey Vault | OPS-020, OPS-021, OPS-022; 09 §10 G38; T49 |
| 2026-10-30 | Review | Final consistency resolutions: pending people on CLI routes, `ingest:replay` and `admin:settings` scopes, coded errors, `provider_id` in discover, token claims with slugs, bootstrap key without org, test database logins, event routing by kind, per-org leaver via `DELETE /v1/admin/memberships/{person_id}`, per-org schedules, small-team rule | IDN-016, IDN-029, IDN-030, IDN-033, IDN-035, IDN-043, ORG-007, ORG-017, RET-005, RET-006, RET-007, RET-012, PLT-008, NFR-018; 09 §10 G39 |
| 2026-10-30 | D67 | Gap analysis against Git AI for Teams: per-commit and per-PR cost and tokens, PR list with cost, unlanded spend, generated : production ratio, monthly budgets with alerts, CSV and bulk export, Cube SQL API for BI tools, custom-agent guide in MVP; model and workflow comparison, web blame and cloud-agent cost in Phase 2 | MET-047 to MET-052, DSH-029 to DSH-033, CST-011, CST-012, OPS-023; 07 M34–M39, M44; 09 §10 G40; T50 |
| 2026-10-30 | D68 | Hand-off files in `docs/handoffs/`, planning PRs for contract-changing answers (`docs/questions/`), reviews posted on PRs, run summaries at merge; PR #1 to #3 findings recorded (secret-scan placeholder values, workspace crates, Taskfile env files, CI gating, WAF image tag, Dockerfile ignore file, `EGRESS_PROFILE`, `E2E_BASE_URL`, healthchecks) | 09 §10 G42, G43; PLT-014; T01, T02, T09, T18, T35 |
| 2026-10-30 | D69 | T02 merges on Linux CI evidence and I1 runs its checks on macOS; Mailpit UI and Cube SQL reached on localhost through a `host-ports` forwarder | 09 §10 G44; T02, T35, I1 |
| 2026-10-31 | D70 | Agents ask questions and checkpoint approvals in their own session; the orchestrator merges contract-change planning PRs itself once docs lint and trace pass; tasks waiting for a person are asked about in the orchestrator window | 09 §10 G46; all tasks and checkpoints |
| 2026-10-31 | D71 | CI runs the build, lint, unit, integration and e2e jobs only for code changes; documentation and orchestrator changes run the docs lint and secret scan | 09 §10 G48; OPS-003; T01 |
| 2026-10-31 | D72 | Review notes from approving reviews are numbered, targeted and tracked in hand-offs until done or declined; polish round before merge, fix-up runs for merged tasks, contract notes to the owner | 09 §10 G52; all tasks and checkpoints |
| 2026-10-31 | D73 | PR evidence: Definition-of-done commands recorded with `orchestrator/bin/evidence`, standard checks evidenced by the CI jobs on the head commit, block checked by the orchestrator before review | 09 §10 G55; all tasks and checkpoints |
| 2026-10-31 | T04 question 1 | Views read by ClickHouse dictionaries run with their owner's rights (no `security_invoker`) and only the dictionary login may read them; every other view over org tables uses `security_invoker` | NFR-025; 09 §10 G49; T04, T35, T38 |

---

### 26.8 Phase 2 items
Designed when Phase 2 is planned; none blocks the MVP. The markers in their sections stay authoritative (NC74 has no inline marker; see §20.4).

| # | Section | Requirement | Question |
|---|---|---|---|
| NC17 | §8 | OTL-018 | the Copilot metrics import job, its table and its schedule. |
| NC26 | §10 | GH-040 | check run vs comment, and the exact summary format (F12). |
| NC27 | §10 | GH-041 | webhook endpoints, App or token model and identity linking for non-GitHub hosts (F14). |
| NC33 | §11 | ATT-032 | job names and payloads for line survival (not in 09 §6.2). |
| NC59 | §16 | open items | D45 comparison methods: matching keys and statistical output format. |
| NC74, VQ6 | §20 | open items | which Azure Cost Management meters and Azure Monitor metrics exist for Claude models on Foundry (D44 Foundry design). |
| NC75 | §20 | open items | how a Claude Code session using Foundry is identified (OTel attribute, model id or endpoint). |
| D67-P2a | §17 | (new) | comparing models and workflows on autonomy, efficiency and cost per merged PR ("workflow" to be defined). |
| D67-P2b | §17 | (new) | blame view for any file on the default branch in the web app (line → agent, model, prompt). |
| D67-P2c | §20 | (new) | cost of cloud and background agents (Codex Cloud, Devin, Copilot coding agent) where the vendor exposes it. |

## 27. Glossary
| Term | Definition |
|---|---|
| % AI (landed) | M01: AI lines ÷ all lines over landed commits in class `tracked` or `bot`. The headline number; always shown with coverage. |
| Active AI user | M40: a person with at least one agent session in the week. |
| Admin merge queue | Admin view of unresolved emails and GitHub logins that couldn't be linked to a person automatically. |
| Agent identity | An entry in the admin-editable list of agent or bot accounts (from upstream `agent_detection.rs` plus GitHub bot accounts) used to class commits as `bot`; entries with agent `automation` mark non-AI automation. |
| AI line | An added line covered by a `note_ranges` entry with an AI session in the commit's current note; for `bot` commits, every added line. |
| AI share (PR) | Landed AI lines ÷ landed lines of a PR; bands 0–25, 25–75 and 75–100 %. |
| Analyst | Platform role with the platform dashboard and read-only team and person data in its orgs; no transcripts or settings. |
| `api_base_url` | The single HTTPS origin the CLI is configured with; all CLI, OTel and webhook traffic reaches the server through it. |
| API-equivalent cost | M30: cost estimated at API list prices from OTel `cost.usage` (Claude Code) or git-ai TokenUsage (other agents). Never presented as spend. |
| Audit log | Record of per-person views, transcript reads by org admins and platform superusers, admin and platform actions (platform rows have no org), flag changes, API key lifecycle, join-request decisions, deletions of held uploads and erasure runs. |
| Automation commit | Class `automation`: no note, authored or committed by a known non-AI automation identity (Dependabot, Renovate, `github-actions[bot]`); excluded from % AI and coverage. |
| Backfill | Import of PRs, reviews, review comments and check runs for the last `github_backfill_days` (default 540, 18 months) on GitHub App install. |
| Bot commit | Class `bot`: no note, author, committer or GitHub-bot `Co-authored-by` trailer matches a known agent identity; all added lines count as AI. A note always takes precedence. |
| Bundle | A share bundle (`/api/bundles`); dormant in the client at the pinned commit. |
| CAS | Content-addressed storage endpoints (`/worker/cas/*`); implemented to contract, dormant in the client. |
| Checkpoint | git-ai event 4: per-file line counts recorded when an agent or human edits; `lines_added` is a delta since the previous checkpoint of that file. |
| Churn ratio | M12: gross agent output ÷ AI lines committed by the same sessions. |
| Client install | Record of a git-ai client (version, OS, last upload) used for coverage and health. |
| Commit class | Exactly one of `tracked`, `bot`, `pending`, `untracked`, `merge`, `automation` for each landed commit (`repo_commits.tracking`). |
| Committed event | git-ai event emitted at commit time with `ai_additions` and `ai_accepted`; skipped for merge commits, large commits and rewrites; diagnostic only (M06, M13). |
| Coverage | M03: (`tracked` + `bot`) ÷ (`tracked` + `bot` + `untracked`) landed commits. Below 80% a tile is marked "low coverage". |
| Default org | The org created from `ORG_ID` and `ORG_NAME`; new GitHub installations go there until a platform admin maps them. |
| Deployment default | A setting value set by a platform admin and used by every org that has no value of its own. |
| Device flow | OAuth 2.0 device authorisation used by `git-ai login`; the user approves the code on `/device`. |
| Directory source | Per org: `entra` (memberships, roles and teams from Entra) or `manual` (invites, join requests and admin-made teams) (D64). |
| Durable ingest | Writing each upload batch to Blob `raw/` before acknowledging it (D52). |
| Email code | A 6-digit sign-in code sent by email, valid for 10 minutes and usable once (D64). |
| Erasure | The `person_erasure` job: mode `leaver` revokes a person's credentials; mode `erasure` deletes or pseudonymises the person's rows across stores (D42, D60). |
| External contributor | A commit author without a membership in the repo's org; shown there as External (home org name) and counted in repo and org totals. |
| Facts sync | The `facts_sync` job copying Postgres GitHub activity, `repo_commits`, `note_sessions` and `note_ranges` into ClickHouse. |
| Funnel | The rejection funnel: stage 0 edit decisions, stage 1 gross agent output (churn, not rejection), stage 2 committed unedited, stage 3 review rejection (peak versus landed), stage 4 survival (P2). |
| Grace period | 24 h during which a landed commit without a note stays `pending` before becoming `untracked` (D24). |
| Gross agent output | M11: Σ checkpoint `lines_added` for AI agents, including rewrites of the agent's own output. |
| Held upload | An upload from a pending person, stored unprocessed under `raw/pending/`, released on approval and deleted on rejection or expiry (D64). |
| Home org | The one org per person that receives their CLI and OTel data when no repo decides otherwise (D63). |
| Install nonce | One-time value created by the web install page and exchanged by the install script for tokens (`git-ai exchange-nonce`). |
| Join request | Created when someone from an org's allowed email domain signs in without a membership; an org admin approves or rejects it (D64). |
| Landed | Reachable from the default branch, by full ancestry (D36). `landed_at` is the time of the push or merge that made it reachable. |
| Landed scan | Job listing every commit newly reachable from the default branch after a push and classifying it. |
| Licence group | Entra group whose members hold a Claude seat; used to allocate seat cost to teams. |
| Line | An added line in a commit's diff against its first parent (combined diff for merge commits), excluding git-ai's ignore patterns. |
| Lock | A mark on a deployment default that stops orgs overriding it. |
| Membership | A person's link to an org, with role `member`, `manager` or `admin`, from Entra or set by an admin. |
| Merge commit | Class `merge`: 2+ parents and no conflict-resolution lines; content-free. A merge commit with combined-diff lines is classed by its note. |
| Mirror | Bare clone of a GitHub repo held by the worker on a persistent volume. |
| Note | git-ai authorship note (`authorship/3.0.0`) for one commit, stored under the uploader's home org and readable by any org whose repos contain the commit (D63); all versions kept. |
| Note ranges | Parsed index of a note: file → line ranges → session. |
| OIDC provider | A sign-in provider (Entra, Okta, Google or another company's Entra) registered for the deployment and assigned to orgs (D64). |
| Operator | Platform role for setup and system health, without org data. |
| Org | A group of people, teams, settings and data inside one deployment, with its own admins; includes zero or more GitHub organizations (D63). |
| OTLP proxy | The api route in front of `/v1/otlp/*` that checks the per-user OTel token and passes identity and org to the collector (D62). |
| Peak (funnel) | Maximum AI lines per session across a PR's snapshots. |
| Pending commit | Class `pending`: no note yet, within the grace period. |
| Pending person | Someone whose only link to an org is a pending join request; can sign in and upload but sees nothing (D64). |
| Per-person views | Person-level filters and views. Org admins and platform superusers and analysts always see them (audit-logged); the org flag `per_person_views` (default off) controls managers (D63). |
| Personal analyze key | Self-service API key with scope `analyze:read`, bound to a person, expiring (default 90 days), shown once (D48). |
| Platform data access | `PLATFORM_DATA_ACCESS`: `full` (default) or `none`; with `none`, platform roles see no org data. |
| Platform role | A deployment-wide grant (superuser, operator or analyst) from an Entra group, `PLATFORM_SUPERUSER_EMAILS` or a superuser, optionally limited to some orgs (D63). |
| Production signal | The per-repo provider that says a commit is in production: `github_deployments`, `release_tag`, `branch` or `api` (D33). |
| Quarantine | ClickHouse database `otel_quarantine` holding unfiltered OTel from tools not yet onboarded; admin-only, 90-day TTL, never in Cube. |
| Raw archive | Blob container `raw` holding exact copies of upload batches (after prompt exclusion for metrics) for replay. |
| Reconciliation | Running the pinned `git-ai ci local merge` or `ci local sync` headlessly in the worker so attribution survives GitHub-side merges and rebases. |
| Repo alias | Mapping from another repo URL (fork, renamed repo) to the org repo (D53). |
| Review rejection | M14: Σ max(0, peak − landed) ÷ Σ peak per session per PR; a PR closed unmerged lands 0. |
| Seat | A Claude Code licence held by a person; seat cost is the admin-entered price × seat holders. |
| Server note | A note version written by the worker's reconciliation (source `server_reconcile`); wins over client versions for platform-created commits (D9). |
| Session | One agent session recorded by git-ai; `session_id` = `"s_" + sha256("claude:" + uuid)[0:14]` for Claude Code, with the raw UUID as `external_session_id`. |
| SessionEvent | git-ai metrics event 5: one redacted transcript line per event; the transcript store. |
| Snapshot (PR) | Per-session AI line counts at a PR head (`pr_snapshot`). |
| Superuser | Platform role with every platform action and org-admin rights in every org. |
| Sweep | Periodic job (every 15 minutes) catching missed webhooks and expiring pending commits. |
| Team manager | A person recorded in `team_managers` for a team, from the Entra team group's owners or set by an org admin (D63). |
| Tracked commit | Class `tracked`: has a git-ai note (including human-only commits). |
| Transcript | The SessionEvent lines of a session; readable only by its owner, org admins and platform superusers (reads by others audit-logged). |
| Untracked commit | Class `untracked`: no note after the grace period; never counted as human. |
| Upstream drift | Weekly CI job building upstream git-ai HEAD and running the contract tests; opens an issue on failure. |

---

## Appendix A. Source document map
| Document | Authoritative for |
|---|---|
| docs/README.md | Project summary, reading order, upstream pin |
| docs/01-features.md | Features F1–F18, rationale and phasing |
| docs/02-decisions.md | Decisions D1–D64 and their status |
| docs/03-architecture.md | Services, routing, key flows, security, Azure deployment, scale assumptions, repository layout |
| docs/04-data-model.md | Postgres, Blob, ClickHouse and Cube schemas |
| docs/05-client-api-contract.md | The stock CLI's wire contract; verified findings (§0 F1–F7); wins on wire format |
| docs/06-implementation-plan.md | Milestones M0–M8, milestone acceptance, Phase 2, test strategy, known risks, owner prerequisites |
| docs/07-metrics.md | Commit classes, line definitions, metrics M01–M43, impact questions Q1–Q5 |
| docs/08-build-plan.md | Task index and waves (implementation, not a spec source) |
| docs/09-build-contracts.md | Versions, ownership, store additions, HTTP surface, TypeScript interfaces, jobs, configuration, testing, definition of done; §10 amendments override |
| docs/reference/ | Upstream notes backend contract and Git AI Standard v3.0.0, verbatim |
| docs/legal/ | Brief for legal counsel; informative only |
| docs/tasks/ | Task files implementing this spec (not a spec source) |

## Appendix B. Feature index
| Feature | Phase | Spec sections |
|---|---|---|
| F1 Identity and auth | MVP | §4, §10 (GitHub login → person) |
| F2 Central notes store | MVP | §5 |
| F3 Prompt and transcript store | MVP | §7, §6, §18, §21 |
| F4 Server-side reconciliation | MVP | §12, §11 |
| F5 GitHub activity capture | MVP | §10, §11, §14, §15 |
| F6 git-ai event ingestion | MVP | §6, §17 |
| F7 Claude Code OTel ingestion | MVP (pipe); P2 (dashboards) | §8 |
| F8 Rejection funnel | MVP | §13, §16 |
| F9 Line survival on main | P2 | §16 (M15, M16) |
| F10 Web dashboard | MVP basic; P2 full | §17, §18 |
| F11 Admin and governance | MVP basic; P2 full | §19, §9, §21, §23 |
| F12 PR comments and checks | P2 | §10 (GH-002 permission, GH-040) |
| F13 Incident tracing | P2 | §7, §16 (not specified further) |
| F14 Other git hosts | P2 | §10 (GH-001, GH-041) |
| F15 Other agents' OTel | Capture MVP; onboarding P2 | §8, §19 |
| F16 Review and delivery analytics | Capture MVP; dashboards P2 | §10, §15, §16, §17 |
| F17 Azure Foundry API usage | P2 | §20 |
| F18 Agent and bot commits | MVP | §11, §19 |

## Appendix C. Decision index
| Decision | Topic | Status | Spec sections |
|---|---|---|---|
| D1 | Wire-compatible with the stock CLI | DECIDED (owner, 2026-10-30; D62) | §4, §5, §6, §9 |
| D2 | Scope = features in 01 | DECIDED | all |
| D3 | Claude Code OTel ingest in MVP | DECIDED | §8 |
| D4 | Line survival main quality metric; revert is a cause | DECIDED | §16 |
| D5 | Funnel including review rejection in MVP | DECIDED | §13 |
| D6 | Server is source of truth for notes | DECIDED (owner, 2026-10-30; D62) | §5 |
| D7 | Never reimplement rewrite logic | DECIDED (owner, 2026-10-30; D62) | §12, §25 |
| D8 | Notes keyed by (org_id, commit_sha) | DECIDED (owner, 2026-10-30; D62) | §5, §11 |
| D9 | Keep all note versions; server wins for platform commits | DECIDED (owner, 2026-10-30; D62) | §5, §12 |
| D10 | No note = untracked, never human | DECIDED (owner, 2026-10-30; D62) | §11, §16 |
| D11 | One cost source per agent; API-equivalent | DECIDED (owner, 2026-10-30; D62) | §16, §20 |
| D12 | OTel content flags off | DECIDED (owner, 2026-10-30; D62) | §7, §8, §9 |
| D13 | Traces for pilot group only | DECIDED (owner, 2026-10-30; D62) | §8, §23 |
| D14 | Team-level default; per-person behind flag | DECIDED | §17, §18 |
| D15 | Single org per deployment | SUPERSEDED by D63 | §3, §22, §24, §25 |
| D16 | Rust and Next.js stack, pinned crate (amended by D74: TypeScript server, pinned crate through the napi-rs addon) | DECIDED (owner, 2026-10-30; D62) | §3, §25 |
| D17 | Postgres, ClickHouse, Blob storage | DECIDED (owner, 2026-10-30; D62) | §3, §15 |
| D18 | Cube semantic layer | DECIDED (owner, 2026-10-30; D62) | §17 |
| D19 | Stock OTel Collector with bearer auth | DECIDED (owner, 2026-10-30; D62) | §8 |
| D20 | Azure deployment | DECIDED | §23 |
| D21 | GitHub only in MVP | DECIDED | §10 |
| D22 | Per-person views only after sign-off | DECIDED | §18 |
| D23 | Retention periods | DECIDED (owner, 2026-10-29; D60) | §21 |
| D24 | 24 h untracked grace period | DECIDED (owner, 2026-10-30; D62) | §11 |
| D25 | Server-side prompt exclusion | DECIDED (owner, 2026-10-30; D62) | §6, §7, §19 |
| D26 | `public_v1_*` Cube schema | DECIDED (owner, 2026-10-30; D62) | §17 |
| D27 | Reconciliation via `ci local merge`/`sync` | DECIDED (owner, 2026-10-30; D62) | §12 |
| D28 | MDM client rollout, HTTPS mandatory | DECIDED (owner, 2026-10-30; D62) | §4, §9, §23 |
| D29 | CAS and bundles to contract, low priority | DECIDED (owner, 2026-10-30; D62) | §7 |
| D30 | GitHub event capture scope | DECIDED (D62 for CI and deployments) | §10 |
| D31 | Identity: Entra email canonical; SAML for logins | DECIDED | §4, §10 |
| D32 | GitHub activity in Postgres, copied to ClickHouse | DECIDED (owner, 2026-10-30; D62) | §10, §15 |
| D33 | Pluggable production signal | DECIDED (owner, 2026-10-29; D58) | §14, §19 |
| D34 | Other OTel sources and quarantine | DECIDED (owner, 2026-10-30; D62) | §8, §19, §21 |
| D35 | Scale target 1,000 engineers | DECIDED | §22, §23 |
| D36 | Landed = full ancestry; `merge` class | DECIDED (owner, 2026-10-30; D62) | §11 |
| D37 | % AI from notes on landed commits | DECIDED (owner, 2026-10-30; D62) | §11, §16 |
| D38 | Tracking signal = note exists | DECIDED | §11 |
| D39 | Funnel stage 1 = gross agent output | DECIDED (owner, 2026-10-30; D62) | §13, §16 |
| D40 | Metrics dictionary is the contract | DECIDED (owner, 2026-10-30; D62) | §16, §17 |
| D41 | Per-person side doors closed | DECIDED (owner, 2026-10-30; D62) | §7, §17, §18 |
| D42 | Retention settings and erasure | DECIDED (owner, 2026-10-29; D60) | §21 |
| D43 | Agent, bot and automation commits | DECIDED (owner, 2026-10-30; D62) | §11, §19 |
| D44 | Cost model: seats + Foundry; API-equivalent labelling | DECIDED (seats, labelling); Foundry in Phase 2 | §20 |
| D45 | Impact questions; 18-month backfill | DECIDED (questions, backfill); methods in Phase 2 | §10, §16, §17 |
| D46 | All Cube sources in ClickHouse | DECIDED (owner, 2026-10-30; D62) | §15, §17 |
| D47 | Team hierarchy; small teams roll up | DECIDED (owner, 2026-10-30; D62) | §4, §18 |
| D48 | Personal analyze keys | DECIDED (owner, 2026-10-30; D62) | §4, §17 |
| D49 | SAML lookup at org and enterprise level, plus EMU | DECIDED (owner, 2026-10-29; D57) | §4, §10 |
| D50 | Client version control and drift job | DECIDED (owner, 2026-10-30; D62) | §9, §23 |
| D51 | Per-user OTel identity | DECIDED (owner, 2026-10-30; D62) | §4, §8 |
| D52 | Durable ingest to Blob `raw/` | DECIDED (owner, 2026-10-30; D62) | §6, §22, §23, §24 |
| D53 | Repo aliases for forks | DECIDED (owner, 2026-10-30; D62) | §10, §19 |
| D54 | Identity and sign-in settings (amended by D64 for manual orgs) | DECIDED (owner, 2026-10-28) | §4 |
| D55 | Ingest settings | DECIDED (owner, 2026-10-28) | §5, §6, §19 |
| D56 | OTel and client distribution | DECIDED (owner, 2026-10-28) | §8, §9 |
| D57 | GitHub, attribution and reconciliation settings | DECIDED (owner, 2026-10-29) | §10, §11, §12 |
| D58 | Funnel, production, facts and dashboards | DECIDED (owner, 2026-10-29) | §13 to §17, §22 |
| D59 | Privacy, admin and cost (manager scope amended by D63) | DECIDED (owner, 2026-10-29) | §18, §19, §20 |
| D60 | Retention and erasure (leaver trigger amended by D64) | DECIDED (owner, 2026-10-29) | §21 |
| D61 | NFR and operations (egress amended by 09 §10 G36) | DECIDED (owner, 2026-10-29) | §22, §23, §24 |
| D62 | Cross-cutting: proposed decisions confirmed; OTLP proxy; late notes; Phase 2 metric definitions | DECIDED (owner, 2026-10-30) | §8, §12, §16, §26 |
| D63 | Multiple orgs per deployment (replaces D15) | DECIDED (owner, 2026-10-30) | §4.5, §18, §22, §24, §25 |
| D64 | Onboarding without directory sync | DECIDED (owner, 2026-10-30) | §4, §4.5 |
| D65 | Owner answers after the consistency review | DECIDED (owner, 2026-10-30) | §4, §6, §21, §22 |
| D66 | Local and Azure-free testing | DECIDED (owner, 2026-10-30) | §23 |
| D67 | Cost accounting, budgets, export and BI access | DECIDED (owner, 2026-10-30) | §16, §17, §20, §23 |
| D68 | Build feedback loop: hand-off files, planning PRs for contract answers, review comments, run summaries | DECIDED (owner, 2026-10-30) | §23, §24 |
| D69 | T02 questions: macOS run in I1; host ports through a forwarder | DECIDED (owner, 2026-10-30) | §23 |
| D70 | Asking the owner in the agent's session; planning PRs merged by the orchestrator | DECIDED (owner, 2026-10-31) | §23 |
| D71 | CI only builds for code changes | DECIDED (owner, 2026-10-31) | §23 |
| D72 | Review notes tracked until acted on | DECIDED (owner, 2026-10-31) | §23 |
| D73 | PR evidence recorded by a tool and by CI, not pasted | DECIDED (owner, 2026-10-31) | §23 |
