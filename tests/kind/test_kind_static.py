"""Checks on the local kubernetes profile that need no cluster (T49, OPS-021).

Everything the files can prove without `kind`: pinned versions, script syntax, the Secrets made by `secrets.sh`
against what the rendered chart reads, the values and manifests, the Taskfile registration and the workflow.
"""

import base64
import re
import shutil
import subprocess

import pytest
import yaml
from conftest import CHART, KIND_DIR, ROOT

SCRIPTS = sorted((KIND_DIR / "scripts").glob("*.sh"))
EXPECTED_VERSIONS = {  # 09 section 10 G38 item 11
    "KIND_VERSION": "0.25.0",
    "KIND_NODE_IMAGE": "kindest/node:v1.31.2",
    "CALICO_VERSION": "3.29.0",
    "ENVOY_GATEWAY_VERSION": "1.2.1",
    "HELM_VERSION": "3.16.3",
    "REGISTRY_IMAGE": "registry:2.8.3",
}
CH_USER_KEYS = {
    "clickhouse-admin-password",
    "clickhouse-password",
    "clickhouse-worker-password",
    "clickhouse-collector-password",
    "clickhouse-cube-password",
    "clickhouse-backup-password",  # T43-q1: only in gitai-clickhouse-users (the CHI user and the backup CronJobs, never api or worker)
}
MIGRATE_ONLY = {"migrate-database-url", "clickhouse-admin-password"}
LOCAL_VALUES = [
    "-f",
    str(CHART / "values-local.yaml"),
    "-f",
    str(KIND_DIR / "values-kind.yaml"),
    "--set",
    "image.tag=kind-test",
    "--set",
    "network.privateEndpointsCidr=172.30.0.0/16",
]


def versions():
    out = {}
    for line in (KIND_DIR / "versions.env").read_text().splitlines():
        if line and not line.startswith("#"):
            key, _, value = line.partition("=")
            out[key] = value
    return out


def run(*cmd, **kwargs):
    result = subprocess.run(cmd, capture_output=True, text=True, check=False, **kwargs)
    assert result.returncode == 0, f"{' '.join(cmd)}\n{result.stderr}"
    return result.stdout


@pytest.fixture(scope="session")
def chart_dependencies():
    assert shutil.which("helm"), "helm is required"
    run(
        "helm", "repo", "add", "altinity", "https://helm.altinity.com", "--force-update"
    )
    run("helm", "dependency", "build", str(CHART))


@pytest.fixture(scope="session")
def rendered(chart_dependencies):
    out = run("helm", "template", "gitai", str(CHART), "-n", "gitai", *LOCAL_VALUES)
    return [d for d in yaml.safe_load_all(out) if d]


@pytest.fixture(scope="session")
def secrets():
    """`secrets.sh render` output as {secret name: {key: decoded value}}, with the key files the stack makes."""
    run("sh", str(ROOT / "deploy" / "compose" / "scripts" / "make-certs.sh"))
    out = run("bash", str(KIND_DIR / "scripts" / "secrets.sh"), "render", cwd=ROOT)
    made = {}
    for doc in yaml.safe_load_all(out):
        if doc:
            made[doc["metadata"]["name"]] = {
                key: base64.b64decode(value).decode()
                for key, value in doc["data"].items()
            }
    return made


def test_versions_pinned():  # OPS-021, 09 section 10 G38 item 11
    pins = versions()
    for key, value in EXPECTED_VERSIONS.items():
        assert pins[key] == value, key
    for key, value in pins.items():
        assert "latest" not in value, f"{key} must not be latest"


