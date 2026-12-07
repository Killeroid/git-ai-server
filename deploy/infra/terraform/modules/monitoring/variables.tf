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

variable "alert_email" {
  description = "Receives platform alerts."
  type        = string
}

variable "clickhouse_disk_alert_percent" {
  description = "Alert when a ClickHouse PVC is fuller than this percent (NFR-022)."
  type        = number
  default     = 80
}
