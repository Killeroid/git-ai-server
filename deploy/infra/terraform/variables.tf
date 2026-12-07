variable "env" {
  description = "Environment name, staging or prod."
  type        = string

  validation {
    condition     = contains(["staging", "prod"], var.env)
    error_message = "env must be staging or prod."
  }
}

variable "location" {
  description = "Azure region. The tfvars files set the deployment region."
  type        = string
  default     = "westeurope"
}

variable "name_suffix" {
  description = "Lowercase letters or digits (3 to 6); makes globally unique names unique."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]{3,6}$", var.name_suffix))
    error_message = "name_suffix must be 3 to 6 lowercase letters or digits."
  }
}

variable "resource_group_name" {
  description = "Resource group name; null means rg-gitai-<env>."
  type        = string
  default     = null
}

variable "admin_group_object_id" {
  description = "Object id of the Entra group that administers the cluster (Azure RBAC cluster admin)."
  type        = string
}

variable "api_server_authorized_ip_ranges" {
  description = "CIDR ranges allowed to reach the AKS API server; the firewall public IP is added."
  type        = list(string)
}

variable "clickhouse_disk_alert_percent" {
  description = "Alert when a ClickHouse PVC is fuller than this percent (NFR-022)."
  type        = number
  default     = 80
}

variable "bi_client_cidrs" {
  description = "Corporate address ranges allowed to reach Cube SQL on 15432 inside the VNet (09 section 10 G40)."
  type        = list(string)

  validation {
    condition     = length(var.bi_client_cidrs) > 0
    error_message = "bi_client_cidrs needs at least one range."
  }
}

variable "public_base_url" {
  description = "PUBLIC_BASE_URL; its host is allowed through the firewall so the reconciliation sandbox reaches the api (G39 item 12)."
  type        = string
}

variable "alert_email" {
  description = "Receives platform alerts (disk, failed jobs, secrets near expiry)."
  type        = string
}

variable "postgres_admin_password" {
  description = "Administrator password of the PostgreSQL server. Pass it as TF_VAR_postgres_admin_password; never write it to a file."
  type        = string
  sensitive   = true
}
