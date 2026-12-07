# Azure infrastructure (Terraform)

The same Azure environment as the Bicep in [`../bicep`](../README.md) (D61, 09 §10 G32): same resource names, SKUs, settings, firewall allow-list and outputs, from one inventory, [`../inventory.json`](../inventory.json). Deploy with either tool, never both on one resource group. The Helm chart in [`deploy/helm/gitai`](../../helm/README.md) is the same whichever tool created the resources.

Terraform 1.6 and later are under the Business Source Licence, which allows this internal use. OpenTofu 1.9 reads the same configuration if the deploying organisation prefers it (`tofu` for `terraform`; the state backend and the providers are the same); CI uses Terraform.

> **Status.** `terraform fmt -check`, `init -backend=false`, `validate` (Terraform 1.17.3, azurerm 4.14.0, azapi 2.1.0) and `tflint` 0.66.0 with the azurerm ruleset 0.27.0 pass. `plan` and `apply` have never run (no Azure subscription); the Azure-side behaviour in `docs/questions/T46-q2.md` is unverified. The `infra-validate-terraform` workflow and the I6 staging plan are the next checks.

| Path | What |
|---|---|
| `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf` | Root module: the resource group, one `module` call per area, the outputs, the pinned providers |
| `modules/*` | `network`, `dns`, `monitoring`, `storage`, `keyvault`, `firewall`, `aks`, `acr`, `postgres`, `identities`, `agc`, `email`, plus `private-endpoint` (used by four modules) |
| `envs/{staging,prod}.tfvars` | Variable values (placeholders to replace) |
| `backend/{staging,prod}.hcl` | `azurerm` backend settings, one state key per environment |
| `scripts/bootstrap-state.sh` | Creates the state account once (with `az`) |
| `scripts/mirror-providers.sh` | Offline validation: mirrors the providers and writes a CLI config |
| `.terraform-version`, `.tflint.hcl` | tfenv pin, tflint config |

Versions (09 §1): Terraform `= 1.9.8`, `hashicorp/azurerm` `= 4.14.0`, `Azure/azapi` `= 2.1.0`, tflint 0.54.0 with `tflint-ruleset-azurerm` 0.27.0.

## Variables

Same meaning and defaults as the Bicep parameters (camelCase there, snake_case here). Tags `app=gitai` and `env` are on every resource.

| Variable | Meaning |
|---|---|
| `env` | `staging` or `prod` |
| `location` | Azure region (default `westeurope`; the tfvars set the deployment region) |
| `name_suffix` | 3 to 6 lowercase letters or digits; makes the storage account, vault, registry, server and ACS names globally unique |
| `resource_group_name` | default `rg-gitai-<env>` (null) |
| `admin_group_object_id` | Entra group that administers the cluster (Azure RBAC cluster admin; local accounts are off) |
| `api_server_authorized_ip_ranges` | CIDR ranges that may reach the Kubernetes API; the firewall's public IP is added |
| `clickhouse_disk_alert_percent` | default 80 (NFR-022) |
| `bi_client_cidrs` | corporate ranges that may reach Cube SQL on 15432 |
| `public_base_url` | `PUBLIC_BASE_URL`; its host is allowed through the firewall |
| `alert_email` | receives the platform alerts |
| `postgres_admin_password` | sensitive; export `TF_VAR_postgres_admin_password`, never write it to a file |

The `.tfvars` files hold documentation placeholders (`203.0.113.0/24`, `example.com`, a zero GUID). Replace them on your own branch before the first apply.

## State bootstrap (once per environment)

State lives in resource group `rg-gitai-tfstate`, account `stgitaitfstate<name_suffix>`, container `tfstate`, key `<env>.tfstate`. The account has shared-key access off (the backend uses Entra, `use_azuread_auth = true`), public blob access off, blob versioning and 30-day soft delete on, and a firewall that admits only the operators' and CI's addresses. It is not managed by this configuration.

```sh
az login
az account set --subscription <subscription-id>
export STATE_ALLOWED_IPS="203.0.113.10 203.0.113.0/24"      # operators' and CI's public addresses
deploy/infra/terraform/scripts/bootstrap-state.sh staging westeurope gast01
```

`storage_account_name` in `backend/<env>.hcl` must match the `name_suffix` you passed.

## Plan, apply, destroy

```sh
export ARM_SUBSCRIPTION_ID=<subscription-id>          # azurerm 4 needs it; the login comes from az login or OIDC (ARM_USE_OIDC)
export TF_VAR_postgres_admin_password="$(<your secret source>)"   # a stored secret (password manager or CI secret), the same value every run: Key Vault secret migrate-database-url may use this login (../README.md)

terraform -chdir=deploy/infra/terraform init -backend-config=backend/staging.hcl
terraform -chdir=deploy/infra/terraform plan  -var-file=envs/staging.tfvars -out=plan.out
terraform -chdir=deploy/infra/terraform apply plan.out
terraform -chdir=deploy/infra/terraform output -json > /tmp/gitai-staging-outputs.json

# production: the same with backend/prod.hcl and envs/prod.tfvars
terraform -chdir=deploy/infra/terraform destroy -var-file=envs/staging.tfvars   # staging only; the vault has purge protection
```

Switching environments in one checkout: `terraform init -reconfigure -backend-config=backend/prod.hcl`.

**Lock file.** `.terraform.lock.hcl` is committed with checksums for `linux_amd64`, `linux_arm64` and `darwin_arm64` (`terraform providers lock -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_arm64`). Regenerate it the same way when a provider pin changes.

