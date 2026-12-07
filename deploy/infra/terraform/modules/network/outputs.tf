output "vnet_id" {
  description = "Resource id of the VNet."
  value       = azurerm_virtual_network.this.id
}

output "aks_nodes_subnet_id" {
  description = "Resource id of subnet aks-nodes (after its route table and NSG associations)."
  value       = azurerm_subnet_route_table_association.aks_nodes.subnet_id
}

output "aks_api_subnet_id" {
  description = "Resource id of subnet aks-api (after its route table association)."
  value       = azurerm_subnet_route_table_association.aks_api.subnet_id
}

output "private_endpoints_subnet_id" {
  description = "Resource id of subnet private-endpoints."
  value       = azurerm_subnet.private_endpoints.id
}

output "agc_subnet_id" {
  description = "Resource id of the delegated subnet agc."
  value       = azurerm_subnet.agc.id
}

output "firewall_subnet_id" {
  description = "Resource id of AzureFirewallSubnet."
  value       = azurerm_subnet.firewall.id
}

output "firewall_management_subnet_id" {
  description = "Resource id of AzureFirewallManagementSubnet."
  value       = azurerm_subnet.firewall_management.id
}
