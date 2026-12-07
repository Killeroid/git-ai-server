// Azure Firewall Basic with the egress allow-list (NFR-018, 09 section 10 G32 item 3, G37 item 4, G39 item 12).
// Everything not allowed here is denied; deny logs go to Log Analytics (resource-specific tables).
// Keep the rules equal to firewall.* in deploy/infra/inventory.json.
param env string
param location string
param tags object
param firewallSubnetId string
param firewallManagementSubnetId string
param aksNodesPrefix string
param aksApiPrefix string
param publicHost string
param logAnalyticsWorkspaceId string

var both = [aksNodesPrefix, aksApiPrefix]
var https = [{ protocolType: 'Https', port: 443 }]

resource dataIp 'Microsoft.Network/publicIPAddresses@2024-01-01' = {
  name: 'pip-afw-gitai-${env}'
  location: location
  tags: tags
  sku: { name: 'Standard', tier: 'Regional' }
  properties: { publicIPAllocationMethod: 'Static' }
}

resource managementIp 'Microsoft.Network/publicIPAddresses@2024-01-01' = {
  name: 'pip-afw-mgmt-gitai-${env}'
  location: location
  tags: tags
  sku: { name: 'Standard', tier: 'Regional' }
  properties: { publicIPAllocationMethod: 'Static' }
}

resource policy 'Microsoft.Network/firewallPolicies@2024-01-01' = {
  name: 'afwp-gitai-${env}'
  location: location
  tags: tags
  properties: {
    sku: { tier: 'Basic' }
    dnsSettings: { enableProxy: true } // network rules with FQDN destinations (NTP, ACS SMTP) need it
  }
}

resource rules 'Microsoft.Network/firewallPolicies/ruleCollectionGroups@2024-01-01' = {
  parent: policy
  name: 'gitai-egress'
  properties: {
    priority: 200
    ruleCollections: [
      {
        ruleCollectionType: 'FirewallPolicyFilterRuleCollection'
        name: 'allow-https-egress'
        priority: 200
        action: { type: 'Allow' }
        rules: [
          {
            ruleType: 'ApplicationRule'
            name: 'github'
            sourceAddresses: both
            protocols: https
            targetFqdns: ['github.com', 'api.github.com', 'codeload.github.com', '*.githubusercontent.com']
          }
          {
            ruleType: 'ApplicationRule'
            name: 'microsoft-identity'
            sourceAddresses: both
            protocols: https
            // The allow-list is literal host names on purpose: inventory.json and the compose allow-list must match it exactly.
            #disable-next-line no-hardcoded-env-urls
            targetFqdns: ['login.microsoftonline.com', 'graph.microsoft.com']
          }
          {
            ruleType: 'ApplicationRule'
            name: 'azure-monitor'
            sourceAddresses: both
            protocols: https
            targetFqdns: [
              '*.ods.opinsights.azure.com'
              '*.oms.opinsights.azure.com'
              '*.monitoring.azure.com'
              '*.handler.control.monitoring.azure.com'
            ]
          }
          {
            ruleType: 'ApplicationRule'
            name: 'aks'
            sourceAddresses: both
            protocols: https
            fqdnTags: ['AzureKubernetesService']
          }
          {
            ruleType: 'ApplicationRule'
            name: 'public-host'
            sourceAddresses: both
            protocols: https
            targetFqdns: [publicHost]
          }
          {
            ruleType: 'ApplicationRule'
            name: 'api-any-https'
            sourceAddresses: [aksApiPrefix]
            protocols: https
            targetFqdns: ['*']
          }
        ]
      }
      {
        ruleCollectionType: 'FirewallPolicyFilterRuleCollection'
        name: 'allow-network'
        priority: 300
        action: { type: 'Allow' }
        rules: [
          {
            ruleType: 'NetworkRule'
            name: 'aks-tcp'
            ipProtocols: ['TCP']
            sourceAddresses: both
            destinationAddresses: ['AzureCloud.${location}']
            destinationPorts: ['443', '9000']
          }
          {
            ruleType: 'NetworkRule'
            name: 'aks-udp'
            ipProtocols: ['UDP']
            sourceAddresses: both
            destinationAddresses: ['AzureCloud.${location}']
            destinationPorts: ['1194']
          }
          {
            ruleType: 'NetworkRule'
            name: 'ntp'
            ipProtocols: ['UDP']
            sourceAddresses: both
            destinationFqdns: ['ntp.ubuntu.com']
            destinationPorts: ['123']
          }
          {
            ruleType: 'NetworkRule'
            name: 'api-smtp'
            ipProtocols: ['TCP']
            sourceAddresses: [aksApiPrefix]
            destinationFqdns: ['smtp.azurecomm.net']
            destinationPorts: ['587']
          }
        ]
      }
    ]
  }
}

resource firewall 'Microsoft.Network/azureFirewalls@2024-01-01' = {
  name: 'afw-gitai-${env}'
  location: location
  tags: tags
  dependsOn: [rules]
  properties: {
    sku: { name: 'AZFW_VNet', tier: 'Basic' }
    firewallPolicy: { id: policy.id }
    ipConfigurations: [
      { name: 'data', properties: { subnet: { id: firewallSubnetId }, publicIPAddress: { id: dataIp.id } } }
    ]
    managementIpConfiguration: {
      name: 'management'
      properties: { subnet: { id: firewallManagementSubnetId }, publicIPAddress: { id: managementIp.id } }
    }
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: firewall
  name: 'diag-afw-gitai-${env}'
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logAnalyticsDestinationType: 'Dedicated'
    logs: [{ categoryGroup: 'allLogs', enabled: true }]
  }
}

output publicIp string = dataIp.properties.ipAddress
