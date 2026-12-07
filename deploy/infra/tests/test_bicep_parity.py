"""Bicep side of the infrastructure checks (T42; OPS-005, OPS-007, OPS-019, OPS-022, NFR-018, NFR-024, NFR-001, NFR-008, NFR-011..014, NFR-019, NFR-021, NFR-022, PLT-021).

`main.bicep` is built to ARM JSON (`az bicep build`, or the `bicep` binary when `az` is absent: the same compiler) and every
module is walked. Names and settings are evaluated with a small ARM-expression evaluator (parameters, variables, format, concat,
copyIndex, ...), so the test compares what Azure would create with `deploy/infra/inventory.json`, the list T46's Terraform
is checked against too.

Inventory conventions (documented in deploy/infra/README.md):
- `name` uses `{env}` and `{suffix}`; `*` matches anything (role assignments are named by guid).
- `settings` keys are ARM paths into the resource (`properties.x.y`, `sku.name`, `properties.agentPoolProfiles[name=app].vmSize`).
  A string value starting with `contains:` is a substring check; every other value must be equal.
"""

import fnmatch
import itertools
import json
import os
import re
import shutil
import subprocess
import uuid
from pathlib import Path

import pytest

INFRA = Path(__file__).resolve().parents[1]
BICEP_DIR = INFRA / "bicep"
MAIN = BICEP_DIR / "main.bicep"
INVENTORY = json.loads((INFRA / "inventory.json").read_text())

# Parameters used to evaluate the template (the param files set real values; names must not depend on anything else).
ENV, SUFFIX, LOCATION = "staging", "abc123", "westeurope"
PARAMS = {
    "env": ENV,
    "location": LOCATION,
    "nameSuffix": SUFFIX,
    "resourceGroupName": f"rg-gitai-{ENV}",
    "adminGroupObjectId": "00000000-0000-0000-0000-000000000001",
    "apiServerAuthorizedIpRanges": ["203.0.113.0/24"],
    "clickhouseDiskAlertPercent": 80,
    "biClientCidrs": ["198.51.100.0/24"],
    "publicBaseUrl": "https://gitai.example.com",
    "alertEmail": "ops@example.com",
    "postgresAdminPassword": "x",
}
UNKNOWN = (
    object()
)  # a value only Azure knows at deployment time (resource ids, outputs)
MISSING = object()  # the path does not exist in the template


def compile_json(path: Path) -> dict:
    cmd = (
        ["az", "bicep", "build", "--file", str(path)]
        if shutil.which("az")
        else ["bicep", "build", str(path)]
    )
    env = {**os.environ, "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT": "1"}
    out = subprocess.run(
        [*cmd, "--stdout"], capture_output=True, text=True, env=env, check=False
    )
    assert out.returncode == 0, out.stderr
    assert "Warning" not in out.stderr and "Error" not in out.stderr, out.stderr
    return json.loads(out.stdout)


# ---------------------------------------------------------------- ARM expression evaluator
def _tokens(s: str):
    i = 0
    while i < len(s):
        c = s[i]
        if c.isspace() or c == ",":
            i += 1
        elif c == "'":
            j, buf = i + 1, ""
            while True:
                if s[j] == "'" and s[j + 1 : j + 2] == "'":
                    buf, j = buf + "'", j + 2
                elif s[j] == "'":
                    break
                else:
                    buf, j = buf + s[j], j + 1
            yield ("str", buf)
            i = j + 1
        elif c in "()[].":
            yield (c, c)
            i += 1
        else:
            m = re.match(r"-?\d+|[A-Za-z_][A-Za-z0-9_]*", s[i:])
            assert m, f"cannot tokenise {s!r} at {i}"
            yield ("num" if m.group()[0] in "-0123456789" else "id", m.group())
            i += len(m.group())


class Ctx:
    def __init__(self, params, variables, index=None):
        self.params, self.variables, self.index = params, variables, index


def _has_unknown(v):
    if v is UNKNOWN:
        return True
    if isinstance(v, list):
        return any(_has_unknown(x) for x in v)
    if isinstance(v, dict):
        return any(_has_unknown(x) for x in v.values())
    return False


