# Azure Communication Services Email with an Azure-managed domain, linked to a Communication Services resource (09 section 10 G35).
# SMTP credentials come from an Entra app registration, a manual step (README).

locals {
  data_location = "Europe"
}

resource "azurerm_email_communication_service" "this" {
  name                = "email-gitai-${var.env}-${var.name_suffix}"
  resource_group_name = var.resource_group_name
  tags                = var.tags
  data_location       = local.data_location
}

resource "azurerm_email_communication_service_domain" "managed" {
  name              = "AzureManagedDomain"
  email_service_id  = azurerm_email_communication_service.this.id
  domain_management = "AzureManaged"
  tags              = var.tags
}

resource "azurerm_communication_service" "this" {
  name                = "acs-gitai-${var.env}-${var.name_suffix}"
  resource_group_name = var.resource_group_name
  tags                = var.tags
  data_location       = local.data_location
}

resource "azurerm_communication_service_email_domain_association" "this" {
  communication_service_id = azurerm_communication_service.this.id
  email_service_domain_id  = azurerm_email_communication_service_domain.managed.id
}
