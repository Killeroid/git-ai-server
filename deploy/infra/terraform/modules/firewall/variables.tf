variable "env" {
  description = "Environment name."
  type        = string
}

variable "location" {
  description = "Azure region (also names the AzureCloud service tag)."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group the resources live in."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
}

variable "firewall_subnet_id" {
  description = "Resource id of AzureFirewallSubnet."
  type        = string
}

variable "firewall_management_subnet_id" {
  description = "Resource id of AzureFirewallManagementSubnet."
  type        = string
}

variable "aks_nodes_prefix" {
  description = "Address prefix of subnet aks-nodes."
  type        = string
}

variable "aks_api_prefix" {
  description = "Address prefix of subnet aks-api."
  type        = string
}

variable "public_host" {
  description = "Host of PUBLIC_BASE_URL, allowed through the firewall."
  type        = string
}

variable "log_analytics_workspace_id" {
  description = "Workspace that receives the firewall logs."
  type        = string
}