def _call(name, a, ctx):
    if name == "parameters":
        return ctx.params.get(a[0], UNKNOWN)
    if name == "variables":
        return ctx.variables.get(a[0], UNKNOWN)
    if name == "copyIndex":
        return ctx.index if ctx.index is not None else UNKNOWN
    if name in (
        "format",
        "concat",
        "union",
        "createArray",
        "guid",
    ):  # an unknown part becomes "?", so lists and names stay checkable
        a = [("?" if x is UNKNOWN else x) for x in a]
    if any(x is UNKNOWN for x in a):
        return UNKNOWN
    table = {
        "format": lambda: re.sub(
            r"\{\{|\}\}|\{(\d+)\}",
            lambda m: (
                m.group(0)[0] if m.group(1) is None else str(a[int(m.group(1)) + 1])
            ),
            a[0],
        ),
        "concat": lambda: (
            list(itertools.chain(*a))
            if isinstance(a[0], list)
            else "".join(str(x) for x in a)
        ),
        "toLower": lambda: a[0].lower(),
        "toUpper": lambda: a[0].upper(),
        "replace": lambda: a[0].replace(a[1], a[2]),
        "string": lambda: str(a[0]),
        "length": lambda: len(a[0]),
        "empty": lambda: len(a[0]) == 0,
        "equals": lambda: a[0] == a[1],
        "not": lambda: not a[0],
        "and": lambda: all(a),
        "or": lambda: any(a),
        "union": lambda: (
            list(itertools.chain(*a))
            if isinstance(a[0], list)
            else {k: v for d in a for k, v in d.items()}
        ),
        "createArray": lambda: list(a),
        "range": lambda: list(range(a[0], a[0] + a[1])),
        "first": lambda: a[0][0],
        "last": lambda: a[0][-1],
        "split": lambda: a[0].split(a[1]),
        "join": lambda: a[1].join(a[0]),
        "substring": lambda: a[0][a[1] : a[1] + a[2]],
        "take": lambda: a[0][: a[1]],
        "skip": lambda: a[0][a[1] :],
        "contains": lambda: a[1] in a[0],
        "guid": lambda: str(
            uuid.uuid5(uuid.NAMESPACE_URL, "|".join(str(x) for x in a))
        ),
        "subscription": lambda: {"subscriptionId": "sub"},
        "tenant": lambda: {"tenantId": "tenant"},
        "resourceGroup": lambda: {
            "name": PARAMS["resourceGroupName"],
            "location": LOCATION,
            "id": "/subscriptions/sub/resourceGroups/rg",
        },
        "environment": lambda: {"suffixes": {"storage": "core.windows.net"}},
        "resourceId": lambda: "/".join(["id:" + str(a[0]), *map(str, a[1:])]),
        "subscriptionResourceId": lambda: "/".join(
            ["id:" + str(a[0]), *map(str, a[1:])]
        ),
        "json": lambda: json.loads(a[0]),
    }
    return table[name]() if name in table else UNKNOWN


def evaluate(expr, ctx):
    """Evaluate an ARM template value (str with [..], list or dict) to plain data; UNKNOWN for what cannot be known."""
    if isinstance(expr, list):
        return [evaluate(x, ctx) for x in expr]
    if isinstance(expr, dict):
        return {k: evaluate(v, ctx) for k, v in expr.items()}
    if not (
        isinstance(expr, str)
        and expr.startswith("[")
        and expr.endswith("]")
        and not expr.startswith("[[")
    ):
        return expr
    toks = list(_tokens(expr[1:-1]))
    pos = 0

    def invoke(fn, args):
        if (
            fn == "if"
        ):  # arguments are evaluated eagerly; that is enough for the conditions used here
            return (
                args[1] if args[0] is True else args[2] if args[0] is False else UNKNOWN
            )
        return _call(fn, args, ctx)

    def parse():
        nonlocal pos
        kind, val = toks[pos]
        pos += 1
        if kind == "str":
            node = val
        elif kind == "num":
            node = int(val)
        elif val in ("true", "false", "null"):
            node = {"true": True, "false": False, "null": None}[val]
        else:
            assert toks[pos][0] == "(", expr
            pos += 1
            args = []
            while toks[pos][0] != ")":
                args.append(parse())
            pos += 1
            node = invoke(val, args)
        while pos < len(toks) and toks[pos][0] in (".", "["):
            if toks[pos][0] == ".":
                key = toks[pos + 1][1]
                pos += 2
                node = node.get(key, UNKNOWN) if isinstance(node, dict) else UNKNOWN
            else:
                pos += 1
                idx = parse()
                pos += 1  # the closing bracket
                if node is UNKNOWN or idx is UNKNOWN:
                    node = UNKNOWN
                else:
                    node = (
                        node[idx] if isinstance(node, list) else node.get(idx, UNKNOWN)
                    )
        return node

    return parse()


# ---------------------------------------------------------------- walking the built template
class Res:
    def __init__(self, type_, name, body, ctx):
        self.type, self.name, self.body, self.ctx = type_, name, body, ctx

    def get(self, path):
        """ARM path with optional [key=value] selectors, evaluated lazily."""
        node = self.body
        for part in re.findall(r"[^.\[\]]+|\[[^\]]+\]", path):
            if part.startswith("["):
                k, v = part[1:-1].split("=", 1)
                node = next(
                    (
                        x
                        for x in evaluate(node, self.ctx)
                        if evaluate(x, self.ctx).get(k) == v
                    ),
                    None,
                )
                if node is None:
                    return MISSING
            else:
                node = evaluate(node, self.ctx)
                if not isinstance(node, dict) or part not in node:
                    return MISSING
                node = node[part]
        return evaluate(node, self.ctx)