def test_workflow_uses_pinned_helm_and_kind():  # OPS-021
    pins = versions()
    workflow = yaml.safe_load((ROOT / ".github/workflows/kind-smoke.yml").read_text())
    triggers = workflow[True]  # PyYAML reads the key `on` as True
    assert set(triggers) == {"workflow_dispatch", "schedule"}, (
        "not required on pull requests"
    )
    text = (ROOT / ".github/workflows/kind-smoke.yml").read_text()
    assert "versions.env" in text, "versions come from deploy/kind/versions.env"
    assert "latest" not in text.replace("ubuntu-latest", "")
    assert pins["HELM_VERSION"] == re.search(
        r"HELM_VERSION: v([0-9.]+)",
        (ROOT / ".github/workflows/infra-validate.yml").read_text(),
    ).group(1)


@pytest.mark.parametrize("script", SCRIPTS, ids=lambda p: p.name)
def test_scripts_are_valid_bash(script):  # OPS-021
    run("bash", "-n", str(script))
    assert "set -euo pipefail" in script.read_text()


def test_expected_scripts_exist():
    assert {p.name for p in SCRIPTS} >= {
        "up.sh",
        "down.sh",
        "secrets.sh",
        "load-images.sh",
        "endpoints.sh",
    }


def test_taskfile_registration():  # OPS-021, 09 section 10 A4
    tasks = yaml.safe_load((ROOT / "Taskfile.yml").read_text())["tasks"]
    assert any("deploy/kind/scripts/up.sh" in c for c in tasks["kind:up"]["cmds"])
    assert any("deploy/kind/scripts/down.sh" in c for c in tasks["kind:down"]["cmds"])
    assert tasks["kind:smoke"]["cmds"] == ["uv run --group e2e pytest tests/kind -q"]


def test_secrets_cover_everything_the_chart_reads(secrets, rendered):  # OPS-021
    """Every secretKeyRef of the rendered chart finds its Secret and key (the check `kind:smoke` would otherwise make late)."""
    refs = set()

    def walk(node):
        if isinstance(node, dict):
            ref = node.get("secretKeyRef")
            if ref:
                refs.add((ref["name"], ref["key"]))
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    for doc in rendered:
        walk(doc)
    assert refs
    missing = {(n, k) for n, k in refs if k not in secrets.get(n, {})}
    # the operator reads its own password from a Secret the chart creates
    missing = {(n, k) for n, k in missing if n != "gitai-clickhouse-operator"}
    assert not missing, missing


def test_secret_shapes_and_consistency(
    secrets,
):  # OPS-021, 09 section 10 G50, G51, TS27
    base = secrets["gitai-secrets"]
    migrate = secrets["gitai-migrate-secrets"]
    users = secrets["gitai-clickhouse-users"]
    assert set(users) == CH_USER_KEYS
    assert set(migrate) == set(base) | MIGRATE_ONLY
    assert not MIGRATE_ONLY & set(base)
    users_only = {"clickhouse-admin-password", "clickhouse-backup-password"}
    assert CH_USER_KEYS - users_only <= set(base)
    assert (
        "clickhouse-backup-password" not in base
        and "clickhouse-backup-password" not in migrate
    )
    for key, value in migrate.items():
        if key in base:
            assert value == base[key], key
    for key in CH_USER_KEYS - {"clickhouse-backup-password"}:
        assert users[key] == migrate.get(key, base.get(key)), key
    assert all(value for secret in secrets.values() for value in secret.values())
    assert base["github-app-private-key"].startswith("-----BEGIN")
    assert base["otel-jwt-private-key"].startswith("-----BEGIN")


def test_secret_values_come_from_env_test(secrets):  # OPS-021
    env = {}
    for line in (ROOT / "deploy/compose/.env.test").read_text().splitlines():
        if re.match(r"^[A-Z_]+=", line):
            key, _, value = line.partition("=")
            env[key] = value.split("  #")[0].strip().strip("'")
    base = secrets["gitai-secrets"]
    assert base["database-url"] == env["DATABASE_URL"]
    assert (
        secrets["gitai-migrate-secrets"]["migrate-database-url"]
        == env["MIGRATE_DATABASE_URL"]
    )
    assert base["clickhouse-collector-password"] == env["CLICKHOUSE_COLLECTOR_PASSWORD"]
    assert base["clickhouse-worker-password"] == env["CLICKHOUSE_WORKER_PASSWORD"]
    assert base["clickhouse-password"] == env["CLICKHOUSE_API_PASSWORD"]
    assert base["github-webhook-secret"] == env["GITHUB_WEBHOOK_SECRET"]


