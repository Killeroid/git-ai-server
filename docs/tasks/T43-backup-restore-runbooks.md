# T43 — Backups, restore drill, runbooks

> Incorporates 09 §10 amendments: A6, B2, G27, G28, G29, G32, G33, G35, G36, G38, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 |
| Wave | 8 |
| Size | M |
| Depends on | T15, T42 |
| Blocks | – (I6 uses the drill and runbooks) |
| Implements | NFR-010, NFR-011 (partly: ClickHouse backups and snapshots), OPS-008, OPS-009, FCT-013 (partly: the restore procedure) |
| Branch | `task/T43-backup-restore-runbooks` |

**Goal:** Hourly ClickHouse backups to Blob plus disk snapshots, a scripted restore drill (latest backup plus a replay of `raw/`), and ten runbooks for on-call operations.

**Done when:** every box in "Definition of done" is ticked; in short: `uv run --group e2e pytest deploy/helm/tests/test_backup_templates.py -q` exits 0, `task test:e2e -- -k T43` passes, and `task docs:lint` reports 0 issues.

## Goal
Make data loss recoverable and operations repeatable. ClickHouse gets hourly incremental backups to Blob plus Azure disk snapshots; a scripted restore drill proves that ClickHouse can be rebuilt from the latest backup plus a replay of `raw/` (D52); and runbooks cover the operations an on-call engineer will need: rotating the GitHub App key, re-running reconciliation for a PR, replaying webhooks, restoring ClickHouse and restoring Postgres.

## Read first
- SPECS.md §22 (NFR-010, NFR-011), §23 (OPS-008, OPS-009), §15 (FCT-013), §6 (ING-013 raw replay).
- `03-architecture.md` §5 (Azure table, ClickHouse row), §3.4 (reconciliation).
- `02-decisions.md` D35, D42, D52.
- `09-build-contracts.md` §3.6 (`backups` container key format), §4.2 (`POST /v1/admin/raw/replay`, owned by T15), §6.2 (job kinds), §6.3 (webhook → job mapping), §9, §10 A6, B2.
- `tasks/T42-azure-infra-helm.md` "Context" and "Interfaces you provide" (identities, StorageClass, VolumeSnapshotClass, chart layout).
- `tasks/T15-raw-replay.md` (replay semantics and the `replay-raw` subcommand of `server/packages/api/src/main.ts`).

## Context
- ClickHouse runs as a single node (D35). If its disk is lost: restore the latest backup, then replay `raw/` uploads received after the backup time (T15 makes replay idempotent). OTel received during an outage is lost (accepted, NFR-008); worker facts (`fact_landed_attribution`, `fact_pr_*`, copies of Postgres tables) are rebuilt by re-running `facts_sync` and the worker jobs.
- Postgres (Flexible Server) has its own PITR (35 days); no extra tooling is needed, only a runbook.
- Blob has soft delete (14 days) from T42.
- Tool: `clickhouse-backup` (Altinity), pinned to an exact 2.6.x version, configured with `remote_storage: azblob`, container `backups`, path `clickhouse/`, using workload identity (`id-gitai-clickhouse-backup`, ServiceAccount `clickhouse-backup` from T42). Backup names: `full-YYYYMMDD` daily at 01:00 UTC, `inc-YYYYMMDD-HH` hourly with `--diff-from-remote` the latest full. Keep 7 daily fulls and 48 hourly incrementals (`backups_to_keep_remote: 55`), plus T42's 30-day lifecycle rule.
- Disk snapshots: a `VolumeSnapshot` of the ClickHouse PVC every 6 hours, keep 8 (2 days), class `csi-azuredisk-vsc`.
- Replay entry points (T15): the HTTP route `POST /v1/admin/raw/replay {kind, from, to}` → `{batches, events, failed_batches}` (admin; 09 §10 B2 adds the API key scope `admin:replay`), and the api subcommand `node server/packages/api/dist/main.js replay-raw --kind metrics --from <rfc3339> --to <rfc3339>` (`pnpm --filter @gitai/api exec tsx src/main.ts replay-raw ...` in dev), which prints the same report as JSON and exits non-zero if any batch failed. The drill uses the subcommand, run with `CLICKHOUSE_URL` pointing at the scratch instance, so it needs no HTTP credentials and cannot touch the live ClickHouse.
- Erasure interaction (T41): a restore brings back data erased after the backup was taken. The restore runbook re-runs every `erasure_requests` row with `completed_at` after the backup time.

**Local and Azure-free testing (09 §10 G38, D66).** `deploy/backup/restore-drill.sh local` runs the drill against the compose stack with clickhouse-backup writing to Azurite; the runbook says when to use it.

