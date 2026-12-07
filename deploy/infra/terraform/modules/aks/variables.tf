variable "env" {
  description = "Environment name."
  type        = string
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group the cluster lives in."
  type        = string
}

variable "resource_group_id" {
  description = "Resource id of that group (scope of the control plane identity's Network Contributor role)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
}

variable "node_resource_group_name" {
  description = "Name of the AKS-managed node resource group."
  type        = string
}

variable "aks_nodes_subnet_id" {
  description = "Resource id of subnet aks-nodes."
  type        = string
}

variable "aks_api_subnet_id" {
  description = "Resource id of subnet aks-api."
  type        = string
}

variable "admin_group_object_id" {
  description = "Entra group that administers the cluster."
  type        = string
}

variable "api_server_authorized_ip_ranges" {
  description = "CIDR ranges allowed to reach the API server; the firewall public IP is added."
  type        = list(string)
}

variable "firewall_public_ip" {
  description = "Public IP of the egress firewall."
  type        = string
}

variable "log_analytics_workspace_id" {
  description = "Workspace of the monitoring add-on."
  type        = string
}

variable "data_collection_rule_id" {
  description = "Container Insights data collection rule associated with the cluster."
  type        = string
}
