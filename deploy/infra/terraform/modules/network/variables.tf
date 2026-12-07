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

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
}

variable "vnet_prefix" {
  description = "Address space of the VNet."
  type        = string
}

variable "subnet_prefixes" {
  description = "Address prefix of each subnet."
  type = object({
    aks_nodes           = string
    aks_api             = string
    private_endpoints   = string
    agc                 = string
    firewall            = string
    firewall_management = string
  })
}

variable "firewall_private_ip" {
  description = "Private IP of the firewall, the next hop of the default route."
  type        = string
}

variable "bi_client_cidrs" {
  description = "Corporate ranges allowed to reach Cube SQL on 15432."
  type        = list(string)
}
