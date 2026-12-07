output "alb_id" {
  description = "Resource id of the traffic controller."
  value       = azurerm_application_load_balancer.this.id
}

output "waf_policy_id" {
  description = "Resource id of the WAF policy."
  value       = azapi_resource.waf.id
}
