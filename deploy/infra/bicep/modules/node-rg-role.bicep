// A separate module because a role assignment must be deployed at the node resource group's own scope (one caller: main.bicep).
// Reader on the AKS node resource group for the ALB controller (it looks up the cluster's network resources there).
targetScope = 'resourceGroup'

param albPrincipalId string

var readerRole = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'

resource reader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, 'id-gitai-alb', readerRole)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', readerRole)
    principalId: albPrincipalId
    principalType: 'ServicePrincipal'
  }
}
