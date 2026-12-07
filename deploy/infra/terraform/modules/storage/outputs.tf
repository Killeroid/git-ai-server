output "storage_account_id" {
  description = "Resource id of the storage account."
  value       = azurerm_storage_account.this.id
}

output "blob_endpoint" {
  description = "Primary blob endpoint of the storage account."
  value       = azurerm_storage_account.this.primary_blob_endpoint
}

output "backups_container_id" {
  description = "Resource id of container backups (scope of the backup identity's role)."
  value       = azurerm_storage_container.this["backups"].id
}
