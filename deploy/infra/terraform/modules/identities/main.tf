# One user-assigned managed identity per workload, federated to its Kubernetes service account, with the role assignments of
# 09 section 10 G24. Key Vault access: id-gitai-migrate reads every secret; every other workload reads every secret except
# migrate-database-url and clickhouse-admin-password (09 section 10 G50 item 1), and id-gitai-clickhouse reads exactly the
# ClickHouse passwords (G51 item 2, TS27 CHU1 adds the collector password, T43-q1 the backup user's). All are ABAC conditions on the role assignment
# (they work before the operator uploads the values). Same as modules/identities.bicep. Workload `alb` is the Application
# Gateway for Containers controller; `clickhouse` is the ClickHouse pod, which mounts its own passwords (G51).

data "azurerm_subscription" "current" {}

locals {
  roles_prefix = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions"
  # Storage Blob Data Contributor and Key Vault Secrets User (built-in roles).
  blob_data_contributor_role = "${local.roles_prefix}/ba92f5b4-2d11-453d-a403-e96b0029c9fe"
  kv_reader_role             = "${local.roles_prefix}/4633458b-17de-408a-b874-0445c86b69e6"

  get_secret  = "ActionMatches{'Microsoft.KeyVault/vaults/secrets/getSecret/action'}"
  secret_name = "@Resource[Microsoft.KeyVault/vaults/secrets:name]"
  # The ClickHouse pod reads exactly the ClickHouse user passwords (G51 item 2, CHU1).
  clickhouse_secrets = "((!(${local.get_secret})) OR ((${local.secret_name} StringEqualsIgnoreCase 'clickhouse-admin-password') OR (${local.secret_name} StringEqualsIgnoreCase 'clickhouse-password') OR (${local.secret_name} StringEqualsIgnoreCase 'clickhouse-worker-password') OR (${local.secret_name} StringEqualsIgnoreCase 'clickhouse-collector-password') OR (${local.secret_name} StringEqualsIgnoreCase 'clickhouse-cube-password') OR (${local.secret_name} StringEqualsIgnoreCase 'clickhouse-backup-password')))"
  except_migrate     = "((!(${local.get_secret})) OR ((${local.secret_name} StringNotEqualsIgnoreCase 'migrate-database-url') AND (${local.secret_name} StringNotEqualsIgnoreCase 'clickhouse-admin-password')))"

  workloads = {
    api                 = { namespace = "gitai", service_account = "gitai-api" }
    worker              = { namespace = "gitai", service_account = "gitai-worker" }
    web                 = { namespace = "gitai", service_account = "gitai-web" }
    cube                = { namespace = "gitai", service_account = "gitai-cube" }
    otel                = { namespace = "gitai", service_account = "gitai-otel" }
    "clickhouse-backup" = { namespace = "gitai", service_account = "clickhouse-backup" }
    migrate             = { namespace = "gitai", service_account = "gitai-migrate" }
    alb                 = { namespace = "azure-alb-system", service_account = "alb-controller-sa" }
    clickhouse          = { namespace = "gitai", service_account = "gitai-clickhouse" }
  }
  # Key Vault readers with the exclusion of migrate-database-url and clickhouse-admin-password.
  kv_except_migrate = toset(["api", "worker", "web", "cube", "otel", "clickhouse-backup"])
}

resource "azurerm_user_assigned_identity" "this" {
  for_each = local.workloads

  name                = "id-gitai-${each.key}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_federated_identity_credential" "this" {
  for_each = local.workloads

  name                = "fic-${each.value.service_account}"
  resource_group_name = var.resource_group_name
  parent_id           = azurerm_user_assigned_identity.this[each.key].id
  issuer              = var.oidc_issuer_url
  subject             = "system:serviceaccount:${each.value.namespace}:${each.value.service_account}"
  audience            = ["api://AzureADTokenExchange"]
}

resource "azurerm_role_assignment" "blob_account" {
  for_each = toset(["api", "worker"])

  scope              = var.storage_account_id
  role_definition_id = local.blob_data_contributor_role
  principal_id       = azurerm_user_assigned_identity.this[each.key].principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}

resource "azurerm_role_assignment" "blob_backups" {
  scope              = var.backups_container_id
  role_definition_id = local.blob_data_contributor_role
  principal_id       = azurerm_user_assigned_identity.this["clickhouse-backup"].principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}

resource "azurerm_role_assignment" "kv_except_migrate" {
  for_each = local.kv_except_migrate

  scope              = var.key_vault_id
  role_definition_id = local.kv_reader_role
  principal_id       = azurerm_user_assigned_identity.this[each.key].principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
  condition_version                = "2.0"
  condition                        = local.except_migrate
}

resource "azurerm_role_assignment" "kv_migrate" {
  scope              = var.key_vault_id
  role_definition_id = local.kv_reader_role
  principal_id       = azurerm_user_assigned_identity.this["migrate"].principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}

resource "azurerm_role_assignment" "kv_clickhouse" {
  scope              = var.key_vault_id
  role_definition_id = local.kv_reader_role
  principal_id       = azurerm_user_assigned_identity.this["clickhouse"].principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
  condition_version                = "2.0"
  condition                        = local.clickhouse_secrets
}
