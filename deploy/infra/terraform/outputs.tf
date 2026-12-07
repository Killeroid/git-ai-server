# Same names as the Bicep outputs in deploy/infra/inventory.json, so the Helm values are filled the same way (README).

output "aks_name" {
  description = "AKS cluster name."
  value       = module.aks.aks_name
}

output "oidc_issuer_url" {
  description = "OIDC issuer of the cluster (federated credentials)."
  value       = module.aks.oidc_issuer_url
}

output "identity_client_ids" {
  description = "Client id of each workload identity, keyed api, worker, web, cube, otel, clickhouse-backup, migrate, alb, clickhouse."
  value       = module.identities.client_ids
}

output "key_vault_uri" {
  description = "Key Vault URI."
  value       = module.keyvault.key_vault_uri
}

output "storage_account_url" {
  description = "Blob endpoint of the storage account."
  value       = module.storage.blob_endpoint
}

output "postgres_fqdn" {
  description = "Fully qualified domain name of the PostgreSQL server."
  value       = module.postgres.fqdn
}

output "acr_login_server" {
  description = "Container registry login server."
  value       = module.acr.login_server
}

output "firewall_public_ip" {
  description = "Public IP of the egress firewall."
  value       = module.firewall.public_ip
}

output "waf_policy_id" {
  description = "Resource id of the Application Gateway for Containers WAF policy."
  value       = module.agc.waf_policy_id
}

output "alb_id" {
  description = "Resource id of the Application Gateway for Containers traffic controller."
  value       = module.agc.alb_id
}

output "smtp_sender_domain" {
  description = "Azure-managed sender domain of Azure Communication Services Email."
  value       = module.email.sender_domain
}
