variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group the identities live in."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
}

variable "oidc_issuer_url" {
  description = "OIDC issuer of the AKS cluster (issuer of the federated credentials)."
  type        = string
}

variable "storage_account_id" {
  description = "Resource id of the storage account (Blob Data Contributor for api and worker)."
  type        = string
}

variable "backups_container_id" {
  description = "Resource manager id of container backups (Blob Data Contributor for the backup identity)."
  type        = string
}

variable "key_vault_id" {
  description = "Resource id of the Key Vault."
  type        = string
}
