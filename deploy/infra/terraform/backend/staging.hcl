# terraform init -backend-config=backend/staging.hcl (state account made by scripts/bootstrap-state.sh staging <location> gast01)
resource_group_name  = "rg-gitai-tfstate"
storage_account_name = "stgitaitfstategast01"
container_name       = "tfstate"
key                  = "staging.tfstate"
use_azuread_auth     = true
