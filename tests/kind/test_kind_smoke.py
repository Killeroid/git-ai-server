"""Smoke tests against the local kind cluster (T49, OPS-021). Run by `task kind:smoke` after `task kind:up`.

Every test here needs the cluster, so every test skips when the `kind` binary is missing.

Sign-in (T49-q1): the chart runs APP_ENV=prod, so DEV_AUTH does not exist; values-kind.yaml turns Entra on against the
compose mock-entra behind a TLS front (https issuer, the CA mounted through the chart's extraCaCerts, T42F1), and
`signed_in` drives that OIDC flow. The device flow is driven over HTTP (the routes the CLI calls),
not with the pinned git-ai binary.
"""

import hashlib
import hmac
import json
import subprocess
import uuid

import yaml
from conftest import (
    CHART,
    HOST,
    KIND_DIR,
    NAMESPACE,
    ROOT,
    kubectl,
    requires_kind,
)
from signin import Session, device_login

pytestmark = requires_kind


def env_value(name):
    """A value from deploy/compose/.env.test (fake values), the file the cluster Secrets are made from."""
    for line in (ROOT / "deploy" / "compose" / ".env.test").read_text().splitlines():
        if line.startswith(f"{name}="):
            return line.split("=", 1)[1].split("  #")[0].strip().strip("'")
    raise AssertionError(f"{name} is not in .env.test")


def exec_in(pod, *command):
    return kubectl("exec", pod, "--", *command, check=False)


def test_api_reachable_through_envoy(client):  # OPS-021
    """The Gateway, the HTTPS listener and the api route work: /v1/session answers 401 as JSON, not the web 404 page.

    /healthz and /readyz are not routed by the chart (they belong to the pods' probes), so they are checked in
    test_api_pods_ready.
    """
    response = client.get("/v1/session")
    assert response.status_code == 401, response.text
    assert "error" in response.json()


def test_healthz_routed_readyz_not(client):  # OPS-021, T42F1 item 5
    """/healthz reaches the api through the gateway (a fixed body); /readyz is not routed, so the web catch-all answers 404."""
    health = client.get("/healthz")
    assert health.status_code == 200 and health.json() == {"status": "ok"}
    assert client.get("/readyz").status_code == 404


def test_api_pods_ready(cluster):  # OPS-021
    """The api pods pass their readiness probe (/readyz: stores, migrations)."""
    ready = kubectl(
        "get",
        "pods",
        "-l",
        "app=api",
        "-o",
        "jsonpath={.items[*].status.containerStatuses[0].ready}",
    ).stdout.split()
    assert ready and all(r == "true" for r in ready), ready


def test_web_login_page(client):  # OPS-021
    """The catch-all route reaches the web pod."""
    response = client.get("/login")
    assert response.status_code == 200


def test_internal_routes_not_exposed(client):  # OPS-021
    """The chart never routes /internal/*."""
    assert client.get("/internal/anything").status_code == 404


def test_signed_webhook_accepted_and_unsigned_rejected(client):  # OPS-021
    """A signed delivery is stored and acknowledged (202); a bad signature is refused (401)."""
    body = (
        ROOT / "tests" / "fixtures" / "github" / "ping" / "default.json"
    ).read_bytes()
    secret = env_value("GITHUB_WEBHOOK_SECRET")
    headers = {
        "X-GitHub-Event": "ping",
        "X-GitHub-Delivery": str(uuid.uuid4()),
        "Content-Type": "application/json",
    }
    signature = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    good = client.post(
        "/hooks/github",
        content=body,
        headers={**headers, "X-Hub-Signature-256": signature},
    )
    assert good.status_code == 202, good.text
    bad = client.post(
        "/hooks/github",
        content=body,
        headers={**headers, "X-Hub-Signature-256": "sha256=" + "0" * 64},
    )
    assert bad.status_code == 401, bad.text


