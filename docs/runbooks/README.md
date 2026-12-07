# Runbooks

On-call procedures for the git-ai Teams server on AKS (T43). Each runbook has the same five sections: When to use, Prerequisites,
Steps, Verify, Rollback. Commands are exact; replace only the values in angle brackets.

| Runbook | Use it when |
|---|---|
| [rotate-github-app-key.md](rotate-github-app-key.md) | The GitHub App private key is rotated or may be compromised |
| [rerun-pr-reconciliation.md](rerun-pr-reconciliation.md) | A merged PR has wrong or missing attribution |
| [replay-webhooks.md](replay-webhooks.md) | GitHub deliveries were lost or failed during an outage |
| [restore-clickhouse.md](restore-clickhouse.md) | ClickHouse lost data or its disk |
| [restore-postgres.md](restore-postgres.md) | Postgres lost data (point-in-time restore) |
| [rotate-otel-signing-key.md](rotate-otel-signing-key.md) | Yearly, or the OTel token signing key may be compromised |
| [rotate-github-saml-token.md](rotate-github-saml-token.md) | Yearly, before the Key Vault expiry alert, or on suspected compromise |
| [rotate-otel-proxy-token.md](rotate-otel-proxy-token.md) | The api-to-collector token may be compromised, or staff with access leave |
| [rotate-secrets-encryption-key.md](rotate-secrets-encryption-key.md) | The key that encrypts stored OIDC client secrets may be compromised |
| [mirror-gitai-release.md](mirror-gitai-release.md) | Upstream removed the pinned git-ai release |

The backup design, schedules, retention and the restore drill are in [deploy/backup/README.md](../../deploy/backup/README.md).

## Conventions used in every runbook

Namespace and names come from the chart in `deploy/helm/gitai/`. Set these once in your shell:

```sh
export NS=gitai                          # Kubernetes namespace
export KV=<key vault name>               # keyVault.name of the environment values file
export REG=<acr login server>            # image.registry
```

ClickHouse SQL (the single ClickHouse pod of the `ClickHouseInstallation` named `gitai`; the admin user is `gitai_admin`):

```sh
# -i passes stdin on (heredocs and pipes); the password is read inside the pod from the mounted secret, so it is never in an argument list
chq() { kubectl -n $NS exec -i chi-gitai-main-0-0-0 -c clickhouse -- sh -c 'CLICKHOUSE_PASSWORD="$(cat /secrets/clickhouse-admin-password)" exec clickhouse-client --user gitai_admin "$@"' sh "$@"; }
chq --query "SELECT version()"
```

Postgres SQL runs as the schema owner (row-level security does not hide rows from it). Postgres has a private endpoint only, so run
`psql` from a pod that the NetworkPolicies let reach port 5432. The pod labelled `app=migrate` has that path:

```sh
export PGURL="$(az keyvault secret show --vault-name $KV --name migrate-database-url --query value -o tsv)"
kubectl -n $NS run psql-ops --rm -it --restart=Never --labels app=migrate --image=$REG/postgres:16 \
  --env PGURL="$PGURL" --command -- sh -c 'psql "$PGURL"'
```

(Import the image once with `az acr import --name <acr> --source docker.io/library/postgres:16 --image postgres:16`.) The SQL in the
runbooks is plain SQL: paste it at the `psql` prompt, or run it as `psql "$PGURL" -c '...'`.

Job and queue facts the runbooks rely on (09 section 6): a job is a row of `jobs` with `kind`, `org_id`, `payload`, `dedupe_key` and
`status` (`queued`, `running`, `parked`, `done`, `failed`). A second row with the same `(org_id, dedupe_key)` is refused while the
first is `queued`, `running` or `parked`. The worker picks queued rows up within seconds; watch with

```sql
SELECT kind, status, attempts, last_error FROM jobs WHERE id = '<job id>';
```

## Other secrets

`gitai-service-api-key` (the worker's bootstrap key, `GITAI_SERVICE_API_KEY`) must be `gai_` followed by 40 letters or digits, or the api refuses to start. Rotating it (new Key Vault version, then
`kubectl -n $NS rollout restart deploy/api statefulset/worker`) revokes the previous bootstrap key row at the next api start (T12). Generate one with
`printf 'gai_%s' "$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 40)"`.

## Which commands were run

Every runbook states, in its Verify section, which commands were run against the compose stack (`task stack:test`) and which need the
cluster (kubectl, az, helm against AKS) and have not been run yet. The cluster commands are run for the first time in the I6 staging
checkpoint.
