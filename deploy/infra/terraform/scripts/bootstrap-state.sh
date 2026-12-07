#!/usr/bin/env bash
# Creates the Terraform state account once, with the Azure CLI. It is not managed by the main configuration (task T46).
# Usage: scripts/bootstrap-state.sh <env> <location> <name_suffix>
#   env          staging or prod (the state key is <env>.tfstate; the container is created if missing)
#   location     Azure region of the state resource group
#   name_suffix  3 to 6 lowercase letters or digits (the account is stgitaitfstate<name_suffix>)
# Environment:
#   STATE_ALLOWED_IPS  space separated operator and CI public IPs or CIDR ranges allowed through the account firewall
# Needs `az login` with Owner or (Contributor + User Access Administrator) on the subscription.
set -euo pipefail

env="${1:?env: staging or prod}"
location="${2:?location, for example westeurope}"
suffix="${3:?name_suffix: 3 to 6 lowercase letters or digits}"

case "$env" in staging | prod) ;; *)
  echo "env must be staging or prod" >&2
  exit 2
  ;;
esac
if ! [[ "$suffix" =~ ^[a-z0-9]{3,6}$ ]]; then
  echo "name_suffix must be 3 to 6 lowercase letters or digits" >&2
  exit 2
fi

if [ -z "${STATE_ALLOWED_IPS:-}" ]; then
  echo "STATE_ALLOWED_IPS is empty: set the operators' and CI's public addresses first (the account firewall denies everything else)" >&2
  exit 2
fi

rg="rg-gitai-tfstate"
account="stgitaitfstate${suffix}"
container="tfstate"

az group create --name "$rg" --location "$location" --tags app=gitai purpose=terraform-state --output none

if ! az storage account show --name "$account" --resource-group "$rg" --output none 2>/dev/null; then
  az storage account create \
    --name "$account" --resource-group "$rg" --location "$location" \
    --sku Standard_ZRS --kind StorageV2 \
    --allow-shared-key-access false \
    --allow-blob-public-access false \
    --min-tls-version TLS1_2 \
    --https-only true \
    --default-action Deny \
    --tags app=gitai purpose=terraform-state \
    --output none
fi

# Network access limited to the operators' and CI's IP ranges.
for ip in $STATE_ALLOWED_IPS; do
  az storage account network-rule add --account-name "$account" --resource-group "$rg" --ip-address "$ip" --output none
done

# Versioning and soft delete (30 days) protect the state files.
az storage account blob-service-properties update \
  --account-name "$account" --resource-group "$rg" \
  --enable-versioning true \
  --enable-delete-retention true --delete-retention-days 30 \
  --enable-container-delete-retention true --container-delete-retention-days 30 \
  --output none

# The signed-in operator reads and writes state through Entra ID (backend use_azuread_auth = true).
account_id="$(az storage account show --name "$account" --resource-group "$rg" --query id --output tsv)"
principal_id="$(az ad signed-in-user show --query id --output tsv)"
az role assignment create --assignee-object-id "$principal_id" --assignee-principal-type User \
  --role "Storage Blob Data Contributor" --scope "$account_id" --output none

# A new role assignment and the account firewall rule take a while to apply: retry the container create (bounded).
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if az storage container create --name "$container" --account-name "$account" --auth-mode login --output none; then
    break
  fi
  if [ "$attempt" -eq 10 ]; then
    echo "could not create container $container after $attempt attempts" >&2
    exit 1
  fi
  sleep 30
done

echo "State account $account in $rg is ready (container $container, key $env.tfstate)."
echo "Next: terraform init -backend-config=backend/$env.hcl (set storage_account_name there if you used another suffix)."
