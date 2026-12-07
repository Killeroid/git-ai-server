"""The compose `dev` egress allow-list equals the firewall allow-list in inventory.json (T42; 09 section 10 G38 item 2, OPS-021).

Comparison rule: the Azure Firewall rules a pod on the `aks-nodes` subnet is subject to and that name fixed hosts, in Squid
`dstdomain` syntax (`*.example.com` becomes `.example.com`). Left out on purpose, because compose has no equivalent:
  - rules with an FQDN tag (`AzureKubernetesService`: AKS's own control traffic),
  - rules with a placeholder host (`{public_host}`: the deployment's own host, reached through Caddy in compose),
  - the network rules (AKS tunnel, NTP, ACS SMTP: Mailpit replaces ACS), and
  - rules for the `aks-api` subnet only (G37: any host from api pods; the api's own host allow-list limits it, and compose
    has no separate api subnet).
The `test` profile list must stay empty (deny all, G38 item 2).
"""

import json
from pathlib import Path

INFRA = Path(__file__).resolve().parents[1]
EGRESS = INFRA.parents[0] / "compose" / "egress"


def hosts(path: Path) -> list[str]:
    lines = (line.split("#", 1)[0].strip() for line in path.read_text().splitlines())
    return [line for line in lines if line]


def squid(fqdn: str) -> str:
    return fqdn[1:] if fqdn.startswith("*.") else fqdn


def test_dev_allowlist_equals_inventory():
    rules = json.loads((INFRA / "inventory.json").read_text())["firewall"][
        "application_rules"
    ]
    expected = [
        squid(f)
        for r in rules
        if "aks-nodes" in r["sources"]
        for f in r.get("fqdns", [])
        if "{" not in f and f != "*"
    ]
    assert sorted(hosts(EGRESS / "allowlist.dev.txt")) == sorted(expected)


def test_test_allowlist_is_empty():
    assert hosts(EGRESS / "allowlist.test.txt") == []
