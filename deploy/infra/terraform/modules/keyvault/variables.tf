variable "env" {
  description = "Environment name."
  type        = string
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "name_suffix" {
  description = "Makes the globally unique vault name unique."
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

variable "subnet_id" {
  description = "Resource id of subnet private-endpoints."
  type        = string
}

variable "dns_zone_id" {
  description = "Resource id of the Key Vault private DNS zone."
  type        = string
}

variable "log_analytics_workspace_id" {
  description = "Workspace that receives the audit log."
  type        = string
}
