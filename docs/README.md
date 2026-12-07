# git-ai Teams Server (rebuild)

A self-hostable server that adds **team-wide AI code attribution** to the open-source
[git-ai](https://github.com/git-ai-project/git-ai) CLI. It replaces the discontinued
"Git AI for Teams" cloud.

The CLI records which lines AI agents wrote and keeps that attribution accurate
through git rewrites (rebase, amend, cherry-pick, stash, reset). This server adds:

1. **Shared store**: authorship notes, prompts and usage events from every developer go to one place.
2. **Reconciliation**: attribution is kept through rewrites that no developer machine sees (squash or rebase merges done in the git host's web UI), and the server handles late, missing or conflicting notes.
3. **Analytics**: % AI code, cost, a rejection funnel, line survival, review and delivery metrics, and agent usage from OpenTelemetry (Claude Code first, other tools as onboarded), broken down by PR, repo and team (per-person views built but disabled).

**Main constraint:** the stock `git-ai` CLI must work unmodified. The server implements
the HTTP contract the CLI already speaks. The CLI is pointed at the server through its config.

To start the build with coding agents, read [../START-HERE.md](../START-HERE.md) (this folder is the TypeScript edition) and [kickoff.md](kickoff.md): setup, the prompt for each task, wave order and PR review.

## Reading order (for the implementing agent)

Start with [../SPECS.md](../SPECS.md) (what the system must do: every requirement with an ID, EARS wording and testable acceptance criteria) and [../AGENTS.md](../AGENTS.md) (how coding agents work in this repo; [agent-guide.md](agent-guide.md) has the detail). The Rust-era build is kept for reference in [../reference-rust-build/](../reference-rust-build/) (hand-offs of the tasks already built in Rust). The documents below are the sources SPECS.md was generated from and the detailed design behind it.

| Doc | Contents |
|---|---|
| [01-features.md](01-features.md) | Features, why each is needed, how it works, and its phase |
| [02-decisions.md](02-decisions.md) | Decision log: what is decided, what is proposed, what is open |
| [03-architecture.md](03-architecture.md) | Services, data flows, reconciliation and line-tracking pipelines |
| [04-data-model.md](04-data-model.md) | Postgres, ClickHouse and object-storage schemas |
| [05-client-api-contract.md](05-client-api-contract.md) | Wire contract of the stock CLI, extracted from its source. **Source of truth for compatibility.** |
| [06-implementation-plan.md](06-implementation-plan.md) | Milestones, acceptance criteria and test strategy |
| [07-metrics.md](07-metrics.md) | Metrics dictionary (every formula and source) and the impact questions. **Contract for every number shown.** |
| [08-build-plan.md](08-build-plan.md) | The build broken into 50 tasks and 6 integration checkpoints for coding agents, with dependencies, waves and integration checkpoints. Task files are in [tasks/](tasks/); [tasks/TRACEABILITY.md](tasks/TRACEABILITY.md) maps every SPECS.md requirement to the tasks that implement it and the checkpoints that verify it. |
| [09-build-contracts.md](09-build-contracts.md) | Interfaces (TypeScript), ownership and conventions every build task codes against; §10.8 records the TypeScript port |
| [legal/](legal/) | Brief for legal counsel on what is collected per person. Not part of the spec. |
| [reference/](reference/) | Upstream specs, copied verbatim: notes backend contract, Git AI Standard v3.0.0 |
| [diagrams/](diagrams/) | PNG exports of every Mermaid diagram, `render.py` to regenerate them (the Markdown is the source), `lint.py` to check the Markdown renders, and `trace.py` to regenerate the traceability matrix (`--check` fails on uncovered MVP requirements) |

## Upstream reference
- CLI repo: https://github.com/git-ai-project/git-ai (Apache-2.0)
- Analysed at the upstream commit pinned when the docs were written (2026-10-20), a non-release commit of crate 1.7.6.
  The pin is now the release v1.7.7, commit `cb36be43183841dfb378921eeb167469732667ce` (09 §10.8 TS23); the wire contract was
  re-checked against it by task PIN1 (`docs/handoffs/PIN1.md`). Re-run the contract extraction before upgrading again.
- Claude Code telemetry docs: https://code.claude.com/docs/en/monitoring-usage.md

## Status
Planning complete for the MVP. Nothing is implemented. Items marked **UNVERIFIED** must be resolved at the milestone that depends on them (see 06).

Key decisions: Azure (AKS) deployment, GitHub only, one or more orgs per deployment with platform roles (D63), sign-in through any OIDC provider or an email code with Entra optional (D64), team-level dashboards with per-person views for managers built but disabled until sign-off (org admins see person-level data, audit-logged), pluggable production signal (provider to validate before M7), and OTel from any AI tool kept from day one (unvetted tools quarantined). % AI comes from notes on landed commits (full ancestry, merge commits excluded), agent/bot commits count as AI, and cost separates seat and Foundry spend from API-equivalent estimates. See 02 and 07.
