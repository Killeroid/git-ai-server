# Backups, snapshots and the restore drill (T43)

Requirements: NFR-010 (recovery, RTO 4 hours), NFR-011 (ClickHouse backups and disk snapshots), OPS-008 and OPS-009 (alerts on failed Jobs, restore procedure), FCT-013 (the restore procedure).
The on-call procedures are in [docs/runbooks/](../../docs/runbooks/README.md): [restore-clickhouse.md](../../docs/runbooks/restore-clickhouse.md) and [restore-postgres.md](../../docs/runbooks/restore-postgres.md).

## What is backed up, and how

| Data | Where it lives | Protection | Restore |
|---|---|---|---|
| ClickHouse: databases `gitai`, `gitai_landing`, `otel_quarantine`, including the 11 `<name>_pre_otel1` tables | one node, 1 TiB Premium ZRS disk | hourly incremental and daily full backups to Blob (`clickhouse-backup`), plus a disk snapshot every 6 hours | [restore-clickhouse.md](../../docs/runbooks/restore-clickhouse.md) |
| Postgres | Flexible Server, zone-redundant | point-in-time recovery, 35 days (T42); no extra tool | [restore-postgres.md](../../docs/runbooks/restore-postgres.md) |
| Blob `raw/` (every upload, archived before it is acknowledged, D52) | storage account, ZRS | blob soft delete 14 days; lifecycle deletes after 35 days. It is the source for replaying ClickHouse (T15) | n/a, it is the replay source |
| Blob `cas/{org}/` (CAS objects) and `bundles/{org}/` (T21) | same account | ZRS and soft delete 14 days; no lifecycle rule; no second copy | restore a deleted blob inside the soft-delete window with `az storage blob undelete` |
| Git mirrors (worker disk `mirrors-worker-0`) | worker pod disk | none: mirrors are rebuilt from GitHub by `repo_sync`. A weekly `git repack -d` keeps them small (T23-R9, `mirror-repack` CronJob) | `repo_sync` per repo |
| Sandboxes (T33) | ephemeral | none: they are created and deleted per run | n/a |
| OTel received while the collector or api is down | n/a | none: accepted loss (NFR-008) | n/a |
| Worker facts (`fact_landed_attribution`, `fact_pr_*`, copies of Postgres tables) | ClickHouse | inside the ClickHouse backup, and rebuilt by `facts_sync` and the worker jobs | restore-clickhouse.md step 7 |

The ClickHouse backup holds data only for tables that exist when the backup is taken: users, roles and the definers of the 14 views come from the ClickHouseInstallation and from `api migrate` (09 TS27), so a restore creates the schema
with `api migrate` first and puts the backup's data in (runbook step 3 and 4).

## Schedules (CronJobs in `deploy/helm/gitai/templates/backup/`, rendered when `backup.enabled` is true and the profile has a workload identity)

| CronJob | Schedule (UTC) | What it does |
|---|---|---|
| `clickhouse-backup-full` | `0 1 * * *` | `clickhouse-backup create_remote full-YYYYMMDD`, then writes `backups/clickhouse/_last_success.json` |
| `clickhouse-backup-incremental` | `5 * * * *` | `create_remote --diff-from-remote=<latest full> inc-YYYYMMDD-HH`, then the marker |
| `clickhouse-snapshot` | `0 */6 * * *` | `VolumeSnapshot` `ch-YYYYMMDD-HH` of the ClickHouse claim, newest 8 kept (2 days), class `csi-azuredisk-vsc` |
| `mirror-repack` | `0 3 * * 0` | `git repack -d` in every mirror, never `gc --prune` |

Each has `concurrencyPolicy: Forbid` and `backoffLimit: 2`. A failed Job raises T42's alert on failed Kubernetes Jobs in namespace `gitai`. The marker `_last_success.json` is `{"name": "...", "at": "<rfc3339>"}`; it is written only after
the backup succeeded (the backup runs in an init container, the marker in the main container).