def test_otlp_proxy_routed_to_api(client):  # OPS-021
    """/v1/otlp/* reaches the api (proxy mode), which refuses a request without a token."""
    response = client.post(
        "/v1/otlp/v1/logs",
        content=b"{}",
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 401, response.text


def test_device_flow_login(signed_in):  # OPS-021
    """Sign in through mock-entra, then the CLI's device flow (code, approval, token) gives a bearer token."""
    token = device_login(signed_in())
    assert token["token_type"] == "Bearer" and token["access_token"]


def test_note_upload_and_read(signed_in):  # OPS-021
    """A note uploaded with the device-flow token is read back from /worker/notes/."""
    cli = Session("cli")
    token = device_login(signed_in())["access_token"]
    sha = uuid.uuid4().hex + uuid.uuid4().hex[:8]
    content = (ROOT / "tests" / "fixtures" / "notes" / "human_only.txt").read_text()
    upload = cli.post(
        "/worker/notes/upload",
        json={"entries": [{"commit_sha": sha, "content": content}]},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert upload.status_code == 200, upload.text
    assert upload.json() == {"success_count": 1, "failure_count": 0}
    read = cli.get(
        f"/worker/notes/?commits={sha}", headers={"Authorization": f"Bearer {token}"}
    )
    assert read.status_code == 200, read.text
    assert sha in read.json()["notes"]


def test_metrics_upload(signed_in):  # OPS-021
    """A metrics batch from tests/fixtures/metrics is accepted without errors."""
    token = device_login(signed_in())["access_token"]
    body = (
        ROOT / "tests" / "fixtures" / "metrics" / "committed_human_only.json"
    ).read_bytes()
    response = Session("cli").post(
        "/worker/metrics/upload",
        content=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"errors": []}


def test_org_overview_page_200(signed_in):  # OPS-021
    """The org overview page returns 200 for a signed-in member."""
    session = signed_in()
    info = session.get("/v1/session")
    assert info.status_code == 200, info.text
    slug = info.json()["orgs"][0]["slug"]
    page = session.get(f"/o/{slug}")
    assert page.status_code == 200, page.status_code


def test_worker_cannot_reach_internet(cluster):  # OPS-021
    """From the worker pod a direct HTTPS connection to the internet fails (Calico deny policy, no proxy)."""
    script = (
        "fetch('https://example.com',{signal:AbortSignal.timeout(8000)})"
        ".then(()=>process.exit(0)).catch(()=>process.exit(1))"
    )
    result = exec_in("pod/worker-0", "node", "-e", script)
    assert result.returncode == 1, "the worker reached https://example.com"
    # the control: the same pod still reaches the api through the cluster network
    api = exec_in(
        "pod/worker-0",
        "node",
        "-e",
        "fetch('http://api:8080/healthz',{signal:AbortSignal.timeout(8000)})"
        ".then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
    )
    assert api.returncode == 0, api.stderr


def test_worker_sandbox_dir_writable(cluster):  # OPS-021
    """T33's sandboxes live under /var/lib/gitai/sandboxes: the pod must give the worker a writable directory there."""
    result = exec_in(
        "pod/worker-0",
        "sh",
        "-c",
        "touch /var/lib/gitai/sandboxes/.probe /home/gitai/.probe /tmp/.probe && rm /var/lib/gitai/sandboxes/.probe /home/gitai/.probe /tmp/.probe",
    )
    assert result.returncode == 0, result.stderr
    # the root file system stays read-only
    assert exec_in("pod/worker-0", "sh", "-c", "touch /usr/.probe").returncode != 0


def test_web_cannot_reach_clickhouse(cluster):  # OPS-021
    """The chart has no web to ClickHouse flow, so default-deny refuses the connection."""
    script = (
        "const s=require('net').connect(8123,'clickhouse-gitai');"
        "s.setTimeout(5000);"
        "s.on('connect',()=>process.exit(0));"
        "s.on('timeout',()=>process.exit(1));"
        "s.on('error',()=>process.exit(1))"
    )
    web = kubectl("get", "pod", "-l", "app=web", "-o", "name").stdout.split()[0]
    assert exec_in(web, "node", "-e", script).returncode == 1


def rendered_routes():
    """The HTTPRoutes the chart renders with the values `kind:up` passes: name to (hostnames, path values)."""
    out = subprocess.run(
        [
            "helm",
            "template",
            "gitai",
            str(CHART),
            "-n",
            NAMESPACE,
            "-f",
            str(CHART / "values-local.yaml"),
            "-f",
            str(KIND_DIR / "values-kind.yaml"),
            "--set",
            "image.tag=smoke",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    routes = {}
    for doc in yaml.safe_load_all(out):
        if doc and doc["kind"] == "HTTPRoute":
            paths = sorted(
                match["path"]["value"]
                for rule in doc["spec"]["rules"]
                for match in rule["matches"]
            )
            routes[doc["metadata"]["name"]] = (doc["spec"]["hostnames"], paths)
    return routes


def test_routes_match_chart(cluster):  # OPS-021
    """The HTTPRoutes in the cluster are the ones the chart renders, and Envoy Gateway accepted each."""
    live = json.loads(kubectl("get", "httproute", "-o", "json").stdout)["items"]
    served = {
        item["metadata"]["name"]: (
            item["spec"]["hostnames"],
            sorted(
                match["path"]["value"]
                for rule in item["spec"]["rules"]
                for match in rule["matches"]
            ),
        )
        for item in live
    }
    assert served == rendered_routes()
    assert HOST in next(iter(served.values()))[0]
    for item in live:
        parents = item["status"]["parents"]
        accepted = [
            c
            for parent in parents
            for c in parent["conditions"]
            if c["type"] == "Accepted"
        ]
        assert accepted and all(c["status"] == "True" for c in accepted), item[
            "metadata"
        ]["name"]
