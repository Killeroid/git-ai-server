// Storage account, containers, soft delete and lifecycle rules (09 section 3.6, E2, G27, G39 item 16).
param env string
param location string
param nameSuffix string
param tags object
param subnetId string
param dnsZoneId string

var containerNames = ['raw', 'cas', 'backups', 'downloads', 'cache']
// Azure lifecycle rules take no exclude filter and at most 10 prefixes. Blobs in `raw` are `raw/{org_id}/...` and org ids are
// UUIDs, so the hex first characters select every org's uploads and leave `raw/pending/...` (held uploads, removed only by
// pending_release, pending_purge and join_request_expiry) alone. Keep 35 equal to the setting retention_days.raw_uploads.
var rawPrefixes = [
  ['raw/raw/0', 'raw/raw/1', 'raw/raw/2', 'raw/raw/3', 'raw/raw/4', 'raw/raw/5', 'raw/raw/6', 'raw/raw/7']
  ['raw/raw/8', 'raw/raw/9', 'raw/raw/a', 'raw/raw/b', 'raw/raw/c', 'raw/raw/d', 'raw/raw/e', 'raw/raw/f']
]

resource account 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: toLower('stgitai${env}${nameSuffix}')
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_ZRS' }
  properties: {
    isHnsEnabled: false
    allowBlobPublicAccess: false
    publicNetworkAccess: 'Disabled'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    networkAcls: { defaultAction: 'Deny', bypass: 'None' }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: account
  name: 'default'
  properties: {
    deleteRetentionPolicy: { enabled: true, days: 14 }
    containerDeleteRetentionPolicy: { enabled: true, days: 14 }
  }
}

resource containers 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = [for c in containerNames: {
  parent: blobService
  name: c
  properties: { publicAccess: 'None' }
}]

resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: account
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'raw-35d-0-7'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: { blobTypes: ['blockBlob'], prefixMatch: rawPrefixes[0] }
            actions: { baseBlob: { delete: { daysAfterModificationGreaterThan: 35 } } }
          }
        }
        {
          name: 'raw-35d-8-f'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: { blobTypes: ['blockBlob'], prefixMatch: rawPrefixes[1] }
            actions: { baseBlob: { delete: { daysAfterModificationGreaterThan: 35 } } }
          }
        }
        {
          name: 'cache-30d'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: { blobTypes: ['blockBlob'], prefixMatch: ['cache'] }
            actions: { baseBlob: { delete: { daysAfterModificationGreaterThan: 30 } } }
          }
        }
        {
          name: 'clickhouse-backups-30d'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: { blobTypes: ['blockBlob'], prefixMatch: ['backups/clickhouse/'] }
            actions: { baseBlob: { delete: { daysAfterModificationGreaterThan: 30 } } }
          }
        }
      ]
    }
  }
}

module endpoint 'private-endpoint.bicep' = {
  name: 'pe-storage'
  params: {
    name: 'pe-blob-gitai-${env}'
    location: location
    tags: tags
    subnetId: subnetId
    targetResourceId: account.id
    groupId: 'blob'
    dnsZoneId: dnsZoneId
  }
}

output storageAccountName string = account.name
output blobEndpoint string = account.properties.primaryEndpoints.blob
