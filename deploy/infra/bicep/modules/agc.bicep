// Application Gateway for Containers (ALB controller via Helm), its WAF policy and the roles of the controller identity.
// The WAF policy mirrors compose's `waf` profile (inventory.json: waf). The route table, listeners and the WAF policy
// reference live in the Helm chart (Gateway API).
param env string
param location string
param tags object
param vnetName string
param agcSubnetId string
param albPrincipalId string

var configurationManagerRole = 'fbc52c3f-28ad-4303-a892-8a056630b8f1'
var networkContributorRole = '4d97b98b-1d4f-4787-a291-c67834d212e7'

resource vnet 'Microsoft.Network/virtualNetworks@2024-01-01' existing = { name: vnetName }
resource subnet 'Microsoft.Network/virtualNetworks/subnets@2024-01-01' existing = { parent: vnet, name: 'agc' }

resource alb 'Microsoft.ServiceNetworking/trafficControllers@2023-11-01' = {
  name: 'alb-gitai-${env}'
  location: location
  tags: tags
}

resource frontend 'Microsoft.ServiceNetworking/trafficControllers/frontends@2023-11-01' = {
  parent: alb
  name: 'fe-gitai'
  location: location
}

resource association 'Microsoft.ServiceNetworking/trafficControllers/associations@2023-11-01' = {
  parent: alb
  name: 'assoc-gitai'
  location: location
  properties: { associationType: 'subnets', subnet: { id: agcSubnetId } }
}

resource waf 'Microsoft.Network/applicationGatewayWebApplicationFirewallPolicies@2024-01-01' = {
  name: 'waf-gitai-${env}'
  location: location
  tags: tags
  properties: {
    policySettings: { state: 'Enabled', mode: 'Prevention', requestBodyCheck: true }
    managedRules: {
      managedRuleSets: [{ ruleSetType: 'Microsoft_DefaultRuleSet', ruleSetVersion: '2.1' }]
      // Rule exclusions for false positives found by `task test:e2e:waf` go here and in inventory.json waf.exclusions, each with a comment (rule id, route, reason).
      exclusions: []
    }
  }
}

resource configurationManager 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, 'id-gitai-alb', configurationManagerRole)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', configurationManagerRole)
    principalId: albPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource subnetAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: subnet
  name: guid(vnetName, 'agc', 'id-gitai-alb', networkContributorRole)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', networkContributorRole)
    principalId: albPrincipalId
    principalType: 'ServicePrincipal'
  }
}

output albId string = alb.id
output wafPolicyId string = waf.id