def collect(template: dict, params: dict) -> list[Res]:
    variables = {}
    root = Ctx(params, variables)
    for k, v in template.get("variables", {}).items():
        variables[k] = evaluate(v, root)
    found = []
    for r in template["resources"]:
        copy = r.get("copy")
        count = evaluate(copy["count"], root) if copy else 1
        assert count is not UNKNOWN, f"loop count of {r['type']} is not evaluable"
        for i in range(count):
            ctx = Ctx(params, variables, i if copy else None)
            cond = evaluate(r["condition"], ctx) if "condition" in r else True
            if cond is False:
                continue
            if r["type"] == "Microsoft.Resources/deployments":
                inner = r["properties"]["template"]
                ip = {
                    k: evaluate(v.get("value"), ctx)
                    for k, v in r["properties"].get("parameters", {}).items()
                }
                for k, d in inner.get("parameters", {}).items():
                    ip.setdefault(k, d.get("defaultValue", UNKNOWN))
                found += collect(inner, ip)
            else:
                found.append(Res(r["type"], evaluate(r["name"], ctx), r, ctx))
    return found


@pytest.fixture(scope="module")
def built():
    return compile_json(MAIN)


@pytest.fixture(scope="module")
def resources(built):
    return collect(built, dict(PARAMS))


def fill(s: str) -> str:
    return (
        s.replace("{env}", ENV)
        .replace("{suffix}", SUFFIX)
        .replace("{location}", LOCATION)
    )


def sku_ok(res: Res, want) -> list[str]:
    got = res.get("sku")
    if got is MISSING:
        got = res.get(
            "properties.sku"
        )  # key vault, log analytics and firewall keep it under properties
    have = got if isinstance(got, dict) else {}
    ok = (
        (have.get("name") == want)
        if isinstance(want, str)
        else all(have.get(k) == v for k, v in want.items())
    )
    return (
        [] if ok else [f"{res.type} {res.name}: sku expected {want!r}, built {got!r}"]
    )


def settings_ok(res: Res, settings: dict) -> list[str]:
    bad = []
    for path, want in settings.items():
        got = res.get(path)
        if isinstance(want, str) and want.startswith("contains:"):
            ok = isinstance(got, str) and want[9:].lower() in got.lower()
        else:
            ok = got == want
        if not ok:
            bad.append(
                f"{res.type} {res.name}: {path} expected {want!r}, built {got!r}"
            )
    return bad


def match(resources):
    """Pair every inventory resource with one built resource; returns (problems, unmatched built resources)."""
    unused, problems = list(resources), []
    for entry in INVENTORY["resources"]:
        name, settings = fill(entry["name"]), entry.get("settings", {})
        best = []
        for res in unused:
            if res.type != entry["bicep_type"] or not fnmatch.fnmatchcase(
                str(res.name), name
            ):
                continue
            bad = settings_ok(res, settings) + (
                sku_ok(res, entry["sku"]) if entry["sku"] else []
            )
            if not bad:
                unused.remove(res)
                break
            best += bad
        else:
            problems.append(
                f"{entry['key']}: "
                + ("; ".join(best[:3]) or f"no {entry['bicep_type']} named {name}")
            )
    return problems, unused


# ---------------------------------------------------------------- tests
def test_bicep_parity(
    resources, built
):  # OPS-019, OPS-005 (the Bicep half; T46's test is the Terraform half)
    problems, extra = match(resources)
    assert not problems, "\n".join(problems)
    assert not extra, "resources not in inventory.json: " + ", ".join(
        f"{r.type} {r.name}" for r in extra
    )
    outputs = built["outputs"]
    for name in INVENTORY["outputs"]:
        assert name in outputs, f"output {name} missing from main.bicep"
    for entry in INVENTORY["resources"]:
        assert entry["terraform_type"].startswith(("azurerm_", "azapi_")), entry["key"]
        assert entry["sku"] is None or isinstance(entry["sku"], (str, dict)), entry[
            "key"
        ]


def test_inventory_shape():
    assert set(INVENTORY) == {"resources", "firewall", "outputs", "waf"}
    keys = [r["key"] for r in INVENTORY["resources"]]
    assert len(keys) == len(set(keys))
    assert all(
        {"key", "bicep_type", "terraform_type", "name", "sku", "settings"} <= set(r)
        for r in INVENTORY["resources"]
    )


def by_key(key):
    return next(r for r in INVENTORY["resources"] if r["key"] == key)


