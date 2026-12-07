# Staging. Replace the placeholders before the first apply (README, "Variables"). Same values as ../bicep/params/staging.bicepparam.
# postgres_admin_password is not here: export TF_VAR_postgres_admin_password (never written to a file).
env                             = "staging"
location                        = "westeurope"
name_suffix                     = "gast01"
admin_group_object_id           = "00000000-0000-0000-0000-000000000000"
api_server_authorized_ip_ranges = ["203.0.113.0/24"]
clickhouse_disk_alert_percent   = 80
bi_client_cidrs                 = ["198.51.100.0/24"]
public_base_url                 = "https://gitai-staging.example.com"
alert_email                     = "platform-ops@example.com"
