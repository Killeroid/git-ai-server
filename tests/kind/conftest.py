"""Fixtures for the kind profile tests (T49; this folder only).

`test_kind_static.py` needs no cluster. `test_kind_smoke.py` needs `task kind:up` first and skips when the `kind`
binary is not installed (an environment prerequisite, never a way to hide a failure).
"""

import shutil
import ssl
import subprocess
import uuid
from pathlib import Path

import httpx
import pytest
from signin import HTTPS_PORT, oidc_login

ROOT = Path(__file__).resolve().parents[2]
KIND_DIR = ROOT / "deploy" / "kind"
CHART = ROOT / "deploy" / "helm" / "gitai"
CA_BUNDLE = ROOT / "deploy" / "compose" / "certs" / "rootCA.pem"
HOST = "gitai.kind.localtest.me"
CONTEXT = "kind-gitai"
NAMESPACE = "gitai"

requires_kind = pytest.mark.skipif(
    shutil.which("kind") is None,
    reason="the kind binary is not installed (kind 0.25.0, deploy/kind/versions.env); task kind:up cannot run",
)


def kubectl(*args, check=True):
    """`kubectl` against the kind cluster and the gitai namespace; returns the CompletedProcess."""
    result = subprocess.run(
        ["kubectl", "--context", CONTEXT, "-n", NAMESPACE, *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if check and result.returncode != 0:
        raise AssertionError(f"kubectl {' '.join(args)}\n{result.stderr}")
    return result


@pytest.fixture(scope="session")
def cluster():
    """The cluster made by `task kind:up`; a missing cluster is a failure with the command to run."""
    out = subprocess.run(
        ["kind", "get", "clusters"], capture_output=True, text=True, check=False
    )
    assert "gitai" in out.stdout.split(), "no kind cluster 'gitai': run `task kind:up`"
    return CONTEXT


@pytest.fixture(scope="session")
def client(cluster):
    """An httpx client for https://gitai.kind.localtest.me that trusts the compose CA.

    It connects to 127.0.0.1 (the kind node maps host port 443 to Envoy) with the real host name as Host header and
    TLS server name, so no DNS lookup of localtest.me is needed.
    """
    context = ssl.create_default_context(cafile=str(CA_BUNDLE))
    http = httpx.Client(
        verify=context,
        timeout=30,
        trust_env=False,
        base_url=f"https://127.0.0.1:{HTTPS_PORT}",
        headers={"Host": HOST},
        follow_redirects=False,
    )
    original = http.request

    def request(method, url, **kwargs):
        extensions = dict(kwargs.pop("extensions", None) or {})
        extensions.setdefault("sni_hostname", HOST)
        return original(method, url, extensions=extensions, **kwargs)

    http.request = request
    yield http
    http.close()


@pytest.fixture
def signed_in(cluster):
    """`signed_in(email=None) -> Session` for a new person (a fresh address unless given)."""
    sessions = []

    def make(email=None):
        session = oidc_login(email or f"kind-{uuid.uuid4().hex[:8]}@acme.test")
        sessions.append(session)
        return session

    yield make
    for session in sessions:
        session.http.close()