### State, secrets and network access

- **Containers.** The storage account has public network access disabled. The blob containers are created through the management plane (`storage_account_id` on `azurerm_storage_container`) and the provider block sets `storage { data_plane_available = false }`, so `apply` needs no route to the blob private endpoint. Both settings were validated only by `terraform validate`; confirm them at the first `plan` (T46-q1, closed).
- **Hosted plan job.** The `plan` job of the workflow runs on a GitHub-hosted runner. It still cannot reach a state account whose firewall admits only the operators' and CI's addresses unless the runner's address is allowed (or a self-hosted runner in the VNet is used).
- **Postgres admin password.** The password is a variable, so it is in plaintext in the Terraform state. Restrict `Storage Blob Data Reader` and `Contributor` on the `tfstate` container to the operators and CI. The server ignores later changes of the password (`lifecycle.ignore_changes`), so rotate it in Azure and in Key Vault, not through Terraform; pass the same stored value on every run.
- **Plan job identity.** The `plan` job uses OIDC and `environment: staging`. Restrict the federated credential subject of the Azure app to `repo:<org>/<repo>:environment:staging`.

## Fill the Helm values from the outputs

Outputs are named as in `inventory.json`: `aks_name`, `oidc_issuer_url`, `identity_client_ids` (a map: `api`, `worker`, `web`, `cube`, `otel`, `clickhouse-backup`, `migrate`, `alb`, `clickhouse`), `key_vault_uri`, `storage_account_url`, `postgres_fqdn`, `acr_login_server`, `firewall_public_ip`, plus `waf_policy_id`, `alb_id` and `smtp_sender_domain`.

```sh
out() { terraform -chdir=deploy/infra/terraform output -json "$1"; }
out identity_client_ids | jq -r 'to_entries[] | "identities.\(.key).clientId=\(.value)"'   # identities.<workload>.clientId
out key_vault_uri | jq -r .                                                          # keyVault.name is the host part
out storage_account_url | jq -r .                                                    # env.BLOB_ACCOUNT_URL
out acr_login_server | jq -r .                                                       # image.registry
```

Then follow [`../README.md`](../README.md) from "What stays manual" on: GitHub App, ACS SMTP user, Key Vault secrets, DNS record, Postgres owner login, ALB controller, image import.

## Key Vault secrets and the order of the first install

As in the Bicep, Terraform creates the vault and the role assignments but **no secret** (values are never in the repository or the state). The operator uploads every secret listed in [`../README.md`](../README.md), "Key Vault secrets", before the Helm chart is installed or upgraded. Two ordering rules:

- A missing secret stops every pod that mounts `gitai-kv` (the Secrets Store CSI driver cannot mount a missing object). `clickhouse-collector-password` (ClickHouse users, TS27 CHU1) is new: create it before upgrading an existing release.
- `clickhouse-admin-password`, `clickhouse-password`, `clickhouse-worker-password`, `clickhouse-collector-password`, `clickhouse-cube-password` and `clickhouse-backup-password` must exist before ClickHouse starts (G51, T43-q1); `migrate-database-url` before the migrate Job.

Access control is the same as in the Bicep (G24, G50, G51): `id-gitai-migrate` reads every secret; `id-gitai-clickhouse` reads exactly the six ClickHouse passwords; every other workload identity reads every secret except `migrate-database-url` and `clickhouse-admin-password` (ABAC conditions on the `Key Vault Secrets User` assignments in `modules/identities`). The Bicep allow-list has six ClickHouse secrets (CHU1 added the collector password, T42F1 the backup user's); this module copies it, and the parity test compares the two lists.

## `azapi` exceptions

| Resource | Why |
|---|---|
| `azapi_resource.waf` (`modules/agc`) | The Application Gateway for Containers WAF policy is `Microsoft.Network/applicationGatewayWebApplicationFirewallPolicies@2024-01-01` with `Microsoft_DefaultRuleSet` 2.1 in prevention mode. `azurerm` 4.14.0 has no rule set of that kind for `azurerm_web_application_firewall_policy`, and the task forbids approximating it. |

Everything else is `azurerm`. Resources that exist in Terraform only because Bicep sets the same thing inline (subnets and their associations, the extra node pools, the ACS domain link) are listed in `STRUCTURAL` in the parity test.

## Offline checks (09 §10 G38 item 8)

`validate` and `tflint` need no Azure credentials. To run them without registry access:

```sh
cd deploy/infra/terraform
scripts/mirror-providers.sh                      # once, with network: mirrors the pinned providers into .providers/ (git-ignored)
export TF_CLI_CONFIG_FILE="$PWD/.terraformrc"
terraform fmt -check -recursive
terraform init -backend=false && terraform validate
tflint --init && tflint --recursive
uv run --group e2e pytest ../tests/test_terraform_parity.py -q
```

The pytest file reads the `.tf` files as text, so it also runs with no Terraform installed. Set `TF_PLAN_JSON=<path to terraform show -json plan.out>` to also compare a real plan with the inventory (`test_plan_matches_inventory`); the manual run of the workflow does that.

## What the plan check proves

`plan` for staging, compared with `inventory.json`: every inventory resource appears with its name and SKU, and no resource type outside the inventory (plus `STRUCTURAL`) is planned. Run it from I6 (Azure access) for both tools, then deploy staging once with each.
