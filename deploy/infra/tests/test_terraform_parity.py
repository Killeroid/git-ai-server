"""Terraform side of the infrastructure checks (T46; OPS-005, OPS-019, NFR-018, NFR-022).

The Terraform in `deploy/infra/terraform` is compared with `deploy/infra/inventory.json`, the list T42's Bicep is checked
against too. These checks read the `.tf` files as text (no Terraform binary, no Azure access), so they prove the
definition is complete and uses the inventory's names, SKUs and rules; `terraform validate` and `tflint` (CI) prove the HCL
is valid. Set `TF_PLAN_JSON` to the path of `terraform show -json plan.out` to also compare a real plan (I6, workflow_dispatch).

Inventory conventions (deploy/infra/README.md): `name` uses `{env}` and `{suffix}`; `*` means any.
"""

import json
import os
import re
from pathlib import Path

import pytest

INFRA = Path(__file__).resolve().parents[1]
TF = INFRA / "terraform"
INVENTORY = json.loads((INFRA / "inventory.json").read_text())
RESOURCES = INVENTORY["resources"]

# Terraform resources that exist only because Bicep expresses the same thing inline (a child property or a nested
# block). They carry no inventory entry of their own (OPS-019 acceptance criterion 1 allows nothing else).
STRUCTURAL = {
    "azurerm_subnet",  # Bicep: vnet.properties.subnets
    "azurerm_subnet_route_table_association",  # Bicep: subnet.routeTable
    "azurerm_subnet_network_security_group_association",  # Bicep: subnet.networkSecurityGroup
    "azurerm_kubernetes_cluster_node_pool",  # Bicep: aks agentPoolProfiles (clickhouse, api)
    "azurerm_communication_service_email_domain_association",  # Bicep: communicationServices.linkedDomains
}
PER_WORKLOAD = {
    "azurerm_user_assigned_identity",
    "azurerm_federated_identity_credential",
}


def strip_comments(text: str) -> str:
    out = []
    for line in text.splitlines():
        in_str, i, buf = False, 0, []
        while i < len(line):
            c = line[i]
            if c == '"' and (i == 0 or line[i - 1] != "\\"):
                in_str = not in_str
            if not in_str and (c == "#" or line[i : i + 2] == "//"):
                break
            buf.append(c)
            i += 1
        out.append("".join(buf).rstrip())
    return "\n".join(out)


def tf_files() -> list[Path]:
    return sorted(p for p in TF.rglob("*.tf") if ".terraform" not in p.parts)


def all_text() -> str:
    return "\n".join(strip_comments(p.read_text()) for p in tf_files())


def blocks(text: str, kind: str) -> list[tuple[str, ...]]:
    """(labels..., body) for every top-level-looking `kind "a" "b" {` block (brace matched)."""
    found = []
    for m in re.finditer(rf'^\s*{kind}((?:\s+"[^"]+")+)\s*\{{', text, re.MULTILINE):
        labels = tuple(re.findall(r'"([^"]+)"', m.group(1)))
        depth, i = 1, m.end()
        while depth and i < len(text):
            depth += {"{": 1, "}": -1}.get(text[i], 0)
            i += 1
        found.append((*labels, text[m.end() : i - 1]))
    return found


def has(text: str, key: str, value: str) -> bool:
    """`key = value` somewhere in the text, whatever the alignment of the equals signs."""
    return (
        re.search(rf"\b{re.escape(key)}\s*=\s*{re.escape(value)}(?![\w.])", text)
        is not None
    )


def module_text(name: str) -> str:
    return "\n".join(
        strip_comments(p.read_text())
        for p in sorted((TF / "modules" / name).glob("*.tf"))
    )


def resource_types() -> set[str]:
    return {b[0] for b in blocks(all_text(), "resource")}


def name_regex(pattern: str) -> str:
    """The inventory name pattern as a regex over the HCL text (`{env}` becomes any interpolation naming env)."""
    parts = re.split(r"(\{env\}|\{suffix\})", pattern)
    rx = ""
    for p in parts:
        if p == "{env}":
            rx += r"\$\{[^}]*env[^}]*\}"
        elif p == "{suffix}":
            rx += r"\$\{[^}]*suffix[^}]*\}"
        else:
            rx += re.escape(p)
    return rx


def test_terraform_directory_layout():
    # OPS-005: root module, one module per Bicep module, env files, backends, scripts, pins.
    modules = {
        "network", "aks", "postgres", "storage", "keyvault", "acr", "agc", "firewall",
        "identities", "monitoring", "dns", "email", "private-endpoint",
    }  # fmt: skip
    for m in modules:
        for f in ("main.tf", "variables.tf", "outputs.tf", "versions.tf"):
            assert (TF / "modules" / m / f).is_file(), f"modules/{m}/{f}"
    for f in (
        "main.tf", "variables.tf", "outputs.tf", "versions.tf", ".terraform-version", ".tflint.hcl", "README.md",
        "envs/staging.tfvars", "envs/prod.tfvars", "backend/staging.hcl", "backend/prod.hcl",
        "scripts/bootstrap-state.sh", "scripts/mirror-providers.sh",
    ):  # fmt: skip
        assert (TF / f).is_file(), f


