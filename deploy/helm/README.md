# Helm chart: `deploy/helm/gitai`

Deploys api, worker, web, Cube, the OTel Collector and ClickHouse (through the Altinity operator) onto AKS (T42). The Azure resources it needs come from [`deploy/infra`](../infra/README.md). Contracts: 09 §10 G24, G33, G38 item 7, G40, G50, G51.

```
deploy/helm/gitai/
  Chart.yaml, Chart.lock        operator subchart altinity-clickhouse-operator 0.24.5 (pinned)
  values.yaml                   defaults; values-staging.yaml, values-local.yaml
  templates/                    one file per workload, plus gateway, network policies, storage, Key Vault classes
```

## What the chart creates

| Object | Notes |
|---|---|
| Deployments `api` (2), `web` (1), `cube` (1), `otel-collector` (2); StatefulSet `worker` (1, a 512 Gi mirror disk per replica, and per pod `emptyDir`s at `/var/lib/gitai/sandboxes` (`worker.sandboxSizeLimit`, T33), `/home/gitai` (HOME) and `/tmp`; the root file system stays read-only) | PodDisruptionBudgets on `api` and `otel-collector`. The api runs on node pool `api` (`pool=api`, taint `gitai/api=true`). |
| `ClickHouseInstallation` `gitai` | 1 shard, 1 replica, no Keeper, pool `clickhouse`, 1 Ti disk from `managed-csi-premium-zrs`; Service `clickhouse-gitai` (ClusterIP). Users with direct grants and no roles (G50 item 2): `gitai_admin` (migrate Job only, all privileges), `gitai` (api) and `gitai_worker` (`SELECT, INSERT, ALTER DELETE, ALTER UPDATE, dictGet` on `gitai.*`, the worker also the same minus `dictGet` on `otel_quarantine.*`; no `ALL`, `DROP`, `TRUNCATE` or `CREATE`, as `api migrate` grants them in compose), `gitai_collector` (write-only: `INSERT` on `gitai_landing.*` and `otel_quarantine.*`, OTL-010), `cube_ro` (`SELECT` on `gitai.*`) and `gitai_backup` (`SELECT, ALTER FREEZE PARTITION` on `gitai.*`, `gitai_landing.*`, `otel_quarantine.*`, `SELECT` on `system.*`; used by T43's backup CronJobs). |
| `Job` `migrate` | Helm `pre-install,pre-upgrade` hook running `node server/packages/api/dist/main.js migrate` (`migrate.command`) as ClickHouse user `gitai_admin`. Rendered only when `migrate.enabled` is `true`. |
| `SecretProviderClass` `gitai-kv`, `gitai-kv-migrate`, `gitai-kv-clickhouse` | Key Vault through the CSI driver. Synced Secrets: `gitai-secrets` and `gitai-tls` (mounted by `api`, which keeps them alive), `gitai-migrate-secrets` (the migrate Job only), `gitai-clickhouse-users` (mounted by the ClickHouse pod, G51). |
| `Gateway` `gitai`, `HTTPRoute`s `api`, `web` (and `otlp` in `oidc` or `shared` mode), `WebApplicationFirewallPolicy` | One HTTPS listener, no HTTP listener. `/internal/*` is never routed. `/healthz` (fixed body) goes to the api; `/readyz` does not: on failure it names the unreachable stores and each call probes Postgres, ClickHouse and Blob, so it stays a pod probe. |
| `NetworkPolicy` | `default-deny` (ingress and egress), `allow-dns`, then one allow per row of the traffic table in T42 (the `flows` list in `networkpolicies.yaml`), plus the rows the chart's own objects need. |
| `StorageClass` `managed-csi-premium-zrs`, `VolumeSnapshotClass` `csi-azuredisk-vsc`, ServiceAccount `clickhouse-backup` | Used by T43. On AKS the snapshot class may already exist: set `storage.classes.create=false` then. |
| Service `cube-sql` | Cube's SQL API (15432) on an internal load balancer only (G40). The corporate source ranges are the Bicep `biClientCidrs` and `cube.sqlApi.clientCidrs`. |

The api, worker and migrate Job run one image, `<image.registry>/gitai-server:<image.tag>` (the `api` target of `server/Dockerfile`), with the commands `api.command`, `worker.command` and `migrate.command` (working directory `/app`). They run as uid 10001 with a read-only root file system and an `emptyDir` at `/tmp`. `NODE_OPTIONS` carries `--disable-warning=UNDICI-EHPA` and `--max-old-space-size=<api.nodeMaxOldSpaceMiB or worker.nodeMaxOldSpaceMiB>`; those two numbers and the memory requests and limits are placeholders until T44's load test measures them.

Pods are labelled `app: <name>`; T43's backup pods must carry `app: clickhouse-backup` so the `clickhouse-backup-blob` policy selects them.

## Values you fill from the Bicep outputs

| Value | Bicep output |
|---|---|
| `image.registry` | `acr_login_server` |
| `storage.accountUrl` | `storage_account_url` |
| `keyVault.name`, `keyVault.tenantId` | `key_vault_uri` (the name), the tenant |
| `identities.<workload>.clientId` (`api`, `worker`, `web`, `cube`, `otel`, `clickhouse-backup`, `migrate`, `clickhouse`) | `identity_client_ids` |
| `gateway.albId`, `gateway.wafPolicyId` | `alb_id`, `waf_policy_id` |
| `env.CLICKHOUSE_PG_HOST` | `postgres_fqdn` |

`values-staging.yaml` holds fake ids; replace every one. The operator subchart cannot read `image.registry`, so its two image repositories are repeated in the environment values file (`altinity-clickhouse-operator.operator.image.repository`, `.metrics.image.repository`).

`env.*` carries the non-secret variables of 09 §7 and §10 F2 by name (for example `GITHUB_APP_ID`, `ENTRA_TENANT_ID`, `EMAIL_FROM`, `PLATFORM_SUPERUSER_EMAILS`). `env.clickhousePgUser` sets `CLICKHOUSE_PG_USER` (default `gitai_dict`). The chart refuses `DEV_AUTH`, `TEST_CLOCK_ENABLED` and any name it sets itself, so `APP_ENV=prod` cannot be overridden. Every secret variable comes from Key Vault; no secret is a value.

## Staging, step by step

Prerequisites: the Bicep deployment is done and the secrets are uploaded to Key Vault (see `deploy/infra/README.md`), and every third-party image is in the registry.

```sh
az aks get-credentials -g rg-gitai-staging -n aks-gitai-staging --overwrite-existing
helm repo add altinity https://helm.altinity.com   # once per machine; the operator subchart comes from here
helm dependency build deploy/helm/gitai
```

**First install on a new cluster takes two steps** (09 §10 G50 item 3). ClickHouse is a chart resource, and Helm runs `pre-install` hooks before it creates anything, so the migrate hook cannot reach ClickHouse yet:

```sh
# 1. everything except the migration (--create-namespace the first time; do not use --wait)
helm upgrade --install gitai deploy/helm/gitai -n gitai --create-namespace \
  -f deploy/helm/gitai/values-staging.yaml --set migrate.enabled=false
kubectl -n gitai get pods -w        # wait until clickhouse-gitai-main-0-0-0 is Running

# 2. the normal command: the pre-upgrade hook runs node server/packages/api/dist/main.js migrate, then the rollout continues
helm upgrade --install gitai deploy/helm/gitai -n gitai -f deploy/helm/gitai/values-staging.yaml --timeout 20m
```

Until step 2 finishes, api and worker restart: the runtime login `gitai_app` does not exist before the migration. Every later release is the normal command only.

Check:

```sh
kubectl -n gitai get pods,job
curl -fsS https://<host>/healthz        # /readyz is not routed (see above): kubectl -n gitai get pods shows readiness
git-ai login          # against the new host
```

Validate without a cluster (what CI runs):

```sh
helm lint deploy/helm/gitai -f deploy/helm/gitai/values-staging.yaml
helm template gitai deploy/helm/gitai -n gitai -f deploy/helm/gitai/values-staging.yaml | kubeconform -strict -ignore-missing-schemas
uv run --group e2e pytest deploy/helm/tests -q
```

## Key Vault ordering: the ClickHouse passwords (CHU1, T43-q1)
`clickhouse-collector-password` (CHU1) must exist in Key Vault before `helm upgrade`. `clickhouse-backup-password` (T43-q1, user `gitai_backup`) must exist **before you set `backup.credentialsReady`, and before `helm upgrade` when it is true**: the user, its password key and its entry in `gitai-kv-clickhouse` are rendered only with that flag, so ClickHouse does not depend on the secret while backups are off. A Key Vault object that is missing makes the CSI mount fail, and **a missing CSI secret stops every pod that mounts `gitai-kv`** (api, worker, web, collector) and the ClickHouse pod (`gitai-kv-clickhouse`). Order for an existing release:

1. Upload the secrets (any random value of 32 or more characters; not shared with anything else).
2. Apply the infrastructure that carries the updated ABAC condition of `id-gitai-clickhouse` (Bicep `identities.bicep` or Terraform `modules/identities`: six ClickHouse secret names). The infrastructure may be ahead of the chart: the secret may exist before the flag is set.
3. Then `helm upgrade`. `values-staging.yaml` sets `backup.credentialsReady: true`, so the backup CronJobs render with the same upgrade; `values-local.yaml` keeps it off (no workload identity).

The password of a ClickHouse user is read from Secret `gitai-clickhouse-users` when the ClickHouse pod starts: rotate it by changing the Key Vault secret, then restarting the pod.

**Open for I6:** `gitai_backup` holds `SELECT` on `gitai.*`, `gitai_landing.*` and `otel_quarantine.*`, which makes transcripts and OTel content readable by that user (AGENTS.md section 7). I6 must test `clickhouse-backup` with only `ALTER FREEZE PARTITION` plus `SELECT ON system.*` and drop the data-database `SELECT` if it still works (docs/questions/T42F1-q1.md).

## Values added by the T42F1 fix-up
| Value | Default | Meaning |
|---|---|---|
| `worker.sandboxSizeLimit` | `50Gi` | Size limit of the per-pod `emptyDir` at `/var/lib/gitai/sandboxes` (one clone per running reconcile job; the pod is evicted above it). Never a shared volume. |
| `extraCaCerts.configMapName` or `.secretName`, `.key` | empty, `ca.crt` | Mounts a PEM bundle read-only at `/etc/gitai/extra-ca` and sets `NODE_EXTRA_CA_CERTS` on api and worker (a private OIDC issuer; the kind profile). Set one source, not both. **Production must use `secretName`**: a ConfigMap can be edited by anyone who can edit ConfigMaps in the namespace, a Secret is under the stricter access; the kind profile uses the ConfigMap variant (a public CA, a throwaway cluster). Off by default; `APP_ENV=prod` rules are unchanged. `env.NODE_EXTRA_CA_CERTS` is refused. |
| `cube.cacheAndQueueDriver` | `memory` | Cube in production mode defaults to Cube Store and stays not ready without `CUBEJS_CUBESTORE_HOST`. The chart runs one Cube replica and no Cube Store, so the in-memory driver is the safe default; the chart refuses it with `cube.replicas` above 1. For more replicas or pre-aggregations set `cubestore` and `cube.cubestore.host` (a Cube Store service the chart does not deploy). |
| `backup.credentialsReady` | `false` (`true` in `values-staging.yaml`) | Renders T43's backup objects, the `gitai_backup` ClickHouse user and the `clickhouse-backup-password` entry of `gitai-kv-clickhouse` once the secret exists. |
| `worker.resources.*.ephemeral-storage` | request `50Gi`, limit `52Gi` | The request equals `worker.sandboxSizeLimit`; the limit adds `/home/gitai` and `/tmp`. Keep them in step when changing the size limit. |

## Modes

- `otel.authenticator`: `proxy` (default) sends `/v1/otlp/*` to the api, and only api pods may reach the collector's OTLP ports. `oidc` or `shared` sends `/v1/otlp/*` to the collector with the prefix stripped. Changing it is a redeploy.
- `migrate.enabled=false` skips the migrate Job (first install only).
- `entra.enabled=false` drops `entra-client-secret` from the Key Vault class and the env when the deployment has no Entra.

## Local profile (`values-local.yaml`, 09 §10 G38 item 7)

`secrets.source=kubernetes`, `gateway.className=envoy`, `storage.className=standard`, registry `localhost:5001`, `identity.workload=false`, `egress.proxy` set. No Key Vault class and no WAF policy is rendered. T49's `kind:up` creates these Secrets from the compose values before installing:

| Secret | Keys |
|---|---|
| `gitai-secrets` | `database-url`, `clickhouse-pg-password`, `github-webhook-secret`, `github-oauth-client-secret`, `github-saml-token`, `cube-api-secret`, `oauth-token-signing-secret`, `gitai-service-api-key`, `smtp-url`, `secrets-encryption-key`, `otel-proxy-token`, `clickhouse-password`, `clickhouse-worker-password`, `clickhouse-cube-password`, `blob-connection-string`, `github-app-private-key`, `otel-jwt-private-key` |
| `gitai-migrate-secrets` | the same keys, plus `migrate-database-url` and `clickhouse-admin-password` |
| `gitai-clickhouse-users` | `clickhouse-admin-password`, `clickhouse-password`, `clickhouse-worker-password`, `clickhouse-collector-password`, `clickhouse-cube-password`, `clickhouse-backup-password` |
| `gitai-tls` | `tls.crt`, `tls.key` for the Envoy listener |

The local profile still renders the migrate hook; on kind the first install follows the same two steps.