def test_values_kind_renders_for_envoy(rendered):  # OPS-021, 09 section 10 G38 item 7
    gateway = next(d for d in rendered if d["kind"] == "Gateway")
    assert gateway["spec"]["gatewayClassName"] == "envoy"
    assert gateway["spec"]["listeners"][0]["hostname"] == "gitai.kind.localtest.me"
    routes = [d for d in rendered if d["kind"] == "HTTPRoute"]
    assert routes and all(
        r["spec"]["hostnames"] == ["gitai.kind.localtest.me"] for r in routes
    )
    images = {
        c["image"]
        for d in rendered
        if d["kind"] in {"Deployment", "StatefulSet", "Job"}
        for c in d["spec"]["template"]["spec"]["containers"]
    }
    assert images and all(i.startswith("localhost:5001/") for i in images)
    assert not any(i.endswith(":latest") for i in images)


def test_images_script_covers_every_rendered_image(chart_dependencies):  # OPS-021
    """load-images.sh builds or mirrors each image the chart pulls from the local registry."""
    script = (KIND_DIR / "scripts" / "load-images.sh").read_text()
    script += (
        KIND_DIR / "versions.env"
    ).read_text()  # the mirrored images are named there
    out = run("helm", "template", "gitai", str(CHART), "-n", "gitai", *LOCAL_VALUES)
    wanted = set(re.findall(r"localhost:5001/([a-z0-9/.-]+):", out))
    wanted.add(
        "clickhouse/clickhouse-server"
    )  # the ClickHouseInstallation pod image (value, not in a pod kind)
    assert wanted >= {
        "gitai-server",
        "gitai-web",
        "gitai-cube",
        "gitai-otel",
        "altinity/clickhouse-operator",
        "altinity/metrics-exporter",
    }
    for name in wanted:
        assert name in script, f"load-images.sh does not handle {name}"
    assert ":latest" not in script


def test_cluster_config():  # OPS-021, 09 section 10 G38 item 6
    cluster = yaml.safe_load((KIND_DIR / "cluster.yaml").read_text())
    assert (
        cluster["networking"]["disableDefaultCNI"] is True
    )  # Calico enforces NetworkPolicies
    values = yaml.safe_load((KIND_DIR / "values-kind.yaml").read_text())
    # the Envoy proxy pods are ingress sources: the chart's "agc" CIDR is the pod network
    assert values["network"]["agcCidr"] == cluster["networking"]["podSubnet"]
    ports = cluster["nodes"][0]["extraPortMappings"]
    assert {
        "containerPort": 30443,
        "hostPort": 443,
        "listenAddress": "127.0.0.1",
        "protocol": "TCP",
    } in ports


def test_values_kind_mock_urls_match_env_test():  # OPS-021
    env = (ROOT / "deploy/compose/.env.test").read_text()
    values = yaml.safe_load((KIND_DIR / "values-kind.yaml").read_text())["env"]
    # the issuer is https here (a TLS front on mock-entra:8443, T42F1 item 2); compose keeps the plain http URL
    own = {"ENTRA_AUTHORITY_URL"}
    for key, value in values.items():
        if key not in own:
            assert f"{key}={value}" in env.replace("'", ""), key
    assert values["ENTRA_AUTHORITY_URL"] == env_url(env, "ENTRA_AUTHORITY_URL").replace(
        "http://mock-entra:8080", "https://mock-entra:8443"
    )


def env_url(env_text, key):
    line = next(l for l in env_text.splitlines() if l.startswith(f"{key}="))
    return line.split("=", 1)[1].split("  #")[0].strip()


