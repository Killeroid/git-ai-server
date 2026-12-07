// Log Analytics, the Container Insights data collection rule, the action group and the three log alerts
// (ClickHouse disk NFR-022, failed Jobs in namespace gitai NFR-024, Key Vault secrets near expiry D56 and G28).
param env string
param location string
param tags object
param alertEmail string
param clickhouseDiskAlertPercent int

resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-gitai-${env}'
  location: location
  tags: tags
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 }
}

resource dcr 'Microsoft.Insights/dataCollectionRules@2022-06-01' = {
  name: 'dcr-containerinsights-gitai-${env}'
  location: location
  tags: tags
  kind: 'Linux'
  properties: {
    dataSources: {
      extensions: [
        {
          name: 'ContainerInsightsExtension'
          extensionName: 'ContainerInsights'
          streams: ['Microsoft-ContainerInsights-Group-Default']
          extensionSettings: {
            dataCollectionSettings: { interval: '1m', namespaceFilteringMode: 'Off', enableContainerLogV2: true }
          }
        }
      ]
    }
    destinations: { logAnalytics: [{ name: 'workspace', workspaceResourceId: workspace.id }] }
    dataFlows: [{ streams: ['Microsoft-ContainerInsights-Group-Default'], destinations: ['workspace'] }]
  }
}

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-gitai-${env}'
  location: 'global'
  tags: tags
  properties: {
    groupShortName: 'gitai'
    enabled: true
    emailReceivers: [{ name: 'platform-ops', emailAddress: alertEmail, useCommonAlertSchema: true }]
  }
}

var alerts = [
  {
    name: 'alert-clickhouse-disk-gitai-${env}'
    description: 'A ClickHouse volume is more than ${clickhouseDiskAlertPercent} percent full'
    severity: 2
    query: 'InsightsMetrics | where Namespace == "container.azm.ms/pv" and Name in ("pvUsedBytes", "pvCapacityBytes") and Tags has "clickhouse" | extend pvc = tostring(parse_json(Tags).pvcName) | summarize used = maxif(Val, Name == "pvUsedBytes"), capacity = maxif(Val, Name == "pvCapacityBytes") by pvc | where capacity > 0 and used * 100.0 / capacity > ${clickhouseDiskAlertPercent}'
  }
  {
    name: 'alert-failed-jobs-gitai-${env}'
    description: 'A Kubernetes Job in namespace gitai failed (backup CronJobs rely on this)'
    severity: 2
    query: 'KubeEvents | where Namespace == "gitai" and Reason in ("BackoffLimitExceeded", "DeadlineExceeded")'
  }
  {
    name: 'alert-secret-near-expiry-gitai-${env}'
    description: 'A Key Vault secret expires within 30 days (github-saml-token, otel-jwt-private-key)'
    severity: 3
    query: 'AZKVAuditLogs | where OperationName == "SecretNearExpiry"'
  }
]

resource rules 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = [for a in alerts: {
  name: a.name
  location: location
  tags: tags
  properties: {
    displayName: a.name
    description: a.description
    severity: a.severity
    enabled: true
    scopes: [workspace.id]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT15M'
    skipQueryValidation: true // the tables appear only after the first data
    criteria: {
      allOf: [
        {
          query: a.query
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [actionGroup.id] }
  }
}]

output workspaceId string = workspace.id
output dataCollectionRuleId string = dcr.id
