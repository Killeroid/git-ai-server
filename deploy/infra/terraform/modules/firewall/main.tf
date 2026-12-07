# Azure Firewall Basic with the egress allow-list (NFR-018, 09 section 10 G32 item 3, G37 item 4, G39 item 12).
# Everything not allowed here is denied; deny logs go to Log Analytics (resource-specific tables).
# Keep the rules equal to firewall.* in deploy/infra/inventory.json (test_terraform_parity.py compares them).

locals {
  both = [var.aks_nodes_prefix, var.aks_api_prefix]
}

resource "azurerm_public_ip" "data" {
  name                = "pip-afw-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  allocation_method   = "Static"
  sku                 = "Standard"
  sku_tier            = "Regional"
}

resource "azurerm_public_ip" "management" {
  name                = "pip-afw-mgmt-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  allocation_method   = "Static"
  sku                 = "Standard"
  sku_tier            = "Regional"
}

resource "azurerm_firewall_policy" "this" {
  name                = "afwp-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  sku                 = "Basic"

  # Network rules with FQDN destinations (NTP, ACS SMTP) need the DNS proxy.
  dns {
    proxy_enabled = true
  }
}

resource "azurerm_firewall_policy_rule_collection_group" "egress" {
  name               = "gitai-egress"
  firewall_policy_id = azurerm_firewall_policy.this.id
  priority           = 200

  application_rule_collection {
    name     = "allow-https-egress"
    priority = 200
    action   = "Allow"

    rule {
      name              = "github"
      source_addresses  = local.both
      destination_fqdns = ["github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com"]

      protocols {
        type = "Https"
        port = 443
      }
    }

    rule {
      name              = "microsoft-identity"
      source_addresses  = local.both
      destination_fqdns = ["login.microsoftonline.com", "graph.microsoft.com"]

      protocols {
        type = "Https"
        port = 443
      }
    }

    rule {
      name             = "azure-monitor"
      source_addresses = local.both
      destination_fqdns = [
        "*.ods.opinsights.azure.com",
        "*.oms.opinsights.azure.com",
        "*.monitoring.azure.com",
        "*.handler.control.monitoring.azure.com",
      ]

      protocols {
        type = "Https"
        port = 443
      }
    }

    rule {
      name                  = "aks"
      source_addresses      = local.both
      destination_fqdn_tags = ["AzureKubernetesService"]

      protocols {
        type = "Https"
        port = 443
      }
    }

    rule {
      name              = "public-host"
      source_addresses  = local.both
      destination_fqdns = [var.public_host]

      protocols {
        type = "Https"
        port = 443
      }
    }

    rule {
      name              = "api-any-https"
      source_addresses  = [var.aks_api_prefix]
      destination_fqdns = ["*"]

      protocols {
        type = "Https"
        port = 443
      }
    }
  }

  network_rule_collection {
    name     = "allow-network"
    priority = 300
    action   = "Allow"

    rule {
      name                  = "aks-tcp"
      protocols             = ["TCP"]
      source_addresses      = local.both
      destination_addresses = ["AzureCloud.${var.location}"]
      destination_ports     = ["443", "9000"]
    }

    rule {
      name                  = "aks-udp"
      protocols             = ["UDP"]
      source_addresses      = local.both
      destination_addresses = ["AzureCloud.${var.location}"]
      destination_ports     = ["1194"]
    }

    rule {
      name              = "ntp"
      protocols         = ["UDP"]
      source_addresses  = local.both
      destination_fqdns = ["ntp.ubuntu.com"]
      destination_ports = ["123"]
    }

    rule {
      name              = "api-smtp"
      protocols         = ["TCP"]
      source_addresses  = [var.aks_api_prefix]
      destination_fqdns = ["smtp.azurecomm.net"]
      destination_ports = ["587"]
    }
  }
}

resource "azurerm_firewall" "this" {
  name                = "afw-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  sku_name            = "AZFW_VNet"
  sku_tier            = "Basic"
  firewall_policy_id  = azurerm_firewall_policy.this.id

  ip_configuration {
    name                 = "data"
    subnet_id            = var.firewall_subnet_id
    public_ip_address_id = azurerm_public_ip.data.id
  }

  management_ip_configuration {
    name                 = "management"
    subnet_id            = var.firewall_management_subnet_id
    public_ip_address_id = azurerm_public_ip.management.id
  }

  depends_on = [azurerm_firewall_policy_rule_collection_group.egress]
}

resource "azurerm_monitor_diagnostic_setting" "firewall" {
  name                           = "diag-afw-gitai-${var.env}"
  target_resource_id             = azurerm_firewall.this.id
  log_analytics_workspace_id     = var.log_analytics_workspace_id
  log_analytics_destination_type = "Dedicated"

  enabled_log {
    category_group = "allLogs"
  }
}