def test_hcl_braces_balanced_and_no_tabs():
    for p in (
        tf_files() + sorted(TF.glob("**/*.hcl")) + sorted(TF.glob("envs/*.tfvars"))
    ):
        text = p.read_text()
        assert "\t" not in text, f"{p}: tab"
        stripped = strip_comments(text)
        stripped = re.sub(
            r'"(?:[^"\\]|\\.)*"', '""', stripped
        )  # strings (interpolations balance inside them)
        for o, c in ("{}", "[]", "()"):
            assert stripped.count(o) == stripped.count(c), f"{p}: unbalanced {o}{c}"


def test_versions_pinned():
    # Pin every version (task rules; 09 section 1, G32): Terraform 1.9.8, azurerm 4.14.0, azapi 2.1.0, tflint 0.54.0.
    assert (TF / ".terraform-version").read_text().strip() == "1.9.8"
    root = (TF / "versions.tf").read_text()
    assert has(root, "required_version", '"= 1.9.8"')
    assert re.search(
        r'source\s*=\s*"hashicorp/azurerm"\s*\n\s*version\s*=\s*"= 4\.14\.0"', root
    )
    assert re.search(
        r'source\s*=\s*"Azure/azapi"\s*\n\s*version\s*=\s*"= 2\.1\.0"', root
    )
    for p in tf_files():
        text = strip_comments(p.read_text())
        if p.name == "versions.tf":
            for v in re.findall(r'(?<![\w])version\s*=\s*"([^"]*)"', text):
                assert re.fullmatch(r"= \d+\.\d+\.\d+", v), (
                    f"{p}: unpinned version {v!r}"
                )
        assert "latest" not in text.lower(), f"{p}: 'latest'"
    for m in (TF / "modules").iterdir():
        t = (m / "versions.tf").read_text()
        assert has(t, "required_version", '"= 1.9.8"'), m
    tflint = (TF / ".tflint.hcl").read_text()
    assert has(tflint, "version", '"0.27.0"') and "tflint-ruleset-azurerm" in tflint
    assert not list(TF.glob("**/*.tfvars")) or all(
        "=" in p.read_text() for p in TF.glob("envs/*.tfvars")
    )


def test_inventory_resources():
    # OPS-019: every inventory resource type has a Terraform resource block; no resource type exists outside the inventory.
    have = resource_types()
    missing = sorted({r["terraform_type"] for r in RESOURCES} - have)
    assert not missing, f"inventory types without a Terraform resource: {missing}"
    extra = sorted(have - {r["terraform_type"] for r in RESOURCES} - STRUCTURAL)
    assert not extra, f"Terraform resource types not in the inventory: {extra}"


def test_inventory_names():
    # OPS-019: each named inventory resource uses the inventory name (its last segment for child resources).
    text = all_text()
    bad = []
    for r in RESOURCES:
        if (
            r["name"] == "*"
            or r["key"] != "identity_aks"
            and r["terraform_type"] in PER_WORKLOAD
        ):
            continue  # generated per workload: test_identities_roles_and_key_vault_conditions checks them
        segment = r["name"].split("/")[-1]
        if not re.search(name_regex(segment), text):
            bad.append((r["key"], r["name"]))
    assert not bad, f"inventory names not found in Terraform: {bad}"


def test_inventory_outputs():
    # OPS-019: every inventory output is an output block in the root module, with the same name.
    root = {
        b[0] for b in blocks(strip_comments((TF / "outputs.tf").read_text()), "output")
    }
    missing = [o for o in INVENTORY["outputs"] if o not in root]
    assert not missing, missing
    assert root == set(INVENTORY["outputs"]), (
        f"extra outputs: {root - set(INVENTORY['outputs'])}"
    )


def test_variables_and_tags():
    # OPS-005 / G32: the same parameters as Bicep; `env` is staging or prod; tags app=gitai and env everywhere.
    variables = {
        b[0]: b[1]
        for b in blocks(strip_comments((TF / "variables.tf").read_text()), "variable")
    }
    for v in (
        "env", "location", "name_suffix", "resource_group_name", "admin_group_object_id",
        "api_server_authorized_ip_ranges", "clickhouse_disk_alert_percent", "bi_client_cidrs",
        "public_base_url", "alert_email", "postgres_admin_password",
    ):  # fmt: skip
        assert v in variables, v
    assert has(variables["postgres_admin_password"], "sensitive", "true")
    assert '"staging"' in variables["env"] and '"prod"' in variables["env"]
    main = strip_comments((TF / "main.tf").read_text())
    assert re.search(r'app\s*=\s*"gitai"', main) and re.search(
        r"env\s*=\s*var\.env", main
    )
    for p in (TF / "envs").glob("*.tfvars"):
        text = p.read_text()
        assert not re.search(r"(password|secret|key)\s*=", text, re.IGNORECASE), (
            f"{p}: secret value"
        )


