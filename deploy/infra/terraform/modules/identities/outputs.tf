output "client_ids" {
  description = "Client id of each workload identity, keyed by workload name."
  value       = { for name, identity in azurerm_user_assigned_identity.this : name => identity.client_id }
}

output "alb_principal_id" {
  description = "Object id of identity id-gitai-alb."
  value       = azurerm_user_assigned_identity.this["alb"].principal_id
}
