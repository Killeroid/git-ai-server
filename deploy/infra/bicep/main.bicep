// Azure resources for the git-ai Teams server at the 1,000-engineer sizing (D35, 09 section 10 G32).
// Subscription-scoped: creates the resource group, then calls one module per area. deploy/infra/inventory.json lists
// every resource this template creates; T46's Terraform is checked against the same list.
targetScope = 'subscription'

@allowed(['staging', 'prod'])
param env string
@description('Azure region. The param files set the deployment region.')
param location string = 'westeurope'
@minLength(3)
@maxLength(6)
@description('Lowercase letters or digits; makes globally unique names unique.')
param nameSuffix string
param resourceGroupName string = 'rg-gitai-${env}'
@description('Object id of the Entra group that administers the cluster (Azure RBAC cluster admin).')
param adminGroupObjectId string
@description('CIDR ranges allowed to reach the AKS API server; the firewall public IP is added.')
param apiServerAuthorizedIpRanges array
@description('Alert when a ClickHouse PVC is fuller than this percent (NFR-022).')
param clickhouseDiskAlertPercent int = 80
@minLength(1)
@description('Corporate address ranges allowed to reach Cube SQL on 15432 inside the VNet (09 section 10 G40).')
param biClientCidrs array
@description('PUBLIC_BASE_URL; its host is allowed through the firewall so the reconciliation sandbox reaches the api (G39 item 12).')
param publicBaseUrl string
@description('Receives platform alerts (disk, failed jobs, secrets near expiry).')
param alertEmail string
@secure()
param postgresAdminPassword string

var tags = { app: 'gitai', env: env }
var publicHost = replace(replace(publicBaseUrl, 'https://', ''), '/', '')
var vnetPrefix = '10.40.0.0/16'
var subnetPrefixes = {
  aksNodes: '10.40.0.0/20'
  aksApi: '10.40.16.0/24'
  privateEndpoints: '10.40.17.0/24'
  agc: '10.40.18.0/24'
  firewall: '10.40.19.0/26'
  firewallManagement: '10.40.19.64/26'
}
// Azure assigns the first usable address of AzureFirewallSubnet (.4) to the firewall; the route table needs it before the firewall exists.
var firewallPrivateIp = '10.40.19.4'
var nodeResourceGroupName = '${resourceGroupName}-nodes'

resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: resourceGroupName
  location: location
  tags: tags
}

module network 'modules/network.bicep' = {
  scope: rg
  name: 'network'
  params: {
    env: env
    location: location
    tags: tags
    vnetPrefix: vnetPrefix
    subnetPrefixes: subnetPrefixes
    firewallPrivateIp: firewallPrivateIp
    biClientCidrs: biClientCidrs
  }
}

module dns 'modules/dns.bicep' = {
  scope: rg
  name: 'dns'
  params: { tags: tags, vnetId: network.outputs.vnetId }
}

module monitoring 'modules/monitoring.bicep' = {
  scope: rg
  name: 'monitoring'
  params: {
    env: env
    location: location
    tags: tags
    alertEmail: alertEmail
    clickhouseDiskAlertPercent: clickhouseDiskAlertPercent
  }
}

module storage 'modules/storage.bicep' = {
  scope: rg
  name: 'storage'
  params: {
    env: env
    location: location
    nameSuffix: nameSuffix
    tags: tags
    subnetId: network.outputs.privateEndpointsSubnetId
    dnsZoneId: dns.outputs.blobZoneId
  }
}

module keyvault 'modules/keyvault.bicep' = {
  scope: rg
  name: 'keyvault'
  params: {
    env: env
    location: location
    nameSuffix: nameSuffix
    tags: tags
    subnetId: network.outputs.privateEndpointsSubnetId
    dnsZoneId: dns.outputs.vaultZoneId
    logAnalyticsWorkspaceId: monitoring.outputs.workspaceId
  }
}