def test_disk_alert_default():
    # NFR-022: the ClickHouse disk alert threshold defaults to 80 percent and the alert uses it.
    variables = {
        b[0]: b[1]
        for b in blocks(strip_comments((TF / "variables.tf").read_text()), "variable")
    }
    assert re.search(r"default\s*=\s*80\b", variables["clickhouse_disk_alert_percent"])
    mon = module_text("monitoring")
    assert "var.clickhouse_disk_alert_percent" in mon
    assert "alert-clickhouse-disk-gitai-${var.env}" in mon
    assert "InsightsMetrics" in mon and "PT15M" in mon


def test_firewall_allow_list():
    # NFR-018: every inventory FQDN, FQDN tag, port and source is in modules/firewall; the route table sends 0.0.0.0/0 to
    # the firewall; AKS uses userDefinedRouting and the firewall IP is an authorized API server range.
    fw = module_text("firewall")
    rules = INVENTORY["firewall"]
    for r in rules["application_rules"]:
        assert has(fw, "name", f'"{r["name"]}"'), r["name"]
        for f in r.get("fqdns", []):
            if f == "{public_host}":
                assert "var.public_host" in fw
            else:
                assert f'"{f}"' in fw, f
        for t in r.get("fqdn_tags", []):
            assert f'"{t}"' in fw, t
        assert has(fw, "port", str(r["port"]))
    for r in rules["network_rules"]:
        assert f'"{r["name"]}"' in fw, r["name"]
        for d in r["destinations"]:
            d = d.replace("{location}", "${var.location}")
            assert f'"{d}"' in fw, d
        assert f'"{r["protocol"]}"' in fw
        for p in r["ports"]:
            assert f'"{p}"' in fw, p
    assert has(fw, "sku_name", '"AZFW_VNet"') and has(fw, "sku_tier", '"Basic"')
    assert has(fw, "sku", '"Basic"') and has(fw, "proxy_enabled", "true")
    # the api-only rules name only the aks-api prefix
    api_only = [
        r
        for r in rules["application_rules"] + rules["network_rules"]
        if r["sources"] == ["aks-api"]
    ]
    assert {r["name"] for r in api_only} == {"api-any-https", "api-smtp"}
    net = module_text("network")
    assert re.search(r'address_prefix\s*=\s*"0\.0\.0\.0/0"', net)
    assert re.search(r'next_hop_type\s*=\s*"VirtualAppliance"', net)
    assert "var.firewall_private_ip" in net
    aks = module_text("aks")
    assert has(aks, "outbound_type", '"userDefinedRouting"')
    assert "${var.firewall_public_ip}/32" in aks
    assert "azurerm_subnet_route_table_association" in net
    main = strip_comments((TF / "main.tf").read_text())
    assert "10.40.19.4" in main


