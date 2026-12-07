output "postgres_zone_id" {
  description = "Resource id of the PostgreSQL private DNS zone."
  value       = azurerm_private_dns_zone.this["postgres"].id
}

output "blob_zone_id" {
  description = "Resource id of the Blob private DNS zone."
  value       = azurerm_private_dns_zone.this["blob"].id
}

output "vault_zone_id" {
  description = "Resource id of the Key Vault private DNS zone."
  value       = azurerm_private_dns_zone.this["vault"].id
}

output "acr_zone_id" {
  description = "Resource id of the Container Registry private DNS zone."
  value       = azurerm_private_dns_zone.this["acr"].id
}