module firewall 'modules/firewall.bicep' = {
  scope: rg
  name: 'firewall'
  params: {
    env: env
    location: location
    tags: tags
    firewallSubnetId: network.outputs.firewallSubnetId
    firewallManagementSubnetId: network.outputs.firewallManagementSubnetId
    aksNodesPrefix: subnetPrefixes.aksNodes
    aksApiPrefix: subnetPrefixes.aksApi
    publicHost: publicHost
    logAnalyticsWorkspaceId: monitoring.outputs.workspaceId
  }
}

module aks 'modules/aks.bicep' = {
  scope: rg
  name: 'aks'
  params: {
    env: env
    location: location
    tags: tags
    nodeResourceGroupName: nodeResourceGroupName
    aksNodesSubnetId: network.outputs.aksNodesSubnetId
    aksApiSubnetId: network.outputs.aksApiSubnetId
    adminGroupObjectId: adminGroupObjectId
    apiServerAuthorizedIpRanges: apiServerAuthorizedIpRanges
    firewallPublicIp: firewall.outputs.publicIp
    logAnalyticsWorkspaceId: monitoring.outputs.workspaceId
    dataCollectionRuleId: monitoring.outputs.dataCollectionRuleId
  }
}

module acr 'modules/acr.bicep' = {
  scope: rg
  name: 'acr'
  params: {
    env: env
    location: location
    nameSuffix: nameSuffix
    tags: tags
    subnetId: network.outputs.privateEndpointsSubnetId
    dnsZoneId: dns.outputs.acrZoneId
    kubeletPrincipalId: aks.outputs.kubeletPrincipalId
  }
}

module postgres 'modules/postgres.bicep' = {
  scope: rg
  name: 'postgres'
  params: {
    env: env
    location: location
    nameSuffix: nameSuffix
    tags: tags
    subnetId: network.outputs.privateEndpointsSubnetId
    dnsZoneId: dns.outputs.postgresZoneId
    administratorPassword: postgresAdminPassword
  }
}

module identities 'modules/identities.bicep' = {
  scope: rg
  name: 'identities'
  params: {
    location: location
    tags: tags
    oidcIssuerUrl: aks.outputs.oidcIssuerUrl
    storageAccountName: storage.outputs.storageAccountName
    keyVaultName: keyvault.outputs.keyVaultName
  }
}

module agc 'modules/agc.bicep' = {
  scope: rg
  name: 'agc'
  params: {
    env: env
    location: location
    tags: tags
    vnetName: network.outputs.vnetName
    agcSubnetId: network.outputs.agcSubnetId
    albPrincipalId: identities.outputs.albPrincipalId
  }
}

// The ALB controller reads the AKS node resource group, which exists only after the cluster does. The dependency on `aks`
// is implied: albPrincipalId comes from `identities`, which takes aks.outputs.oidcIssuerUrl (Bicep 0.48 flags a dependsOn here).
module albNodeGroupRole 'modules/node-rg-role.bicep' = {
  scope: resourceGroup(nodeResourceGroupName)
  name: 'albNodeGroupRole'
  params: { albPrincipalId: identities.outputs.albPrincipalId }
}

module email 'modules/email.bicep' = {
  scope: rg
  name: 'email'
  params: { env: env, nameSuffix: nameSuffix, tags: tags }
}

output aks_name string = aks.outputs.aksName
output oidc_issuer_url string = aks.outputs.oidcIssuerUrl
output identity_client_ids object = identities.outputs.clientIds
output key_vault_uri string = keyvault.outputs.keyVaultUri
output storage_account_url string = storage.outputs.blobEndpoint
output postgres_fqdn string = postgres.outputs.fqdn
output acr_login_server string = acr.outputs.loginServer
output firewall_public_ip string = firewall.outputs.publicIp
output waf_policy_id string = agc.outputs.wafPolicyId
output alb_id string = agc.outputs.albId
output smtp_sender_domain string = email.outputs.senderDomain
