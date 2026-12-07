# Azure resources for the git-ai Teams server at the 1,000-engineer sizing (D35, 09 section 10 G32). The same environment as
# deploy/infra/bicep/main.bicep: one module per Bicep module, the same names, SKUs and settings, checked against
# deploy/infra/inventory.json by deploy/infra/tests/test_terraform_parity.py.

locals {
  resource_group_name = coalesce(var.resource_group_name, "rg-gitai-${var.env}")
  tags = {
    app = "gitai"
    env = var.env
  }
  public_host = replace(replace(var.public_base_url, "https://", ""), "/", "")
  vnet_prefix = "10.40.0.0/16"
  subnet_prefixes = {
    aks_nodes           = "10.40.0.0/20"
    aks_api             = "10.40.16.0/24"
    private_endpoints   = "10.40.17.0/24"
    agc                 = "10.40.18.0/24"
    firewall            = "10.40.19.0/26"
    firewall_management = "10.40.19.64/26"
  }
  # Azure assigns the first usable address of AzureFirewallSubnet (.4) to the firewall; the route table needs it before the firewall exists.
  firewall_private_ip = "10.40.19.4"
  node_resource_group = "${local.resource_group_name}-nodes"
}

resource "azurerm_resource_group" "this" {
  name     = local.resource_group_name
  location = var.location
  tags     = local.tags
}

module "network" {
  source = "./modules/network"

  env                 = var.env
  location            = var.location
  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
  vnet_prefix         = local.vnet_prefix
  subnet_prefixes     = local.subnet_prefixes
  firewall_private_ip = local.firewall_private_ip
  bi_client_cidrs     = var.bi_client_cidrs
}

module "dns" {
  source = "./modules/dns"

  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
  vnet_id             = module.network.vnet_id
}

module "monitoring" {
  source = "./modules/monitoring"

  env                           = var.env
  location                      = var.location
  resource_group_name           = azurerm_resource_group.this.name
  tags                          = local.tags
  alert_email                   = var.alert_email
  clickhouse_disk_alert_percent = var.clickhouse_disk_alert_percent
}

module "storage" {
  source = "./modules/storage"

  env                 = var.env
  location            = var.location
  name_suffix         = var.name_suffix
  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
  subnet_id           = module.network.private_endpoints_subnet_id
  dns_zone_id         = module.dns.blob_zone_id
}

module "keyvault" {
  source = "./modules/keyvault"

  env                        = var.env
  location                   = var.location
  name_suffix                = var.name_suffix
  resource_group_name        = azurerm_resource_group.this.name
  tags                       = local.tags
  subnet_id                  = module.network.private_endpoints_subnet_id
  dns_zone_id                = module.dns.vault_zone_id
  log_analytics_workspace_id = module.monitoring.workspace_id
}

module "firewall" {
  source = "./modules/firewall"

  env                           = var.env
  location                      = var.location
  resource_group_name           = azurerm_resource_group.this.name
  tags                          = local.tags
  firewall_subnet_id            = module.network.firewall_subnet_id
  firewall_management_subnet_id = module.network.firewall_management_subnet_id
  aks_nodes_prefix              = local.subnet_prefixes.aks_nodes
  aks_api_prefix                = local.subnet_prefixes.aks_api
  public_host                   = local.public_host
  log_analytics_workspace_id    = module.monitoring.workspace_id
}

module "aks" {
  source = "./modules/aks"

  env                             = var.env
  location                        = var.location
  resource_group_name             = azurerm_resource_group.this.name
  resource_group_id               = azurerm_resource_group.this.id
  tags                            = local.tags
  node_resource_group_name        = local.node_resource_group
  aks_nodes_subnet_id             = module.network.aks_nodes_subnet_id
  aks_api_subnet_id               = module.network.aks_api_subnet_id
  admin_group_object_id           = var.admin_group_object_id
  api_server_authorized_ip_ranges = var.api_server_authorized_ip_ranges
  firewall_public_ip              = module.firewall.public_ip
  log_analytics_workspace_id      = module.monitoring.workspace_id
  data_collection_rule_id         = module.monitoring.data_collection_rule_id

  # UDR needs the route table associated with both node subnets and the firewall up before nodes start.
  depends_on = [module.network, module.firewall]
}

module "acr" {
  source = "./modules/acr"

  env                  = var.env
  location             = var.location
  name_suffix          = var.name_suffix
  resource_group_name  = azurerm_resource_group.this.name
  tags                 = local.tags
  subnet_id            = module.network.private_endpoints_subnet_id
  dns_zone_id          = module.dns.acr_zone_id
  kubelet_principal_id = module.aks.kubelet_principal_id
}

module "postgres" {
  source = "./modules/postgres"

  env                    = var.env
  location               = var.location
  name_suffix            = var.name_suffix
  resource_group_name    = azurerm_resource_group.this.name
  tags                   = local.tags
  subnet_id              = module.network.private_endpoints_subnet_id
  dns_zone_id            = module.dns.postgres_zone_id
  administrator_password = var.postgres_admin_password
}

module "identities" {
  source = "./modules/identities"

  location             = var.location
  resource_group_name  = azurerm_resource_group.this.name
  tags                 = local.tags
  oidc_issuer_url      = module.aks.oidc_issuer_url
  storage_account_id   = module.storage.storage_account_id
  backups_container_id = module.storage.backups_container_id
  key_vault_id         = module.keyvault.key_vault_id
}

# The ALB controller reads the AKS node resource group, which exists only after the cluster does: the node group id comes from the cluster.
module "agc" {
  source = "./modules/agc"

  env                    = var.env
  location               = var.location
  resource_group_name    = azurerm_resource_group.this.name
  resource_group_id      = azurerm_resource_group.this.id
  tags                   = local.tags
  agc_subnet_id          = module.network.agc_subnet_id
  alb_principal_id       = module.identities.alb_principal_id
  node_resource_group_id = module.aks.node_resource_group_id
}

module "email" {
  source = "./modules/email"

  env                 = var.env
  name_suffix         = var.name_suffix
  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
}