def test_inventory_settings_spot_checks():
    # OPS-019: SKUs and key settings, taken from the inventory and looked up in the module that owns them.
    inv = {r["key"]: r for r in RESOURCES}
    storage, aks, pg = (
        module_text("storage"),
        module_text("aks"),
        module_text("postgres"),
    )
    assert inv["storage_account"]["sku"] == "Standard_ZRS"
    assert has(storage, "account_replication_type", '"ZRS"') and has(
        storage, "account_tier", '"Standard"'
    )
    assert has(storage, "public_network_access_enabled", "false") and has(
        storage, "min_tls_version", '"TLS1_2"'
    )
    days = inv["storage_blob_service"]["settings"]
    assert all(v == 14 for v in days.values())
    assert len(re.findall(r"\bdays\s*=\s*14\b", storage)) == 2
    # NFR retention: the 35 day raw rule equals the setting retention_days.raw_uploads (T21, T41) and covers 0-f only
    raw = {
        k: v for k, v in inv["storage_lifecycle"]["settings"].items() if "raw-35d" in k
    }
    assert set(raw.values()) == {35}
    assert has(
        storage, "delete_after_days_since_modification_greater_than", "35"
    )  # one dynamic block, two rules
    assert '"raw-35d-0-7"' in storage and '"raw-35d-8-f"' in storage
    assert (
        "raw/raw/0" in storage
        and "raw/raw/f" in storage
        and "raw/pending" not in storage
    )
    for c in ("raw", "cas", "backups", "downloads", "cache"):
        assert f'"{c}"' in storage
    assert "backups/clickhouse/" in storage and has(
        storage, "delete_after_days_since_modification_greater_than", "30"
    )
    assert inv["postgres"]["sku"]["name"] == "Standard_D2ds_v5"
    assert has(pg, "sku_name", '"GP_Standard_D2ds_v5"') and has(pg, "version", '"16"')
    assert has(pg, "storage_mb", "131072") and has(pg, "backup_retention_days", "35")
    assert has(pg, "mode", '"ZoneRedundant"')
    assert has(pg, "public_network_access_enabled", "false")
    assert has(aks, "kubernetes_version", '"1.31"')
    for pool, vm in (
        ("app", "Standard_D4ds_v5"),
        ("clickhouse", "Standard_E8ds_v5"),
        ("api", "Standard_D4ds_v5"),
    ):
        assert f'"{vm}"' in aks and f'"{pool}"' in aks
    assert (
        "dedicated=clickhouse:NoSchedule" in aks and "gitai/api=true:NoSchedule" in aks
    )
    assert has(aks, "network_plugin_mode", '"overlay"') and has(
        aks, "network_policy", '"azure"'
    )
    assert (
        "local_account_disabled" in aks
        and "oidc_issuer_enabled" in aks
        and "workload_identity_enabled" in aks
    )
    assert "10.40.0.0/20" in module_text("network") or "10.40.0.0/20" in strip_comments(
        (TF / "main.tf").read_text()
    )
    kv = module_text("keyvault")
    assert has(kv, "purge_protection_enabled", "true") and has(
        kv, "soft_delete_retention_days", "90"
    )
    assert has(kv, "enable_rbac_authorization", "true") and has(
        kv, "public_network_access_enabled", "false"
    )
    assert re.search(
        r'sku\s*=\s*"Premium"', module_text("acr")
    ) or '"Premium"' in module_text("acr")
    assert "Microsoft_DefaultRuleSet" in module_text("agc") and "2.1" in module_text(
        "agc"
    )
    assert '"Prevention"' in module_text("agc")
    assert 'resource "azapi_resource"' in module_text("agc")


def test_identities_roles_and_key_vault_conditions():
    # G50, G51, TS27: migrate reads every secret; the ClickHouse identity reads exactly the ClickHouse passwords
    # (five with the CHU1 collector password, as in modules/identities.bicep); every other identity excludes
    # migrate-database-url and clickhouse-admin-password.
    text = module_text("identities")
    for w in (
        "api",
        "worker",
        "web",
        "cube",
        "otel",
        "clickhouse-backup",
        "migrate",
        "alb",
        "clickhouse",
    ):
        assert f'"{w}"' in text, w
    for sa in ("gitai-api", "gitai-worker", "gitai-web", "gitai-cube", "gitai-otel", "clickhouse-backup",
               "gitai-migrate", "alb-controller-sa", "gitai-clickhouse"):  # fmt: skip
        assert f'"{sa}"' in text, sa
    assert "azure-alb-system" in text and "api://AzureADTokenExchange" in text
    assert (
        "id-gitai-${each.key}" in text and "fic-${each.value.service_account}" in text
    )
    assert (
        "system:serviceaccount:${each.value.namespace}:${each.value.service_account}"
        in text
    )
    for r in RESOURCES:  # every inventory identity and federated credential is generated from the workloads map
        if (
            r["terraform_type"] == "azurerm_user_assigned_identity"
            and r["key"] != "identity_aks"
        ):
            assert f'"{r["name"].removeprefix("id-gitai-")}"' in text, r["name"]
        if r["terraform_type"] == "azurerm_federated_identity_credential":
            _, ns, sa = r["settings"]["properties.subject"].split(":")[1:]
            assert f'service_account = "{sa}"' in text and ns in text, r["name"]
    # the bicep secret allow-list
    bicep = (INFRA / "bicep/modules/identities.bicep").read_text()
    bicep_secrets = set(re.findall(r"StringEqualsIgnoreCase \\'([a-z-]+)\\'", bicep))
    tf_secrets = set(re.findall(r"StringEqualsIgnoreCase '([a-z-]+)'", text))
    assert (
        bicep_secrets == tf_secrets
        and {"clickhouse-collector-password", "clickhouse-backup-password"}
        <= tf_secrets
        and len(tf_secrets) == 6
    )
    bicep_excl = set(re.findall(r"StringNotEqualsIgnoreCase \\'([a-z-]+)\\'", bicep))
    tf_excl = set(re.findall(r"StringNotEqualsIgnoreCase '([a-z-]+)'", text))
    assert (
        bicep_excl == tf_excl == {"migrate-database-url", "clickhouse-admin-password"}
    )
    assert has(text, "condition_version", '"2.0"')
    # migrate has an unconditional assignment, only one other unconditional (none): exactly 3 Key Vault assignments
    kv_roles = [
        b
        for b in blocks(text, "resource")
        if b[0] == "azurerm_role_assignment" and "kv_reader_role" in b[2]
    ]
    assert len(kv_roles) == 3, [b[1] for b in kv_roles]
    unconditional = [b[1] for b in kv_roles if "condition " not in b[2]]
    assert unconditional == ["kv_migrate"]
    for role in (
        "ba92f5b4-2d11-453d-a403-e96b0029c9fe",
        "4633458b-17de-408a-b874-0445c86b69e6",
    ):
        assert role in text
    agc = module_text("agc")
    for role in (
        "fbc52c3f-28ad-4303-a892-8a056630b8f1",
        "4d97b98b-1d4f-4787-a291-c67834d212e7",
        "acdd72a7-3385-48ef-bd42-f606fba81ae7",
    ):
        assert role in agc, role
    assert "4d97b98b-1d4f-4787-a291-c67834d212e7" in module_text("aks")
    assert "7f951dda-4ed3-4680-a7ca-43fe172d538d" in module_text("acr")
    # no Key Vault secret resource: values are uploaded by an operator (task rule, Bicep keyvault.bicep)
    assert "azurerm_key_vault_secret" not in all_text()


