variable "env" {
  description = "Environment name."
  type        = string
}

variable "name_suffix" {
  description = "Makes the globally unique service names unique."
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
