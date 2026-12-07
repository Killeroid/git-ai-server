"""T09: the no-real-egress guard (09 section 10 G38 item 4; OPS-020).

At test time no real GitHub, Entra or Anthropic endpoint may be reachable. The runner sits on the same internal
network and has the same proxy variables as the api and worker containers (compose `x-proxy-env`), so it takes the
same two paths out: straight (no route) and through the Squid egress proxy (empty allow-list in the test profile).
"""

import os
from pathlib import Path

import httpx
import pytest
from lib.wait import wait_for

REAL_HOSTS = [
    "api.github.com",
    "login.microsoftonline.com",
    "graph.microsoft.com",
    "api.anthropic.com",
]
EGRESS_LOG = Path("/egress-log/access.log")
PROXY = os.environ.get("HTTPS_PROXY") or "http://egress-proxy:3128"


@pytest.mark.parametrize("host", REAL_HOSTS)
def test_T09_no_real_egress(host):  # OPS-020
    # 1. Straight out: the internal network has no outbound route.
    with pytest.raises(httpx.TransportError):
        httpx.get(f"https://{host}/", timeout=15, trust_env=False)

    # 2. Plain HTTP through the proxy: Squid answers 403 itself (it never contacts the host).
    denied = httpx.get(f"http://{host}/", proxy=PROXY, timeout=15, trust_env=False)
    assert denied.status_code == 403
    assert "ERR_ACCESS_DENIED" in denied.headers.get("x-squid-error", "")

    # 3. HTTPS through the proxy (what Node's fetch does with NODE_USE_ENV_PROXY=1): the CONNECT is refused.
    with pytest.raises(httpx.ProxyError) as refused:
        httpx.get(f"https://{host}/", proxy=PROXY, timeout=15, trust_env=False)
    assert "403" in str(refused.value)

    # 4. The proxy logged the denial (G38 item 4): `egress-log` is Squid's /var/log/squid, mounted read-only here.
    def logged():
        text = EGRESS_LOG.read_text() if EGRESS_LOG.exists() else ""
        return any(
            "TCP_DENIED/403" in line and f"CONNECT {host}:443" in line
            for line in text.splitlines()
        )

    wait_for(
        logged,
        timeout=15,
        message=f"no TCP_DENIED/403 CONNECT {host}:443 in {EGRESS_LOG}",
    )