**The backup, snapshot and drill templates render only when `backup.credentialsReady` is true** (default false, in addition to `backup.enabled`). The Jobs log in as ClickHouse user `gitai_backup` with the key `clickhouse-backup-password` of Secret `gitai-clickhouse-users`; T42's installation has neither yet (T43-q1). Without the key a pod would sit in `CreateContainerConfigError` until its `activeDeadlineSeconds`, and `concurrencyPolicy: Forbid` would make the following runs skip. The T42 fix-up that adds the user and the secret sets `backup.credentialsReady: true` in the environment values. Until then nothing of this is deployed and there are no backups: the first staging backup is an I6 step after that fix-up.

Images are pinned and come from the environment's registry (import them once with `az acr import`): `altinity/clickhouse-backup:2.6.3`, `azure-cli:2.67.0` (marker upload), `alpine/k8s:1.31.4` (snapshots; alpine with kubectl and a shell). Override with
`backup.image.tag`, `backup.azureCli.tag` and `backup.kubectl.tag` (and `.repository`). The backup pod runs on the node of the ClickHouse pod and mounts its data claim, because `clickhouse-backup` freezes parts with hard links in the
data directory.

## Retention

- Remote backups: `backups_to_keep_remote: 175` is 7 daily fulls plus 7 days of hourly incrementals (the oldest backup is about 7 days old), and T42's 30-day lifecycle rule on `backups/clickhouse/` is the hard cap. `backups_to_keep_local: -1` deletes the local copy right after `create_remote` uploaded it (0 would keep every local copy and fill the disk).
- Disk snapshots: 8, one every 6 hours (2 days); a deleted snapshot is gone at once (`deletionPolicy: Delete`).
- **Erased and expired data persists in backups until they expire.** The real maxima: in remote backups about 7 to 8 days normally (the oldest of 7 daily fulls plus the day it was taken), and at most 30 days (the lifecycle rule deletes by blob age whatever the count says); blob soft delete (14 days, containers and blobs) then keeps a deleted or expired backup recoverable by an administrator for 14 more days, so the hard worst case is 44 days; in disk snapshots 2 days. A restore brings erased data back; the runbook re-applies every erasure of mode `erasure` completed after the backup time and re-runs `retention_enforce` before users are let back in. Do not restore into a deployment and skip those steps.
- **`raw/` retention** (default 35 days, `retention_days.raw_uploads`) must stay longer than the backup interval (1 hour) plus the longest outage you expect to replay across, and longer than the oldest backup you would restore (up to 7 days with fulls;
  30 days is the outer limit). The replay of `raw/` after a restore starts one hour before the newest data in the backup, so with a 35-day `raw/` retention you can restore any backup that exists.
- **RPO**: at most about 1 hour of ClickHouse data from backups, and none for git-ai data (replayed from `raw/`); OTel received after the backup is lost for data that arrived while ClickHouse was down. **RTO** target: 4 hours. The drill prints
  the restore throughput so you can extrapolate to 1 TiB.

## The restore drill

`deploy/backup/restore-drill.sh <env>` proves that a backup can be restored. It never writes to the live ClickHouse: it refuses to run if the scratch URL equals the live URL, and it empties its scratch instance when it ends (also on failure).

1. Reads `backups/clickhouse/_last_success.json` and takes that backup.
2. Restores it into a scratch ClickHouse. The scratch schema comes from `api migrate`, like in production (runbook step 3).
3. Sets `T_backup` to the newest `received_at` of `gitai_events_raw` in the restored data, but never later than the backup time (a clock that ran ahead cannot move the replay start past the backup).
4. Replays `raw/` from `T_backup - 1 h` to now, for `metrics` and `logs`, in windows of at most 7 days, into the scratch instance.
5. Compares live and scratch row counts (`FINAL`) for rows with `event_ts` older than `DRILL_MIN_AGE_SECONDS` (default 600). The git-ai-derived tables `gitai_events_raw`, `fact_committed`, `fact_checkpoint` and
   `fact_session_events` must match exactly; every other table of the database is printed for information only. (The task text compares `received_at`; a replay resets `received_at` to the replay time, so the drill compares the event time.) `DRILL_SINCE=<rfc3339>` limits the replay and the comparison to data after that time: the e2e tests use it because other tests share the stack.
6. Prints a table, the phases (restore, replay of `raw/`, re-queue of fact jobs, which the drill does not run) with start and end time, the restore throughput in GB per minute and the backup age (RPO), then `PASS` (exit 0) or `FAIL` (exit 1).
   Exit 2 is a setup error (no marker, unreachable service, equal URLs).