## You own
- `deploy/helm/gitai/templates/backup/clickhouse-backup-config.yaml`, `deploy/helm/gitai/templates/backup/clickhouse-backup-cronjobs.yaml`, `deploy/helm/gitai/templates/backup/clickhouse-snapshot-cronjob.yaml` (09 §10 A6; T42's other chart files are untouched)
- `deploy/helm/tests/test_backup_templates.py`
- `deploy/backup/restore-drill.sh`, `deploy/backup/README.md`
- `docs/runbooks/README.md`, `docs/runbooks/rotate-github-app-key.md`, `docs/runbooks/rerun-pr-reconciliation.md`, `docs/runbooks/replay-webhooks.md`, `docs/runbooks/restore-clickhouse.md`, `docs/runbooks/restore-postgres.md`, `docs/runbooks/rotate-otel-signing-key.md`, `docs/runbooks/rotate-github-saml-token.md`, `docs/runbooks/rotate-otel-proxy-token.md`, `docs/runbooks/rotate-secrets-encryption-key.md`, `docs/runbooks/mirror-gitai-release.md`
- `tests/e2e/test_T43_restore_drill.py` (compose version of the drill)

## Interfaces you provide
- CronJobs `clickhouse-backup-full` (`0 1 * * *`), `clickhouse-backup-incremental` (`5 * * * *`), `clickhouse-snapshot` (`0 */6 * * *`), each with `concurrencyPolicy: Forbid`, `backoffLimit: 2`, rendered only when `backup.enabled` is true, and a final step that writes a success marker `backups/clickhouse/_last_success.json` `{"name": "...", "at": "<rfc3339>"}`.
- `deploy/backup/restore-drill.sh <env>` (`env` = `local`, the compose stack with Azurite, or `staging`; 09 §10 G39 item 17): an idempotent script that runs the drill in step 5 against a scratch ClickHouse (never the live one), prints a table of row counts (live vs scratch per table) and `PASS` or `FAIL`, and exits 0 on pass, 1 on fail.
- The runbooks listed in "You own", each with the sections: When to use, Prerequisites, Steps (numbered, exact commands), Verify, Rollback.

## Interfaces you consume
- T15: `node server/packages/api/dist/main.js replay-raw` and `POST /v1/admin/raw/replay` (see "Context").
- T42: ServiceAccount `clickhouse-backup`, `VolumeSnapshotClass` `csi-azuredisk-vsc`, ClickHouse service `clickhouse-gitai`, values key `backup.enabled`, the failed-Job alert rule.
- T05/T04: the `jobs` table (re-enqueue with `dedupe_key`), `webhook_deliveries` (replay source), `facts_sync_watermarks`, `erasure_requests`.
- 09 §6.2 job kinds and payloads (`reconcile_merge {pr_id}`, `attribution_fact`, `pr_final`, `github_backfill {repo_id, since}`), §6.3 webhook → job mapping.

## Steps
1. Write `deploy/helm/tests/test_backup_templates.py` and `tests/e2e/test_T43_restore_drill.py` first (see "Tests to write"); confirm they fail.
2. **Backup config**: a ConfigMap with `clickhouse-backup` `config.yml` (`general.remote_storage: azblob`, `azblob.container: backups`, `azblob.path: clickhouse`, `azblob.use_managed_identity: true`, `clickhouse.host: clickhouse-gitai`, `backups_to_keep_local: 0`, `backups_to_keep_remote: 55`). Tables: databases `gitai` and `otel_quarantine` (skip `system`).
3. **CronJobs** as in "Interfaces you provide", running the pinned `altinity/clickhouse-backup:2.6.x` image with ServiceAccount `clickhouse-backup`. The full job runs `clickhouse-backup create_remote full-$(date -u +%Y%m%d)`; the incremental job runs `clickhouse-backup create_remote --diff-from-remote=<latest full> inc-$(date -u +%Y%m%d-%H)`. Exit non-zero on failure (T42's alert on failed Jobs fires).
4. **Snapshot CronJob**: a pinned `bitnami/kubectl` image that creates a `VolumeSnapshot` named `ch-YYYYMMDD-HH` of the ClickHouse PVC and deletes snapshots older than the newest 8. Give it a Role and RoleBinding limited to `volumesnapshots` in namespace `gitai`.
5. **Restore drill** (`restore-drill.sh`):
   1. Read `_last_success.json`; pick the latest full plus its incrementals.
   2. Start a scratch ClickHouse (staging: a temporary `ClickHouseInstallation` `chi-drill` on the clickhouse pool; compose: a second ClickHouse container on the compose network).
   3. `clickhouse-backup restore_remote <name>` into the scratch instance.
   4. Record `max(received_at)` of `gitai.gitai_events_raw` in the restored data as `T_backup`.
   5. Run `node server/packages/api/dist/main.js replay-raw --kind metrics --from <T_backup − 1h> --to <now>` and the same for `--kind logs`, with `CLICKHOUSE_URL` set to the scratch instance (staging: as a one-off pod from the `gitai-server` image with the api's env; compose: `docker compose … run --rm -e CLICKHOUSE_URL=… api node server/packages/api/dist/main.js replay-raw …`).
   6. Compare row counts per table between live and scratch for rows with `received_at` older than 10 minutes; print the table; pass if every git-ai-derived table (`gitai_events_raw`, `fact_committed`, `fact_checkpoint`, `fact_session_events`) matches exactly (`FINAL` counts). OTel tables and worker facts are listed for information only.
   7. Delete the scratch instance (also on failure, via `trap`).
6. **Runbooks** (each with the sections in "Interfaces you provide"):
   - `rotate-github-app-key.md`: generate a new private key in the GitHub App settings, upload it to Key Vault as a new version of `github-app-private-key`, restart api and worker (`kubectl -n gitai rollout restart deploy/api statefulset/worker`), verify with a webhook redelivery from the App's "Advanced" page and a `repo_sync` job reaching `done`, then delete the old key in GitHub.
   - `rerun-pr-reconciliation.md`: find the PR id (`SELECT id FROM pull_requests WHERE repo_id = … AND number = …`), enqueue `reconcile_merge {pr_id}` with an exact `INSERT INTO jobs …` statement including the `dedupe_key` from 09 §6.2, watch the job status, verify notes exist for `pr_landed_commits`, then enqueue `attribution_fact` for each landed commit and `pr_final`.
   - `replay-webhooks.md`: two paths: (a) deliveries still in `webhook_deliveries` (≤ 14 days): re-enqueue the mapped job kind per 09 §6.3 with SQL; (b) older: GitHub's "Redeliver" for recent ones, or enqueue `github_backfill {repo_id, since}`.
   - `restore-clickhouse.md`: the production version of the drill: stop api ingest writes (scale api to 0), restore into the live instance from the latest backup (or from a disk snapshot if Blob backups are unavailable), replay `raw/` since `T_backup` with `node server/packages/api/dist/main.js replay-raw`, re-run `facts_sync` from zero (`DELETE FROM facts_sync_watermarks`), re-enqueue `attribution_fact` for landed commits since `T_backup`, `pr_snapshot {pr_id, head_sha}` for open PRs with `updated_at` since `T_backup` and `pr_final {pr_id}` for PRs with `closed_at` since `T_backup` (09 §10 G29; with no usable backup, use the install date as `T_backup`), re-run erasure requests completed after `T_backup` (T41), scale api back up, verify counts. State that git-ai clients retry uploads, so data sent while api is scaled to 0 arrives later.
   - `restore-postgres.md`: Flexible Server PITR to a new server, switch `database-url` in Key Vault, restart api and worker, re-run `facts_sync`.
   - `rotate-otel-signing-key.md` (D56): yearly and on suspected compromise. Generate a new PKCS#8 RSA key with `openssl genpkey`, store it as a new version of Key Vault secret `otel-jwt-private-key` with a one-year expiry, restart the api, then `UPDATE signing_keys SET retired_at = now() WHERE kid = '<old>'`; old tokens keep validating for 2 h. Verify with `curl $BASE/.well-known/jwks.json` (both kids for 2 h, then one).
   - `rotate-github-saml-token.md` (D57, 09 §10 G28): yearly, before the Key Vault expiry alert fires, and on suspected compromise. Sign in to GitHub as the identity-sync machine account, create a classic PAT with scopes `read:org` and `read:enterprise` and a one-year expiry, store it as a new version of Key Vault secret `github-saml-token` with the same expiry, restart the worker (`kubectl -n gitai rollout restart statefulset/worker`), enqueue `identity_sync {scope: "saml"}` and verify it reaches `done` with no new `saml_unavailable` audit row, then revoke the old PAT in GitHub.
   - `rotate-otel-proxy-token.md` (09 §10 G33, G36 item 19): on suspected compromise and when staff with access leave. Generate a random value of at least 32 bytes, store it as a new version of Key Vault secret `otel-proxy-token`, then restart the collector and the api together (`kubectl -n gitai rollout restart deployment/otel-collector deployment/api`); OTLP requests fail with 401 for the seconds the two are out of step and Claude Code retries them. Verify with a test session that OTel rows arrive.
   - `rotate-secrets-encryption-key.md` (09 §10 G35 item 2, G36 item 19): on suspected compromise. Store the new 32-byte key as a new version of `secrets-encryption-key` while keeping the old value available as `SECRETS_ENCRYPTION_KEY_PREVIOUS` for one deploy; then run `node server/packages/api/dist/main.js reencrypt-secrets` (T47, 09 §10 G39 item 13) as a one-off Job, which re-encrypts every `oidc_providers.client_secret_enc` with the new key in one transaction (audit-logged); then remove the old value and redeploy. Verify sign-in through every non-Entra provider.
   - `mirror-gitai-release.md` (D56): when upstream removes the pinned GitHub release. Download the binaries from a cached copy or rebuild them at the pinned commit, upload them with `SHA256SUMS` to the `downloads` container under `git-ai/<tag>/`, re-vendor `install.sh`/`install.ps1` with their download base pointed at `{PUBLIC_BASE_URL}/downloads/git-ai/<tag>/`, ship the api, and verify a fresh install.
7. `deploy/backup/README.md`: what is backed up, schedules, retention, how to run the drill, and the rules in "Rules and edge cases".
8. Run the drill locally (`deploy/backup/restore-drill.sh local`) and, if you have staging access, on staging.

## Rules and edge cases
- The drill never writes to the live ClickHouse; the script refuses to run if the scratch URL equals the live URL.
- Backups and snapshots contain the data that existed when they were taken; erased data persists in backups until they expire (30 days by lifecycle). State this in `restore-clickhouse.md` and `deploy/backup/README.md`.
- `raw/` retention (default 35 days) must exceed the backup interval and the longest expected outage; the README says so.
- No credentials in scripts; use workload identity or `az login`.

## Tests to write
| Test | Input | Expected |
|---|---|---|
| `test_backup_templates` (pytest, renders the chart with `helm template`) | `backup.enabled=true` | 3 CronJobs with the schedules in "Interfaces you provide" and `concurrencyPolicy: Forbid`; none rendered with `backup.enabled=false` |
| `test_T43_restore_drill` (e2e, compose) | backup at t0; 100 more metrics events uploaded after t0; run `deploy/backup/restore-drill.sh local` | scratch counts equal live counts for `gitai_events_raw`, `fact_committed`, `fact_checkpoint`; script exits 0 |
| `test_T43_drill_detects_gap` (e2e, compose) | delete one raw batch from Azurite before the drill | drill prints `FAIL` with the mismatching table and exits 1 |
| `runbook_lint` | `task docs:lint` | 0 issues |
| `staging_drill` (manual) | `deploy/backup/restore-drill.sh staging` | `PASS` summary recorded in the hand-off |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `uv run --group e2e pytest deploy/helm/tests/test_backup_templates.py -q` exits 0 and `task test:e2e -- -k T43` passes.
- [ ] `task docs:lint` reports 0 issues.
- [ ] All ten runbooks exist with the five sections; every command in them has been run once in compose or staging (say which in the PR).
- [ ] If staging is available: CronJobs deployed, at least one full and two incremental backups and one snapshot exist, and `restore-drill.sh staging` prints `PASS` (paste the output). If not, state it; I6 runs it.
- [ ] 09 §9 checks pass.
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Cross-region disaster recovery. Postgres backup tooling beyond PITR. Automating erasure re-runs after restore (manual step in the runbook).

## Hand-off notes
- RTO target ≤ 4 h (NFR-010, 09 §10 G32 item 6): `restore-drill.sh` prints the start and end time of each phase (restore, replay of `raw/`, re-queue of fact jobs), the restore throughput in GB per minute and the backup age (RPO), so I6 can extrapolate the restore to 1 TB.
- 09 §10 A6 writes the backup template path as `deploy/helm/templates/backup/`; the chart lives at `deploy/helm/gitai/`, so this task uses `deploy/helm/gitai/templates/backup/`.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Subcommand list gap in 09.** 09 §5.0 (the `gitai-api <subcommand>` row) lists the `main.ts` subcommands as `serve`, `migrate`, `reencrypt-secrets` and `mint-otel-token`. `replay-raw` is used here and is owned by T15 (as in the Rust-era T15 task), but is not in that list. Suggested default: T15 registers `replay-raw` in `main.ts` with the registration-line exception (09 §10 A4), and 09 §5.0 is amended to name it.
- **Command path in the image.** The runbooks and the drill script call `node server/packages/api/dist/main.js ...` from the image's working directory; this matches T42's chart (see T42's notes: T02 must confirm the image `WORKDIR` or provide a `gitai-api` wrapper, in which case the runbooks use the wrapper).
- No other Rust content: Helm templates, shell, `clickhouse-backup` and the runbooks are language-neutral.
- **Audit 2026-12-02: item 1 is RESOLVED.** 09 §5.0 now lists `replay-raw` (T15) among the `main.ts` subcommands. The image working directory and explicit `node` commands are decided in 09 §10.8 TS13 (no wrapper scripts).
