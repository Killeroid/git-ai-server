terraform {
  required_version = "= 1.9.8"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 4.14.0"
    }
    # Used only for the Application Gateway for Containers WAF policy (modules/agc), see README "azapi exceptions".
    azapi = {
      source  = "Azure/azapi"
      version = "= 2.1.0"
    }
  }

  # Configured with -backend-config=backend/<env>.hcl (README, state bootstrap).
  backend "azurerm" {}
}

# The subscription comes from ARM_SUBSCRIPTION_ID and the login from the Azure CLI or OIDC (ARM_USE_OIDC), never from files.
provider "azurerm" {
  features {
    key_vault {
      purge_soft_delete_on_destroy = false
    }
    resource_group {
      prevent_deletion_if_contains_resources = true
    }
    storage {
      data_plane_available = false
    }
  }
  storage_use_azuread = true
}

provider "azapi" {}