def test_sizing_rows():  # OPS-005 (every D35 resource at its SKU), NFR-001, NFR-008, NFR-011, NFR-012, NFR-019, NFR-013, NFR-014 (D35 sizing, exact)
    aks = by_key("aks")["settings"]
    pool = lambda n, f: aks[f"properties.agentPoolProfiles[name={n}].{f}"]
    assert (pool("app", "vmSize"), pool("app", "count"), pool("app", "mode")) == (
        "Standard_D4ds_v5",
        2,
        "System",
    )
    assert (
        pool("app", "availabilityZones") == ["1", "2", "3"]
        and pool("app", "enableAutoScaling") is False
    )
    assert (
        pool("clickhouse", "vmSize"),
        pool("clickhouse", "count"),
        pool("clickhouse", "mode"),
    ) == ("Standard_E8ds_v5", 1, "User")
    assert pool("clickhouse", "nodeTaints") == ["dedicated=clickhouse:NoSchedule"]
    assert pool("clickhouse", "nodeLabels") == {"pool": "clickhouse"}
    assert (pool("api", "vmSize"), pool("api", "count")) == ("Standard_D4ds_v5", 2)
    assert pool("api", "nodeTaints") == ["gitai/api=true:NoSchedule"]  # G37
    assert aks["properties.networkProfile.networkPluginMode"] == "overlay"
    assert aks["properties.networkProfile.networkPolicy"] == "azure"
    assert aks["properties.networkProfile.outboundType"] == "userDefinedRouting"
    assert aks["properties.disableLocalAccounts"] is True
    assert aks["properties.aadProfile.enableAzureRBAC"] is True
    assert aks["properties.oidcIssuerProfile.enabled"] is True
    assert aks["properties.securityProfile.workloadIdentity.enabled"] is True
    pg = by_key("postgres")
    assert pg["sku"] == {"name": "Standard_D2ds_v5", "tier": "GeneralPurpose"}
    s = pg["settings"]
    assert (
        s["properties.version"] == "16" and s["properties.storage.storageSizeGB"] == 128
    )
    assert s["properties.storage.autoGrow"] == "Enabled"
    assert s["properties.highAvailability.mode"] == "ZoneRedundant"
    assert (
        s["properties.backup.backupRetentionDays"] == 35
        and s["properties.backup.geoRedundantBackup"] == "Disabled"
    )
    assert s["properties.network.publicNetworkAccess"] == "Disabled"
    assert (
        s["properties.authConfig.activeDirectoryAuth"] == "Enabled"
        and s["properties.authConfig.passwordAuth"] == "Enabled"
    )
    st = by_key("storage_account")
    assert st["sku"] == "Standard_ZRS" and st["settings"]["kind"] == "StorageV2"
    assert st["settings"]["properties.isHnsEnabled"] is False
    assert st["settings"]["properties.allowBlobPublicAccess"] is False
    assert st["settings"]["properties.publicNetworkAccess"] == "Disabled"
    assert (
        by_key("storage_blob_service")["settings"][
            "properties.deleteRetentionPolicy.days"
        ]
        == 14
    )
    assert (
        by_key("storage_blob_service")["settings"][
            "properties.containerDeleteRetentionPolicy.days"
        ]
        == 14
    )
    containers = {
        r["name"].split("/")[-1]
        for r in INVENTORY["resources"]
        if r["bicep_type"].endswith("blobServices/containers")
    }
    assert containers == {"raw", "cas", "backups", "downloads", "cache"}
    kv = by_key("key_vault")
    s = kv["settings"]
    assert kv["sku"] == {"family": "A", "name": "standard"}
    assert (
        s["properties.enableRbacAuthorization"] is True
        and s["properties.enablePurgeProtection"] is True
    )
    assert (
        s["properties.softDeleteRetentionInDays"] == 90
        and s["properties.publicNetworkAccess"] == "Disabled"
    )
    acr = by_key("acr")
    assert (
        acr["sku"] == "Premium"
        and acr["settings"]["properties.adminUserEnabled"] is False
    )
    assert acr["settings"]["properties.publicNetworkAccess"] == "Disabled"
    assert by_key("log_analytics")["sku"] == "PerGB2018"
    assert by_key("log_analytics")["settings"]["properties.retentionInDays"] == 30
    assert by_key("firewall")["sku"] == {"name": "AZFW_VNet", "tier": "Basic"}
    assert by_key("firewall_policy")["sku"] == {"tier": "Basic"}
    assert by_key("firewall_pip_data")["sku"] == {
        "name": "Standard",
        "tier": "Regional",
    }
    vnet = by_key("vnet")["settings"]
    assert vnet["properties.addressSpace.addressPrefixes"] == ["10.40.0.0/16"]
    sizes = {
        "aks-nodes": 20,
        "aks-api": 24,
        "private-endpoints": 24,
        "agc": 24,
        "AzureFirewallSubnet": 26,
        "AzureFirewallManagementSubnet": 26,
    }
    for name, bits in sizes.items():
        assert vnet[
            f"properties.subnets[name={name}].properties.addressPrefix"
        ].endswith(f"/{bits}"), name
    assert (
        vnet[
            "properties.subnets[name=agc].properties.delegations[name=agc].properties.serviceName"
        ]
        == "Microsoft.ServiceNetworking/trafficControllers"
    )
    zones = {
        r["name"]
        for r in INVENTORY["resources"]
        if r["bicep_type"] == "Microsoft.Network/privateDnsZones"
    }
    assert zones == {
        "privatelink.postgres.database.azure.com",
        "privatelink.blob.core.windows.net",
        "privatelink.vaultcore.azure.net",
        "privatelink.azurecr.io",
    }


