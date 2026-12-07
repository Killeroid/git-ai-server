# T46 — Terraform for the Azure resources

> Incorporates 09 §10 amendments: A6, G32, G35, G37, G38, G41, G45, G50, G51, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 |
| Wave | 9 |
| Size | M |
| Depends on | T42 |
| Blocks | – (I6 applies it to a second staging resource group) |
| Implements | OPS-005 (partly: the Terraform definition), OPS-019 (partly: the Terraform side of the parity check), NFR-018 (partly: the egress firewall in Terraform), NFR-022 (partly: the disk alert in Terraform) |
| Branch | `task/T46-terraform-infra` |

**Goal:** A Terraform definition of every Azure resource that T42's Bicep creates, with the same names, SKUs, settings and outputs, so any organisation can deploy with either tool (D61).

**Done when:** every box in "Definition of done" is ticked; in short: `terraform fmt -check -recursive`, `terraform validate` and `tflint` pass in `deploy/infra/terraform`, `uv run --group e2e pytest deploy/infra/tests/test_terraform_parity.py -q` exits 0, and the `infra-validate-terraform` workflow is green.

## Goal
An organisation can provision the Azure environment with Bicep (T42) or Terraform (this task). Both definitions create the same resources from one inventory, `deploy/infra/inventory.json` (T42), and both are checked against it. The Helm chart (T42) is the same whichever tool created the resources.

## Read first
- SPECS.md §22 (NFR-018, NFR-022, NFR-024), §23 (OPS-005, OPS-019).
- `09-build-contracts.md` §1 (Terraform, provider and tflint versions), §2, §10 A6, G32.
- T42 in full, in particular "Context" (sizing, identities, secrets, egress firewall) and "Interfaces you provide". T42's Bicep modules are the reference; read them once T42 is merged.
- `03-architecture.md` §5; `02-decisions.md` D20, D35, D61.

