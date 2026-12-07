# Storage account, containers, soft delete and lifecycle rules (09 section 3.6, E2, G27, G39 item 16).
# The account has public network access disabled, so the containers are created through the management plane
# (storage_account_id) and the provider runs with data_plane_available = false (versions.tf).

locals {
  container_names = ["raw", "cas", "backups", "downloads", "cache"]
  # Azure lifecycle rules take no exclude filter and at most 10 prefixes. Blobs in `raw` are `raw/{org_id}/...` and org ids are
  # UUIDs, so the hex first characters select every org's uploads and leave `raw/pending/...` (held uploads, removed only by
  # pending_release, pending_purge and join_request_expiry) alone. Keep 35 equal to the setting retention_days.raw_uploads.
  raw_prefixes = {
    "raw-35d-0-7" = ["raw/raw/0", "raw/raw/1", "raw/raw/2", "raw/raw/3", "raw/raw/4", "raw/raw/5", "raw/raw/6", "raw/raw/7"]
    "raw-35d-8-f" = ["raw/raw/8", "raw/raw/9", "raw/raw/a", "raw/raw/b", "raw/raw/c", "raw/raw/d", "raw/raw/e", "raw/raw/f"]
  }
}

resource "azurerm_storage_account" "this" {
  name                            = lower("stgitai${var.env}${var.name_suffix}")
  location                        = var.location
  resource_group_name             = var.resource_group_name
  tags                            = var.tags
  account_kind                    = "StorageV2"
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  is_hns_enabled                  = false
  allow_nested_items_to_be_public = false
  public_network_access_enabled   = false
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true

  network_rules {
    default_action = "Deny"
    bypass         = ["None"]
  }

  blob_properties {
    delete_retention_policy {
      days = 14
    }

    container_delete_retention_policy {
      days = 14
    }
  }
}

resource "azurerm_storage_container" "this" {
  for_each = toset(local.container_names)

  name                  = each.value
  storage_account_id    = azurerm_storage_account.this.id
  container_access_type = "private"
}

resource "azurerm_storage_management_policy" "this" {
  storage_account_id = azurerm_storage_account.this.id

  dynamic "rule" {
    for_each = local.raw_prefixes

    content {
      name    = rule.key
      enabled = true

      filters {
        blob_types   = ["blockBlob"]
        prefix_match = rule.value
      }

      actions {
        base_blob {
          delete_after_days_since_modification_greater_than = 35
        }
      }
    }
  }

  rule {
    name    = "cache-30d"
    enabled = true

    filters {
      blob_types   = ["blockBlob"]
      prefix_match = ["cache"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = 30
      }
    }
  }

  rule {
    name    = "clickhouse-backups-30d"
    enabled = true

    filters {
      blob_types   = ["blockBlob"]
      prefix_match = ["backups/clickhouse/"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = 30
      }
    }
  }
}

module "endpoint" {
  source = "../private-endpoint"

  name                = "pe-blob-gitai-${var.env}"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
  subnet_id           = var.subnet_id
  target_resource_id  = azurerm_storage_account.this.id
  group_id            = "blob"
  dns_zone_id         = var.dns_zone_id
}
