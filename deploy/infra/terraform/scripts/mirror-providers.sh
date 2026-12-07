#!/usr/bin/env bash
# Offline validation (09 section 10 G38 item 8, task T46): mirrors the pinned providers into .providers/ and writes a
# Terraform CLI config that reads only from that mirror, so `init -backend=false`, `validate` and `tflint` need no registry
# access afterwards. Only `plan` and `apply` need Azure.
# Usage (from deploy/infra/terraform): scripts/mirror-providers.sh [platform ...]   (default: linux_amd64 darwin_arm64)
# Then:  export TF_CLI_CONFIG_FILE="$PWD/.terraformrc"
set -euo pipefail

cd "$(dirname "$0")/.."
platforms=("$@")
if [ "${#platforms[@]}" -eq 0 ]; then
  platforms=(linux_amd64 darwin_arm64)
fi

args=()
for p in "${platforms[@]}"; do
  args+=("-platform=$p")
done

terraform providers mirror "${args[@]}" "$PWD/.providers"

cat >.terraformrc <<EOF
provider_installation {
  filesystem_mirror {
    path    = "$PWD/.providers"
    include = ["registry.terraform.io/hashicorp/*", "registry.terraform.io/azure/*"]
  }
  direct {
    exclude = ["registry.terraform.io/hashicorp/*", "registry.terraform.io/azure/*"]
  }
}
EOF

echo "Mirror written to $PWD/.providers and CLI config to $PWD/.terraformrc"
echo "Use it with: export TF_CLI_CONFIG_FILE=\"$PWD/.terraformrc\""
