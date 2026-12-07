variable "name" {
  description = "Name of the private endpoint (also of its service connection)."
  type        = string
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group the endpoint lives in."
  type        = string
}

variable "tags" {
  description = "Tags applied to the endpoint."
  type        = map(string)
}

variable "subnet_id" {
  description = "Resource id of subnet private-endpoints."
  type        = string
}

variable "target_resource_id" {
  description = "Resource id of the service the endpoint connects to."
  type        = string
}

variable "group_id" {
  description = "Sub-resource (group id) of the service: postgresqlServer, blob, vault or registry."
  type        = string
}

variable "dns_zone_id" {
  description = "Resource id of the private DNS zone of the zone group."
  type        = string
}