def test_waf_policy():  # OPS-022: the paranoia level, thresholds and exclusions that T02's `waf` profile must match
    waf = by_key("waf_policy")
    assert waf["settings"]["properties.policySettings.mode"] == "Prevention"
    assert (
        waf["settings"][
            "properties.managedRules.managedRuleSets[ruleSetType=Microsoft_DefaultRuleSet].ruleSetVersion"
        ]
        == "2.1"
    )
    assert (
        INVENTORY["waf"]["paranoia_level"] == 1
        and INVENTORY["waf"]["anomaly_threshold_inbound"] == 5
    )
    assert (
        INVENTORY["waf"]["anomaly_threshold_outbound"] == 4
        and INVENTORY["waf"]["exclusions"] == []
    )
    # T02's compose `waf` profile (OWASP CRS) uses the same paranoia level and anomaly thresholds as this policy
    compose = (
        Path(__file__).resolve().parents[2] / "compose" / "compose.yaml"
    ).read_text()
    waf_env = dict(
        re.findall(r'(PARANOIA|ANOMALY_INBOUND|ANOMALY_OUTBOUND): "(\d+)"', compose)
    )
    assert waf_env == {
        "PARANOIA": str(INVENTORY["waf"]["paranoia_level"]),
        "ANOMALY_INBOUND": str(INVENTORY["waf"]["anomaly_threshold_inbound"]),
        "ANOMALY_OUTBOUND": str(INVENTORY["waf"]["anomaly_threshold_outbound"]),
    }


def test_private_endpoints_and_no_public_access(resources):  # NFR-013, NFR-018
    eps = [r for r in resources if r.type == "Microsoft.Network/privateEndpoints"]
    groups = sorted(
        r.get("properties.privateLinkServiceConnections")[0]["properties"]["groupIds"][
            0
        ]
        for r in eps
    )
    assert groups == ["blob", "postgresqlServer", "registry", "vault"]
    assert all(r.get("properties.subnet.id") is not MISSING for r in eps)
    zone_groups = [
        r for r in resources if r.type.endswith("privateEndpoints/privateDnsZoneGroups")
    ]
    assert len(zone_groups) == 4
    for t, path in [
        ("Microsoft.Storage/storageAccounts", "properties.publicNetworkAccess"),
        ("Microsoft.KeyVault/vaults", "properties.publicNetworkAccess"),
        ("Microsoft.ContainerRegistry/registries", "properties.publicNetworkAccess"),
        (
            "Microsoft.DBforPostgreSQL/flexibleServers",
            "properties.network.publicNetworkAccess",
        ),
    ]:
        assert [r.get(path) for r in resources if r.type == t] == ["Disabled"], t


def test_tags(resources):
    taggable = [r for r in resources if "tags" in r.body]
    assert len(taggable) >= 20
    for r in taggable:
        assert r.get("tags.app") == "gitai" and r.get("tags.env") == ENV, (
            f"{r.type} {r.name}"
        )
    # every top-level resource with a location carries them; children, extension and association resources cannot
    for r in resources:
        if r.type.count("/") == 1 and "location" in r.body:
            assert "tags" in r.body, f"{r.type} {r.name} must carry tags"


def test_cache_lifecycle(resources):  # E2, PLT-021, 09 §10 G39 item 16
    policy = next(
        r
        for r in resources
        if r.type == "Microsoft.Storage/storageAccounts/managementPolicies"
    )
    rules = {x["name"]: x for x in policy.get("properties.policy.rules")}
    assert {"raw-35d-0-7", "raw-35d-8-f", "cache-30d", "clickhouse-backups-30d"} == set(
        rules
    )
    # Azure has no exclude filter and allows 10 prefixes per rule. Blobs in `raw` are `raw/{org_id}/...` (09 §3.6) and org ids are
    # UUIDs, so the 35-day rule lists the 16 hex first characters in two rules; `raw/pending/...` (G39 item 16) starts with `p`.
    raw_prefixes = []
    for n in ("raw-35d-0-7", "raw-35d-8-f"):
        assert (
            rules[n]["definition"]["actions"]["baseBlob"]["delete"][
                "daysAfterModificationGreaterThan"
            ]
            == 35
        )
        assert rules[n]["definition"]["filters"]["blobTypes"] == ["blockBlob"]
        raw_prefixes += rules[n]["definition"]["filters"]["prefixMatch"]
    assert sorted(raw_prefixes) == sorted(f"raw/raw/{c}" for c in "0123456789abcdef")
    assert not any("pending" in p for p in raw_prefixes)
    cache, bk = rules["cache-30d"], rules["clickhouse-backups-30d"]
    assert cache["definition"]["filters"]["prefixMatch"] == ["cache"]
    assert (
        cache["definition"]["actions"]["baseBlob"]["delete"][
            "daysAfterModificationGreaterThan"
        ]
        == 30
    )
    assert bk["definition"]["filters"]["prefixMatch"] == ["backups/clickhouse/"]
    assert (
        bk["definition"]["actions"]["baseBlob"]["delete"][
            "daysAfterModificationGreaterThan"
        ]
        == 30
    )
    assert not any(
        r.name.endswith("/downloads")
        for r in resources
        if r.type.endswith("managementPolicies")
    )
    names = {
        str(r.name).split("/")[-1]
        for r in resources
        if r.type.endswith("blobServices/containers")
    }
    assert names == {"raw", "cas", "backups", "downloads", "cache"}
    assert not any(
        "downloads" in json.dumps(x) for x in rules.values()
    )  # G27: no lifecycle rule on downloads


