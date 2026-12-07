# terraform init -backend-config=backend/prod.hcl (state account made by scripts/bootstrap-state.sh prod <location> gapr01)
resource_group_name  = "rg-gitai-tfstate"
storage_account_name = "stgitaitfstategapr01"
container_name       = "tfstate"
key                  = "prod.tfstate"
use_azuread_auth     = true
