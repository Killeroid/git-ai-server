# Application Gateway for Containers (ALB controller via Helm), its WAF policy and the roles of the controller identity.
# The WAF policy mirrors compose's `waf` profile (inventory.json: waf). The route table, listeners and the WAF policy
# reference live in the Helm chart (Gateway API).

data "azurerm_subscription" "current" {}

locals {
  roles_prefix               = "${data.azurerm_subscription.current.id}/providers/Microsoft.Authorization/roleDefinitions"
  configuration_manager_role = "${local.roles_prefix}/fbc52c3f-28ad-4303-a892-8a056630b8f1"
  network_contributor_role   = "${local.roles_prefix}/4d97b98b-1d4f-4787-a291-c67834d212e7"
  reader_role                = "${local.roles_prefix}/acdd72a7-3385-48ef-bd42-f606fba81ae7"
}

resource "azurerm_application_load_balancer" "this" {
  name                = "alb-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_application_load_balancer_frontend" "this" {
  name                         = "fe-gitai"
  application_load_balancer_id = azurerm_application_load_balancer.this.id
}

resource "azurerm_application_load_balancer_subnet_association" "this" {
  name                         = "assoc-gitai"
  application_load_balancer_id = azurerm_application_load_balancer.this.id
  subnet_id                    = var.agc_subnet_id
}

# azapi exception (README): the WAF policy of an Application Gateway for Containers is an
# Microsoft.Network/applicationGatewayWebApplicationFirewallPolicies resource with Microsoft_DefaultRuleSet 2.1, which
# azurerm 4.14.0 does not express (azurerm_web_application_firewall_policy has no DRS 2.1 rule set). Rule exclusions for
# false positives found by `task test:e2e:waf` go in `managedRules.exclusions` and in inventory.json waf.exclusions.
resource "azapi_resource" "waf" {
  type      = "Microsoft.Network/applicationGatewayWebApplicationFirewallPolicies@2024-01-01"
  name      = "waf-gitai-${var.env}"
  parent_id = var.resource_group_id
  location  = var.location
  tags      = var.tags

  body = {
    properties = {
      policySettings = {
        state            = "Enabled"
        mode             = "Prevention"
        requestBodyCheck = true
      }
      managedRules = {
        managedRuleSets = [
          {
            ruleSetType    = "Microsoft_DefaultRuleSet"
            ruleSetVersion = "2.1"
          }
        ]
        exclusions = []
      }
    }
  }
}

resource "azurerm_role_assignment" "alb_configuration_manager" {
  scope              = var.resource_group_id
  role_definition_id = local.configuration_manager_role
  principal_id       = var.alb_principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}

resource "azurerm_role_assignment" "alb_subnet_network_contributor" {
  scope              = var.agc_subnet_id
  role_definition_id = local.network_contributor_role
  principal_id       = var.alb_principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}

# Reader on the AKS node resource group (the ALB controller looks up the cluster's network resources there). The scope comes
# from the cluster, so Terraform creates this after the cluster.
resource "azurerm_role_assignment" "alb_node_group_reader" {
  scope              = var.node_resource_group_id
  role_definition_id = local.reader_role
  principal_id       = var.alb_principal_id
  principal_type     = "ServicePrincipal"

  skip_service_principal_aad_check = true
}
