# Restore ClickHouse

The production version of the restore drill (`deploy/backup/restore-drill.sh`, see [deploy/backup/README.md](../../deploy/backup/README.md)): restore the latest backup,
replay the `raw/` uploads received after it, rebuild the worker facts, then re-apply erasures. ClickHouse is a single node (D35), so the restore needs a
maintenance window. Target time to restore: 4 hours (NFR-010); the drill prints the throughput so you can estimate from the data size.

## When to use
- The ClickHouse disk is lost or corrupt, or data was deleted or damaged by mistake and Postgres is fine (for Postgres use [restore-postgres.md](restore-postgres.md)).
- Run the drill first in staging at least once a quarter, and after every ClickHouse upgrade. Do not use this runbook to test: it stops ingest.

## Prerequisites
- `kubectl`, `az` and `helm` for the cluster, owner rights on the Blob container `backups`, and the [README](README.md) variables (`NS`, `KV`, `REG`) and its `chq` function.
- A recent backup exists: the marker `backups/clickhouse/_last_success.json` holds `{"name", "at"}` of the last success (hourly `inc-YYYYMMDD-HH`, daily `full-YYYYMMDD`).
  ```sh
  az storage blob download --account-name <storage account> --container-name backups --name clickhouse/_last_success.json --auth-mode login --file /dev/stdout
  ```
  Without a usable backup, restore the newest disk snapshot instead (Step 4b), or, if there is none, rebuild from `raw/` alone and use the install date as `T_backup`.
- Know the state of the world: git-ai clients retry uploads that failed, so data uploaded while api is scaled to 0 arrives after you scale it back up. OTel received while the
  collector is down is lost (accepted, NFR-008).
- **What a backup contains.** Databases `gitai`, `gitai_landing` and `otel_quarantine`, including the 11 `<name>_pre_otel1` tables (copies of the OTel tables kept until a later
  migration drops them, OTEL1): restore them too, they are data. Reads of the `otel_*` and Claude Code fact tables use `FINAL` (ReplacingMergeTree), also when you verify.
  Users and roles are not in the backup: they come from the ClickHouseInstallation and from `api migrate`, and the 14 views that run as their definer (migration 1810)
  keep their definer because Step 3 creates the schema with `api migrate` and the restore only adds data.
- **Erasure and retention.** A restore brings back everything that existed at the backup time, including data erased or expired since. Backups are kept as long as the policy in
  [deploy/backup/README.md](../../deploy/backup/README.md) says: normally 7 to 8 days, at most 30 days, plus 14 days of blob soft delete; disk snapshots 2 days. Steps 8 and 9 re-apply every erasure completed after the backup and the retention
  deletions: do not skip them, and do not let users back in (Step 10) before they are done.

## Steps
1. **Stop writers (DESTRUCTIVE: ingest stops).** Suspend the backup jobs, then scale the api, worker and collector to 0 with the chart (a plain `kubectl scale` would be undone by the next `helm upgrade`):
   ```sh
   kubectl -n $NS patch cronjob clickhouse-backup-full clickhouse-backup-incremental clickhouse-snapshot -p '{"spec":{"suspend":true}}'
   helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag> \
     --set api.replicas=0 --set worker.replicas=0 --set otel.replicas=0 --set migrate.enabled=false
   kubectl -n $NS get deploy,statefulset
   ```
   Cube may stay up (it only reads). Record the time: `date -u +%Y-%m-%dT%H:%M:%SZ`.
2. **Pick the backup.** Read the marker (Prerequisites) and note `name` (for example `inc-20261204-13`). `clickhouse-backup` restores an incremental together with the full backup it
   is based on. To list what exists:
   `az storage blob list --account-name <storage account> --container-name backups --prefix clickhouse/ --delimiter / --auth-mode login --query "[].name" -o tsv`.
