# 07 — Metrics dictionary and impact questions

**This file is the contract for every number the product shows (D40).** A Cube measure, dashboard tile or API field must implement a metric defined here, with the same formula and source. If a metric isn't here, add it here first.

## 1. Building blocks

### 1.1 Commit classes
Every commit on the default branch has exactly one class (`repo_commits.tracking`, D36–D38, D43):

| Class | Meaning | Counted in % AI? | Counted in coverage? |
|---|---|---|---|
| `tracked` | Has a git-ai note. git-ai writes a note for **every** commit it sees, including human-only commits (05 §0 F7). | yes | yes, as covered |
| `bot` | No note, but author or committer is a known agent or bot identity (D43). All its added lines count as AI, agent = the bot. | yes | yes, as covered |
| `pending` | No note yet, inside the grace period (24h). | no | no (shown separately) |
| `untracked` | No note after the grace period: git-ai wasn't running. **Never counted as human** (D10). | no | yes, as not covered |
| `merge` | A merge commit (2+ parents) with no conflict-resolution lines. Content-free: its lines are counted on the commits it merged. | no | no |
| `automation` | No note, and author or committer is a known **non-AI** automation identity (Dependabot, Renovate, `github-actions[bot]`). | no | no |

A merge commit whose combined diff (`git diff --cc`) has lines (conflict resolution) is classed by its note like any other commit, and only those combined-diff lines count.

### 1.2 Lines
- **Line** = an added line in the commit's diff against its first parent (combined diff for merge commits), excluding files matched by git-ai's effective ignore patterns (lockfiles, generated files; the same list git-ai uses for stats).
- **AI line** = a line covered by a `note_ranges` entry with an AI session in the commit's current note. Everything else in a `tracked` commit is human.
- SLOC variants (non-blank, non-comment) exist for every line metric; the default is lines.
- Each line is counted once, on the commit that landed it on the default branch: originals for merge-commit PRs, the squash commit for squash merges, the rewritten commits for rebase merges.

### 1.3 Landed
A commit is **landed** when it becomes reachable from the default branch (full ancestry, not first-parent only; D36). `landed_at` = the time of the push or merge that made it reachable.

### 1.4 Grain and privacy
- Every metric can be cut by repo, team, agent, model and landing week.
- Person-level cuts follow D14/D22 as amended by D63: org admins and platform superusers and analysts always see them (audit-logged); managers only while `per_person_views` is on, for the teams they manage; members only themselves. `/me` always shows the caller's own values.
- Every metric is computed within one org. Repo-bound metrics belong to the repo's org; external contributors count in it (D63). The platform overview shows M01, M03 and M31 per org (09 §10 G36 item 18).

## 2. Metric definitions

### 2.1 AI share and coverage (MVP)
| ID | Metric | Formula | Source |
|---|---|---|---|
| M01 | **% AI (landed)**, the headline | AI lines ÷ all lines, over landed commits in class `tracked` or `bot` | `fact_landed_attribution` |
| M02 | Landed AI lines | Σ AI lines over landed `tracked` + `bot` commits | `fact_landed_attribution` |
| M03 | **Coverage (commits)** | (`tracked` + `bot`) ÷ (`tracked` + `bot` + `untracked`), landed commits | `repo_commits` (synced to ClickHouse, D46) |
| M04 | Coverage (lines) | lines in `tracked` + `bot` commits ÷ lines in `tracked` + `bot` + `untracked` commits | `fact_landed_attribution` |
| M05 | Agent-authored commit share | `bot` commits ÷ (`tracked` + `bot`) landed commits | `repo_commits` |
| M06 | % AI at commit time | Σ `ai_additions` ÷ (Σ `ai_additions` + Σ `human_additions`) from Committed events. **Not the headline:** Committed is skipped for merge commits, large commits (≥ 1000 hunks or ≥ 6000 added lines) and amends/rebases (05 §0 F7). Show only as a diagnostic. | `fact_committed` |

Every % AI tile shows M03 next to it. Below 80% coverage the tile is marked "low coverage".

### 2.2 Rejection funnel (MVP; D39)
| ID | Stage | Metric | Formula | Source |
|---|---|---|---|---|
| M10 | 0 | **Edit acceptance** | accepted ÷ (accepted + rejected) edit decisions. Claude Code only. This is direct human rejection. | `fact_edit_decisions` |
| M11 | 1 | Gross agent output | Σ `lines_added` over checkpoints with `kind = ai_agent`. Includes the agent rewriting its own output; **not a rejection measure**. | `fact_checkpoint` |
| M12 | 1 | Agent churn ratio | M11 ÷ AI lines committed by the same sessions | `fact_checkpoint`, `fact_landed_attribution` + PR-branch notes |
| M13 | 2 | Committed unedited | Σ `ai_accepted` ÷ Σ `ai_additions` (commits where Committed was emitted; show its coverage) | `fact_committed` |
| M14 | 3 | **Review rejection** | Σ max(0, peak − landed) ÷ Σ peak, per session per PR. A PR closed unmerged lands 0. | `fact_pr_final` |
| M15 | 4 | Survival at 7 / 30 / 90 days (P2) | AI lines still present at h days ÷ AI lines landed, by landing week; same for human lines | `fact_line_birth`, `fact_line_death` |
| M16 | 4 | Revert rate (P2) | lines whose death cause = `revert` ÷ lines landed | `fact_line_death` |

### 2.3 Review and delivery (capture MVP, dashboards P2; F16)
A PR's **AI share** = landed AI lines ÷ landed lines of the PR (M01 restricted to the PR). Bands: 0–25 / 25–75 / 75–100 %.

