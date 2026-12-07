# Restore Postgres (point-in-time)

## When to use
- Postgres lost or corrupted data (a bad migration, a mistaken delete, a dropped table). The Flexible Server keeps 35 days of point-in-time recovery (PITR); no other Postgres backup tool is used.
- Not for ClickHouse ([restore-clickhouse.md](restore-clickhouse.md)). A Postgres restore rewinds the job queue, notes, PRs, API keys, people and the audit log to the restore time: everything written after it is gone from Postgres.

## Prerequisites
- `az` with Contributor on the resource group, `kubectl` and `helm` for the cluster, the [README](README.md) variables (`NS`, `KV`, `REG`).
- The restore time `<T>` in UTC (RFC 3339), a minute before the damage. Server names from the Bicep outputs: `<old server>` (for example `psql-gitai-staging-gast01`), resource group `<rg>`.
- Export what a rewind would lose and that matters for privacy, while the old server still works (the old server stays until Step 9):
  ```sh
  psql "$PGURL" -c "\copy (SELECT * FROM erasure_requests WHERE status = 'done' AND completed_at > '<T>') TO 'erasure_after_T.csv' CSV HEADER"
  ```
  Erasures completed after `<T>` are undone by the restore (the person rows come back un-pseudonymised). Step 7 re-applies them.

## Steps
1. Stop writers so nothing is lost twice and nothing writes to the old database during the switch:
   ```sh
   kubectl -n $NS scale deploy/api --replicas=0; kubectl -n $NS scale statefulset/worker --replicas=0
   ```
   (A later `helm upgrade` restores the replica counts.) Git-ai clients retry uploads, so data sent meanwhile arrives after Step 8.
2. Restore to a new server at time `<T>`:
   ```sh
   az postgres flexible-server restore --resource-group <rg> --name <new server> --source-server <old server> --restore-time <T>
   ```
   The new server copies the data, the roles (`gitai_app`, `gitai_dict`, the schema owner) and the admin login, but not the private endpoint: create one for it in the same subnet and
   Private DNS zone as the old one (`az network private-endpoint create ... --group-id postgresqlServer`, with a DNS zone group; the Bicep module `postgres.bicep` is the reference).
3. Point the secrets at the new host. The host name is inside both URLs; keep the rest:
   ```sh
   NEW=<new server>.postgres.database.azure.com
   for s in database-url migrate-database-url; do
     v="$(az keyvault secret show --vault-name $KV --name $s --query value -o tsv)"
     az keyvault secret set --vault-name $KV --name $s --value "$(printf '%s' "$v" | sed "s#@[^:/]*#@$NEW#")" -o none
   done
   ```
   Set `env.CLICKHOUSE_PG_HOST: <new host>` in the environment's values file as well (ClickHouse dictionaries read Postgres through it).
4. Roll the change out with the chart (migrate runs as a hook, which also proves the schema owner login works on the new server) and start the workloads:
   ```sh
   helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag>
   kubectl -n $NS rollout restart deploy/api statefulset/worker
   ```
5. Re-point the ClickHouse dictionaries: their definition embeds the old host (migration 0401, `SOURCE(POSTGRESQL(host ...))`; the password is `clickhouse-pg-password`). Recreate the five:
   ```sh
   PGPASSWORD_CH="$(az keyvault secret show --vault-name $KV --name clickhouse-pg-password --query value -o tsv)"
   src() { printf "SOURCE(POSTGRESQL(host '%s' port 5432 user 'gitai_dict' password '%s' db 'gitai' table '%s'))" "$NEW" "$PGPASSWORD_CH" "$1"; }
   chq --multiquery <<SQL
   CREATE OR REPLACE DICTIONARY gitai.dict_person (id UUID, display_name String, primary_email String, active UInt8) PRIMARY KEY id $(src ch_dict_person) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);
   CREATE OR REPLACE DICTIONARY gitai.dict_person_by_email (email String, person_id UUID) PRIMARY KEY email $(src ch_dict_person_by_email) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);
   CREATE OR REPLACE DICTIONARY gitai.dict_team_members (org_id UUID, person_id UUID, team_ids Array(UUID)) PRIMARY KEY org_id, person_id $(src ch_dict_person_teams) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);
   CREATE OR REPLACE DICTIONARY gitai.dict_repo (id UUID, full_name String, url_normalized String, url_key String, default_branch String) PRIMARY KEY id $(src ch_dict_repo) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);
   CREATE OR REPLACE DICTIONARY gitai.dict_repo_by_url (url_key String, repo_id UUID) PRIMARY KEY url_key $(src ch_dict_repo_by_url) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);
   SYSTEM RELOAD DICTIONARY gitai.dict_person;
   SYSTEM RELOAD DICTIONARY gitai.dict_person_by_email;
   SYSTEM RELOAD DICTIONARY gitai.dict_team_members;
   SYSTEM RELOAD DICTIONARY gitai.dict_repo;
   SYSTEM RELOAD DICTIONARY gitai.dict_repo_by_url;
   SQL
   ```
6. Rebuild the ClickHouse copies of Postgres tables: `DELETE FROM facts_sync_watermarks;` on the new server (the worker's `facts_sync`, every 2 minutes, copies everything again).
7. Re-apply erasures completed after `<T>` (the file of the Prerequisites; `\copy` it into a scratch table, then):
   ```sql
   CREATE TEMP TABLE erased (LIKE erasure_requests);
   \copy erased FROM 'erasure_after_T.csv' CSV HEADER
   INSERT INTO erasure_requests SELECT * FROM erased ON CONFLICT (id) DO UPDATE SET status = 'queued', completed_at = NULL;
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), org_id, 'person_erasure', jsonb_build_object('erasure_request_id', id), 'erase:' || id FROM erased ON CONFLICT DO NOTHING;
   ```
   Then replay what GitHub sent in the lost window: [replay-webhooks.md](replay-webhooks.md) (path A finds nothing for the lost window, so use path B), and re-run reconciliation for PRs merged in it ([rerun-pr-reconciliation.md](rerun-pr-reconciliation.md)).
8. Open up: `kubectl -n $NS get deploy,statefulset` shows the normal replicas (the Step 4 upgrade restored them). Clients that kept retrying now deliver their uploads.
9. After a day without problems, delete the old server: `az postgres flexible-server delete --resource-group <rg> --name <old server>`. Keep it until then.

## Verify
- `SELECT max(at) FROM audit_log;` on the new server is just before `<T>` and starts moving again; `SELECT status, count(*) FROM jobs GROUP BY 1;` shows `queued` draining.
- `kubectl -n $NS logs deploy/api --since=5m` has no database errors; `/readyz` is 200.
- Sign in through the web app, open the dashboard (dictionaries work: names show, not ids), and check one person's `erasure_requests` row is `done` again after the Step 7 jobs ran.
- ClickHouse dictionary status: `chq --query "SELECT name, status, last_exception FROM system.dictionaries WHERE database = 'gitai'"` shows `LOADED` and an empty `last_exception`.

Run in compose: the dictionary statements of Step 5 (against the scratch ClickHouse, with host `postgres`) and the SQL of Steps 6 and 7. The `az`, `helm` and Key Vault steps need Azure and have not been run (I6).

## Rollback
- Until Step 9 the old server is untouched. To go back: set `database-url` and `migrate-database-url` and `env.CLICKHOUSE_PG_HOST` to the old host, `helm upgrade`, restart api and worker, re-run Step 5 with the old host. Writes made on the new server since Step 4 are lost.
- After deleting the old server, the new server is the only copy: take its own PITR window as the safety net (35 days).
