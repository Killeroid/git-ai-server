# Build status (planning side)

**Read this first when resuming the build in a new session**, then `docs/agent-starter.md` (how agents are run and reviewed), `docs/dev-environment.md` (what is installed) and the newest rows of 09 section 10.8 (TS14 and later). Update this file in the same planning commit as every merge. The task list and waves are in `docs/08-build-plan.md`; this file only records state.

Last updated: 2026-12-03 (wave 5 complete). Repo: `Killeroid/git-ai-server` (public, SHA-1), branch `main`. All commits are authored by `Killeroid` (repo-local git config; see `docs/agent-starter.md`).

## How to resume
1. `git log --oneline --merges | head -20` shows what is merged (`Merge Txx-...` commits). `git worktree list` and `git branch --list 'task/*'` show unmerged branches. `ls docs/handoffs` shows which tasks have hand-offs.
2. Open follow-ups for a task: `grep -n "Txx" docs/handoffs/*.md` and `ls docs/questions`.
3. Run the pre-dispatch checks in `docs/agent-starter.md` for the next task, fill its starter prompt, dispatch (max 4 agents, Sonnet except T06, T33 and T24 which are Opus), run `docs/agent-gates.sh`, send it to an independent read-only reviewer for the interface-setting tasks, apply the review fixes through the same agent, ask the owner, merge `--no-ff`.
4. Docker rule (TS22): `export STACK_ID=<task id>` for all Docker work in a worktree: your own isolated stack, no lock. The old lock (absolute path `<repo>/.git/docker.lock`) is only for the default stack (STACK_ID unset). Never run `task stack:down` without STACK_ID in a worktree.

## Task state
Legend: **merged** = on `main`; **verified** = all gates and the independent review passed, waiting for the owner's merge approval; **todo** = not started.