| ID | Metric | Formula | Source |
|---|---|---|---|
| M20 | PR cycle time | `merged_at − first_commit_at`, median and p90 | `fact_pr` |
| M21 | Time to first review | `first_review_at − ready_for_review_at` (or `opened_at` if never draft) | `fact_pr` |
| M22 | Review rounds | count of `changes_requested` reviews + 1 | `fact_pr_review` |
| M23 | Review comments per 100 lines | review comments ÷ landed lines × 100 | `fact_pr_review_comment`, `fact_pr` |
| M24 | Comments on AI vs human lines | comments with `target_kind = ai` ÷ AI lines vs the same for human | `fact_pr_review_comment` |
| M25 | Rubber-stamp rate | PRs approved with zero review comments ÷ PRs approved, for PRs ≥ 200 changed lines (additions + deletions, D62) | `fact_pr`, `fact_pr_review` |
| M26 | CI failure rate | check runs with conclusion `failure` ÷ completed check runs, per PR head | `fact_check_run` |
| M27 | Lead time to production | `in_production_at − merged_at` (D33; "not configured" if no provider) | `fact_deployment`, `repo_commits` |
| M28 | Change-failure rate | production deployments followed within 7 days by a revert or hotfix PR ÷ production deployments; a hotfix PR has a label or head-branch prefix from setting `hotfix_patterns` (default `hotfix`, `hotfix/`), a revert PR contains a revert commit (D62) | `fact_deployment`, `fact_pr` |
| M29 | Throughput | merged PRs per active engineer-week, team level only; an active engineer has at least one authored commit or PR event (opened, reviewed, merged) in the week (D62) | `fact_pr`, team membership |

### 2.4 Cost (D44)
| ID | Metric | Formula | Source |
|---|---|---|---|
| M30 | **API-equivalent cost** | Claude Code: Σ OTel `cost.usage`. Other agents: Σ `est_cost_micro_usd` from TokenUsage. Always labelled "API-equivalent", never "spend". | `fact_cc_cost`, `fact_token_usage` |
| M31 | Seat cost (allocated) | monthly seat price × seat holders, allocated to teams by membership of the licence group | settings `seat_costs`; `seat_assignments` (Entra licence group for `entra` orgs, or manual entries, D64); seats charged to the person's home org |
| M32 | Foundry API spend (P2, F17) | Azure Cost Management actual cost for Claude models on Foundry, by subscription, resource group or tag | `fact_foundry_cost` |
| M33 | Cost per landed AI line | (M31 + M32 for developer-tool use) ÷ M02, team level | derived |
| M34 | Cost per commit (allocated) | Σ allocated session cost for the commit (09 §10 G40 item 2); API-equivalent | `fact_commit_cost` |
| M35 | Cost and tokens per PR | Σ M34 and tokens over the PR's commits, with the sessions behind it | `fact_commit_cost` |
| M36 | Average cost per merged PR | Σ M35 over merged PRs ÷ merged PRs, by repo, team, agent and model | `fact_commit_cost`, `fact_pr` |
| M37 | Average tokens per merged PR | as M36, for tokens | `fact_commit_cost`, `fact_pr` |
| M38 | Unlanded spend share | cost of sessions older than `unlanded_settle_days` with no AI lines in any landed commit ÷ cost of all those sessions | `fact_session_cost`, `fact_landed_attribution` |
| M39 | Generated : production ratio | M11 ÷ AI lines in production (AI lines landed where no production provider is configured, labelled so); by repo, team and model | `fact_checkpoint`, `fact_landed_attribution`, `repo_commits` |
| M44 | Spend against budget | calendar-month M30 for the scope ÷ the scope's `budgets.monthly_usd` (org, team or person) | `fact_session_cost`, `budgets` |

### 2.5 Adoption and behaviour (team level)
| ID | Metric | Formula | Source |
|---|---|---|---|
| M40 | Active AI users | distinct people with ≥ 1 agent session in the week ÷ team size | `note_sessions`, `fact_active_time` |
| M41 | Active time | Σ OTel active time (user and CLI) | `fact_active_time` |
| M42 | Sessions with no code | sessions with no AI lines in any note ÷ sessions | `fact_active_time`, `note_sessions` |
| M43 | Team adoption week | first week with M40 ≥ 50%, held for 4 consecutive weeks | derived from M40 |

## 3. Impact questions (D45)
These are the questions leadership is expected to ask (**DECIDED**, confirmed by the owner 2026-10-28). Each maps to metrics and a comparison method. The system reports **associations, not causal effects**, and says so on every impact view.

| # | Question | Metrics | Comparison |
|---|---|---|---|
| Q1 | How much of the code we ship is written by AI, and is it growing? | M01, M02, M03, M05, M40 | Trend by week, by team and repo. Always with coverage. |
| Q2 | Is AI-written code as durable as human-written code? | M15, M16, M14 | AI vs human lines landing in the **same repo and week**; survival curves side by side. |
| Q3 | Are we shipping faster since adopting AI? | M20, M21, M27, M29 | Each team against its **own baseline before its adoption week** (M43), using 18 months of backfilled GitHub history. Teams adopt at different times, so compare adopting teams against not-yet-adopted teams in the same period (staggered difference-in-differences). |
| Q4 | Does AI shift the cost of review and CI? | M22, M23, M24, M25, M26 | PRs **matched on size, repo and file type**, compared across AI-share bands. Never raw AI-vs-human PR averages (AI-heavy PRs skew towards tests and boilerplate). |
| Q5 | What do we spend, and what do we get for it? | M31, M32, M30, M33, M02, M15 | Cost per team against landed and surviving AI lines, monthly. API-equivalent cost shown separately from actual spend. |

Baseline requirement: GitHub backfill of 18 months (`github_backfill_days = 540`, D45) so Q3 has pre-adoption data. git-ai and OTel data can't be backfilled, so Q2 and Q5 start at rollout.