def test_monitoring(resources, built):  # NFR-021, NFR-022, NFR-024
    dcr = [r for r in resources if r.type == "Microsoft.Insights/dataCollectionRules"]
    assert len(dcr) == 1
    streams = dcr[0].get("properties.dataFlows")[0]["streams"]
    assert "Microsoft-ContainerInsights-Group-Default" in streams
    assoc = [
        r
        for r in resources
        if r.type == "Microsoft.Insights/dataCollectionRuleAssociations"
    ]
    assert (
        len(assoc) == 1
        and assoc[0].get("properties.dataCollectionRuleId") is not MISSING
    )
    rules = {
        str(r.name): r
        for r in resources
        if r.type == "Microsoft.Insights/scheduledQueryRules"
    }
    disk = next(v for k, v in rules.items() if "clickhouse-disk" in k)
    q = disk.get("properties.criteria.allOf")[0]["query"]
    assert (
        "pvUsedBytes" in q
        and "pvCapacityBytes" in q
        and "clickhouse" in q
        and "> 80" in q.replace("80.0", "80")
    )
    jobs = next(v for k, v in rules.items() if "failed-jobs" in k)
    jq = jobs.get("properties.criteria.allOf")[0]["query"]
    assert "gitai" in jq and "BackoffLimitExceeded" in jq
    assert any(
        "secret-near-expiry" in k for k in rules
    )  # D56, G28: 30 days before expiry
    # the disk threshold follows the parameter
    tmpl = json.dumps(built)
    assert "clickhouseDiskAlertPercent" in tmpl
    assert (
        next(
            r
            for r in built["resources"]
            if r["type"] == "Microsoft.Resources/deployments"
        )
        is not None
    )
    default = built["parameters"]["clickhouseDiskAlertPercent"]["defaultValue"]
    assert default == 80


def test_egress_firewall(resources):  # NFR-018, 09 §10 G32 item 3, G37 item 4
    pol = next(
        r for r in resources if r.type.endswith("firewallPolicies/ruleCollectionGroups")
    )
    colls = pol.get("properties.ruleCollections")
    app = {
        c["name"]: c
        for c in colls
        if c["ruleCollectionType"] == "FirewallPolicyFilterRuleCollection"
        and c["rules"][0]["ruleType"] == "ApplicationRule"
    }
    inv_rules = {r["name"]: r for r in INVENTORY["firewall"]["application_rules"]}
    built_rules = {r["name"]: r for c in app.values() for r in c["rules"]}
    assert set(built_rules) == set(inv_rules)
    for name, want in inv_rules.items():
        got = built_rules[name]
        assert sorted(got.get("targetFqdns", [])) == sorted(
            fill(f).replace("{public_host}", "gitai.example.com")
            for f in want.get("fqdns", [])
        ), name
        assert sorted(got.get("fqdnTags", [])) == sorted(want.get("fqdn_tags", [])), (
            name
        )
        assert {p["port"] for p in got["protocols"]} == {want["port"]}, name
    # G37: the any-FQDN rule comes from the aks-api subnet only, every other rule from aks-nodes and aks-api
    anyr = built_rules["api-any-https"]
    assert anyr["targetFqdns"] == ["*"] and anyr["sourceAddresses"] == ["10.40.16.0/24"]
    assert [n for n, r in built_rules.items() if "*" in r.get("targetFqdns", [])] == [
        "api-any-https"
    ]
    net = {
        r["name"]: r
        for c in colls
        if c["rules"][0]["ruleType"] == "NetworkRule"
        for r in c["rules"]
    }
    inv_net = {r["name"]: r for r in INVENTORY["firewall"]["network_rules"]}
    assert set(net) == set(inv_net)
    for name, want in inv_net.items():
        got = net[name]
        dest = got.get("destinationAddresses", []) + got.get("destinationFqdns", [])
        assert sorted(dest) == sorted(fill(d) for d in want["destinations"]), name
        assert got["ipProtocols"] == [want["protocol"]] and got["destinationPorts"] == [
            str(p) for p in want["ports"]
        ]
    # default deny: Azure Firewall denies everything not allowed; no allow-any network rule exists
    assert not any("*" in r.get("destinationAddresses", []) for r in net.values())
    rt = next(r for r in resources if r.type == "Microsoft.Network/routeTables")
    route = rt.get("properties.routes")[0]["properties"]
    assert (
        route["addressPrefix"] == "0.0.0.0/0"
        and route["nextHopType"] == "VirtualAppliance"
    )
    assert route["nextHopIpAddress"] == "10.40.19.4"
    vnet = next(r for r in resources if r.type == "Microsoft.Network/virtualNetworks")
    for sub in ("aks-nodes", "aks-api"):
        assert (
            vnet.get(f"properties.subnets[name={sub}].properties.routeTable.id")
            is not MISSING
        ), sub
    assert (
        vnet.get("properties.subnets[name=private-endpoints].properties.routeTable")
        is MISSING
    )
    aks = next(
        r for r in resources if r.type == "Microsoft.ContainerService/managedClusters"
    )
    assert aks.get("properties.networkProfile.outboundType") == "userDefinedRouting"
    ranges = aks.get("properties.apiServerAccessProfile.authorizedIPRanges")
    assert "203.0.113.0/24" in ranges and any(
        str(x).endswith("/32") for x in ranges
    )  # the firewall's public IP is added
    diag = next(
        r
        for r in resources
        if r.type == "Microsoft.Insights/diagnosticSettings" and "afw" in str(r.name)
    )
    assert diag.get("properties.logAnalyticsDestinationType") == "Dedicated"


