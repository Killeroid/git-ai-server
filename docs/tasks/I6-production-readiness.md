# I6 — Integration checkpoint: production readiness

> Incorporates 09 §10 amendments: A6, F4, G32, G33, G34, G35, G36, G37, G38, G39, G40, G50, G51, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 exit (pilot go or no-go) |
| Runs after | I5 passed; T42–T46 and T49 merged |
| Blocks | the pilot |
| Verifies | DSH-033, OPS-021, OPS-022, OPS-005, OPS-019, OTL-021, OPS-006, OPS-007, OPS-008, OPS-009, OPS-010, OPS-011, OPS-012, OPS-013, OPS-014, OPS-016, OPS-017 (set-up only), CMP-004, CMP-010, CMP-011, NFR-001, NFR-003, NFR-008, NFR-010, NFR-011, NFR-012, NFR-013, NFR-014, NFR-018, NFR-019, NFR-021, NFR-022, IDN-012, PLT-010, CMP-012 |
| Size | L (needs access to an Azure subscription and the GitHub org) |
| Branch | `integration/I6` |

**Goal:** Deploy staging on Azure exactly as production will run, prove backup and restore, run the load test, prove the upstream-drift job works, and complete the pilot readiness checklist.

**Done when:** every box in "Definition of done" is ticked; in short: staging is deployed from code, the restore drill prints `PASS`, the k6 full run and `check_results.py` pass, every security check passes, and `docs/integration/I6-report.md` has a go or no-go recommendation.

## Goal
Deploy to a staging environment on Azure exactly as production will run, prove backup and restore, run the load test, prove the upstream-drift job works, and complete the pilot readiness checklist so a pilot team of 10–20 developers can start (06 M8).

## Read first
- SPECS.md §22 (NFR), §23 (OPS), §9 (CMP-004, CMP-010, CMP-011), §4 IDN-012, §24 PLT-010 for every ID in "Verifies".
- 03 §4–§6; 02 D20, D28, D35, D42, D50, D52; 06 M8 and "Known risks".
- Task files T42–T46 "Hand-off notes"; I5 report; `docs/runbooks/` (T43); `tests/load/README.md` (T44); `deploy/rollout/README.md` (T45).