3. **Create the schema, users and definers (disk lost or empty).** With the collector still at 0, run the migrate Job through Helm: it runs `api migrate`, which creates the databases,
   tables, dictionaries, views with their definers and, where passwords are configured, the users. (OTEL1: migrations 1806 to 1808 swap tables, so the collector must be at 0 replicas.)
   ```sh
   helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag> \
     --set api.replicas=0 --set worker.replicas=0 --set otel.replicas=0 --set migrate.enabled=true
   kubectl -n $NS wait --for=condition=complete job/migrate --timeout=30m
   ```
   If the data is damaged but the tables exist, skip this and empty the tables instead (**DESTRUCTIVE: every row of the listed tables is deleted**):
   ```sh
   chq --query "SELECT concat('TRUNCATE TABLE ', database, '.', name, ' SYNC;') FROM system.tables WHERE database IN ('gitai','gitai_landing','otel_quarantine') AND engine NOT LIKE '%View' AND engine NOT IN ('Dictionary','Null') AND name != '_migrations'" --format TSVRaw | chq --multiquery
   ```
4. **Restore the data (DESTRUCTIVE: adds the backup's parts; with tables that were not emptied it duplicates rows).** Run `clickhouse-backup restore_remote --data` from a pod that shares the ClickHouse data directory (same node, same claim, the way the CronJobs run). Replace `<name>`, `<tag>`
   and the registry; the password comes from the Secret of the ClickHouse pod:
   ```sh
   kubectl -n $NS apply -f - <<'EOF'
   apiVersion: batch/v1
   kind: Job
   metadata: { name: ch-restore }
   spec:
     backoffLimit: 0
     activeDeadlineSeconds: 21600
     template:
       metadata:
         labels: { app: clickhouse-backup, azure.workload.identity/use: "true" }
       spec:
         restartPolicy: Never
         serviceAccountName: clickhouse-backup
         securityContext: { fsGroup: 101, fsGroupChangePolicy: OnRootMismatch }
         automountServiceAccountToken: false
         affinity:
           podAffinity:
             requiredDuringSchedulingIgnoredDuringExecution:
               - topologyKey: kubernetes.io/hostname
                 labelSelector: { matchLabels: { clickhouse.altinity.com/chi: gitai } }
         containers:
           - name: restore
             image: <registry>/altinity/clickhouse-backup:<tag of backup.image.tag, default 2.6.3>
             command: [/bin/sh, -c, "set -eu; clickhouse-backup restore_remote --data <name>"]
             env:
               - { name: CLICKHOUSE_BACKUP_CONFIG, value: /etc/clickhouse-backup/config.yml }
               - { name: CLICKHOUSE_USERNAME, value: gitai_admin }
               - name: CLICKHOUSE_PASSWORD
                 valueFrom: { secretKeyRef: { name: gitai-clickhouse-users, key: clickhouse-admin-password } }
             resources:
               requests: { cpu: "1", memory: 2Gi }
               limits: { cpu: "4", memory: 8Gi }
             securityContext: { runAsUser: 101, runAsGroup: 101, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
             volumeMounts:
               - { name: data, mountPath: /var/lib/clickhouse }
               - { name: config, mountPath: /etc/clickhouse-backup, readOnly: true }
         volumes:
           - { name: data, persistentVolumeClaim: { claimName: data-clickhouse-chi-gitai-main-0-0-0 } }
           - { name: config, configMap: { name: clickhouse-backup-config } }
   EOF
   kubectl -n $NS wait --for=condition=complete job/ch-restore --timeout=4h
   kubectl -n $NS logs job/ch-restore | tail -20
   kubectl -n $NS delete job ch-restore
   ```
   **4b. DESTRUCTIVE. Blob backups unavailable: restore the newest disk snapshot instead.** `kubectl -n $NS get volumesnapshot -l app=clickhouse-snapshot --sort-by=.metadata.creationTimestamp` lists them (every
   6 hours, 8 kept). Stop ClickHouse, give it a claim made from the snapshot, start it:
   ```sh
   kubectl -n $NS patch clickhouseinstallation gitai --type merge -p '{"spec":{"stop":"yes"}}'
   kubectl -n $NS delete pvc data-clickhouse-chi-gitai-main-0-0-0     # the volume stays (reclaim policy Retain) until you delete it
   kubectl -n $NS apply -f - <<'EOF'
   apiVersion: v1
   kind: PersistentVolumeClaim
   metadata: { name: data-clickhouse-chi-gitai-main-0-0-0 }
   spec:
     accessModes: [ReadWriteOnce]
     storageClassName: managed-csi-premium-zrs
     resources: { requests: { storage: 1Ti } }
     dataSource: { name: <snapshot name>, kind: VolumeSnapshot, apiGroup: snapshot.storage.k8s.io }
   EOF
   kubectl -n $NS patch clickhouseinstallation gitai --type merge -p '{"spec":{"stop":"no"}}'
   ```
   The snapshot holds the schema and users too, so Step 3 is not needed after it. Continue with Step 5.
5. **Find `T_backup`**, the newest upload in the restored data:
   ```sh
   chq --query "SELECT least(max(received_at), toDateTime64('<backup time `at` of the marker>', 3, 'UTC')) FROM gitai.gitai_events_raw FINAL"
   ```
   A backup cannot hold uploads received after it was taken, so the value is capped at the marker's `at` (a clock that ran ahead must not move the start of the replay).
   (With no usable backup, `T_backup` is the install date.) Write it down in UTC.
6. **Replay `raw/`** from `T_backup - 1 hour` to now, once per kind (`metrics`, `logs`) and per window of at most 7 days. Scale the api to 1 so the command has the api's environment (the
   stores log JSON lines to stdout first; the last line is the report, and the exit code is non-zero if a batch failed; a rerun is safe, replay is idempotent, T15):
   ```sh
   helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag> \
     --set api.replicas=1 --set worker.replicas=0 --set otel.replicas=0 --set migrate.enabled=false
   kubectl -n $NS rollout status deploy/api
   kubectl -n $NS exec deploy/api -- node server/packages/api/dist/main.js replay-raw --kind metrics --from <T_backup - 1h> --to <T_backup + 7d or now>
   kubectl -n $NS exec deploy/api -- node server/packages/api/dist/main.js replay-raw --kind logs --from <T_backup - 1h> --to <T_backup + 7d or now>
   ```
   Repeat with the next window until `--to` reaches now. Times are RFC 3339 UTC (`2026-12-04T13:00:00Z`). Replayed logs get the replay time as `received_at` and live 30 more days.
