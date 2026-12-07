# tflint 0.54.0 with tflint-ruleset-azurerm 0.27.0 (09 section 1, G32). `tflint --init` downloads the plugin once;
# CI caches ~/.tflint.d/plugins (offline use: README, "Offline checks").

config {
  call_module_type = "local"
}

plugin "terraform" {
  enabled = true
  preset  = "recommended"
}

plugin "azurerm" {
  enabled = true
  version = "0.27.0"
  source  = "github.com/terraform-linters/tflint-ruleset-azurerm"
}
