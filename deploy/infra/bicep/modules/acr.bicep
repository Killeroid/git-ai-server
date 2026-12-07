// Container Registry (Premium for the private endpoint) and AcrPull for the AKS kubelet identity.
param env string
param location string
param nameSuffix string
param tags object
param subnetId string
param dnsZoneId string
param kubeletPrincipalId string

var acrPullRole = '7f951dda-4ed3-4680-a7ca-43fe172d538d'

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: toLower('acrgitai${env}${nameSuffix}')
  location: location
  tags: tags
  sku: { name: 'Premium' }
  properties: {
    adminUserEnabled: false
    publicNetworkAccess: 'Disabled'
    networkRuleBypassOptions: 'AzureServices'
  }
}

resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.name, 'kubelet', acrPullRole)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPullRole)
    principalId: kubeletPrincipalId
    principalType: 'ServicePrincipal'
  }
}

module endpoint 'private-endpoint.bicep' = {
  name: 'pe-acr'
  params: {
    name: 'pe-acr-gitai-${env}'
    location: location
    tags: tags
    subnetId: subnetId
    targetResourceId: registry.id
    groupId: 'registry'
    dnsZoneId: dnsZoneId
  }
}

output loginServer string = registry.properties.loginServer