def test_no_secrets_in_repo_files():
    # Task rule: no secret values in the repo, in tfvars or in state outputs.
    text = "\n".join(
        p.read_text()
        for p in TF.rglob("*")
        if p.is_file() and ".terraform" not in p.parts
    )
    assert not re.search(r"-----BEGIN [A-Z ]*PRIVATE KEY", text)
    outputs = blocks(strip_comments((TF / "outputs.tf").read_text()), "output")
    for o in outputs:
        assert "password" not in o[1].lower() or has(o[1], "sensitive", "true"), o[0]


def test_state_bootstrap_and_backends():
    # Task context: azurerm backend in rg-gitai-tfstate, Entra auth, one key per environment, hardened account.
    for env in ("staging", "prod"):
        b = (TF / "backend" / f"{env}.hcl").read_text()
        assert has(b, "resource_group_name", '"rg-gitai-tfstate"')
        assert re.search(r'storage_account_name\s*=\s*"stgitaitfstate[a-z0-9]{3,6}"', b)
        assert has(b, "container_name", '"tfstate"') and has(
            b, "key", f'"{env}.tfstate"'
        )
        assert has(b, "use_azuread_auth", "true")
    s = (TF / "scripts/bootstrap-state.sh").read_text()
    for flag in ("--allow-shared-key-access false", "--allow-blob-public-access false", "--enable-versioning true",
                 "--delete-retention-days 30", "--default-action Deny", "set -euo pipefail"):  # fmt: skip
        assert flag in s, flag
    assert (
        "terraform providers mirror" in (TF / "scripts/mirror-providers.sh").read_text()
    )


def test_workflow_runs_the_terraform_checks():
    # Step 5 of the task: fmt, init -backend=false, validate, tflint, the static parity tests; plan only on dispatch.
    wf = (
        INFRA.parents[1] / ".github/workflows/infra-validate-terraform.yml"
    ).read_text()
    for needle in (
        "terraform fmt -check -recursive", "terraform init -backend=false", "terraform validate", "tflint",
        "test_terraform_parity.py", "workflow_dispatch", "TF_PLAN_JSON", "terraform plan", "terraform show -json",
        "deploy/infra/**", "actions/checkout@v7", "astral-sh/setup-uv@v10.3.3",
    ):  # fmt: skip
        assert needle in wf, needle
    assert not re.search(r"@(main|master|latest)\b", wf)


# --------------------------------------------------------------------------------------------- plan check
PLAN = os.environ.get("TF_PLAN_JSON")


def planned() -> list[dict]:
    plan = json.loads(Path(PLAN or "").read_text())
    out = []

    def walk(mod: dict) -> None:
        out.extend(mod.get("resources", []))
        for child in mod.get("child_modules", []):
            walk(child)

    walk(plan["planned_values"]["root_module"])
    return out


@pytest.mark.skipif(
    not PLAN,
    reason="TF_PLAN_JSON not set (plan check runs at I6 or on workflow_dispatch)",
)
def test_plan_matches_inventory():
    # OPS-019 acceptance criterion 2: every inventory resource planned with its name and SKU, nothing extra.
    res = planned()
    by_type: dict[str, list[dict]] = {}
    for r in res:
        by_type.setdefault(r["type"], []).append(r["values"])
    suffix = (
        next(v["name"] for v in by_type["azurerm_storage_account"])
        .removeprefix("stgitai")
        .removeprefix(
            next(v["tags"]["env"] for v in by_type["azurerm_storage_account"])
        )
    )
    env = next(v["tags"]["env"] for v in by_type["azurerm_resource_group"])
    assert by_type["azurerm_resource_group"]
    for r in RESOURCES:
        values = by_type.get(r["terraform_type"], [])
        assert values, f"{r['key']}: no planned {r['terraform_type']}"
        if r["name"] == "*" or "/" in r["name"]:
            continue
        want = r["name"].replace("{env}", env).replace("{suffix}", suffix)
        assert any(v.get("name") == want for v in values), (
            f"{r['key']}: no planned {r['terraform_type']} named {want}"
        )
    assert not (set(by_type) - {r["terraform_type"] for r in RESOURCES} - STRUCTURAL)
    sku = {v["name"]: v for v in by_type["azurerm_container_registry"]}
    assert all(v["sku"] == "Premium" for v in sku.values())
    pg = by_type["azurerm_postgresql_flexible_server"][0]
    assert (
        pg["sku_name"] == "GP_Standard_D2ds_v5"
        and pg["version"] == "16"
        and pg["storage_mb"] == 131072
    )
    st = by_type["azurerm_storage_account"][0]
    assert (
        st["account_replication_type"] == "ZRS"
        and st["public_network_access_enabled"] is False
    )
    aks = by_type["azurerm_kubernetes_cluster"][0]
    assert aks["network_profile"][0]["outbound_type"] == "userDefinedRouting"
    assert {v["name"] for v in by_type["azurerm_kubernetes_cluster_node_pool"]} == {
        "clickhouse",
        "api",
    }


