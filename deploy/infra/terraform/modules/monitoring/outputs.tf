output "workspace_id" {
  description = "Resource id of the Log Analytics workspace."
  value       = azurerm_log_analytics_workspace.this.id
}

output "data_collection_rule_id" {
  description = "Resource id of the Container Insights data collection rule."
  value       = azurerm_monitor_data_collection_rule.container_insights.id
}
