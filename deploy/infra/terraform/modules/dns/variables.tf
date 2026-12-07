variable "resource_group_name" {
  description = "Resource group the zones live in."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
}

variable "vnet_id" {
  description = "Resource id of the VNet the zones are linked to."
  type        = string
}
