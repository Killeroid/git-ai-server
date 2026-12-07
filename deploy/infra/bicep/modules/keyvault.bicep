// Key Vault (RBAC, purge protection, private endpoint). Secret values are uploaded by an operator, never by this template
// (see deploy/infra/README.md); the audit log feeds the secret-near-expiry alert in monitoring.bicep.
param env string
param location string
param nameSuffix string
param tags object
param subnetId string
param dnsZoneId string
param logAnalyticsWorkspaceId string

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-gitai-${env}-${nameSuffix}'
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Disabled'
    networkAcls: { defaultAction: 'Deny', bypass: 'None' }
  }
}

resource audit 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: vault
  name: 'diag-kv-gitai-${env}'
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logAnalyticsDestinationType: 'Dedicated'
    logs: [{ category: 'AuditEvent', enabled: true }]
  }
}

module endpoint 'private-endpoint.bicep' = {
  name: 'pe-keyvault'
  params: {
    name: 'pe-kv-gitai-${env}'
    location: location
    tags: tags
    subnetId: subnetId
    targetResourceId: vault.id
    groupId: 'vault'
    dnsZoneId: dnsZoneId
  }
}

output keyVaultName string = vault.name
output keyVaultUri string = vault.properties.vaultUri
