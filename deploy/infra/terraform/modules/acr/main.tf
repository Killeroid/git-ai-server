# Container Registry (Premium for the private endpoint) and AcrPull for the AKS kubelet identity.

data "azurerm_subscription" "current" {}

locals {
  acr_pull_role = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/7f951dda-4ed3-4680-a7ca-43fe172d538d"
}

resource "azurerm_container_registry" "this" {
  name                          = lower("acrgitai${var.env}${var.name_suffix}")
  location                      = var.location
  resource_group_name           = var.resource_group_name
  tags                          = var.tags
  sku                           = "Premium"
  admin_enabled                 = false
  public_network_access_enabled = false
  network_rule_bypass_option    = "AzureServices"
}

resource "azurerm_role_assignment" "pull" {
  scope              = azurerm_container_registry.this.id
  role_definition_id = local.acr_pull_role
  principal_id       = var.kubelet_principal_id
  principal_type     = "ServicePrincipal"
}

module "endpoint" {
  source = "../private-endpoint"

  name                = "pe-acr-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  subnet_id           = var.subnet_id
  target_resource_id  = azurerm_container_registry.this.id
  group_id            = "registry"
  dns_zone_id         = var.dns_zone_id
}