def test_cube_sql_nsg(resources):  # DSH-033 (G40 item 7)
    nsg = next(
        r for r in resources if r.type == "Microsoft.Network/networkSecurityGroups"
    )
    rules = {x["name"]: x["properties"] for x in nsg.get("properties.securityRules")}
    allow, deny = rules["allow-cube-sql-bi"], rules["deny-cube-sql-other"]
    assert (
        allow["destinationPortRange"] == "15432"
        and allow["access"] == "Allow"
        and allow["sourceAddressPrefixes"] == ["198.51.100.0/24"]
    )
    assert (
        deny["destinationPortRange"] == "15432"
        and deny["access"] == "Deny"
        and deny["priority"] > allow["priority"]
    )
    assert not any(
        r["destinationPortRange"] == "*"
        and r["access"] == "Allow"
        and r["direction"] == "Inbound"
        for r in rules.values()
    )


def test_identities_and_roles(
    resources,
):  # NFR-026, 09 §10 G24, G50 item 1; the task's test_clickhouse_identity (G51 items 2 and 3: id-gitai-clickhouse, its federated credential and four-secret condition)
    ids = {
        str(r.name)
        for r in resources
        if r.type == "Microsoft.ManagedIdentity/userAssignedIdentities"
    }
    expect = {
        f"id-gitai-{n}"
        for n in (
            "api",
            "worker",
            "web",
            "cube",
            "otel",
            "clickhouse-backup",
            "migrate",
            "clickhouse",
        )
    }
    assert expect | {"id-gitai-alb", "id-gitai-aks"} == ids
    subjects = {
        str(r.name).split("/")[0]: r.get("properties.subject")
        for r in resources
        if r.type.endswith("federatedIdentityCredentials")
    }
    assert (
        subjects.pop("id-gitai-alb")
        == "system:serviceaccount:azure-alb-system:alb-controller-sa"
    )
    assert subjects == {
        "id-gitai-api": "system:serviceaccount:gitai:gitai-api",
        "id-gitai-worker": "system:serviceaccount:gitai:gitai-worker",
        "id-gitai-web": "system:serviceaccount:gitai:gitai-web",
        "id-gitai-cube": "system:serviceaccount:gitai:gitai-cube",
        "id-gitai-otel": "system:serviceaccount:gitai:gitai-otel",
        "id-gitai-clickhouse-backup": "system:serviceaccount:gitai:clickhouse-backup",
        "id-gitai-migrate": "system:serviceaccount:gitai:gitai-migrate",
        "id-gitai-clickhouse": "system:serviceaccount:gitai:gitai-clickhouse",
    }
    blob = "ba92f5b4-2d11-453d-a403-e96b0029c9fe"
    kvu = "4633458b-17de-408a-b874-0445c86b69e6"
    ras = [r for r in resources if r.type == "Microsoft.Authorization/roleAssignments"]
    conds = [
        r.get("properties.condition")
        for r in ras
        if kvu in str(r.get("properties.roleDefinitionId"))
    ]
    assert len(conds) == 8
    excluding = [
        c
        for c in conds
        if isinstance(c, str)
        and "StringNotEqualsIgnoreCase" in c
        and "migrate-database-url" in c
        and "clickhouse-admin-password" in c
    ]
    assert (
        len(excluding) == 6
    )  # every workload except id-gitai-migrate (09 section 10 G50 item 1)
    assert (
        conds.count(None) + conds.count(MISSING) == 1
    )  # id-gitai-migrate reads every secret, migrate-database-url included
    # id-gitai-clickhouse: exactly the six ClickHouse passwords (the backup user's since T42F1, T43-q1), allow-list style (09 section 10 G51 item 2)
    allow = [
        c
        for c in conds
        if isinstance(c, str) and "StringEqualsIgnoreCase" in c and "StringNot" not in c
    ]
    assert len(allow) == 1
    assert sorted(re.findall(r"'(clickhouse-[a-z-]*password)'", allow[0])) == [
        "clickhouse-admin-password",
        "clickhouse-backup-password",
        "clickhouse-collector-password",
        "clickhouse-cube-password",
        "clickhouse-password",
        "clickhouse-worker-password",
    ]
    assert "migrate-database-url" not in allow[0]
    blobs = [r for r in ras if blob in str(r.get("properties.roleDefinitionId"))]
    assert (
        len(blobs) == 3
    )  # api and worker on the account, clickhouse-backup on container backups
    acrpull = [
        r
        for r in ras
        if "7f951dda-4ed3-4680-a7ca-43fe172d538d"
        in str(r.get("properties.roleDefinitionId"))
    ]
    assert len(acrpull) == 1


