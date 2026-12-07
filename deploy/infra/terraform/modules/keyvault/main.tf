# Key Vault (RBAC, purge protection, private endpoint). Secret values are uploaded by an operator, never by this configuration
# (README, "Key Vault secrets"); the audit log feeds the secret-near-expiry alert in modules/monitoring.

data "azurerm_client_config" "current" {}

resource "azurerm_key_vault" "this" {
  name                          = "kv-gitai-${var.env}-${var.name_suffix}"
  location                      = var.location
  resource_group_name           = var.resource_group_name
  tags                          = var.tags
  tenant_id                     = data.azurerm_client_config.current.tenant_id
  sku_name                      = "standard"
  enable_rbac_authorization     = true
  soft_delete_retention_days    = 90
  purge_protection_enabled      = true
  public_network_access_enabled = false

  network_acls {
    default_action = "Deny"
    bypass         = "None"
  }
}

resource "azurerm_monitor_diagnostic_setting" "audit" {
  name                           = "diag-kv-gitai-${var.env}"
  target_resource_id             = azurerm_key_vault.this.id
  log_analytics_workspace_id     = var.log_analytics_workspace_id
  log_analytics_destination_type = "Dedicated"

  enabled_log {
    category = "AuditEvent"
  }
}

module "endpoint" {
  source = "../private-endpoint"

  name                = "pe-kv-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  subnet_id           = var.subnet_id
  target_resource_id  = azurerm_key_vault.this.id
  group_id            = "vault"
  dns_zone_id         = var.dns_zone_id
}
