// VNet with its six subnets, the route table that sends all egress to the firewall (NFR-018) and the NSG that limits Cube SQL (G40 item 7).
param env string
param location string
param tags object
param vnetPrefix string
param subnetPrefixes object
param firewallPrivateIp string
param biClientCidrs array

resource routeTable 'Microsoft.Network/routeTables@2024-01-01' = {
  name: 'rt-aks-gitai-${env}'
  location: location
  tags: tags
  properties: {
    disableBgpRoutePropagation: true
    routes: [
      {
        name: 'default-to-firewall'
        properties: { addressPrefix: '0.0.0.0/0', nextHopType: 'VirtualAppliance', nextHopIpAddress: firewallPrivateIp }
      }
    ]
  }
}

// Cube's SQL API (15432) sits behind an internal load balancer in aks-nodes; only the corporate ranges reach it.
resource nsg 'Microsoft.Network/networkSecurityGroups@2024-01-01' = {
  name: 'nsg-aks-nodes-gitai-${env}'
  location: location
  tags: tags
  properties: {
    securityRules: [
      {
        name: 'allow-cube-sql-bi'
        properties: {
          priority: 100
          direction: 'Inbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourcePortRange: '*'
          destinationPortRange: '15432'
          sourceAddressPrefixes: biClientCidrs
          destinationAddressPrefix: '*'
        }
      }
      {
        name: 'deny-cube-sql-other'
        properties: {
          priority: 110
          direction: 'Inbound'
          access: 'Deny'
          protocol: 'Tcp'
          sourcePortRange: '*'
          destinationPortRange: '15432'
          sourceAddressPrefix: '*'
          destinationAddressPrefix: '*'
        }
      }
    ]
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-01-01' = {
  name: 'vnet-gitai-${env}'
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: [vnetPrefix] }
    subnets: [
      {
        name: 'aks-nodes'
        properties: {
          addressPrefix: subnetPrefixes.aksNodes
          routeTable: { id: routeTable.id }
          networkSecurityGroup: { id: nsg.id }
        }
      }
      {
        name: 'aks-api'
        properties: { addressPrefix: subnetPrefixes.aksApi, routeTable: { id: routeTable.id } }
      }
      {
        name: 'private-endpoints'
        properties: { addressPrefix: subnetPrefixes.privateEndpoints, privateEndpointNetworkPolicies: 'Disabled' }
      }
      {
        name: 'agc'
        properties: {
          addressPrefix: subnetPrefixes.agc
          delegations: [
            { name: 'agc', properties: { serviceName: 'Microsoft.ServiceNetworking/trafficControllers' } }
          ]
        }
      }
      { name: 'AzureFirewallSubnet', properties: { addressPrefix: subnetPrefixes.firewall } }
      { name: 'AzureFirewallManagementSubnet', properties: { addressPrefix: subnetPrefixes.firewallManagement } }
    ]
  }
}

output vnetId string = vnet.id
output vnetName string = vnet.name
output aksNodesSubnetId string = '${vnet.id}/subnets/aks-nodes'
output aksApiSubnetId string = '${vnet.id}/subnets/aks-api'
output privateEndpointsSubnetId string = '${vnet.id}/subnets/private-endpoints'
output agcSubnetId string = '${vnet.id}/subnets/agc'
output firewallSubnetId string = '${vnet.id}/subnets/AzureFirewallSubnet'
output firewallManagementSubnetId string = '${vnet.id}/subnets/AzureFirewallManagementSubnet'