7. **Rebuild the worker facts.** Start the worker, then re-run `facts_sync` from zero (Postgres, `psql` from the README):
   ```sql
   DELETE FROM facts_sync_watermarks;
   ```
   ```sh
   helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag> \
     --set api.replicas=1 --set worker.replicas=1 --set otel.replicas=0 --set migrate.enabled=false
   ```
   The scheduled `facts_sync` (every 2 minutes) copies the Postgres tables again, then enqueue the fact jobs that depend on the time after `T_backup` (SQL, replace `<T_backup>`):
   ```sql
   -- attribution facts of commits that landed since T_backup
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), org_id, 'attribution_fact', jsonb_build_object('repo_id', repo_id, 'commit_sha', commit_sha), 'attr:' || repo_id || ':' || commit_sha
   FROM repo_commits WHERE landed AND landed_at > '<T_backup>' ON CONFLICT DO NOTHING;
   -- snapshots of open PRs updated since T_backup (09 section 10 G29)
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), org_id, 'pr_snapshot', jsonb_build_object('pr_id', id, 'head_sha', head_sha), 'snap:' || id || ':' || head_sha
   FROM pull_requests WHERE state = 'open' AND head_sha IS NOT NULL AND updated_at > '<T_backup>' ON CONFLICT DO NOTHING;
   -- final records of PRs closed since T_backup
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), org_id, 'pr_final', jsonb_build_object('pr_id', id), 'final:' || id
   FROM pull_requests WHERE closed_at > '<T_backup>' ON CONFLICT DO NOTHING;
   ```
   With no usable backup, use the install date as `<T_backup>` here.