def test_https_issuer_and_ca_reach_api_and_worker(rendered):  # T49-q1, T42F1 item 2
    """The OIDC client needs an https issuer under APP_ENV=prod: the kind values give one and trust its CA on api and worker."""
    pods = {
        d["metadata"]["name"]: d["spec"]["template"]["spec"]["containers"][0]
        for d in rendered
        if d["kind"] in {"Deployment", "StatefulSet"}
        and d["metadata"]["name"] in {"api", "worker"}
    }
    assert set(pods) == {"api", "worker"}
    for name, c in pods.items():
        env = {e["name"]: e.get("value") for e in c["env"]}
        assert env["APP_ENV"] == "prod" and "DEV_AUTH" not in env, name
        assert env["ENTRA_AUTHORITY_URL"].startswith("https://mock-entra:8443/"), name
        assert env["NODE_EXTRA_CA_CERTS"] == "/etc/gitai/extra-ca/ca.crt", name
    assert "gitai-extra-ca" in run(
        "bash", str(KIND_DIR / "scripts" / "secrets.sh"), "extra-ca", cwd=ROOT
    )
    endpoints = (KIND_DIR / "scripts" / "endpoints.sh").read_text()
    assert '"mock-entra:8080,8443"' in endpoints
    front = (KIND_DIR / "scripts" / "entra-tls.sh").read_text()
    assert (
        "https://mock-entra:8443" in front
        and "container:$cid" in front
        and ":latest" not in front
    )
    assert versions()["TLS_FRONT_IMAGE"] == "caddy:2.8"


def test_manifests_parse():  # OPS-021
    for name in (
        "envoy-gatewayclass.yaml",
        "networkpolicy-kind.yaml",
        "calico-deny-internet.yaml",
    ):
        text = (KIND_DIR / name).read_text()
        text = text.replace("__COMPOSE_CIDR__", "172.30.0.0/16").replace(
            "__KIND_CIDR__", "172.18.0.0/16"
        )
        docs = [d for d in yaml.safe_load_all(text) if d]
        assert docs, name
    deny = yaml.safe_load((KIND_DIR / "calico-deny-internet.yaml").read_text())
    assert deny["kind"] == "GlobalNetworkPolicy"
    assert deny["spec"]["egress"][0]["action"] == "Deny"
    gatewayclass = next(
        d
        for d in yaml.safe_load_all((KIND_DIR / "envoy-gatewayclass.yaml").read_text())
        if d["kind"] == "GatewayClass"
    )
    assert gatewayclass["metadata"]["name"] == "envoy"


def test_chart_images_have_dockerfiles():  # T42F1 item 4
    """gitai-otel and gitai-cube are built from deploy/images with pinned base images equal to versions.env and compose."""
    pins = versions()
    compose = (ROOT / "deploy/compose/compose.yaml").read_text()
    script = (KIND_DIR / "scripts" / "load-images.sh").read_text()
    for name, key, build_dir in (
        ("otel", "OTEL_COLLECTOR_IMAGE", "deploy/otel-collector"),
        ("cube", "CUBE_IMAGE", "deploy/images/cube"),
    ):
        dockerfile = (ROOT / "deploy/images" / name / "Dockerfile").read_text()
        assert f"ARG BASE={pins[key]}\n" in dockerfile, name
        assert f"image: {pins[key]}" in compose, name
        assert "latest" not in dockerfile.replace("never latest", ""), name
        assert (
            f"deploy/images/{name}/Dockerfile" in script and f"BASE=${key}" in script
        ), name
        assert build_dir in script, name
    for copied in re.findall(
        r"^COPY (.+) /etc/otelcol/$",
        (ROOT / "deploy/images/otel/Dockerfile").read_text(),
        re.MULTILINE,
    )[0].split():
        assert (ROOT / "deploy/otel-collector" / copied).is_file(), copied