# ----------------------------------------------------------------------- per-block assertions (T46 review)
def nested(body: str, kind: str) -> list[str]:
    """Bodies of every `kind { ... }` block inside `body` (brace matched)."""
    found = []
    for m in re.finditer(rf"^\s*{kind}\s*\{{", body, re.MULTILINE):
        depth, i = 1, m.end()
        while depth and i < len(body):
            depth += {"{": 1, "}": -1}.get(body[i], 0)
            i += 1
        found.append(body[m.end() : i - 1])
    return found


def attr(body: str, key: str) -> str:
    m = re.search(rf"^\s*{key}\s*=\s*(.+)$", body, re.MULTILINE)
    assert m, f"no attribute {key}"
    return m.group(1).strip()


def strs(value: str) -> list[str]:
    return re.findall(r'"([^"]*)"', value)


def resource_body(module: str, rtype: str, name: str) -> str:
    for b in blocks(module_text(module), "resource"):
        if b[0] == rtype and b[1] == name:
            return b[2]
    raise AssertionError(f"{rtype}.{name} not in module {module}")


def test_each_private_endpoint_call():
    # NFR-008, NFR-011: the four private endpoints, each with its name, group and DNS zone (inventory private_endpoint_*).
    inv = {r["key"]: r["name"] for r in RESOURCES}
    expect = {
        "storage": ("private_endpoint_blob", "blob", "azurerm_storage_account.this.id"),
        "keyvault": ("private_endpoint_kv", "vault", "azurerm_key_vault.this.id"),
        "acr": (
            "private_endpoint_acr",
            "registry",
            "azurerm_container_registry.this.id",
        ),
        "postgres": (
            "private_endpoint_postgres",
            "postgresqlServer",
            "azurerm_postgresql_flexible_server.this.id",
        ),
    }
    for module, (key, group, target) in expect.items():
        calls = blocks(module_text(module), "module")
        assert [c[0] for c in calls] == ["endpoint"], module
        body = calls[0][1]
        assert attr(body, "source") == '"../private-endpoint"'
        assert (
            attr(body, "name") == '"' + inv[key].replace("{env}", "${var.env}") + '"'
        ), module
        assert attr(body, "group_id") == f'"{group}"'
        assert attr(body, "target_resource_id") == target
        assert attr(body, "dns_zone_id") == "var.dns_zone_id"
        assert attr(body, "subnet_id") == "var.subnet_id"
    pe = module_text("private-endpoint")
    assert has(pe, "name", '"default"') and has(pe, "is_manual_connection", "false")
    main = strip_comments((TF / "main.tf").read_text())
    for module, zone in (
        ("storage", "blob"),
        ("keyvault", "vault"),
        ("acr", "acr"),
        ("postgres", "postgres"),
    ):
        body = next(b[1] for b in blocks(main, "module") if b[0] == module)
        assert attr(body, "dns_zone_id") == f"module.dns.{zone}_zone_id", module
        assert (
            attr(body, "subnet_id") == "module.network.private_endpoints_subnet_id"
        ), module


