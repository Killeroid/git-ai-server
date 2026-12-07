# AKS: Azure CNI Overlay, egress through the firewall (userDefinedRouting), workload identity, Key Vault CSI driver,
# Container Insights, Entra RBAC, no local accounts. Pools: app (system), clickhouse, api (G37: own subnet and egress rule).

data "azurerm_client_config" "current" {}

data "azurerm_subscription" "current" {}

locals {
  network_contributor_role = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions/4d97b98b-1d4f-4787-a291-c67834d212e7"
  zones                    = ["1", "2", "3"]
}

# The control plane identity changes the route table and subnets it does not own, so it gets Network Contributor on this group.
resource "azurerm_user_assigned_identity" "control_plane" {
  name                = "id-gitai-aks"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_role_assignment" "network" {
  scope              = var.resource_group_id
  role_definition_id = local.network_contributor_role
  principal_id       = azurerm_user_assigned_identity.control_plane.principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}

resource "azurerm_kubernetes_cluster" "this" {
  name                      = "aks-gitai-${var.env}"
  location                  = var.location
  resource_group_name       = var.resource_group_name
  tags                      = var.tags
  dns_prefix                = "gitai-${var.env}"
  kubernetes_version        = "1.31"
  sku_tier                  = "Standard"
  node_resource_group       = var.node_resource_group_name
  local_account_disabled    = true
  oidc_issuer_enabled       = true
  workload_identity_enabled = true

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.control_plane.id]
  }

  azure_active_directory_role_based_access_control {
    azure_rbac_enabled     = true
    admin_group_object_ids = [var.admin_group_object_id]
    tenant_id              = data.azurerm_client_config.current.tenant_id
  }

  api_server_access_profile {
    authorized_ip_ranges = concat(var.api_server_authorized_ip_ranges, ["${var.firewall_public_ip}/32"])
  }

  network_profile {
    network_plugin      = "azure"
    network_plugin_mode = "overlay"
    network_policy      = "azure"
    outbound_type       = "userDefinedRouting"
    load_balancer_sku   = "standard"
    pod_cidr            = "10.244.0.0/16"
    service_cidr        = "10.41.0.0/16"
    dns_service_ip      = "10.41.0.10"
  }

  key_vault_secrets_provider {
    secret_rotation_enabled  = true
    secret_rotation_interval = "2m"
  }

  oms_agent {
    log_analytics_workspace_id      = var.log_analytics_workspace_id
    msi_auth_for_monitoring_enabled = true
  }

  default_node_pool {
    name                 = "app"
    type                 = "VirtualMachineScaleSets"
    vm_size              = "Standard_D4ds_v5"
    node_count           = 2
    auto_scaling_enabled = false
    zones                = local.zones
    vnet_subnet_id       = var.aks_nodes_subnet_id
  }

  depends_on = [azurerm_role_assignment.network]
}

resource "azurerm_kubernetes_cluster_node_pool" "clickhouse" {
  name                  = "clickhouse"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.this.id
  mode                  = "User"
  os_type               = "Linux"
  vm_size               = "Standard_E8ds_v5"
  node_count            = 1
  auto_scaling_enabled  = false
  zones                 = local.zones
  vnet_subnet_id        = var.aks_nodes_subnet_id
  node_taints           = ["dedicated=clickhouse:NoSchedule"]
  node_labels           = { pool = "clickhouse" }
  tags                  = var.tags
}

resource "azurerm_kubernetes_cluster_node_pool" "api" {
  name                  = "api"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.this.id
  mode                  = "User"
  os_type               = "Linux"
  vm_size               = "Standard_D4ds_v5"
  node_count            = 2
  auto_scaling_enabled  = false
  zones                 = local.zones
  vnet_subnet_id        = var.aks_api_subnet_id
  node_taints           = ["gitai/api=true:NoSchedule"]
  node_labels           = { pool = "api" }
  tags                  = var.tags
}

# The Bicep template creates this association too (modules/aks.bicep).
resource "azurerm_monitor_data_collection_rule_association" "container_insights" {
  name                    = "ContainerInsightsExtension"
  target_resource_id      = azurerm_kubernetes_cluster.this.id
  data_collection_rule_id = var.data_collection_rule_id
}