def test_email(resources):  # 09 §10 G35 (ACS Email)
    types = {r.type for r in resources}
    assert {
        "Microsoft.Communication/emailServices",
        "Microsoft.Communication/emailServices/domains",
        "Microsoft.Communication/communicationServices",
    } <= types
    dom = next(r for r in resources if r.type.endswith("emailServices/domains"))
    assert dom.get("properties.domainManagement") == "AzureManaged"
    cs = next(r for r in resources if r.type.endswith("communicationServices"))
    assert len(cs.get("properties.linkedDomains")) == 1


def test_alb_and_agc(resources):  # NFR-012, G32 item 4
    types = {r.type for r in resources}
    assert "Microsoft.ServiceNetworking/trafficControllers" in types
    assert "Microsoft.ServiceNetworking/trafficControllers/associations" in types
    assoc = next(
        r for r in resources if r.type.endswith("trafficControllers/associations")
    )
    assert assoc.get("properties.associationType") == "subnets"


def test_outputs_and_params(
    built,
):  # OPS-007 (one resource group per env, named from `env`)
    assert built["metadata"]["_generator"]["name"] == "bicep"
    p = built["parameters"]
    assert p["env"]["allowedValues"] == ["staging", "prod"]
    assert p["clickhouseDiskAlertPercent"]["defaultValue"] == 80
    assert (
        p["resourceGroupName"]["defaultValue"]
        == "[format('rg-gitai-{0}', parameters('env'))]"
    )
    assert p["nameSuffix"]["minLength"] == 3 and p["nameSuffix"]["maxLength"] == 6
    assert set(INVENTORY["outputs"]) == {
        "aks_name",
        "oidc_issuer_url",
        "identity_client_ids",
        "key_vault_uri",
        "storage_account_url",
        "postgres_fqdn",
        "acr_login_server",
        "firewall_public_ip",
        "waf_policy_id",
        "alb_id",
        "smtp_sender_domain",
    }
    assert "targetScope" not in built and built["$schema"].endswith(
        "subscriptionDeploymentTemplate.json#"
    )


def test_no_secret_values():
    text = "".join(
        p.read_text()
        for p in INFRA.rglob("*")
        if p.is_file() and p.suffix in {".bicep", ".bicepparam", ".json"}
    )
    assert "BEGIN PRIVATE KEY" not in text
    assert not re.search(r"(?i)password\s*[:=]\s*'[^']{3,}'", text)


def test_staging_is_prod_sized(
    built,
):  # OPS-007: separate resource group, production SKUs
    params = Path(__file__).resolve().parents[1] / "bicep" / "params"
    envs = {}
    for name in ("staging", "prod"):
        text = (params / f"{name}.bicepparam").read_text()
        assert "using '../main.bicep'" in text
        envs[name] = re.search(r"param env = '(\w+)'", text).group(1)
    assert envs == {"staging": "staging", "prod": "prod"}

    def sized_by_env(node, path=""):
        if isinstance(node, dict):
            for k, v in node.items():
                if k in (
                    "sku",
                    "vmSize",
                    "tier",
                    "count",
                    "capacity",
                ) and "parameters('env')" in json.dumps(v):
                    yield f"{path}.{k}"
                yield from sized_by_env(v, f"{path}.{k}")
        elif isinstance(node, list):
            for i, v in enumerate(node):
                yield from sized_by_env(v, f"{path}[{i}]")

    assert not list(sized_by_env(built)), (
        "a SKU or size depends on env, so staging would differ from prod"
    )