| Task | State | Notes |
|---|---|---|
| T01 repo scaffold, CI | merged | CI runs on GitHub; macos-14 dropped from the matrix (TS18) |
| T02 dev stack | merged | `mkcert -install` done by the owner |
| T03 core library | merged | |
| T04 schemas, migration runner | merged | |
| T06 native addon, compat | merged | linux builds verified in CI |
| T07 gitops | merged | |
| T05 job queue, worker | merged | 33 kinds; races found by review fixed |
| T08 api skeleton | merged | includes fix-up T04F1 (cross-database login lock) |
| T42 Azure infra, Helm | merged | needs CI with the pinned Helm 3.16.3 and Bicep 0.30.23 |
| T09 e2e harness | merged | full `task test:e2e` green (31 passed, 2 skipped: T11, T18/T19) |
| T10 web login, identity | merged | security review fixed (R1 to R10) |
| T22 GitHub App, webhooks | merged | review fixed (R1 to R10) |
| T12, T18, T25 | merged | wave 5 batch 1 |
| T13 web shell | merged | wave 6; security headers, PROD_BUILD guard (TS25) |
| T16 metrics ingest | merged | wave 6; same-org routing, linear exclusion glob (TS25) |
| T19 OTel tokens, helper | merged | wave 6; rotation refuses retired kid (TS25) |
| T14 notes API | merged | wave 6; approved 1402, helper functions, ORG-005 (TS25) |
| T15 raw replay | merged | wave 7; replay re-applies exclusion without re-archiving (TS26) |
| T17 transcripts | merged | wave 7; session ownership rule (TS26); T35 and T41 follow-ups |
| T26 GitHub backfill | merged | wave 6; planned retries on the job runtime (TS26) |
| T24 landed attribution | merged | pushed in wave 7; TS26 rulings recorded |
| SEC1 audit_log append-only, quota_exceeded | merged | TS27 |
| CHU1 least-privilege ClickHouse users | merged | migration 1810, TS27 |
| OTEL1 per-point dedupe key | merged | migrations 1806-1808, TS27 |
| OTEL2 real-recording alignment | merged | migrations 1811-1812, TS28; T26 equivalence e2e is flaky under full load |
| T31 coverage API | merged | wave 8; index 3101 unmeasured at 1M rows (EXPLAIN at I3); 09 4.4 text stale, G4 governs |
| T28 comment attribution | merged | wave 8; LEFT comments blame the base side; T26 equivalence test strengthened |
| T29 production marking | merged | wave 8; migration 2901 (incl. in_production_deployment_id); PRD-002 follow-up for T25 |
| T44 drift workflow, load tests | merged | tooling only: k6 run, actionlint, manual workflow run and live check_results.py are unverified (I6) |
| T21 CAS bundles | merged | hand-written RFC 8785 canonicalJson until canonicalize is in the lockfile; single owner per hash (second uploader cannot read): contract gap for TS29; hash-existence oracle (forbidden vs not_found) accepted as specified |
| T33 merge reconciliation | merged | wave 8, Opus; sandboxed git-ai CLI; Dockerfile sandboxes dir (T02 file, approved); T42: per-pod emptyDir for sandboxes and writable /tmp; proxy vars and a sandbox-only key need amendments before I4 |
| T41 retention and erasure | merged | wave 8; erases CAS and bundles (T21), quarantine, GitHub logins; people.home_org_id is a follow-up decision; T47/T48 e2e skips pending |
| T43 backup and runbooks | merged | wave 9; backup CronJobs render only when backup.credentialsReady is true (T42 fix-up adds the gitai_backup user and secret, then flips it); `task test:e2e:drill` runs the restore drill (default e2e deselects it); staging drill, cluster steps and image tags unverified (I6) |
| T45 rollout kit | merged | wave 9; macOS, PowerShell, WSL and the real devcontainer CLI unverified; render.py shared-token cap raised to 2048 (T45-q1); verify.sh --e2e is opt-in |
| T46 Terraform | merged | wave 9; terraform fmt, init, validate and tflint pass (relaxed version pin on 1.17.3); plan and apply never run; first-plan checklist in the hand-off; WAF body size and rate limit, k8s 1.31 support are owner decisions |
| T49 local Kubernetes (kind) | merged | wave 9; `task kind:up` and `kind:smoke` ran for real on kind 0.33.0 (26 passed, 5 xfail(strict) = chart defects); run `uv run pytest tests/kind` only after `task kind:up` (a missing cluster is an error by design) |
| T42F1 chart and infra fix-up | merged | worker sandboxes volume, extraCaCerts, Cube memory driver, /healthz route, narrow ClickHouse grants, gitai_backup user; kind smoke 35 passed; TS29 |
| T34 PR snapshots, funnel | merged | ai_share_peak = peak / max(peak, last snapshot): ruling needed (T34-q1); waits bounded under max_attempts 10; 3401 migrations; M14 view |
| T38 production providers | merged | linear glob matcher; POST /v1/deployments needs deployments:write; view 3801; follow-ups: T25 could check effectiveProvider first, T40 must await productionConfig.validate |
| I1 integration checkpoint | merged | 38 I1 tests pass 3x; route audit 135 routes, 84 still 501 (T35, T36, T38 one, T40, T47, T48, T50); IDN-029 and PLT-012 partial until T35; whole e2e after merge: 224 passed 6 skipped |
| T50 cost accounting | merged | squash and rebase originals leave the denominator when a landed commit carries the session; at-most-once budget alerts; q1 to q3 pending rulings; cost cubes M34 to M39, M44 still to add to T35 |
| T32 benchmark | merged | stand-in report only (offline, marked); the largest-repo run is open for I4 |
| T35 Cube models | merged | privacy fixes after two reviews (scope_team_id filter-only, Funnel.session_id, transcript audit); q4 owner decision on session_id; Azure needs a TLS sidecar for the Cube SQL API and dictGet for cube_ro |
| T39 seat and Foundry cost | merged | cost cubes M34 to M39 and M44 still unowned (T39-q1): follow-up task before T37; T41 must erase fact_seat_cost and fact_session_cost per person; M32 0 or null means not connected |
| T36 dashboard API | merged | author field on PR list follows 09 G40 item 5 (T36-q2); per-PR cost visible to members (owner decision); whole-suite failure traced to the cached stack.admin session, fixed in tests |
| I2 telemetry checkpoint | merged | 24 I2 tests, 3 clean runs; pending OTLP test skipped until T48 (strict skip); session.id equals external_session_id rests on the recording, live capture left for I6 |
| T36F1 PR cost privacy | merged | PR cost, tokens, agents, models and the session agent and model are null unless every author and every session owner is visible (all or nothing); per-line attribution detail unchanged pending T36F1-q1 (owner) |
| T35F1 cost cubes | merged | M30, M34 to M39 cubes; cross-org notes in cost_allocation (790 ms for 5,000 commits); Cube hidden-member and time-grain guard; commit_sha treated as person-level pending T35F1-q2 (owner); older cubes' time dimensions (Commits.landed_week, Cost.day, Sessions.week, ...) still need the day-granularity rule |
| T40 admin API and pages | merged | 09 TS30 adds GET /v1/admin/teams; 4 e2e tests skipped until T47 (directory sync, otel routes); kysely `sql` re-exported from core (ask-first, kept) |
| T47 platform admin | merged | 29 platform routes, org_remap, platform_rollup, reencrypt-secrets; OWNER open: T47-q5 (operator org limits), q6 (OTel content-word list gaps); 2 T40 sync tests skip until mock-entra serves group owners (T47-q4) |
| T37 web dashboard | merged | 8 pages plus /prs list; inline SVG charts (recharts not installed, needs approval); not run against real Cube, p95 load left for I5; follow-ups: T36 PrListItem coverage and merge_method, T35 un-grained Funnel.week, T13 nav link to /prs |
| T48 onboarding without sync | merged | email codes (HMAC), invites, CSV, join requests, held uploads; nodemailer in core; email domain claims need platform approval (09 TS31, migration 4801); OWNER open: T48-q2 (Retry-After, per-client limit), q3 (manual-team listing, org read), q5 (trustProxy) |
| T23 repo sync, mirrors | merged | includes additive T07F1 gitops change (token via env, abort signal) |
| T27 identity linking | merged | ambiguity and inactive-person rules to ratify (TS24) |
| T30 facts sync | merged | ClickHouse version from the Postgres clock (TS24) |
| T11 device flow | merged | per-person guess limit 10 per 15 min, 1000 live code cap (TS24) |
| T20 releases, client config | merged | merged inside PIN1 |
| PIN1 re-pin to v1.7.7 | merged | owner chose option D; TS23; served binary is the release asset, test binary is built from the same commit (not byte equal, see TS23) |
| T13, T14, T16, T19, T21, T26 | todo (wave 6) | then checkpoint I1 |
| T15, T17, T24, T44, T45 | todo (wave 7) | T24 is Opus; then I2 |
| T28, T29, T31, T33, T41, T43 | todo (wave 8) | T33 is Opus; then I3 |
| T34, T38, T46, T49 | todo (wave 9) | |
| T32, T35, T50 | todo (wave 10) | then I4 |
| T36, T39 | todo (wave 11) | |
| PRV1 per-line privacy | merged | agent, model and session_key hidden unless authors and owner visible (setting privacy.per_line_agent_visible, default off); 09 TS32 |
| PRV2 admin reason step | merged | admins and platform actors need an audited access window, on by default (privacy.admin_access_requires_reason); Access windows panel; named-people windows do not open Cube; for I6: admins without a window get the min_team_size roll-up |
| ADM1 admin settings | merged | transcript retention editable with dry-run preview; email codes on by default with org switch and platform kill switch; GitHub machine token optional; open: ADM1-q3 (enterprise lookups can link people of an opted-out org), drop the unused orgs.email_code_enabled column later |
| I3 GitHub checkpoint | merged | 85 passed 1 skipped three times; unverified: GH-003, GH-042 OIDC path, GH-043, ATT-003 partly; defect for T30: facts_sync does not propagate deletes |
| CI1, MRG1, MRG2 | merged | GitHub Actions green on Linux (lint, unit, integration, e2e 32 min, native x2) on PR 1; gitops runs git in its own process group; e2e isolation fixes (I3 resets the cached admin session after moving the clock) |
| I4 reconciliation and funnel checkpoint | merged | 96 passed 1 skipped three times; OWNER DECISION 2026-12-07: M01 and M02 count lines added by landed commits (gross) for now (label them so), counting surviving lines is its own task after I5; ATT-021 AC1 versus AC3 contradiction to fix in SPECS; real-repo benchmark UNVERIFIED (offline run on a public vitejs/vite mirror: pr_snapshot p95 22 s against 300 s, on a loaded machine); open: worker exited once when its database connection dropped under load (T05, not reproduced from code, needs a test that kills the connection) |
| PAUSED 2026-12-07 (laptop restart) | resume here | `main` is pushed and clean (5eac332 at the time). Unfinished work lives on local branches with committed progress, no uncommitted changes: `integration/I5` (worktree .claude/worktrees/agent-acb74363a8c2b56f8: reference dataset, metrics conformance, policy matrix, admin, erasure and Playwright specs written, NOT yet run three times or gated) and `task/WRK1-worker-connection` (worktree .claude/worktrees/agent-a4f5816ab0fa4c28b: error listeners on every pool client and a re-established job LISTEN connection, NOT yet gated). `integration/I4` is merged. To resume: review those two branches with an independent reviewer, re-run their gates on an idle machine (another session may load the Mac), merge, run the full local verification, push. Old history is backed up at ~/dev/git-ai-server-history-backup-2026-12-07.git (private); the vite mirror used for the benchmark was in /tmp and may be gone |
| next | I5, then the surviving-lines task, I6 | follow-ups: Helm, kind-smoke, infra-validate, drift jobs never run on GitHub yet; T09 Stack.admin should re-login on 401 |

