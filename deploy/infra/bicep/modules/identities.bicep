// One user-assigned managed identity per workload, federated to its Kubernetes service account, with the role assignments of
// 09 section 10 G24. Key Vault access: id-gitai-migrate reads every secret; every other workload reads every secret except
// migrate-database-url and clickhouse-admin-password (09 section 10 G50 item 1), and id-gitai-clickhouse reads exactly the six ClickHouse
// passwords (G51 item 2). All are ABAC conditions on the role assignment (they work before the operator uploads the values).
param location string
param tags object
param oidcIssuerUrl string
param storageAccountName string
param keyVaultName string

var blobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
// built-in role: Key Vault Secrets User
var kvReaderRoleId = '4633458b-17de-408a-b874-0445c86b69e6'
var getSecret = 'ActionMatches{\'Microsoft.KeyVault/vaults/secrets/getSecret/action\'}'
var secretName = '@Resource[Microsoft.KeyVault/vaults/secrets:name]'
// The ClickHouse pod reads exactly the six ClickHouse user passwords (G51 item 2).
var clickhouseSecrets = '((!(${getSecret})) OR ((${secretName} StringEqualsIgnoreCase \'clickhouse-admin-password\') OR (${secretName} StringEqualsIgnoreCase \'clickhouse-password\') OR (${secretName} StringEqualsIgnoreCase \'clickhouse-worker-password\') OR (${secretName} StringEqualsIgnoreCase \'clickhouse-collector-password\') OR (${secretName} StringEqualsIgnoreCase \'clickhouse-cube-password\') OR (${secretName} StringEqualsIgnoreCase \'clickhouse-backup-password\')))'
var exceptMigrate = '((!(${getSecret})) OR ((${secretName} StringNotEqualsIgnoreCase \'migrate-database-url\') AND (${secretName} StringNotEqualsIgnoreCase \'clickhouse-admin-password\')))'

// Order matters: indexes 0-5 read Key Vault with the exclusion, 0-1 write Blob, 5 is the backup identity, 6 is migrate, 7 is alb, 8 is clickhouse.
var workloads = [
  { name: 'api', namespace: 'gitai', serviceAccount: 'gitai-api' }
  { name: 'worker', namespace: 'gitai', serviceAccount: 'gitai-worker' }
  { name: 'web', namespace: 'gitai', serviceAccount: 'gitai-web' }
  { name: 'cube', namespace: 'gitai', serviceAccount: 'gitai-cube' }
  { name: 'otel', namespace: 'gitai', serviceAccount: 'gitai-otel' }
  { name: 'clickhouse-backup', namespace: 'gitai', serviceAccount: 'clickhouse-backup' }
  { name: 'migrate', namespace: 'gitai', serviceAccount: 'gitai-migrate' }
  { name: 'alb', namespace: 'azure-alb-system', serviceAccount: 'alb-controller-sa' } // the Application Gateway for Containers controller
  { name: 'clickhouse', namespace: 'gitai', serviceAccount: 'gitai-clickhouse' } // the ClickHouse pod mounts its own passwords (09 section 10 G51)
]

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: storageAccountName }
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = { parent: storage, name: 'default' }
resource backups 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = { parent: blobService, name: 'backups' }
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = { name: keyVaultName }

resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for w in workloads: {
  name: 'id-gitai-${w.name}'
  location: location
  tags: tags
}]

resource federation 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2023-01-31' = [for (w, i) in workloads: {
  parent: identities[i]
  name: 'fic-${w.serviceAccount}'
  properties: {
    issuer: oidcIssuerUrl
    subject: 'system:serviceaccount:${w.namespace}:${w.serviceAccount}'
    audiences: ['api://AzureADTokenExchange']
  }
}]

resource blobAccount 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, 2): {
  scope: storage
  name: guid(storageAccountName, workloads[i].name, blobDataContributor)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributor)
    principalId: identities[i].properties.principalId
    principalType: 'ServicePrincipal'
  }
}]

resource blobBackups 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: backups
  name: guid(storageAccountName, 'backups', workloads[5].name, blobDataContributor)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributor)
    principalId: identities[5].properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource secrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, 6): {
  scope: vault
  name: guid(keyVaultName, workloads[i].name, kvReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvReaderRoleId)
    principalId: identities[i].properties.principalId
    principalType: 'ServicePrincipal'
    conditionVersion: '2.0'
    condition: exceptMigrate
  }
}]

resource migrateSecrets 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(keyVaultName, workloads[6].name, kvReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvReaderRoleId)
    principalId: identities[6].properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource clickhouseSecretsRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(keyVaultName, workloads[8].name, kvReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvReaderRoleId)
    principalId: identities[8].properties.principalId
    principalType: 'ServicePrincipal'
    conditionVersion: '2.0'
    condition: clickhouseSecrets
  }
}

output clientIds object = {
  api: identities[0].properties.clientId
  worker: identities[1].properties.clientId
  web: identities[2].properties.clientId
  cube: identities[3].properties.clientId
  otel: identities[4].properties.clientId
  'clickhouse-backup': identities[5].properties.clientId
  migrate: identities[6].properties.clientId
  alb: identities[7].properties.clientId
  clickhouse: identities[8].properties.clientId
}
output albPrincipalId string = identities[7].properties.principalId