## Context
- Versions (09 §1): Terraform 1.9.8 (`required_version = "= 1.9.8"`, and `.terraform-version` for tfenv), provider `hashicorp/azurerm` 4.14.0, provider `Azure/azapi` 2.1.0, tflint 0.54.0 with `tflint-ruleset-azurerm` 0.27.0. Pin providers with `= x.y.z` and commit `.terraform.lock.hcl`.
- Use `azurerm` resources wherever they exist. Use `azapi_resource` only for settings that `azurerm` 4.14.0 cannot express (for example the WAF policy association on Application Gateway for Containers); name each such case in a comment and in the README.
- One module per T42 Bicep module, with the same name: `network`, `aks`, `postgres`, `storage`, `keyvault`, `acr`, `agc`, `firewall`, `identities`, `monitoring`, `dns`. The root module creates the resource group and calls each one.
- Variables (same meaning and defaults as T42's Bicep parameters): `env` (`staging` or `prod`), `location`, `name_suffix` (3–6 lowercase letters or digits, used in globally unique names), `resource_group_name` (default `rg-gitai-<env>`), `admin_group_object_id`, `api_server_authorized_ip_ranges`, `clickhouse_disk_alert_percent` (default 80). Tags `app=gitai` and `env` on everything.
- Outputs: the same names as T42's Bicep outputs in `inventory.json` (`aks_name`, `oidc_issuer_url`, `identity_client_ids`, `key_vault_uri`, `storage_account_url`, `postgres_fqdn`, `acr_login_server`, `firewall_public_ip`), so the Helm values file can be filled from either tool.
- State: `azurerm` backend in a separate resource group `rg-gitai-tfstate`, storage account `stgitaitfstate<name_suffix>`, container `tfstate`, one key per environment (`<env>.tfstate`). The account has shared-key access off (`use_azuread_auth = true`), public blob access off, blob versioning and soft delete (30 days) on, and network access limited to the operators' and CI's IP ranges. `scripts/bootstrap-state.sh <env> <location> <name_suffix>` creates it with `az` once; it is not managed by the main configuration.
- Terraform 1.6 and later are under the Business Source Licence, which allows this internal use. OpenTofu can run the same configuration if the deploying organisation prefers; note it in the README, but CI uses Terraform.

**Onboarding without directory sync (09 §10 G35, D64).** Add the Azure Communication Services Email resources, the Key Vault secrets to match T42 and `inventory.json`.

**Owner answers of 2026-10-30 (09 §10 G37, D65).** Mirror T42's `api` node pool, `aks-api` subnet and firewall rule; remove `extra_egress_fqdns`.

**Migrate identity and ClickHouse admin secret (09 §10 G50).** Mirror T42: `id-gitai-migrate` has `Key Vault Secrets User` on every Key Vault secret; every other identity's assignment has an RBAC condition excluding `migrate-database-url` and `clickhouse-admin-password`. Add Key Vault secret `clickhouse-admin-password` (created empty or not at all, like the others) to match `inventory.json`.

**ClickHouse identity (09 §10 G51).** Mirror T42: user-assigned managed identity `id-gitai-clickhouse`, a federated identity credential for `system:serviceaccount:gitai:gitai-clickhouse`, and one `Key Vault Secrets User` role assignment with a condition that allows exactly `clickhouse-admin-password`, `clickhouse-password`, `clickhouse-worker-password` and `clickhouse-cube-password`; include its client id in output `identity_client_ids`. `id-gitai-clickhouse` and `id-gitai-migrate` are the only identities without the condition excluding `migrate-database-url` and `clickhouse-admin-password`.

**Local and Azure-free testing (09 §10 G38, D66).** Offline validation: `scripts/mirror-providers.sh` runs `terraform providers mirror` into `deploy/infra/terraform/.providers/` (git-ignored) and writes a CLI config; CI and local `validate` and `tflint` use it, so only `plan` and `apply` need Azure.

## You own
- `deploy/infra/terraform/**` (root module, `modules/*`, `envs/staging.tfvars`, `envs/prod.tfvars`, `backend/staging.hcl`, `backend/prod.hcl`, `scripts/bootstrap-state.sh`, `.terraform-version`, `.terraform.lock.hcl`, `.tflint.hcl`, `README.md`)
- `deploy/infra/tests/test_terraform_parity.py`
- `.github/workflows/infra-validate-terraform.yml` (09 §10 G32)

## Interfaces you provide
- `terraform -chdir=deploy/infra/terraform init -backend-config=backend/staging.hcl` then `plan` and `apply` with `-var-file=envs/staging.tfvars`; outputs as listed in "Context".
- `deploy/infra/terraform/README.md`: bootstrap, init, plan, apply and destroy commands for staging and production; how to fill the Helm values from `terraform output -json`; the `azapi` exceptions.

## Interfaces you consume
- `deploy/infra/inventory.json` (T42, 09 §10 G32): every resource (type, name pattern, SKU, key settings), the firewall allow-list and the outputs. Don't edit it; if Terraform needs a change, record it in hand-off notes for T42.
- T42's Bicep modules and README (for behaviour that the inventory doesn't capture, such as role assignments and RBAC conditions).

## Steps
1. Write `deploy/infra/tests/test_terraform_parity.py` first:
   - Static checks (no Azure access): for every inventory entry, a matching `resource "<terraform_type>"` block exists in `deploy/infra/terraform/`; every inventory output exists as an `output` block; every firewall allow-list FQDN appears in the firewall module; the alert threshold variable defaults to 80.
   - Plan check (runs only when `TF_PLAN_JSON` is set to the path of `terraform show -json plan.out`): every inventory resource appears in the plan with the inventory SKU and settings, and no resource of a type missing from the inventory is planned.
