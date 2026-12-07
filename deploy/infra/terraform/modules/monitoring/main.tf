# Log Analytics, the Container Insights data collection rule, the action group and the three log alerts
# (ClickHouse disk NFR-022, failed Jobs in namespace gitai NFR-024, Key Vault secrets near expiry D56 and G28).

resource "azurerm_log_analytics_workspace" "this" {
  name                = "log-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  sku                 = "PerGB2018"
  retention_in_days   = 30
}

resource "azurerm_monitor_data_collection_rule" "container_insights" {
  name                = "dcr-containerinsights-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  kind                = "Linux"

  data_sources {
    extension {
      name           = "ContainerInsightsExtension"
      extension_name = "ContainerInsights"
      streams        = ["Microsoft-ContainerInsights-Group-Default"]
      extension_json = jsonencode({
        dataCollectionSettings = {
          interval               = "1m"
          namespaceFilteringMode = "Off"
          enableContainerLogV2   = true
        }
      })
    }
  }

  destinations {
    log_analytics {
      name                  = "workspace"
      workspace_resource_id = azurerm_log_analytics_workspace.this.id
    }
  }

  data_flow {
    streams      = ["Microsoft-ContainerInsights-Group-Default"]
    destinations = ["workspace"]
  }
}

resource "azurerm_monitor_action_group" "this" {
  name                = "ag-gitai-${var.env}"
  resource_group_name = var.resource_group_name
  tags                = var.tags
  short_name          = "gitai"
  enabled             = true

  email_receiver {
    name                    = "platform-ops"
    email_address           = var.alert_email
    use_common_alert_schema = true
  }
}

locals {
  alerts = {
    clickhouse_disk = {
      name        = "alert-clickhouse-disk-gitai-${var.env}"
      description = "A ClickHouse volume is more than ${var.clickhouse_disk_alert_percent} percent full"
      severity    = 2
      query       = "InsightsMetrics | where Namespace == \"container.azm.ms/pv\" and Name in (\"pvUsedBytes\", \"pvCapacityBytes\") and Tags has \"clickhouse\" | extend pvc = tostring(parse_json(Tags).pvcName) | summarize used = maxif(Val, Name == \"pvUsedBytes\"), capacity = maxif(Val, Name == \"pvCapacityBytes\") by pvc | where capacity > 0 and used * 100.0 / capacity > ${var.clickhouse_disk_alert_percent}"
    }
    failed_jobs = {
      name        = "alert-failed-jobs-gitai-${var.env}"
      description = "A Kubernetes Job in namespace gitai failed (backup CronJobs rely on this)"
      severity    = 2
      query       = "KubeEvents | where Namespace == \"gitai\" and Reason in (\"BackoffLimitExceeded\", \"DeadlineExceeded\")"
    }
    secret_near_expiry = {
      name        = "alert-secret-near-expiry-gitai-${var.env}"
      description = "A Key Vault secret expires within 30 days (github-saml-token, otel-jwt-private-key)"
      severity    = 3
      query       = "AZKVAuditLogs | where OperationName == \"SecretNearExpiry\""
    }
  }
}

resource "azurerm_monitor_scheduled_query_rules_alert_v2" "this" {
  for_each = local.alerts

  name                    = each.value.name
  location                = var.location
  resource_group_name     = var.resource_group_name
  tags                    = var.tags
  display_name            = each.value.name
  description             = each.value.description
  severity                = each.value.severity
  enabled                 = true
  auto_mitigation_enabled = true
  scopes                  = [azurerm_log_analytics_workspace.this.id]
  evaluation_frequency    = "PT15M"
  window_duration         = "PT15M"
  # The tables appear only after the first data.
  skip_query_validation = true

  criteria {
    query                   = each.value.query
    time_aggregation_method = "Count"
    operator                = "GreaterThan"
    threshold               = 0

    failing_periods {
      number_of_evaluation_periods             = 1
      minimum_failing_periods_to_trigger_alert = 1
    }
  }

  action {
    action_groups = [azurerm_monitor_action_group.this.id]
  }
}