## Open items
- Waves 0 to 4, T42, T12, T18 and T25 are merged. In progress: T23. Next: wave 5 batch 2 (T11, T20, T27, T30). Isolated per-agent stacks (STACK_ID) are merged.
- **CI**: the `integration` job failed on a cold start (`blob container downloads does not exist`); `stack:stores` now waits for `blob-init` (commit `98c8053`): confirm the third run is green. 
- **Owner decisions pending**: revoke UPDATE and DELETE on `audit_log` for the runtime role (09 TS16 item 4); `default_org_id` versus `org_id` naming (TS15 item 4); branch protection is not available on the owner's plan (skipped).
- **Carry-forward follow-ups** are in each hand-off under "Follow-ups" (for example T02: a writable `HOME` for `git` and `git-ai` under a read-only root file system; T12: `resolveWeb` must honour `X-Gitai-Org`; T22: keep `createGithubClient`; T44: tune Node heap values; I6: staging deployment checks with the pinned tool versions).
- **Not yet exercised anywhere**: the full compose stack (`stack:up`/`stack:test`, needs T09), the e2e suite, Azure deployments.

## Amendments to 09 so far (section 10.8)
TS29 (wave 8 and 9 rulings), TS28 (OTEL2 rulings), TS27 (SEC1, CHU1, OTEL1 rulings), TS14 (T01 findings), TS15 (T02, T03, T06), TS16 (T04, T07), TS17 (T05, T08), TS18 (CI scope), TS19 (T09/T22 findings), TS20 (attribution semantics, wave-4 integration), TS21 (T12, T18, T25), TS22 (isolated stacks). TS23 (pin v1.7.7), TS24 (T23, T27, T30, T11 rulings), TS25 (T13, T14, T16, T19 rulings), TS26 (T15, T17, T24, T26 rulings). Next free: TS27.