def test_vnet_subnets_and_cidrs():
    # The VNet and each subnet CIDR in the root locals equal the inventory; every subnet resource uses its own prefix.
    vnet = next(r for r in RESOURCES if r["key"] == "vnet")["settings"]
    main = strip_comments((TF / "main.tf").read_text())
    assert (
        attr(main, "vnet_prefix")
        == '"' + vnet["properties.addressSpace.addressPrefixes"][0] + '"'
    )
    keys = {
        "aks-nodes": "aks_nodes",
        "aks-api": "aks_api",
        "private-endpoints": "private_endpoints",
        "agc": "agc",
        "AzureFirewallSubnet": "firewall",
        "AzureFirewallManagementSubnet": "firewall_management",
    }
    for name, key in keys.items():
        cidr = vnet[f"properties.subnets[name={name}].properties.addressPrefix"]
        assert attr(main, key) == f'"{cidr}"', key
        sub = resource_body("network", "azurerm_subnet", key)
        assert attr(sub, "name") == f'"{name}"'
        assert attr(sub, "address_prefixes") == f"[var.subnet_prefixes.{key}]"
    assert "Microsoft.ServiceNetworking/trafficControllers" in resource_body(
        "network", "azurerm_subnet", "agc"
    )
    pe = resource_body("network", "azurerm_subnet", "private_endpoints")
    assert has(pe, "private_endpoint_network_policies", '"Disabled"')
    # route table associations: aks-nodes and aks-api only
    net = module_text("network")
    assoc = {
        b[1]: b[2]
        for b in blocks(net, "resource")
        if b[0] == "azurerm_subnet_route_table_association"
    }
    assert set(assoc) == {"aks_nodes", "aks_api"}
    assert attr(assoc["aks_nodes"], "subnet_id") == "azurerm_subnet.aks_nodes.id"
    assert attr(assoc["aks_api"], "subnet_id") == "azurerm_subnet.aks_api.id"
    nsg_assoc = [
        b
        for b in blocks(net, "resource")
        if b[0] == "azurerm_subnet_network_security_group_association"
    ]
    assert [attr(b[2], "subnet_id") for b in nsg_assoc] == [
        "azurerm_subnet.aks_nodes.id"
    ]


def test_route_table_and_nsg_blocks():
    # NFR-018, G40 item 7: the default route and the Cube SQL rules, per block.
    rt = resource_body("network", "azurerm_route_table", "this")
    assert has(rt, "bgp_route_propagation_enabled", "false")
    routes = nested(rt, "route")
    assert len(routes) == 1
    r = routes[0]
    assert (
        attr(r, "name") == '"default-to-firewall"'
        and attr(r, "address_prefix") == '"0.0.0.0/0"'
    )
    assert attr(r, "next_hop_type") == '"VirtualAppliance"'
    assert attr(r, "next_hop_in_ip_address") == "var.firewall_private_ip"
    nsg = resource_body("network", "azurerm_network_security_group", "aks_nodes")
    rules = {attr(x, "name"): x for x in nested(nsg, "security_rule")}
    assert set(rules) == {'"allow-cube-sql-bi"', '"deny-cube-sql-other"'}
    allow, deny = rules['"allow-cube-sql-bi"'], rules['"deny-cube-sql-other"']
    assert attr(allow, "priority") == "100" and attr(allow, "access") == '"Allow"'
    assert attr(deny, "priority") == "110" and attr(deny, "access") == '"Deny"'
    for x in (allow, deny):
        assert (
            attr(x, "destination_port_range") == '"15432"'
            and attr(x, "direction") == '"Inbound"'
        )
        assert attr(x, "protocol") == '"Tcp"'
    assert attr(allow, "source_address_prefixes") == "var.bi_client_cidrs"
    assert attr(deny, "source_address_prefix") == '"*"'


def test_firewall_rules_per_block_from_terraform():
    # NFR-018: rule sources, FQDNs, tags, ports and actions are read from the .tf blocks and compared with the
    # inventory (the expected side), so a rule edited in one place only fails.
    group = resource_body(
        "firewall", "azurerm_firewall_policy_rule_collection_group", "egress"
    )
    sources = {
        "local.both": ["aks-nodes", "aks-api"],
        "[var.aks_api_prefix]": ["aks-api"],
    }
    inv_app = {r["name"]: r for r in INVENTORY["firewall"]["application_rules"]}
    (app,) = nested(group, "application_rule_collection")
    assert attr(app, "action") == '"Allow"' and attr(app, "priority") == "200"
    seen = set()
    for rule in nested(app, "rule"):
        name = strs(attr(rule, "name"))[0]
        exp = inv_app[name]
        seen.add(name)
        assert sources[attr(rule, "source_addresses")] == exp["sources"], name
        assert has(rule, "port", str(exp["port"])) and has(rule, "type", '"Https"'), (
            name
        )
        if "fqdns" in exp:
            value = re.search(
                r"destination_fqdns\s*=\s*(\[.*?\])", rule, re.DOTALL
            ).group(1)
            got = ["{public_host}"] if "var.public_host" in value else strs(value)
            assert got == exp["fqdns"], name
        else:
            assert strs(attr(rule, "destination_fqdn_tags")) == exp["fqdn_tags"], name
    assert seen == set(inv_app)
    inv_net = {r["name"]: r for r in INVENTORY["firewall"]["network_rules"]}
    (net,) = nested(group, "network_rule_collection")
    assert attr(net, "action") == '"Allow"' and attr(net, "priority") == "300"
    seen = set()
    for rule in nested(net, "rule"):
        name = strs(attr(rule, "name"))[0]
        exp = inv_net[name]
        seen.add(name)
        assert sources[attr(rule, "source_addresses")] == exp["sources"], name
        assert strs(attr(rule, "protocols")) == [exp["protocol"]], name
        assert strs(attr(rule, "destination_ports")) == [
            str(p) for p in exp["ports"]
        ], name
        key = (
            "destination_addresses"
            if "destination_addresses" in rule
            else "destination_fqdns"
        )
        got = [
            d.replace("${var.location}", "{location}") for d in strs(attr(rule, key))
        ]
        assert got == exp["destinations"], name
    assert seen == set(inv_net)
    fw = resource_body("firewall", "azurerm_firewall", "this")
    assert "azurerm_firewall_policy_rule_collection_group.egress" in attr(
        fw, "depends_on"
    )