### Local (compose stack, no cloud access)

`task test:e2e:drill` starts the drill's three services (compose profile `drill`, not part of the default `task test:e2e`, which runs `-m "not drill"`) next to the live stack and runs the tests marked `drill`; `task stack:test` does not start them. The services are: `clickhouse-drill` (scratch ClickHouse), `migrate-drill` (runs `api migrate` against it) and `api-drill` (an api whose ClickHouse is the scratch one; it shares Postgres and
Azurite). The e2e test `tests/e2e/test_T43_restore_drill.py` runs the drill from the e2e runner; to run it by hand from inside it (it needs a key for the replay route, an org key with scope `admin:replay`, created with
`POST /v1/api-keys {"name": "drill", "principal_type": "ci", "scopes": ["admin:replay"]}` as an admin):

```sh
export STACK_ID=<your id>
docker compose -p gitai-$STACK_ID -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile test --profile drill run --rm \
  -e DRILL_API_KEY=<key> -e DRILL_MIN_AGE_SECONDS=0 e2e-runner bash deploy/backup/restore-drill.sh local-backup
docker compose -p gitai-$STACK_ID -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile test --profile drill run --rm \
  -e DRILL_API_KEY=<key> -e DRILL_MIN_AGE_SECONDS=0 e2e-runner bash deploy/backup/restore-drill.sh local
```

`local-backup` stands in for the CronJobs: it takes a backup into Azurite and writes the marker. Locally the backup is ClickHouse's own `BACKUP ... TO AzureBlobStorage(...)` and `RESTORE`, because the `clickhouse-backup` image is
not part of the stack (no outbound access, nothing new installed); the restore, replay and comparison are the same as on Azure. The replay goes through `POST /v1/admin/raw/replay` of `api-drill` (one org: the key's org, the default org)
because the e2e runner has no Node; on Azure the drill uses the `replay-raw` subcommand, which replays every org.

### Warning: the replay writes to the live Postgres

The scratch ClickHouse is separate, but Postgres is not: the replay (the HTTP route of `api-drill` locally, the `replay-raw` pod on staging) shares the live Postgres and Blob. A replay sets `raw_batches.replayed_at`, writes audit rows, and enqueues the jobs that ingest enqueues (for example `note_arrived`, `attribution_fact`), which the live worker then runs. They are idempotent and match what a replay of the same batches does on the live system, but they are writes. A scratch Postgres or a no-write mode of the replay would remove this; that is a T15 decision (T43-q1 item 4). A T41 erasure completed after the backup also makes the drill report a false `FAIL`: the live tables lost the rows, the restored backup plus the replay of `raw/` brings them back, and the counts differ. Run the drill after the next full backup, or accept that table.

### Staging (AKS)

```sh
export DRILL_STORAGE_ACCOUNT_URL=https://<storage account>.blob.core.windows.net DRILL_NAMESPACE=gitai DRILL_SCRATCH_STORAGE=200Gi
az login && kubectl config use-context <staging>
deploy/backup/restore-drill.sh staging
```

It copies the ClickHouseInstallation `gitai` to a temporary one named `drill` (same users, a smaller disk), restores the marker's backup into it with a pod built from the `clickhouse-backup-full` CronJob (`restore_remote --rm`), replays
with one-off pods built from the `api` Deployment (`replay-raw`, `CLICKHOUSE_URL` pointing at `clickhouse-drill`), compares through `kubectl port-forward`, and deletes `drill`, its disk and the pods when it ends. **This path has not been run**:
staging was not available to T43; I6 runs it and records the output. Needs the NetworkPolicies of `clickhouse-backup-networkpolicies.yaml` (the `allow-clickhouse-drill-*` rows).

## Rules

- No credentials in scripts or templates: the Jobs use the workload identity of ServiceAccount `clickhouse-backup`, the drill uses `az login`, `kubectl` and the cluster's Secrets, and the local drill reads the stack's environment.
- The ClickHouse password for the backup user comes from Secret `gitai-clickhouse-users`, key `clickhouse-backup-password`. T42's ClickHouseInstallation has no such user yet (the follow-up is in docs/handoffs/T43.md):
  until it does, the CronJobs cannot log in.
- The restore needs `gitai_admin` (create and attach tables); the runbook reads its password from the same Secret.