- **Flaky e2e tests (full-suite order or leftover data, pass alone on a clean stack):** test_T26_backfill_equals_webhooks, test_T09_no_real_egress (15 s log-line timeout), test_T10_login mock_entra_login, test_T15_replay endpoint and test_T18 hostile [space] when a stack is reused; test_T27_review_resolves_to_person, test_T31_repo_coverage (whole-suite only: asserted counts differ from leftover data; passes alone, 2026-12-06) failed once under load (T50 full run) and passed alone; landed_scan and repo_sync integration tests time out at 30 s when several stacks run. Always run the whole suite on a freshly torn-down stack.

- **T42 fix-up (DONE, merged; kept for the record):** chart defects found by T49's real kind run and the reviews: (1) worker pod needs an emptyDir at /var/lib/gitai/sandboxes (T33) and a writable HOME and /tmp; (2) OIDC discovery refuses http issuers because the chart fixes APP_ENV=prod: add NODE_EXTRA_CA_CERTS support (chart) and an https mock-entra for kind (T09 file) so the four sign-in smoke cases pass; (3) Cube never becomes ready (needs CUBEJS_CACHE_AND_QUEUE_DRIVER=memory or Cube Store); (4) no Dockerfile for the gitai-cube and gitai-otel images; (5) /healthz and /readyz not routed; (6) Azure api and worker still GRANT ALL on gitai.* (CHU1); (7) Key Vault secret clickhouse-collector-password must exist before helm upgrade (document in the chart README); (8) WAF policy_settings and the /worker/oauth/* rate limit (owner decisions, Bicep and Terraform together); (9) AKS kubernetes_version 1.31 support (owner question for 09); (10) from T43: gitai_backup ClickHouse user (ALTER FREEZE on gitai, gitai_landing, otel_quarantine) and the clickhouse-backup-password secret, then set backup.credentialsReady; import and record images altinity/clickhouse-backup:2.6.3, alpine/k8s:1.31.4, azure-cli:2.67.0 in deploy/versions.md; G51 amendment for the backup user.