## Context
- Staging runs with `APP_ENV=prod` and no `DEV_AUTH` or test clock, so the compose e2e fixtures (dev-login, `clock`) don't work there. Staging smoke tests are run by people with real Entra accounts, following the scripted steps below, and recorded in the report.
- Ingest targets (NFR-003): metrics and notes upload p95 < 1,000 ms, OTLP p95 < 500 ms, error rate < 0.1 % (T44's k6 thresholds). Record the measured values.
- RTO target (NFR-010): ≤ 4 h, measured and extrapolated to 1 TB from the drill's restore throughput.

## You own
`docs/integration/I6-report.md`, `docs/integration/pilot-checklist.md`, `tests/load/REPORT-<yyyy-mm-dd>.md`, staging parameter files under `deploy/infra/bicep/params/staging.*` and `deploy/infra/terraform/envs/staging.tfvars` (only if T42 or T46 didn't create them), minimal integration fixes (listed in the report).

## Steps
0. **Dress rehearsal without Azure** (09 §10 G38): `task kind:up && task kind:smoke` passes (OPS-021); `task test:e2e:waf` passes and any WAF exclusions are recorded in T42's policy (OPS-022); `task kind:down`.
1. **Provision staging** with T42's Bicep and Helm: separate resource group `rg-gitai-staging`, same SKUs as production (D35). Record every manual step; there should be none beyond secrets and DNS. The first Helm install is the two steps in T42's `deploy/helm/README.md` (`--set migrate.enabled=false`, then the normal `helm upgrade`, 09 §10 G50 item 3). After the first step, record that the ClickHouse pod reaches `Running` with no api or migrate pod involved: the Secrets Store CSI driver created `gitai-clickhouse-users` from `gitai-kv-clickhouse` under identity `id-gitai-clickhouse` (09 §10 G51 item 6).
1a. **Terraform parity** (OPS-019): apply T46's Terraform to a second resource group (`resource_group_name=rg-gitai-staging-tf`, a different `name_suffix`), run `test_plan_matches_inventory` on its plan, run the infrastructure checks of step 8 against it, then destroy it. The application steps below run on the Bicep environment only.
2. **Secrets**: GitHub App (a staging app on a test org, or the organisation with 2–3 test repos), Entra app registration (optional: a deployment can run without Entra, 09 §10 G35 item 1), OTel signing key, `otel-proxy-token`, the shared pilot OTel token (a JWT from `mint-otel-token --shared`), `secrets-encryption-key`, `smtp-url` (ACS Email), OAuth token signing secret, service API key, the four ClickHouse user passwords including `clickhouse-admin-password` (09 §10 G50 item 2), all in Key Vault; plus `PLATFORM_SUPERUSER_EMAILS` or the platform superuser Entra group.
3. **Smoke** (manual, two people with Entra accounts, laptops set up with the T45 MDM script):
   1. Both run `deploy/rollout/verify.sh` (or `verify.ps1`): no `FAIL`.
   2. Person A, in a test repo: an agent-assisted commit with Claude Code, push; person B: fresh clone, `git-ai blame` shows A's AI lines (the I1 cross-machine scenario).
   3. Person A opens a PR with 3 AI-assisted commits and merges it with a merge commit; within 10 minutes the PR page shows the AI lines and the repo's coverage is not reduced (the I3 merge-commit scenario).
4. **Restore drill** (T43 runbook): run `deploy/backup/restore-drill.sh staging` after at least one full and two incremental backups exist. Expected: `PASS`; row counts in every git-ai-derived fact table equal pre-drill counts (plus events received during the drill). Record RPO (backup age) and RTO (restore plus replay time) and extrapolate the restore to 1 TB from the printed throughput; both RTO values must be ≤ 4 h.
5. **Load test** (T44): run the `full` profile against staging for 60 minutes (3M git-ai events/day, 5M OTel records/day and 100,000 notes/day rates, with the spike stage) alongside normal webhook traffic, then `check_results.py`. Expected: k6 thresholds met; `check_results.py` exits 0; the worker queue drains to its pre-test depth; ClickHouse disk growth recorded and extrapolated to 12 months. Fill `tests/load/REPORT-<date>.md`.
5a. **OTLP ingest modes** (OTL-021, 09 §10 G33): on the local test stack, run `task test:e2e -- -k "T18 or T19 or I2"` once with `OTEL_AUTHENTICATOR=oidc` in `.env.test`: all pass except the tests marked proxy-only or multi-org, which are skipped in `oidc` mode (09 §10 G36 item 15); then restore `proxy`. Also confirm row-level security on staging: as `gitai_app` with `app.org_id` unset, `SELECT count(*) FROM notes` returns 0 (ORG-007), and that the superuser from `PLATFORM_SUPERUSER_EMAILS` signs in (ORG-025). On staging (default `proxy`), confirm that a direct request from a pod outside the api to the collector's port 4318 is refused by the NetworkPolicy and that a smoke-test session's OTel rows carry the signed-in person's email.
5b. **Onboarding without Entra** (09 §10 G35): on staging, create a `manual` org with email codes, add your own address as an allowed domain user, sign in with the code delivered through Azure Communication Services, approve the request as a superuser, and confirm a CLI upload made while pending appears after approval. Record the email delivery time.
5c. **Sign-in egress** (09 §10 G37 item 4): from a worker pod, `https://example.com` is refused; from an api pod it connects at network level, and an api call to a host outside its allow-list fails with a log line.
5d. **BI endpoint** (09 §10 G40 item 7): the Cube SQL API answers on the internal load balancer from a VNet host with an org `bi:read` key, and the public address doesn't answer on 15432 (DSH-033).
6. **Drift job**: trigger `upstream-drift.yml` manually; it builds upstream HEAD and runs the contract tests; record the result (a failure against HEAD is information, not a blocker; a failure against the pinned commit is a blocker).
7. **Client version pin**: from a laptop, confirm `GET https://<staging>/worker/releases` offers only `GITAI_PINNED_VERSION` on every channel and the daemon's update check against staging offers nothing newer.
8. **Security checks** (record the command and output for each):
   - Only the AGC frontend has a public IP; Postgres, Storage, Key Vault and ACR have public network access disabled (`az resource show … --query properties.publicNetworkAccess`).
   - Encryption at rest is on for Postgres, Storage and the ClickHouse disk.
   - Secrets come from Key Vault through the CSI driver; `helm get manifest gitai -n gitai` contains no secret values.
   - `DEV_AUTH` is unset; starting an api pod with `APP_ENV=prod` and `DEV_AUTH=1` fails at startup (IDN-012).
   - `POST /v1/test/clock` and `GET /v1/test/clock` return 404 (PLT-010).
   - Plain HTTP on the public name is not served (NFR-012).
   - NetworkPolicies are applied (`kubectl -n gitai get networkpolicy`); worker and api egress is limited to 443 and in-cluster services.
   - Egress firewall (NFR-018): from a non-api pod in `gitai` (for example the worker; api pods have open HTTPS egress under 09 §10 G37 item 4, see step 5c), `curl -sS https://example.com` fails and the denial appears in the firewall log in Log Analytics; `curl -sS https://api.github.com` succeeds. Every pod image comes from the ACR login server.
   - The ClickHouse disk alert rule exists (NFR-022).
9. **Pilot checklist** (`docs/integration/pilot-checklist.md`), each item with evidence: pilot team chosen; MDM package published; Claude Code managed settings pushed (content flags off); GitHub App installed on pilot repos with the 18-month backfill complete; SSO level confirmed (D49); seat prices and licence group entered (D44); production signal configured or shown as "not configured" (D33); prompt exclusion list configured; coverage view reachable; runbooks reviewed by the on-call owner.
10. Write the report with a go or no-go recommendation, including the UNVERIFIED items from 05 that were exercised in staging and their outcome (CMP-012).

## Definition of done
- [ ] Staging deployed from code with no undocumented manual steps.
- [ ] Smoke steps 3.1–3.3 pass and are recorded.
- [ ] Restore drill printed `PASS`; RPO ≤ 1 h for ClickHouse-only data and no loss for data in `raw/` (NFR-010); measured and extrapolated RTO ≤ 4 h.
- [ ] Terraform parity (step 1a) passed and the Terraform resource group was destroyed.
- [ ] Load test passed at the stated rates; `REPORT-<date>.md` committed.
- [ ] Drift job run recorded.
- [ ] Every security check in step 8 passes.
- [ ] Pilot checklist complete and signed off by the owner.
- [ ] `docs/integration/I6-report.md` committed with a go or no-go recommendation; it lists the IDs in "Verifies" with pass or fail.

## Out of scope
Phase 2 features.

## Hand-off notes
The pilot exit criterion (06 M8, OPS-017) is coverage ≥ 90 % of landed commits over 2 weeks; set up the coverage dashboard view the pilot owner will watch.