8. **Re-apply erasures.** The backup holds data that was erased afterwards. Every erasure request completed after `T_backup` runs again; the job is idempotent:
   ```sql
   UPDATE erasure_requests SET status = 'queued', completed_at = NULL WHERE status = 'done' AND mode = 'erasure' AND completed_at > '<T_backup>';
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), org_id, 'person_erasure', jsonb_build_object('erasure_request_id', id), 'erase:' || id
   FROM erasure_requests WHERE status = 'queued' ON CONFLICT DO NOTHING;
   ```
   Limit: the job finds the person's addresses in `person_emails` and `people`. An erasure of scope `all` removed them from Postgres, so its ClickHouse step cannot match the person
   again (T41 follow-up in [the hand-off](../handoffs/T43.md)). For those requests, re-insert the person's addresses from a Postgres point-in-time copy older than the erasure
   (see [restore-postgres.md](restore-postgres.md): restore to a new server, do not switch to it, read `person_emails` there) before the `UPDATE` above; the job deletes them again.
9. **Re-apply retention.** Data older than each `retention_days.*` setting came back with the backup. Run the daily job now, for every org:
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), id, 'retention_enforce', '{}'::jsonb, 'retention' FROM orgs ON CONFLICT DO NOTHING;
   ```
   Wait for the Step 8 and 9 jobs to be `done` (`SELECT kind, status, count(*) FROM jobs WHERE kind IN ('person_erasure','retention_enforce') AND created_at > now() - interval '3 hours' GROUP BY 1,2;`).
10. **Open up.** Resume the backups and bring everything back to the replica counts of the environment's values file (run `helm upgrade` with no `--set api.replicas`, `worker.replicas` or `otel.replicas`, which also restores the collector):
    ```sh
    helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag> --set migrate.enabled=true
    kubectl -n $NS patch cronjob clickhouse-backup-full clickhouse-backup-incremental clickhouse-snapshot -p '{"spec":{"suspend":false}}'
    kubectl -n $NS get deploy,statefulset
    ```
    Take a fresh full backup right away. `kubectl create job --from=cronjob/clickhouse-backup-full` would name it `full-<today>`, which exists already when today's full ran, and the Job fails. Use a unique name instead: apply the Step 4 Job manifest with the command
    `set -eu; clickhouse-backup create_remote full-$(date -u +%Y%m%d-%H%M%S)` (a name of the form `full-<digits and dashes>` is what the incremental job and the drill accept), then write the marker the way the CronJob does or wait for the next scheduled run.

## Verify
- Row counts per table are plausible against the drill's last output and against Postgres (`SELECT count(*) FROM repo_commits` against `chq --query "SELECT count() FROM gitai.repo_commits FINAL"`).
- Git-ai-derived tables match the raw archive: replay once more, nothing changes (counts before and after the second replay of the last window are equal).
- `chq --query "SELECT database, table, mutation_id FROM system.mutations WHERE NOT is_done"` returns no rows.
- No `failed` jobs in the Step 7 to 9 lists, and the dashboards show data up to now after `facts_sync` ran.
- The next hourly backup job succeeds and the marker `_last_success.json` moves.

Run in compose: the SQL statements (Postgres), the `chq` statements, and `replay-raw` through `docker compose run --rm -e CLICKHOUSE_URL=... api node server/packages/api/dist/main.js replay-raw ...`; the native
backup and restore the drill performs (`restore-drill.sh local`) is the compose equivalent of Steps 3 to 6. The `kubectl`, `helm`, `az` steps, the `clickhouse-backup` Job and the snapshot restore need the
cluster and have not been run (I6).

## Rollback
- Before Step 4 nothing changed on disk except the scaled-down workloads: undo with the Step 10 `helm upgrade` (without `--set api.replicas=0 ...`).
- After a failed restore, the old volume is still there if you used 4b (reclaim policy `Retain`): stop ClickHouse, delete the new claim, re-create a claim bound to the old volume, start ClickHouse. For the Step 4 restore,
  start over from Step 3 with the tables truncated; the backup in Blob is never modified by a restore.
- Re-enabled jobs are safe to leave on: they are idempotent.
