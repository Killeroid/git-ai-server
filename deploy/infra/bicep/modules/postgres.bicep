// PostgreSQL Flexible Server 16, zone-redundant HA, private endpoint, no public access (NFR-008, NFR-011, NFR-013).
param env string
param location string
param nameSuffix string
param tags object
param subnetId string
param dnsZoneId string
@secure()
param administratorPassword string

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2023-12-01-preview' = {
  name: 'psql-gitai-${env}-${nameSuffix}'
  location: location
  tags: tags
  sku: { name: 'Standard_D2ds_v5', tier: 'GeneralPurpose' }
  properties: {
    version: '16'
    administratorLogin: 'gitaiadmin'
    administratorLoginPassword: administratorPassword
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Enabled', tenantId: tenant().tenantId }
    storage: { storageSizeGB: 128, autoGrow: 'Enabled' }
    backup: { backupRetentionDays: 35, geoRedundantBackup: 'Disabled' }
    availabilityZone: '1'
    highAvailability: { mode: 'ZoneRedundant', standbyAvailabilityZone: '2' }
    network: { publicNetworkAccess: 'Disabled' }
  }
}

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-12-01-preview' = {
  parent: server
  name: 'gitai'
  properties: { charset: 'UTF8', collation: 'en_US.utf8' }
}

module endpoint 'private-endpoint.bicep' = {
  name: 'pe-postgres'
  params: {
    name: 'pe-psql-gitai-${env}'
    location: location
    tags: tags
    subnetId: subnetId
    targetResourceId: server.id
    groupId: 'postgresqlServer'
    dnsZoneId: dnsZoneId
  }
}

output fqdn string = server.properties.fullyQualifiedDomainName
