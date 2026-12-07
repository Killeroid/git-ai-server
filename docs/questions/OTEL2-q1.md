# OTEL2-q1: SPECS.md and the OTel contracts still name `vcs.repository.url.full` and `app.version`

**Needs:** a planning-side amendment (OTEL2 may not edit SPECS.md or 09).

**Conflict:** SPECS.md (the requirement that begins "When any component resolves a `repo_url` (from git-ai events or OTel `vcs.repository.url.full`)", line 1971 on 2026-12-04) and `tests/fixtures/otel/NAMES.md` (synthetic) assume an OTel repository attribute. The real Claude Code 2.1.331 recording has none, on any metric, log event or span (docs/otel-recording-findings.md, difference 1). `app.version` is likewise not a data-point attribute: the app version is the resource attribute `service.version`.

**What OTEL2 did (unambiguous part):** removed `app.version`, `terminal.type` and `vcs.repository.url.full` from `deploy/otel-collector/allowlist.json`, the collector config and the scrub views (migration 1811), kept `service.version` as a resource attribute, and made the fact views write `repo_url = ''` (migration 1812). The column stays (a column is never dropped). OTel facts reach a repo only through `session_id` (OTL-017, `note_sessions.session_key`).

**Proposed amendments (for the orchestrator):**
1. SPECS.md: GH-014 (the `repo_url` resolution requirement): drop "or OTel `vcs.repository.url.full`" (the case-insensitive URL-key rule stays for git-ai events). OTL-017 (session join keys, "and on repo by `vcs.repository.url.full`"): the repo join goes through the session (`session.id` to `note_sessions.session_key` to the commit's repo), not through an OTel attribute.
   Also docs/07-metrics.md: every repo-grouped cost view (M30 by repo; M35 and M36 "by repo" for Claude Code) must take the repo from the session join, never from `fact_cc_cost.repo_url`.
2. 09 section 3.4 (with OTEL1-q1): `fact_edit_decisions.repo_url` and `fact_cc_cost.repo_url` are always empty for Claude Code; joins to repos use `session_id`.
3. T35 (Cube) and T50 (cost): join OTel facts to repos through the session key only; never group by `repo_url` of these facts.

**Open (not decided here):** `claude_code.lines_of_code.count` (`type` added or removed, `model`) is stored in `otel_metrics_sum` but no fact view reads it, because no metric in docs/07-metrics.md needs it. If a lines-of-code metric is wanted, a later task adds a fact view (with `DEFINER = CURRENT_USER SQL SECURITY DEFINER`, TS27 rule b).
