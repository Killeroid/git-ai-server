variable "env" {
  description = "Environment name."
  type        = string
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group the resources live in."
  type        = string
}

variable "resource_group_id" {
  description = "Resource id of that group (parent of the WAF policy, scope of the configuration manager role)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
}

variable "agc_subnet_id" {
  description = "Resource id of the delegated subnet agc."
  type        = string
}

variable "alb_principal_id" {
  description = "Object id of identity id-gitai-alb."
  type        = string
}

variable "node_resource_group_id" {
  description = "Resource id of the AKS node resource group."
  type        = string
}
