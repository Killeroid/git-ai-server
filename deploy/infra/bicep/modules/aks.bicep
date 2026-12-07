// AKS: Azure CNI Overlay, egress through the firewall (userDefinedRouting), workload identity, Key Vault CSI driver,
// Container Insights, Entra RBAC, no local accounts. Pools: app (system), clickhouse, api (G37: own subnet and egress rule).
param env string
param location string
param tags object
param nodeResourceGroupName string
param aksNodesSubnetId string
param aksApiSubnetId string
param adminGroupObjectId string
param apiServerAuthorizedIpRanges array
param firewallPublicIp string
param logAnalyticsWorkspaceId string
param dataCollectionRuleId string

var networkContributorRole = '4d97b98b-1d4f-4787-a291-c67834d212e7'
var zones = ['1', '2', '3']

// The control plane identity changes the route table and subnets it does not own, so it gets Network Contributor on this group.
resource controlPlane 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-gitai-aks'
  location: location
  tags: tags
}

resource network 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, 'id-gitai-aks', networkContributorRole)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', networkContributorRole)
    principalId: controlPlane.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource cluster 'Microsoft.ContainerService/managedClusters@2024-05-01' = {
  name: 'aks-gitai-${env}'
  location: location
  tags: tags
  dependsOn: [network]
  sku: { name: 'Base', tier: 'Standard' }
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${controlPlane.id}': {} } }
  properties: {
    kubernetesVersion: '1.31'
    dnsPrefix: 'gitai-${env}'
    nodeResourceGroup: nodeResourceGroupName
    disableLocalAccounts: true
    aadProfile: { managed: true, enableAzureRBAC: true, adminGroupObjectIDs: [adminGroupObjectId], tenantID: tenant().tenantId }
    oidcIssuerProfile: { enabled: true }
    securityProfile: { workloadIdentity: { enabled: true } }
    apiServerAccessProfile: {
      authorizedIPRanges: union(apiServerAuthorizedIpRanges, ['${firewallPublicIp}/32'])
    }
    networkProfile: {
      networkPlugin: 'azure'
      networkPluginMode: 'overlay'
      networkPolicy: 'azure'
      outboundType: 'userDefinedRouting'
      loadBalancerSku: 'standard'
      podCidr: '10.244.0.0/16'
      serviceCidr: '10.41.0.0/16'
      dnsServiceIP: '10.41.0.10'
    }
    addonProfiles: {
      azureKeyvaultSecretsProvider: { enabled: true, config: { enableSecretRotation: 'true', rotationPollInterval: '2m' } }
      omsagent: { enabled: true, config: { logAnalyticsWorkspaceResourceID: logAnalyticsWorkspaceId, useAADAuth: 'true' } }
    }
    agentPoolProfiles: [
      {
        name: 'app'
        mode: 'System'
        count: 2
        vmSize: 'Standard_D4ds_v5'
        osType: 'Linux'
        type: 'VirtualMachineScaleSets'
        enableAutoScaling: false
        availabilityZones: zones
        vnetSubnetID: aksNodesSubnetId
      }
      {
        name: 'clickhouse'
        mode: 'User'
        count: 1
        vmSize: 'Standard_E8ds_v5'
        osType: 'Linux'
        type: 'VirtualMachineScaleSets'
        enableAutoScaling: false
        availabilityZones: zones
        vnetSubnetID: aksNodesSubnetId
        nodeTaints: ['dedicated=clickhouse:NoSchedule']
        nodeLabels: { pool: 'clickhouse' }
      }
      {
        name: 'api'
        mode: 'User'
        count: 2
        vmSize: 'Standard_D4ds_v5'
        osType: 'Linux'
        type: 'VirtualMachineScaleSets'
        enableAutoScaling: false
        availabilityZones: zones
        vnetSubnetID: aksApiSubnetId
        nodeTaints: ['gitai/api=true:NoSchedule']
        nodeLabels: { pool: 'api' }
      }
    ]
  }
}

resource containerInsights 'Microsoft.Insights/dataCollectionRuleAssociations@2022-06-01' = {
  scope: cluster
  name: 'ContainerInsightsExtension'
  properties: { dataCollectionRuleId: dataCollectionRuleId }
}

output aksName string = cluster.name
output oidcIssuerUrl string = cluster.properties.oidcIssuerProfile.issuerURL
output kubeletPrincipalId string = cluster.properties.identityProfile.kubeletidentity.objectId
