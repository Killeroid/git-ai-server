# Azure infrastructure (Bicep)

Everything Azure needs for the git-ai Teams server at the 1,000-engineer sizing (D35, 09 §10 G32): AKS, PostgreSQL Flexible Server, Storage, Key Vault, Container Registry, Application Gateway for Containers with a WAF policy, Azure Firewall for egress, managed identities, monitoring and Azure Communication Services Email. The Helm chart in [`deploy/helm/gitai`](../helm/README.md) deploys the application onto the cluster this creates.

| File | What |
|---|---|
| `bicep/main.bicep` | Subscription-scoped. Creates the resource group, calls one module per area |
| `bicep/modules/*.bicep` | `network`, `dns`, `monitoring`, `storage`, `keyvault`, `firewall`, `aks`, `acr`, `postgres`, `identities`, `agc`, `email`, plus `private-endpoint` (shared by four modules) and `node-rg-role` |
| `bicep/params/{staging,prod}.bicepparam` | Parameter values (placeholders to replace, see "Parameters") |
| `inventory.json` | The single list of resources, SKUs, settings, firewall rules and outputs. T46's Terraform is checked against the same file |
| `tests/` | `test_bicep_parity.py` (template against inventory and the task's sizing rows), `test_egress_allowlist_parity.py` (compose allow-list) |

Tools: Azure CLI with the Bicep CLI 0.30.23 (`az bicep install --version v0.30.23`), `kubectl`, `kubelogin`, `helm` 3.16.3.

## Parameters

| Parameter | Meaning |
|---|---|
| `env` | `staging` or `prod` |
| `location` | Azure region (the param files set it) |
| `nameSuffix` | 3 to 6 lowercase letters or digits; makes the storage account, vault, registry and server names globally unique |
| `resourceGroupName` | default `rg-gitai-<env>` |
| `adminGroupObjectId` | Entra group that administers the cluster (Azure RBAC cluster admin; local accounts are off) |
| `apiServerAuthorizedIpRanges` | CIDR ranges that may reach the Kubernetes API; the firewall's public IP is added by the template |
| `clickhouseDiskAlertPercent` | alert threshold for a full ClickHouse volume, default 80 (NFR-022) |
| `biClientCidrs` | corporate ranges allowed to reach Cube's SQL API on 15432 inside the VNet (G40 item 7) |
| `publicBaseUrl` | `PUBLIC_BASE_URL`; its host is allowed through the firewall so the reconciliation sandbox reaches the api (G39 item 12) |
| `alertEmail` | receives the platform alerts (disk, failed Jobs, secrets near expiry) |
| `postgresAdminPassword` | secure; the params read it from the environment variable `GITAI_PG_ADMIN_PASSWORD` and never store it |

The `.bicepparam` files hold documentation placeholders (`203.0.113.0/24`, `example.com`, a zero GUID). Replace them in your own branch before the first deployment.

## Deploy staging

```sh
az login
az account set --subscription <subscription-id>
export GITAI_PG_ADMIN_PASSWORD="$(openssl rand -base64 32)"   # keep it: Key Vault secret migrate-database-url uses this login unless you create an owner login (below)

# the .bicepparam file names its template (`using '../main.bicep'`), so it is the only file passed
az deployment sub what-if --location westeurope --parameters deploy/infra/bicep/params/staging.bicepparam
az deployment sub create --name gitai-staging --location westeurope \
  --parameters deploy/infra/bicep/params/staging.bicepparam --query properties.outputs

az aks get-credentials -g rg-gitai-staging -n aks-gitai-staging
kubelogin convert-kubeconfig -l azurecli
```

Outputs (named as in `inventory.json`): `aks_name`, `oidc_issuer_url`, `identity_client_ids` (a map: `api`, `worker`, `web`, `cube`, `otel`, `clickhouse-backup`, `migrate`, `alb`, `clickhouse`), `key_vault_uri`, `storage_account_url`, `postgres_fqdn`, `acr_login_server`, `firewall_public_ip`, plus `waf_policy_id`, `alb_id` and `smtp_sender_domain`. Put them into the Helm values: `identities.<workload>.clientId`, `keyVault.name`, `keyVault.tenantId`, `env.BLOB_ACCOUNT_URL`, `image.registry`. For production use `prod.bicepparam` and `--name gitai-prod`.

A subscription deployment is ordered by the template (network, DNS, monitoring, storage, key vault, firewall, AKS, registry, Postgres, identities, AGC, email). A rerun is idempotent. The firewall's private IP is fixed at `10.40.19.4` (Azure gives `AzureFirewallSubnet` its first usable address); the route table needs it before the firewall exists.

## What stays manual

These cannot be code (no secret values and no tenant-level consent in the repository):

1. **GitHub App.** Create it (webhook URL `<publicBaseUrl>/hooks/github`) and upload its private key, webhook secret and OAuth client secret (below).
2. **Identity-sync machine account** (G28): a GitHub machine account that owns the org (and the enterprise for enterprise SSO or EMU) with a classic PAT, scopes `read:org` and `read:enterprise`. Store it as `github-saml-token`.
3. **Entra app registration** for sign-in and directory sync, only when Entra is used (09 §10 G35): redirect URI `<publicBaseUrl>/auth/callback`, group claims; store `entra-client-secret`.
4. **Platform superuser.** Set `env.PLATFORM_SUPERUSER_EMAILS` (or `ENTRA_PLATFORM_SUPERUSER_GROUP_ID`) in the Helm values: at least one (ORG-025).
5. **ACS Email.** The template creates the Email Communication Service, its Azure-managed domain and the Communication Services resource, linked. Then: create an Entra app registration for SMTP authentication, give it the `Communication and Email Service Owner` role on the Communication Services resource (or a custom role with `Microsoft.Communication/CommunicationServices/Write`), add a client secret, and add an SMTP username in the portal (Communication Services, Email, SMTP usernames). Build `SMTP_URL` (`smtp://<username>:<password>@smtp.azurecomm.net:587`) and store it as `smtp-url`. Set `env.EMAIL_FROM` to `DoNotReply@<smtp_sender_domain output>`. The Azure-managed domain needs no DNS verification.
6. **Postgres Entra administrator** (optional, for people who sign in with Entra): `az postgres flexible-server ad-admin create -g rg-gitai-staging -s <postgres server> -u <group display name> -i <adminGroupObjectId> -t Group`.
7. **Key Vault secrets** (below).
8. **DNS record** for the public hostname: an `A` or `CNAME` to the Application Gateway for Containers frontend (`az network alb frontend show -g rg-gitai-staging --alb-name alb-gitai-staging -n fe-gitai --query fqdn`). Add the TLS certificate as Key Vault certificate `tls-cert`.
9. **Postgres owner login** for the migrate Job (below).
10. **ALB controller.** The template creates its identity (`id-gitai-alb`), the roles and the federated credential for `azure-alb-system:alb-controller-sa`; install the controller with Helm (see the chart README).

The vault has public network access disabled, so run the `az keyvault` commands from a host inside the VNet (a jump host, or `kubectl run` a pod with `az`), or from a pipeline agent with a private endpoint route. Your own account needs `Key Vault Secrets Officer` on the vault.

## Key Vault secrets

Names, and the variable each feeds (values are never in the repository):

| Secret | Feeds |
|---|---|
| `otel-proxy-token` | `OTEL_PROXY_TOKEN` (api and collector) |
| `database-url` | `DATABASE_URL`, the runtime login `gitai_app` |
| `migrate-database-url` | `MIGRATE_DATABASE_URL`, the schema owner; read only by `id-gitai-migrate` |
| `clickhouse-pg-password` | `CLICKHOUSE_PG_PASSWORD` (read-only dictionary login) |
| `clickhouse-password`, `clickhouse-cube-password`, `clickhouse-worker-password`, `clickhouse-collector-password`, `clickhouse-backup-password` | ClickHouse users `gitai`, `cube_ro`, `gitai_worker`, `gitai_collector`, `gitai_backup` (clickhouse-backup, T43) |
| `clickhouse-admin-password` | ClickHouse administrator password; read only by the migrate Job and the ClickHouse pod |
| `entra-client-secret` | `ENTRA_CLIENT_SECRET` (only when Entra is used) |
| `github-app-private-key`, `github-webhook-secret`, `github-oauth-client-secret`, `github-saml-token` | GitHub App and identity sync |
| `cube-api-secret` | `CUBE_API_SECRET` |
| `otel-shared-token`, `otel-jwt-private-key` | OTel pilot token and the RS256 signing key |
| `oauth-token-signing-secret` | `OAUTH_TOKEN_SIGNING_SECRET` (at least 32 bytes) |
| `gitai-service-api-key` | `GITAI_SERVICE_API_KEY` |
| `smtp-url`, `secrets-encryption-key` | `SMTP_URL`, `SECRETS_ENCRYPTION_KEY` (32 bytes, base64) |
| `tls-cert` | the public certificate (a Key Vault certificate) |

```sh
KV=$(az deployment sub show -n gitai-staging --query properties.outputs.key_vault_uri.value -o tsv | sed 's#https://##;s#\..*##')
az keyvault secret set --vault-name "$KV" --name cube-api-secret --value "$(openssl rand -hex 32)"

# Expiring secrets (D56, G28): expiry one year after every rotation. Key Vault logs SecretNearExpiry 30 days before,
# and the log alert `alert-secret-near-expiry-gitai-<env>` mails alertEmail.
EXP="$(date -u -d '+365 days' +%Y-%m-%dT%H:%MZ)"
az keyvault secret set --vault-name "$KV" --name github-saml-token       --file ./github-saml-token.txt --expires "$EXP"
az keyvault secret set --vault-name "$KV" --name otel-jwt-private-key    --file ./otel-jwt.pem          --expires "$EXP"
```

Access control (09 §10 G24, G50): `id-gitai-migrate` can read every secret in the vault, `migrate-database-url` included; every other workload identity can read every secret except `migrate-database-url` and `clickhouse-admin-password` (09 §10 G50 item 1). The exclusion is an Azure ABAC condition on that identity's `Key Vault Secrets User` role assignment (it works before the secrets exist). The chart decides which secrets a pod mounts; for example `clickhouse-admin-password` is also unreadable to them, and is mounted only in the migrate Job. `id-gitai-clickhouse` (the ClickHouse pod, which mounts its own passwords through `gitai-kv-clickhouse`, 09 §10 G51) can read exactly the six ClickHouse passwords: `clickhouse-admin-password`, `clickhouse-password`, `clickhouse-worker-password`, `clickhouse-collector-password`, `clickhouse-cube-password` and `clickhouse-backup-password`. The roles are assigned per identity in `modules/identities.bicep`.

### The migrate login (G24)

`migrate-database-url` is the schema owner. The simplest value is the Flexible Server admin (`gitaiadmin`, password `GITAI_PG_ADMIN_PASSWORD`). To use a dedicated owner login instead, once, from inside the VNet as the admin:

```sql
CREATE ROLE gitai_owner LOGIN PASSWORD '<password>' CREATEROLE;
GRANT gitai_owner TO gitaiadmin;
ALTER DATABASE gitai OWNER TO gitai_owner;
ALTER SCHEMA public OWNER TO gitai_owner;
```

Then `migrate-database-url` is `postgres://gitai_owner:<password>@<postgres_fqdn>:5432/gitai?sslmode=require`. `node server/packages/api/dist/main.js migrate` creates the runtime login `gitai_app` and the dictionary login `gitai_dict`; their URLs go into `database-url` and (password only) `clickhouse-pg-password`.

## Egress and the firewall allow-list

All outbound traffic from the node subnets goes through Azure Firewall Basic (route table on `aks-nodes` and `aks-api`, AKS `outboundType: userDefinedRouting`). Everything not allowed is denied and logged.

Allowed (from `firewall` in `inventory.json`; the single source for Bicep, Terraform and compose):

- **Application rules (HTTPS 443), both node subnets:** `github.com`, `api.github.com`, `codeload.github.com`, `*.githubusercontent.com`; `login.microsoftonline.com`, `graph.microsoft.com`; the Azure Monitor endpoints `*.ods.opinsights.azure.com`, `*.oms.opinsights.azure.com`, `*.monitoring.azure.com`, `*.handler.control.monitoring.azure.com`; the FQDN tag `AzureKubernetesService`; the host of `publicBaseUrl`.
- **Application rule, `aks-api` only (G37):** any host on 443. The api pods run on their own node pool and subnet; the api's own host allow-list limits what it calls.
- **Network rules:** `AzureCloud.<region>` TCP 443 and 9000, UDP 1194 (AKS), NTP `ntp.ubuntu.com` UDP 123, and `smtp.azurecomm.net` TCP 587 from `aks-api` only (the api sends sign-in mail).

Add a host: edit `firewall.application_rules` in `inventory.json` and the rule in `modules/firewall.bicep` in the same change (and tell T46's owner); if it is an `aks-nodes` rule with a fixed host, add it to `deploy/compose/egress/allowlist.dev.txt` too (`test_egress_allowlist_parity.py` compares them). The tests fail until all agree.

Denied requests, in Log Analytics (resource-specific tables):

```kusto
AZFWApplicationRule | where Action == "Deny" | summarize count() by Fqdn, SourceIp | top 50 by count_
AZFWNetworkRule     | where Action == "Deny" | summarize count() by DestinationIp, DestinationPort | top 50 by count_
```

## Third-party images (ACR)

The chart pulls only from `image.registry` (`<acr_login_server>`). Import every third-party image once, and again when its pinned version changes:

```sh
ACR=<acr name, the part of acr_login_server before .azurecr.io>
az acr import -n "$ACR" --source docker.io/clickhouse/clickhouse-server:25.8     --image clickhouse/clickhouse-server:25.8
az acr import -n "$ACR" --source docker.io/altinity/clickhouse-operator:0.24.5   --image altinity/clickhouse-operator:0.24.5
az acr import -n "$ACR" --source docker.io/altinity/metrics-exporter:0.24.5      --image altinity/metrics-exporter:0.24.5
```

CI builds `gitai-server` (the `api` target of `server/Dockerfile`: the api, the worker and the migrate Job), `gitai-web`, `gitai-cube` and `gitai-otel`, so they need no import. T43 (the clickhouse-backup image) and T44 (k6) add their own `az acr import` lines in their runbooks. Note for I6: the registry has public network access disabled; if `az acr import` is refused from your workstation, run it from inside the VNet.

## Storage and retention

Containers `raw`, `cas`, `backups`, `downloads`, `cache`; blob and container soft delete 14 days; the account is ZRS with no public access. Lifecycle rules:

- `raw`: blobs older than 35 days are deleted, except held uploads under `raw/pending/`, which only `pending_release`, `pending_purge` and `join_request_expiry` remove. Azure lifecycle rules have no exclude filter, so the rule lists the sixteen hexadecimal first characters of the org id in two rules (`raw-35d-0-7`, `raw-35d-8-f`); `pending` starts with `p` and is never matched.
- `cache`: every blob after 30 days (09 §10 E2; T36 keeps `pr-attribution/...` there).
- `backups`: `backups/clickhouse/` after 30 days.
- `downloads`: no rule (G27).

**The 35 days must equal the setting `retention_days.raw_uploads`** (default 35). If an admin changes the setting, the operator changes `daysAfterModificationGreaterThan` in `modules/storage.bicep` for both `raw-35d-*` rules (and the inventory) and redeploys.

## Ingress and WAF

Application Gateway for Containers is the only public entry. `waf-gitai-<env>` uses the Microsoft Default Rule Set 2.1 in prevention mode. Azure exposes no paranoia-level or threshold setting for DRS 2.1: `inventory.json` (`waf`) records the values compose's `waf` profile uses (paranoia 1, inbound 5, outbound 4) so the two stay comparable. A false positive found by `task test:e2e:waf` becomes an exclusion in `modules/agc.bicep` (`managedRules.exclusions`), recorded in `waf.exclusions` in the inventory, each with a comment giving the rule id, the route and the reason.

Cube's SQL API (15432) is exposed only through an internal load balancer Service in the VNet; the NSG `nsg-aks-nodes-gitai-<env>` admits it from `biClientCidrs` only (never through Application Gateway, never a public IP).

## Inventory format (read by T46)

`inventory.json` keys: `resources` (each `key`, `bicep_type`, `terraform_type`, `name`, `sku`, `settings`), `firewall` (`application_rules`, `network_rules`), `outputs`, `waf`.

- `name` uses `{env}` and `{suffix}` (`nameSuffix`); `*` means "any" (role assignments are named by guid).
- `settings` keys are ARM paths into the resource (`properties.x.y`, `properties.agentPoolProfiles[name=app].vmSize`); a value `contains:<text>` is a substring check.
- `sku` is the SKU name, or an object (`{name, tier}`) for resources that have both.
- Rules have `sources` naming subnets (`aks-nodes`, `aks-api`); `{public_host}` is the host of `publicBaseUrl` and `{location}` the region.
- Where Terraform has no resource of its own for a Bicep child resource, `terraform_type` names the resource that holds it (blob service and DNS zone groups: `azurerm_storage_account`, `azurerm_private_endpoint`); where azurerm has no resource (the AGC WAF policy) it is `azapi_resource`.

## Checks

```sh
export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1   # only where libicu is missing
az bicep build -f deploy/infra/bicep/main.bicep --stdout >/dev/null
az bicep lint  -f deploy/infra/bicep/main.bicep
uv run --group e2e pytest deploy/infra/tests -q
```

`what-if` and `create` need Azure; everything above runs offline (09 §10 G38 item 8).
