# PostgreSQL Flexible Server 16, zone-redundant HA, private endpoint, no public access (NFR-008, NFR-011, NFR-013).

data "azurerm_client_config" "current" {}

resource "azurerm_postgresql_flexible_server" "this" {
  name                          = "psql-gitai-${var.env}-${var.name_suffix}"
  location                      = var.location
  resource_group_name           = var.resource_group_name
  tags                          = var.tags
  sku_name                      = "GP_Standard_D2ds_v5"
  version                       = "16"
  administrator_login           = "gitaiadmin"
  administrator_password        = var.administrator_password
  storage_mb                    = 131072
  auto_grow_enabled             = true
  backup_retention_days         = 35
  geo_redundant_backup_enabled  = false
  zone                          = "1"
  public_network_access_enabled = false

  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = true
    tenant_id                     = data.azurerm_client_config.current.tenant_id
  }

  high_availability {
    mode                      = "ZoneRedundant"
    standby_availability_zone = "2"
  }

  # Azure may fail over and swap the zones, and the admin password is rotated outside Terraform after the first apply.
  lifecycle {
    ignore_changes = [administrator_password, zone, high_availability[0].standby_availability_zone]
  }
}

resource "azurerm_postgresql_flexible_server_database" "gitai" {
  name      = "gitai"
  server_id = azurerm_postgresql_flexible_server.this.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

module "endpoint" {
  source = "../private-endpoint"

  name                = "pe-psql-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  subnet_id           = var.subnet_id
  target_resource_id  = azurerm_postgresql_flexible_server.this.id
  group_id            = "postgresqlServer"
  dns_zone_id         = var.dns_zone_id
}