2. Write the modules to match T42's "Context" and the inventory exactly (SKUs, zones, network access, private endpoints and DNS zones, storage containers and lifecycle rules, Key Vault RBAC, ACR Premium, AGC with the WAF policy, the egress firewall and route table, identities with federated credentials and role assignments including the Key Vault RBAC condition, Log Analytics, the Container Insights rule and the alerts).
3. Egress firewall (`modules/firewall`, 09 §10 G32 item 3): Azure Firewall Basic with a Basic firewall policy, subnets `AzureFirewallSubnet` /26 and `AzureFirewallManagementSubnet` /26, two Standard static public IPs, the application and network rule collections from the inventory, diagnostic settings to Log Analytics (resource-specific tables), and a route table on `aks-nodes` with `0.0.0.0/0` to the firewall's private IP. The AKS cluster uses `outbound_type = "userDefinedRouting"` and depends on the route table; the firewall public IP is added to `api_server_authorized_ip_ranges`.
4. State bootstrap script and backend files as in "Context".
5. `.github/workflows/infra-validate-terraform.yml`: on pull requests touching `deploy/infra/**`: `terraform fmt -check -recursive`, `terraform init -backend=false`, `terraform validate`, `tflint --recursive`, and the static parity tests. On `workflow_dispatch` (needs Azure credentials through OIDC): `terraform plan` for staging, `terraform show -json`, and the parity tests with `TF_PLAN_JSON` set.
6. README as in "Interfaces you provide".
7. Run every command in "Definition of done".

## Rules and edge cases
- No secret values in the repo, in tfvars or in state outputs. Key Vault secrets are created empty or not at all; operators upload values (T42 README). Mark any sensitive output `sensitive = true`.
- No public endpoints except the AGC frontend and the firewall's public IPs.
- Names, SKUs and settings come from the inventory. If Terraform cannot express one exactly, stop and record it for T42 and the integrator; don't approximate.
- Pin every version; no unpinned providers or modules from the public registry.

## Tests to write
| Test | Command | Expected |
|---|---|---|
| `tf_fmt` | `terraform -chdir=deploy/infra/terraform fmt -check -recursive` | exit 0 |
| `tf_validate` | `terraform -chdir=deploy/infra/terraform init -backend=false && terraform -chdir=deploy/infra/terraform validate` | `Success! The configuration is valid.` |
| `tflint` | `tflint --chdir=deploy/infra/terraform --recursive` | exit 0 |
| `test_inventory_resources` (pytest, OPS-019) | static | every inventory resource type has a Terraform resource block |
| `test_inventory_outputs` (pytest, OPS-019) | static | every inventory output is defined |
| `test_firewall_allow_list` (pytest, NFR-018) | static | every inventory FQDN is in the firewall rules; the route table sends `0.0.0.0/0` to the firewall; AKS uses `userDefinedRouting` |
| `test_disk_alert_default` (pytest, NFR-022) | static | `clickhouse_disk_alert_percent` defaults to 80 |
| `test_plan_matches_inventory` (pytest, OPS-019) | with `TF_PLAN_JSON` | every inventory resource planned with its SKU and settings; nothing extra |

## Definition of done
- [ ] All tests in "Tests to write" exist; the static ones pass: `uv run --group e2e pytest deploy/infra/tests/test_terraform_parity.py -q` exits 0.
- [ ] `terraform fmt -check -recursive`, `terraform validate` and `tflint --recursive` pass.
- [ ] The `infra-validate-terraform` workflow is green on the PR.
- [ ] A `workflow_dispatch` run (or a local run with Azure access) of `terraform plan` for staging passes `test_plan_matches_inventory`; paste the summary line (`Plan: N to add, 0 to change, 0 to destroy`) into the PR. If Azure access isn't available to you, say so in the hand-off; I6 runs it.
- [ ] 09 §9 checks that apply pass (no secrets, pinned versions, `task docs:lint` if you touched docs).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and the PR's Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- The Helm chart and Bicep (T42). Backups (T43). Deploying production (operators).

## Hand-off notes
- List every `azapi_resource` used and why.
- Record any inventory entry that Terraform could not express exactly, for T42 and the integrator.