def test_for_each_sets_and_role_scopes():
    # G24, G50: exact for_each sets, scopes and conditions of the role assignments; containers via the management plane.
    ids = module_text("identities")
    blob = resource_body("identities", "azurerm_role_assignment", "blob_account")
    assert attr(blob, "for_each") == 'toset(["api", "worker"])'
    assert attr(blob, "scope") == "var.storage_account_id"
    backups = resource_body("identities", "azurerm_role_assignment", "blob_backups")
    assert attr(backups, "scope") == "var.backups_container_id"
    assert 'this["clickhouse-backup"]' in attr(backups, "principal_id")
    kv = resource_body("identities", "azurerm_role_assignment", "kv_except_migrate")
    assert (
        attr(kv, "for_each") == "local.kv_except_migrate"
        and attr(kv, "condition") == "local.except_migrate"
    )
    assert attr(kv, "scope") == "var.key_vault_id"
    members = re.search(r"kv_except_migrate\s*=\s*toset\((\[.*?\])\)", ids).group(1)
    assert strs(members) == [
        "api",
        "worker",
        "web",
        "cube",
        "otel",
        "clickhouse-backup",
    ]
    ch = resource_body("identities", "azurerm_role_assignment", "kv_clickhouse")
    assert attr(
        ch, "condition"
    ) == "local.clickhouse_secrets" and 'this["clickhouse"]' in attr(ch, "principal_id")
    mig = resource_body("identities", "azurerm_role_assignment", "kv_migrate")
    assert not re.search(
        r"^\s*condition\s*=", mig, re.MULTILINE
    ) and 'this["migrate"]' in attr(mig, "principal_id")
    storage = module_text("storage")
    st = resource_body("storage", "azurerm_storage_container", "this")
    assert (
        attr(st, "storage_account_id") == "azurerm_storage_account.this.id"
        and "storage_account_name" not in st
    )
    assert attr(st, "for_each") == "toset(local.container_names)"
    names = re.search(r"container_names\s*=\s*(\[.*?\])", storage).group(1)
    assert strs(names) == ["raw", "cas", "backups", "downloads", "cache"]
    assert '["backups"].id' in storage and "resource_manager_id" not in storage
    assert has((TF / "versions.tf").read_text(), "data_plane_available", "false")


def test_apply_time_safety_settings():
    # Review fixes: Postgres lifecycle, AAD check skipped only for fresh identities, alerts auto-mitigate, workflow scope.
    pg = resource_body("postgres", "azurerm_postgresql_flexible_server", "this")
    life = nested(pg, "lifecycle")[0]
    assert (
        "administrator_password" in life
        and "zone" in life
        and "standby_availability_zone" in life
    )
    fresh = (
        ("aks", "network"),
        ("agc", "alb_configuration_manager"),
        ("agc", "alb_subnet_network_contributor"),
        ("agc", "alb_node_group_reader"),
    )
    for module, name in fresh:
        body = resource_body(module, "azurerm_role_assignment", name)
        assert has(body, "skip_service_principal_aad_check", "true"), name
    for b in blocks(module_text("identities"), "resource"):
        if b[0] == "azurerm_role_assignment":
            assert has(b[2], "skip_service_principal_aad_check", "true"), b[1]
    assert "skip_service_principal_aad_check" not in resource_body(
        "acr", "azurerm_role_assignment", "pull"
    )
    alerts = resource_body(
        "monitoring", "azurerm_monitor_scheduled_query_rules_alert_v2", "this"
    )
    assert has(alerts, "auto_mitigation_enabled", "true")
    wf = (
        INFRA.parents[1] / ".github/workflows/infra-validate-terraform.yml"
    ).read_text()
    top, plan_job = wf.split("\njobs:\n")[0], wf.split("\n  plan:\n")[1]
    assert (
        "id-token" not in top
        and "id-token: write" in plan_job
        and "environment: staging" in plan_job
    )
    boot = (TF / "scripts/bootstrap-state.sh").read_text()
    assert boot.index("STATE_ALLOWED_IPS is empty") < boot.index("az group create")
    assert "for attempt in" in boot
