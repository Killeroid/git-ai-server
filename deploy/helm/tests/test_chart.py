"""Checks on the rendered gitai chart (T42; 09 section 10 A6, G24, G33, G36, G37, G38, G40, G50).

Every test renders with `helm template`; nothing here needs a cluster or Azure. Requirement ids are in the test
names or comments (OPS-002, OPS-006, NFR-008, NFR-012, NFR-017, NFR-018, NFR-025, NFR-026, OTL-010, OTL-021,
PLT-010, IDN-012, DSH-033, REC-008).
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

CHART = Path(__file__).resolve().parents[1] / "gitai"
INVENTORY = Path(__file__).resolve().parents[2] / "infra" / "inventory.json"
STAGING = ["-f", str(CHART / "values-staging.yaml")]
LOCAL = ["-f", str(CHART / "values-local.yaml")]

# Key Vault secrets named in the task's "Context" (T42), plus clickhouse-admin-password (09 section 10 G50).
KV_SECRETS = {
    "otel-proxy-token", "database-url", "migrate-database-url", "clickhouse-pg-password", "clickhouse-password",
    "clickhouse-cube-password", "clickhouse-worker-password", "clickhouse-collector-password", "clickhouse-admin-password",
    "entra-client-secret",
    "github-app-private-key", "github-webhook-secret", "github-oauth-client-secret", "github-saml-token",
    "cube-api-secret", "otel-shared-token", "otel-jwt-private-key", "oauth-token-signing-secret",
    "gitai-service-api-key", "smtp-url", "secrets-encryption-key", "tls-cert",
}  # fmt: skip
CH_SECRETS = {
    "clickhouse-admin-password",
    "clickhouse-password",
    "clickhouse-worker-password",
    "clickhouse-collector-password",
    "clickhouse-cube-password",
    "clickhouse-backup-password",  # T43-q1: only in gitai-kv-clickhouse (the backup CronJobs read it from gitai-clickhouse-users)
}
MIGRATE_ONLY = {"migrate-database-url", "clickhouse-admin-password"}
POD_KINDS = {"Deployment", "StatefulSet", "Job", "DaemonSet", "CronJob"}


def helm(*args: str) -> str:
    out = subprocess.run(["helm", *args], capture_output=True, text=True, check=False)
    assert out.returncode == 0, f"helm {' '.join(args)}\n{out.stderr}"
    return out.stdout


@pytest.fixture(scope="session", autouse=True)
def chart_dependencies():
    assert shutil.which("helm"), "helm 3.16 is required (09 section 1)"
    # a clean machine (and CI) has no Helm repositories configured
    helm("repo", "add", "altinity", "https://helm.altinity.com", "--force-update")
    helm("dependency", "build", str(CHART))


def render_text(*args: str, values=STAGING) -> str:
    return helm("template", "gitai", str(CHART), "-n", "gitai", *values, *args)


def render(*args: str, values=STAGING) -> list[dict]:
    return [d for d in yaml.safe_load_all(render_text(*args, values=values)) if d]


def of_kind(docs, kind: str) -> list[dict]:
    return [d for d in docs if d["kind"] == kind]


def named(docs, kind: str, name: str) -> dict:
    found = [d for d in of_kind(docs, kind) if d["metadata"]["name"] == name]
    assert len(found) == 1, f"{kind}/{name}: {len(found)} found"
    return found[0]


def pod_spec(doc: dict) -> dict:
    return (
        doc["spec"]["jobTemplate"]["spec"]["template"]["spec"]
        if doc["kind"] == "CronJob"
        else doc["spec"]["template"]["spec"]
    )


def pods(docs) -> list[dict]:
    return [d for d in docs if d["kind"] in POD_KINDS]


def containers(doc: dict) -> list[dict]:
    spec = pod_spec(doc)
    return spec.get("initContainers", []) + spec["containers"]


def env_of(container: dict) -> dict:
    return {e["name"]: e for e in container.get("env", [])}


def app_pods(docs) -> list[dict]:
    return [named(docs, "Deployment", "api"), named(docs, "StatefulSet", "worker")]


# ---- tooling checks (task "Tests to write": helm_lint, helm_kubeconform) -------------------------------------------
def test_helm_lint():
    out = helm("lint", str(CHART), *STAGING)
    assert "0 chart(s) failed" in out


def test_helm_kubeconform():
    assert shutil.which("kubeconform"), "kubeconform is required"
    manifests = render_text()
    run = subprocess.run(
        ["kubeconform", "-strict", "-ignore-missing-schemas", "-summary"],
        input=manifests,
        capture_output=True,
        text=True,
        check=False,
    )
    assert run.returncode == 0, run.stdout + run.stderr


# ---- no secrets in the repo or the render ---------------------------------------------------------------------------
def literal_passwords(node) -> list[str]:
    """Keys named password that hold a literal string (a valueFrom reference is fine)."""
    found = []
    if isinstance(node, dict):
        for k, v in node.items():
            if k.endswith("password") and isinstance(v, str) and v:
                found.append(k)
            found += literal_passwords(v)
    elif isinstance(node, list):
        for v in node:
            found += literal_passwords(v)
    return found


def test_no_secrets():
    docs = render()
    text = render_text()
    assert "BEGIN PRIVATE KEY" not in text and "BEGIN RSA PRIVATE KEY" not in text
    # Only the operator's own in-cluster login (a random value generated at install) may be a Secret in the render.
    secrets = [d["metadata"]["name"] for d in of_kind(docs, "Secret")]
    assert secrets == ["gitai-clickhouse-operator"], secrets
    for d in docs:
        if d["kind"] != "Secret":
            assert not literal_passwords(d), (
                d["metadata"]["name"],
                literal_passwords(d),
            )
    for chunk in text.split(
        "\n---\n"
    ):  # the text form, for what the structured walk can't see
        # the operator subchart's own config holds a template default (password "default", unused: every CHI user sets its own)
        if "\nkind: Secret\n" not in chunk and chunk.startswith(
            "# Source: gitai/templates/"
        ):
            assert not re.search(r"(?m)^\s*password:\s*[^\s{\[#]", chunk), chunk[:200]
    # values files carry no secret values: Key Vault names and fake ids only
    for f in CHART.glob("values*.yaml"):
        assert "BEGIN" not in f.read_text() and not re.search(
            r"(?i)password:\s*\S", f.read_text()
        ), f.name


# ---- routes (OTL-021, NFR-012) ---------------------------------------------------------------------------------------
def routes(docs) -> dict[str, dict]:
    out = {}
    for r in of_kind(docs, "HTTPRoute"):
        for rule in r["spec"]["rules"]:
            for m in rule["matches"]:
                out[m["path"]["value"]] = {
                    "backend": rule["backendRefs"][0]["name"],
                    "port": rule["backendRefs"][0]["port"],
                    "rewrite": [
                        f for f in rule.get("filters", []) if f["type"] == "URLRewrite"
                    ],
                }
    return out


def test_routes_default_proxy_mode():
    docs = render()
    rt = routes(docs)
    for prefix in [
        "/worker",
        "/api",
        "/hooks",
        "/v1",
        "/auth",
        "/.well-known",
        "/downloads",
        "/v1/otlp",
    ]:
        assert rt[prefix]["backend"] == "api", prefix
    assert rt["/"]["backend"] == "web"
    assert not any(p.startswith("/internal") for p in rt)
    assert not rt["/v1/otlp"]["rewrite"]
    # OTLP ports of the collector admit only api pods (09 section 10 G33 item 4)
    admitted = [
        p
        for p in of_kind(docs, "NetworkPolicy")
        if p["spec"]["podSelector"].get("matchLabels", {}).get("app")
        == "otel-collector"
        and "Ingress" in p["spec"]["policyTypes"]
    ]
    assert admitted, "no ingress policy for the collector"
    for p in admitted:
        for rule in p["spec"]["ingress"]:
            for src in rule["from"]:
                assert (
                    src.get("podSelector", {}).get("matchLabels", {}).get("app")
                    == "api"
                ), p["metadata"]["name"]
    api_to_collector = named(docs, "NetworkPolicy", "allow-api-otel-collector-ingress")
    ports = {x["port"] for x in api_to_collector["spec"]["ingress"][0]["ports"]}
    assert {4317, 4318} <= ports


def test_healthz_routed_readyz_not():  # T49 follow-up, T42F1 item 5
    """/healthz is a fixed {"status":"ok"} (health.ts) and goes to the api; /readyz names failed stores and probes
    Postgres, ClickHouse and Blob on every call, so it stays internal (probes only)."""
    for values in (STAGING, LOCAL):
        docs = render(values=values)
        matches = [
            (m["path"]["type"], m["path"]["value"])
            for r in of_kind(docs, "HTTPRoute")
            if r["metadata"]["name"] == "api"
            for rule in r["spec"]["rules"]
            for m in rule["matches"]
        ]
        assert ("Exact", "/healthz") in matches
        assert not any("readyz" in v for _, v in matches)
        assert routes(docs)["/healthz"]["backend"] == "api"
    api = named(render(), "Deployment", "api")["spec"]["template"]["spec"][
        "containers"
    ][0]
    assert (
        api["readinessProbe"]["httpGet"]["path"] == "/readyz"
    )  # still the pod's own probe


@pytest.mark.parametrize("mode", ["oidc", "shared"])
def test_routes_direct_otlp_modes(mode):  # OTL-021
    docs = render("--set", f"otel.authenticator={mode}")
    rt = routes(docs)
    assert (
        rt["/v1/otlp"]["backend"] == "otel-collector" and rt["/v1/otlp"]["port"] == 4318
    )
    rewrite = rt["/v1/otlp"]["rewrite"][0]["urlRewrite"]["path"]
    assert rewrite == {"type": "ReplacePrefixMatch", "replacePrefixMatch": "/"}
    assert rt["/v1"]["backend"] == "api"
    named(docs, "NetworkPolicy", "allow-agc-otel-collector-ingress")
    cmd = named(docs, "Deployment", "otel-collector")["spec"]["template"]["spec"][
        "containers"
    ][0]["args"]
    assert f"--config=/etc/otelcol/auth-{mode}.yaml" in cmd
    env = env_of(
        named(docs, "Deployment", "otel-collector")["spec"]["template"]["spec"][
            "containers"
        ][0]
    )
    assert (
        env["OTEL_AUTHENTICATOR"]["value"] == mode
        and "ORG_ID" in env
        and "OTEL_PROXY_TOKEN" not in env
    )
    for d in app_pods(docs):
        assert (
            env_of(d["spec"]["template"]["spec"]["containers"][0])[
                "OTEL_AUTHENTICATOR"
            ]["value"]
            == mode
        )


def test_collector_proxy_env():
    c = named(render(), "Deployment", "otel-collector")["spec"]["template"]["spec"][
        "containers"
    ][0]
    env = env_of(c)
    assert (
        "--config=/etc/otelcol/config.yaml" in c["args"]
        and "--config=/etc/otelcol/auth-proxy.yaml" in c["args"]
    )
    assert env["OTEL_PROXY_TOKEN"]["valueFrom"]["secretKeyRef"] == {
        "name": "gitai-secrets",
        "key": "otel-proxy-token",
    }
    assert "ORG_ID" not in env and env["CLICKHOUSE_USER"]["value"] == "gitai_collector"


def test_gateway_https_only_with_waf():  # NFR-012, NFR-018
    docs = render()
    gw = named(docs, "Gateway", "gitai")
    assert [(lis["protocol"], lis["port"]) for lis in gw["spec"]["listeners"]] == [
        ("HTTPS", 443)
    ]
    assert gw["spec"]["gatewayClassName"] == "azure-alb-external"
    waf = of_kind(docs, "WebApplicationFirewallPolicy")
    assert len(waf) == 1 and waf[0]["spec"]["targetRef"]["name"] == "gitai"


def test_api_internal_routes_never_exposed():
    assert "/internal" not in render_text().replace("/internal/cube", "").replace(
        "/internal/held", ""
    )


# ---- replicas and rollout (NFR-008) ------------------------------------------------------------------------------------
def test_replicas():  # NFR-008, OPS-006 (api, worker, web, Cube, collector, ClickHouse single node)
    docs = render()
    assert named(docs, "Deployment", "api")["spec"]["replicas"] == 2
    assert named(docs, "StatefulSet", "worker")["spec"]["replicas"] == 1
    assert named(docs, "Deployment", "web")["spec"]["replicas"] == 1
    assert named(docs, "Deployment", "cube")["spec"]["replicas"] == 1
    assert named(docs, "Deployment", "otel-collector")["spec"]["replicas"] == 2
    chi = named(docs, "ClickHouseInstallation", "gitai")["spec"]["configuration"][
        "clusters"
    ][0]["layout"]
    assert (chi["shardsCount"], chi["replicasCount"]) == (1, 1)
    for target in ("api", "otel-collector"):
        pdb = named(docs, "PodDisruptionBudget", target)
        assert pdb["spec"]["minAvailable"] == 1


def test_api_and_worker_shape():  # OPS-006; NFR-017 and REC-008: the worker's CPU and memory limits (the reconciliation sandbox runs in its pod)
    docs = render()
    api, worker = app_pods(docs)
    c = api["spec"]["template"]["spec"]["containers"][0]
    assert c["command"] == ["node", "server/packages/api/dist/main.js", "serve"]
    assert (
        c["readinessProbe"]["httpGet"]["path"] == "/readyz"
        and c["livenessProbe"]["httpGet"]["path"] == "/healthz"
    )
    assert c["resources"] == {
        "requests": {"cpu": "500m", "memory": "1Gi"},
        "limits": {"cpu": "2", "memory": "2Gi"},
    }
    w = worker["spec"]["template"]["spec"]["containers"][0]
    assert w["resources"] == {
        "requests": {"cpu": "1", "memory": "2Gi", "ephemeral-storage": "50Gi"},
        "limits": {"cpu": "4", "memory": "8Gi", "ephemeral-storage": "52Gi"},
    }
    claim = worker["spec"]["volumeClaimTemplates"][0]
    assert claim["spec"]["resources"]["requests"]["storage"] == "512Gi"
    assert any(
        m["mountPath"] == env_of(w)["MIRROR_ROOT"]["value"] for m in w["volumeMounts"]
    )


def test_worker_sandboxes_home_and_tmp_are_per_pod_emptydirs():  # T33-q1, T49 (test_worker_sandbox_dir_writable), T42F1 item 1
    """T33 clones into /var/lib/gitai/sandboxes and runs git and git-ai with HOME=/home/gitai: both must be writable with a
    read-only root file system, and the sandbox directory is per pod (an emptyDir, never a shared RWX claim)."""
    for values in (STAGING, LOCAL):
        worker = named(render(values=values), "StatefulSet", "worker")
        spec = worker["spec"]["template"]["spec"]
        c = spec["containers"][0]
        assert c["securityContext"]["readOnlyRootFilesystem"] is True
        assert (
            spec["securityContext"]["fsGroup"] == 10001
        )  # makes the emptyDirs usable by uid 10001
        volumes = {v["name"]: v for v in spec["volumes"]}
        mounts = {m["mountPath"]: m for m in c["volumeMounts"]}
        for path in ("/var/lib/gitai/sandboxes", "/home/gitai", "/tmp"):
            assert path in mounts and not mounts[path].get("readOnly"), path
            volume = volumes[mounts[path]["name"]]
            assert "emptyDir" in volume, f"{path} must be a per-pod emptyDir"
        sandboxes = volumes[mounts["/var/lib/gitai/sandboxes"]["name"]]["emptyDir"]
        assert re.fullmatch(r"\d+(Mi|Gi)", sandboxes["sizeLimit"]), sandboxes
        assert env_of(c).get("HOME", {"value": "/home/gitai"})["value"] == "/home/gitai"
        # the three volumes are distinct, so cleaning one never touches another
        assert (
            len(
                {
                    mounts[p]["name"]
                    for p in ("/var/lib/gitai/sandboxes", "/home/gitai", "/tmp")
                }
            )
            == 3
        )
        # the claim templates hold only the mirror disk
        assert [
            v["metadata"]["name"] for v in worker["spec"]["volumeClaimTemplates"]
        ] == ["mirrors"]


def test_termination_grace_periods():  # the worker drains jobs for 60 s on SIGTERM (T05), so the pod needs more than that
    docs = render()
    api, worker = app_pods(docs)
    assert pod_spec(worker)["terminationGracePeriodSeconds"] == 75
    assert pod_spec(worker)["terminationGracePeriodSeconds"] > 60
    assert pod_spec(api)["terminationGracePeriodSeconds"] == 30


def test_server_commands():  # 09 section 1 (one image, two commands), TS13; GITAI_BIN from 09 section 7
    docs = render()
    api, worker = app_pods(docs)
    migrate = named(docs, "Job", "migrate")
    assert pod_spec(api)["containers"][0]["command"] == [
        "node",
        "server/packages/api/dist/main.js",
        "serve",
    ]
    assert pod_spec(migrate)["containers"][0]["command"] == [
        "node",
        "server/packages/api/dist/main.js",
        "migrate",
    ]
    assert pod_spec(worker)["containers"][0]["command"] == [
        "node",
        "server/packages/worker/dist/main.js",
    ]
    envs = {
        d["metadata"]["name"]: env_of(pod_spec(d)["containers"][0])
        for d in (api, worker, migrate)
    }
    assert envs["worker"]["GITAI_BIN"]["value"] == "/usr/local/bin/git-ai"
    assert "GITAI_BIN" not in envs["api"]
    for name, env in envs.items():
        assert env["NODE_ENV"]["value"] == "production", name


def test_node_options_placeholders():  # TS13 item 1; heap about 75 percent of the limit, T44 tunes the values
    docs = render()
    api, worker = app_pods(docs)
    migrate = named(docs, "Job", "migrate")
    want = {
        "api": 1536,
        "worker": 6144,
        "migrate": 1536,
    }  # 75 percent of 2Gi and 8Gi, in MiB
    for d in (api, worker, migrate):
        name = d["metadata"]["name"]
        opts = env_of(pod_spec(d)["containers"][0])["NODE_OPTIONS"]["value"].split()
        # setting NODE_OPTIONS replaces the image's value, so the warning filter is repeated
        assert "--disable-warning=UNDICI-EHPA" in opts, name
        assert f"--max-old-space-size={want[name]}" in opts, name


def test_worker_ephemeral_storage_covers_the_sandbox_emptydir():  # T42F1 review item 3
    """The sandbox emptyDir's sizeLimit evicts the pod; the container's ephemeral-storage request equals it and the limit also
    covers /home/gitai (256Mi) and /tmp, so the scheduler places the pod on a node with the disk."""

    def mi(q: str) -> int:
        n, unit = re.fullmatch(r"(\d+)(Mi|Gi)", q).groups()
        return int(n) * (1024 if unit == "Gi" else 1)

    for values in (STAGING, LOCAL):
        pod = pod_spec(named(render(values=values), "StatefulSet", "worker"))
        c = pod["containers"][0]
        limit = next(v for v in pod["volumes"] if v["name"] == "sandboxes")["emptyDir"][
            "sizeLimit"
        ]
        assert mi(c["resources"]["requests"]["ephemeral-storage"]) == mi(limit)
        assert mi(c["resources"]["limits"]["ephemeral-storage"]) >= mi(limit) + 256


def test_backup_user_and_secret_only_when_credentials_ready():  # T42F1 review item 1
    """ClickHouse must start without clickhouse-backup-password while backups are off: the gitai_backup user, its secretKeyRef
    and the secret entry of gitai-kv-clickhouse exist only with backup.credentialsReady."""
    off = render("--set", "backup.credentialsReady=false")
    assert "gitai_backup" not in chi_users(off)
    assert "clickhouse-backup-password" not in json.dumps(
        named(off, "ClickHouseInstallation", "gitai")
    )
    assert spc_objects(
        named(off, "SecretProviderClass", "gitai-kv-clickhouse")
    ) == CH_SECRETS - {"clickhouse-backup-password"}
    on = render("--set", "backup.credentialsReady=true")
    assert "gitai_backup" in chi_users(on)
    assert (
        spc_objects(named(on, "SecretProviderClass", "gitai-kv-clickhouse"))
        == CH_SECRETS
    )
    local = render(values=LOCAL)  # no workload identity: the backup stays off
    assert "gitai_backup" not in chi_users(local)


def test_extra_ca_certs_off_by_default_and_mounted_when_set():  # T49-q1 decision, T42F1 item 2
    """NODE_EXTRA_CA_CERTS lets api and worker trust a private CA (the kind mock-entra issuer over https). Off by default; when
    set, the CA file is mounted read-only from a ConfigMap or a Secret; APP_ENV stays prod."""
    for values in (STAGING, LOCAL):
        for pod in app_pods(render(values=values)):
            c = pod_spec(pod)["containers"][0]
            assert "NODE_EXTRA_CA_CERTS" not in env_of(c), pod["metadata"]["name"]
            assert not any("extra-ca" in v["name"] for v in pod_spec(pod)["volumes"])
    for source, name, ref in (
        ("configMapName", "gitai-extra-ca", "configMap"),
        ("secretName", "gitai-extra-ca-s", "secret"),
    ):
        docs = render(
            "--set",
            f"extraCaCerts.{source}={name}",
            "--set",
            "extraCaCerts.key=root.pem",
        )
        for pod in app_pods(docs):
            spec = pod_spec(pod)
            c = spec["containers"][0]
            env = env_of(c)
            path = env["NODE_EXTRA_CA_CERTS"]["value"]
            assert path.endswith("/root.pem") and env["APP_ENV"]["value"] == "prod"
            mount = next(
                m for m in c["volumeMounts"] if path.startswith(m["mountPath"] + "/")
            )
            assert mount["readOnly"] is True
            volume = next(v for v in spec["volumes"] if v["name"] == mount["name"])
            assert volume[ref]["name" if ref == "configMap" else "secretName"] == name
            assert volume[ref]["items"] == [{"key": "root.pem", "path": "root.pem"}]
        migrate = pod_spec(named(docs, "Job", "migrate"))
        assert "NODE_EXTRA_CA_CERTS" not in env_of(
            migrate["containers"][0]
        )  # the Job does no OIDC
    both = subprocess.run(
        [
            "helm",
            "template",
            "gitai",
            str(CHART),
            "-n",
            "gitai",
            *STAGING,
            "--set",
            "extraCaCerts.configMapName=a",
            "--set",
            "extraCaCerts.secretName=b",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert both.returncode != 0 and "extraCaCerts" in both.stderr
    refused = subprocess.run(
        [
            "helm",
            "template",
            "gitai",
            str(CHART),
            "-n",
            "gitai",
            *STAGING,
            "--set",
            "env.NODE_EXTRA_CA_CERTS=/x",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert refused.returncode != 0 and "NODE_EXTRA_CA_CERTS" in refused.stderr


def test_server_pods_non_root_read_only():  # TS9, TS13 item 1: uid 10001 (server/Dockerfile), read-only root, writable /tmp
    docs = render()
    for d in (*app_pods(docs), named(docs, "Job", "migrate")):
        name = d["metadata"]["name"]
        spec = pod_spec(d)
        c = spec["containers"][0]
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] is True and sc["runAsUser"] == 10001, name
        assert sc["readOnlyRootFilesystem"] is True, name
        assert sc["allowPrivilegeEscalation"] is False, name
        assert sc["capabilities"] == {"drop": ["ALL"]}, name
        assert spec["securityContext"]["fsGroup"] == 10001, (
            name
        )  # the mirror disk must be writable by 10001
        assert {"name": "tmp", "mountPath": "/tmp"} in c["volumeMounts"], name
        assert any(
            v["name"] == "tmp" and v["emptyDir"] == {} for v in spec["volumes"]
        ), name


def test_api_runs_on_api_pool():  # 09 section 10 G37
    spec = pod_spec(named(render(), "Deployment", "api"))
    assert spec["nodeSelector"] == {"pool": "api"}
    assert {
        "key": "gitai/api",
        "operator": "Equal",
        "value": "true",
        "effect": "NoSchedule",
    } in spec["tolerations"]
    worker = pod_spec(named(render(), "StatefulSet", "worker"))
    assert "pool" not in worker.get("nodeSelector", {}) and not any(
        t.get("key") == "gitai/api" for t in worker.get("tolerations", [])
    )


# ---- environment (IDN-012, PLT-010) -----------------------------------------------------------------------------------
def test_prod_env():
    docs = render()
    for d in app_pods(docs) + [named(docs, "Job", "migrate")]:
        for c in containers(d):
            env = env_of(c)
            if c["name"].startswith("wait"):
                continue
            assert env["APP_ENV"]["value"] == "prod"
            assert (
                "DEV_AUTH" not in env
                and "TEST_CLOCK_ENABLED" not in env
                and "NEXT_PUBLIC_DEV_AUTH" not in env
            )
    api = env_of(app_pods(docs)[0]["spec"]["template"]["spec"]["containers"][0])
    worker = env_of(app_pods(docs)[1]["spec"]["template"]["spec"]["containers"][0])
    assert api["GITHUB_APP_PRIVATE_KEY_PATH"]["value"] == "/secrets/github-app.pem"
    assert api["OTEL_JWT_PRIVATE_KEY_PATH"]["value"] == "/secrets/otel-jwt.pem"
    assert (
        api["OTEL_COLLECTOR_URL"]["value"] == "http://otel-collector:4318"
    )  # 09 section 10 G36 item 19
    for k in (
        "BLOB_CONTAINER_RAW",
        "BLOB_CONTAINER_CAS",
        "BLOB_CONTAINER_BACKUPS",
        "BLOB_CONTAINER_CACHE",
        "BLOB_CONTAINER_DOWNLOADS",
    ):
        assert api[k]["value"] == k.split("_")[-1].lower()
    assert (
        api["BLOB_ACCOUNT_URL"]["value"].startswith("https://")
        and "BLOB_CONNECTION_STRING" not in api
    )
    assert (
        api["GITAI_PINNED_VERSION"]["value"]
        and api["CLICKHOUSE_PG_USER"]["value"] == "gitai_dict"
    )
    assert (
        api["CLICKHOUSE_USER"]["value"] == "gitai"
        and worker["CLICKHOUSE_USER"]["value"] == "gitai_worker"
    )
    assert (
        api["CLICKHOUSE_PASSWORD"]["valueFrom"]["secretKeyRef"]["key"]
        == "clickhouse-password"
    )
    assert (
        worker["CLICKHOUSE_PASSWORD"]["valueFrom"]["secretKeyRef"]["key"]
        == "clickhouse-worker-password"
    )
    assert api["DATABASE_URL"]["valueFrom"]["secretKeyRef"]["key"] == "database-url"
    assert (
        api["SECRETS_ENCRYPTION_KEY"]["valueFrom"]["secretKeyRef"]["name"]
        == "gitai-secrets"
    )


@pytest.mark.parametrize(
    "name",
    ["DEV_AUTH", "TEST_CLOCK_ENABLED", "APP_ENV", "CLICKHOUSE_USER", "DATABASE_URL"],
)
def test_reserved_env_rejected(name):
    run = subprocess.run(
        [
            "helm",
            "template",
            "gitai",
            str(CHART),
            "-n",
            "gitai",
            *STAGING,
            "--set-string",
            f"env.{name}=1",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert run.returncode != 0 and name in run.stderr


# ---- identities and secret provider (NFR-025, NFR-026) ----------------------------------------------------------------
def test_service_accounts_match_the_federated_credentials():  # OPS-006 (workload identity)
    docs = render()
    inventory = json.loads(INVENTORY.read_text())
    subjects = {
        r["settings"]["properties.subject"]
        for r in inventory["resources"]
        if "properties.subject" in r.get("settings", {})
    }
    for sa in (
        "gitai-api",
        "gitai-worker",
        "gitai-web",
        "gitai-cube",
        "gitai-otel",
        "clickhouse-backup",
        "gitai-migrate",
        "gitai-clickhouse",
    ):
        doc = named(docs, "ServiceAccount", sa)
        assert doc["metadata"]["annotations"]["azure.workload.identity/client-id"]
        assert f"system:serviceaccount:gitai:{sa}" in subjects, sa
    for d in pods(docs):
        if d["metadata"]["name"] in {
            "api",
            "worker",
            "web",
            "cube",
            "otel-collector",
            "migrate",
        }:
            labels = d["spec"]["template"]["metadata"]["labels"]
            assert labels["azure.workload.identity/use"] == "true", d["metadata"][
                "name"
            ]


def spc_entries(spc: dict) -> list[dict]:
    return [
        yaml.safe_load(x)
        for x in yaml.safe_load(spc["spec"]["parameters"]["objects"])["array"]
    ]


def spc_objects(spc: dict) -> set[str]:
    return {e["objectName"] for e in spc_entries(spc)}


def test_secret_provider():  # OPS-006 (Key Vault CSI secrets), NFR-025, NFR-026
    docs = render()
    kv = named(docs, "SecretProviderClass", "gitai-kv")
    kvm = named(docs, "SecretProviderClass", "gitai-kv-migrate")
    assert spc_objects(kv) == KV_SECRETS - MIGRATE_ONLY
    # every secret, G50 item 1, except tls-cert, which feeds only gitai-tls through gitai-kv (T42-R2)
    assert spc_objects(kvm) == KV_SECRETS - {"tls-cert"}
    assert kv["spec"]["parameters"]["clientID"] != kvm["spec"]["parameters"]["clientID"]
    synced = {s["secretName"] for s in kv["spec"]["secretObjects"]}
    assert synced == {"gitai-secrets", "gitai-tls"}
    ch = named(
        docs, "SecretProviderClass", "gitai-kv-clickhouse"
    )  # 09 section 10 G51 item 1
    assert spc_objects(ch) == CH_SECRETS
    assert [x["secretName"] for x in ch["spec"]["secretObjects"]] == [
        "gitai-clickhouse-users"
    ]
    assert {
        x["objectName"] for x in ch["spec"]["secretObjects"][0]["data"]
    } == CH_SECRETS
    assert [s["secretName"] for s in kvm["spec"]["secretObjects"]] == [
        "gitai-migrate-secrets"
    ]
    # files at the documented paths
    api = named(docs, "Deployment", "api")
    assert any(
        m["mountPath"] == "/secrets"
        for m in api["spec"]["template"]["spec"]["containers"][0]["volumeMounts"]
    )
    aliases = {e.get("objectAlias") for e in spc_entries(kv)}
    assert {"github-app.pem", "otel-jwt.pem"} <= aliases


def test_migrate_url_job_only():  # NFR-026 AC4
    docs = render()
    hits = []
    for d in pods(docs):
        text = json.dumps(pod_spec(d))
        if (
            "MIGRATE_DATABASE_URL" in text
            or "gitai-migrate-secrets" in text
            or "gitai-kv-migrate" in text
        ):
            hits.append((d["kind"], d["metadata"]["name"]))
    assert hits == [("Job", "migrate")]
    job = named(docs, "Job", "migrate")
    env = env_of(job["spec"]["template"]["spec"]["containers"][0])
    assert env["MIGRATE_DATABASE_URL"]["valueFrom"]["secretKeyRef"] == {
        "name": "gitai-migrate-secrets",
        "key": "migrate-database-url",
    }
    # all its secret env vars come from gitai-migrate-secrets (G50 item 1), with the admin ClickHouse login (G50 item 2)
    for name, e in env.items():
        if "valueFrom" in e:
            assert e["valueFrom"]["secretKeyRef"]["name"] == "gitai-migrate-secrets", (
                name
            )
    assert env["CLICKHOUSE_USER"]["value"] == "gitai_admin"
    assert (
        env["CLICKHOUSE_PASSWORD"]["valueFrom"]["secretKeyRef"]["key"]
        == "clickhouse-admin-password"
    )
    assert env["CLICKHOUSE_PG_USER"]["value"] == "gitai_dict"
    assert pod_spec(job)["serviceAccountName"] == "gitai-migrate"
    assert job["metadata"]["annotations"]["helm.sh/hook"] == "pre-install,pre-upgrade"


def test_first_install_without_migrate():  # 09 section 10 G50 item 3
    docs = render("--set", "migrate.enabled=false")
    assert not of_kind(docs, "Job")
    named(docs, "ClickHouseInstallation", "gitai")


# ---- ClickHouse (OTL-010, 09 section 10 G50 item 2) ----------------------------------------------------------------
def chi_users(docs) -> dict[str, dict]:
    users: dict[str, dict] = {}
    for key, value in named(docs, "ClickHouseInstallation", "gitai")["spec"][
        "configuration"
    ]["users"].items():
        user, _, setting = key.partition("/")
        users.setdefault(user, {})[setting] = value
    return users


def test_clickhouse_users():
    docs = render()
    users = chi_users(docs)
    assert set(users) == {
        "gitai_admin",
        "gitai",
        "gitai_worker",
        "gitai_collector",
        "cube_ro",
        "gitai_backup",
    }
    pw = {
        "gitai_admin": "clickhouse-admin-password",
        "gitai": "clickhouse-password",
        "gitai_worker": "clickhouse-worker-password",
        "gitai_collector": "clickhouse-collector-password",
        "cube_ro": "clickhouse-cube-password",
        "gitai_backup": "clickhouse-backup-password",
    }
    for name, u in users.items():
        ref = u["password"]["valueFrom"]["secretKeyRef"]
        assert ref == {"name": "gitai-clickhouse-users", "key": pw[name]}, (
            name
        )  # G51 item 1
        queries = u.get("grants/query", [])
        assert not any(re.fullmatch(r"GRANT\s+\w+", q.strip()) for q in queries), (
            f"{name} holds a role"
        )
    assert (
        users["gitai_admin"]["access_management"] == 1
        and "grants/query" not in users["gitai_admin"]
    )
    quarantine = {
        n
        for n, u in users.items()
        if any("otel_quarantine" in q for q in u.get("grants/query", []))
    }
    assert quarantine == {
        "gitai_worker",
        "gitai_collector",
        "gitai_backup",
    }  # OTL-010, CHU1, T43-q1
    assert users["gitai_collector"]["grants/query"] == [
        "GRANT INSERT ON gitai_landing.*",
        "GRANT INSERT ON otel_quarantine.*",
    ]  # write-only: no SELECT, no ALTER, nothing on gitai.*
    assert users["cube_ro"]["grants/query"] == ["GRANT SELECT ON gitai.*"]
    # api and worker: the grants `api migrate` gives them in compose (core/src/migrate.ts), TS27 item 2: no ALL, no DDL
    rights = "GRANT SELECT, INSERT, ALTER DELETE, ALTER UPDATE, dictGet ON gitai.*"
    assert users["gitai"]["grants/query"] == [rights]
    assert users["gitai_worker"]["grants/query"] == [
        rights,
        "GRANT SELECT, INSERT, ALTER DELETE, ALTER UPDATE ON otel_quarantine.*",
    ]
    # no user but the migrate user may create, drop or truncate; none holds ALL, a wildcard database or GRANT OPTION
    for name, u in users.items():
        for q in u.get("grants/query", []):
            privileges, _, target = q.removeprefix("GRANT ").partition(" ON ")
            assert not re.search(
                r"\b(ALL|DROP|TRUNCATE|CREATE|ALTER TABLE|ACCESS MANAGEMENT|SYSTEM)\b",
                privileges,
                re.IGNORECASE,
            ), (name, q)
            assert "GRANT OPTION" not in q and not target.startswith("*"), (name, q)
    # clickhouse-backup (T43-q1): freezes the three databases, reads metadata, writes nothing
    assert users["gitai_backup"]["grants/query"] == [
        "GRANT SELECT, ALTER FREEZE PARTITION ON gitai.*",
        "GRANT SELECT, ALTER FREEZE PARTITION ON gitai_landing.*",
        "GRANT SELECT, ALTER FREEZE PARTITION ON otel_quarantine.*",
        "GRANT SELECT ON system.*",
    ]
    profile = named(docs, "ClickHouseInstallation", "gitai")["spec"]["configuration"][
        "profiles"
    ]
    assert profile["default/async_insert"] == 1


def test_clickhouse_admin_referenced_only_by_migrate():  # 09 section 10 G51 item 4
    docs = render()
    for d in pods(docs):
        text = json.dumps(pod_spec(d))
        uses = "gitai_admin" in text or "clickhouse-admin-password" in text
        assert uses == (d["metadata"]["name"] == "migrate"), d["metadata"]["name"]
    for chi in of_kind(docs, "ClickHouseInstallation"):
        pod = chi["spec"]["templates"]["podTemplates"][0]["spec"]
        assert "gitai_admin" not in json.dumps(
            pod
        ) and "clickhouse-admin-password" not in json.dumps(pod)
    holders = {
        d["metadata"]["name"]
        for d in of_kind(docs, "SecretProviderClass")
        if "clickhouse-admin-password" in d["spec"]["parameters"]["objects"]
    }
    assert holders == {"gitai-kv-clickhouse", "gitai-kv-migrate"}


def test_clickhouse_pod_mounts_its_passwords():  # 09 section 10 G51 item 1
    docs = render()
    pod = named(docs, "ClickHouseInstallation", "gitai")["spec"]["templates"][
        "podTemplates"
    ][0]
    spec, meta = pod["spec"], pod["metadata"]
    assert spec["serviceAccountName"] == "gitai-clickhouse"
    assert meta["labels"]["azure.workload.identity/use"] == "true"
    volumes = {v["name"]: v for v in spec["volumes"]}
    csi = next(v["csi"] for v in volumes.values() if "csi" in v)
    assert csi["volumeAttributes"]["secretProviderClass"] == "gitai-kv-clickhouse"
    assert any(m["name"] in volumes for m in spec["containers"][0]["volumeMounts"])
    local = named(render(values=LOCAL), "ClickHouseInstallation", "gitai")["spec"][
        "templates"
    ]["podTemplates"][0]
    assert "csi" not in json.dumps(
        local["spec"].get("volumes", [])
    )  # local: the Secret is made by kind:up


def test_clickhouse_placement_and_storage():  # OPS-006 (ClickHouse on the operator, single node, its own pool and disk)
    docs = render()
    chi = named(docs, "ClickHouseInstallation", "gitai")["spec"]
    pod = chi["templates"]["podTemplates"][0]["spec"]
    assert pod["nodeSelector"] == {"pool": "clickhouse"}
    assert {
        "key": "dedicated",
        "operator": "Equal",
        "value": "clickhouse",
        "effect": "NoSchedule",
    } in pod["tolerations"]
    claim = chi["templates"]["volumeClaimTemplates"][0]
    assert (
        claim["name"].startswith("data-clickhouse")
        and claim["spec"]["storageClassName"] == "managed-csi-premium-zrs"
    )
    assert claim["spec"]["resources"]["requests"]["storage"] == "1Ti"
    sc = named(docs, "StorageClass", "managed-csi-premium-zrs")
    assert (
        sc["parameters"]["skuName"] == "Premium_ZRS"
        and sc["allowVolumeExpansion"] is True
    )
    assert (
        named(docs, "VolumeSnapshotClass", "csi-azuredisk-vsc")["driver"]
        == "disk.csi.azure.com"
    )
    assert named(docs, "ServiceAccount", "clickhouse-backup")


# ---- network (NFR-018) --------------------------------------------------------------------------------------------------
# One row per line of the "Who talks to whom" table (T42), as policy names. Extra rows the chart needs are listed below.
ROWS = [
    "agc-api", "agc-web", "web-api", "api-postgres", "api-blob", "api-clickhouse", "api-cube", "api-internet",
    "worker-postgres", "worker-blob", "worker-clickhouse", "worker-api", "worker-internet", "cube-clickhouse",
    "otel-collector-clickhouse", "otel-collector-api", "api-otel-collector", "clickhouse-postgres",
    "clickhouse-backup-blob", "dns",
]  # fmt: skip
EXTRA_ROWS = [
    "cube-api",
    "operator-clickhouse",
    "operator-apiserver",
    "migrate-postgres",
    "migrate-clickhouse",
    "bi-cube",
]


def test_network_policies():
    docs = render()
    policies = {p["metadata"]["name"]: p for p in of_kind(docs, "NetworkPolicy")}
    deny = policies["default-deny"]
    assert deny["spec"]["podSelector"] == {} and set(deny["spec"]["policyTypes"]) == {
        "Ingress",
        "Egress",
    }
    assert "ingress" not in deny["spec"] and "egress" not in deny["spec"]
    for row in ROWS + EXTRA_ROWS:
        assert any(
            n == f"allow-{row}" or n.startswith(f"allow-{row}-") for n in policies
        ), row
    assert (
        "allow-agc-otel-collector-ingress" not in policies
    )  # proxy mode: AGC has no route to the collector
    for name in policies:
        assert name == "default-deny" or name.startswith("allow-"), name


def test_egress_is_443_or_in_cluster():  # NFR-018; NFR-017 and REC-008: worker egress is 443 only, plus the api and the stores
    docs = render()
    for p in of_kind(docs, "NetworkPolicy"):
        for rule in p["spec"].get("egress", []):
            for to in rule.get("to", []):
                block = to.get("ipBlock")
                if block and block["cidr"] == "0.0.0.0/0":
                    assert {x["port"] for x in rule["ports"]} <= {443, 587}, p[
                        "metadata"
                    ]["name"]
    # only api pods may send mail (the firewall allows smtp.azurecomm.net from aks-api only)
    smtp = [
        p["metadata"]["name"]
        for p in of_kind(docs, "NetworkPolicy")
        if any(
            x["port"] == 587
            for r in p["spec"].get("egress", [])
            for x in r.get("ports", [])
        )
    ]
    assert smtp == ["allow-api-internet-egress"]
    worker = named(docs, "NetworkPolicy", "allow-worker-internet-egress")
    assert {x["port"] for r in worker["spec"]["egress"] for x in r["ports"]} == {443}


def test_cube_single_node_cache_and_queue_driver():  # T49 follow-up (Cube never ready on kind), T42F1 item 3
    """Cube in production mode defaults to Cube Store and fails readiness without CUBEJS_CUBESTORE_HOST. The chart runs one
    Cube replica and no Cube Store, so the in-memory driver is set; with more than one replica it would split the queue."""
    for values in (STAGING, LOCAL):
        cube = named(render(values=values), "Deployment", "cube")
        env = env_of(cube["spec"]["template"]["spec"]["containers"][0])
        assert env["CUBEJS_CACHE_AND_QUEUE_DRIVER"]["value"] == "memory"
        assert env["CUBEJS_DEV_MODE"]["value"] == "false"
    out = subprocess.run(
        [
            "helm",
            "template",
            "gitai",
            str(CHART),
            "-n",
            "gitai",
            *STAGING,
            "--set",
            "cube.replicas=2",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert out.returncode != 0 and "cube.replicas" in out.stderr
    # an explicit Cube Store host (the production alternative) replaces the memory driver
    store = named(
        render(
            "--set",
            "cube.cacheAndQueueDriver=cubestore",
            "--set",
            "cube.cubestore.host=cubestore",
            "--set",
            "cube.replicas=2",
        ),
        "Deployment",
        "cube",
    )
    env = env_of(store["spec"]["template"]["spec"]["containers"][0])
    assert env["CUBEJS_CACHE_AND_QUEUE_DRIVER"]["value"] == "cubestore"
    assert env["CUBEJS_CUBESTORE_HOST"]["value"] == "cubestore"


def test_cube_sql_api_internal_only():  # 09 section 10 G40, DSH-033
    docs = render()
    svc = named(docs, "Service", "cube-sql")
    assert svc["spec"]["type"] == "LoadBalancer"
    assert (
        svc["metadata"]["annotations"][
            "service.beta.kubernetes.io/azure-load-balancer-internal"
        ]
        == "true"
    )
    assert [p["port"] for p in svc["spec"]["ports"]] == [15432]
    for r in of_kind(docs, "HTTPRoute"):
        assert "cube" not in json.dumps(r["spec"]) and "15432" not in json.dumps(
            r["spec"]
        )
    bi = named(docs, "NetworkPolicy", "allow-bi-cube-ingress")
    assert bi["spec"]["ingress"][0]["from"] == [
        {"ipBlock": {"cidr": "198.51.100.0/24"}}
    ]
    off = render("--set", "cube.sqlApi.enabled=false")
    assert not [
        d for d in of_kind(off, "Service") if d["metadata"]["name"] == "cube-sql"
    ]


# ---- images (OPS-002) ----------------------------------------------------------------------------------------------------
def test_images_from_acr():
    docs = render()
    registry = yaml.safe_load((CHART / "values-staging.yaml").read_text())["image"][
        "registry"
    ]
    imgs = [c["image"] for d in pods(docs) for c in containers(d)]
    chi = named(docs, "ClickHouseInstallation", "gitai")["spec"]["templates"][
        "podTemplates"
    ][0]["spec"]["containers"]
    imgs += [c["image"] for c in chi]
    assert imgs and all(i.startswith(registry + "/") for i in imgs), imgs
    # one server image for the api, the worker and the migrate Job (09 section 1, TS13, TS15 item 1)
    for d in (*app_pods(docs), named(docs, "Job", "migrate")):
        assert pod_spec(d)["containers"][0]["image"] == f"{registry}/gitai-server:0.1.0"
    assert not any(
        i.endswith(":latest") or ":" not in i.rsplit("/", 1)[-1] for i in imgs
    ), imgs


def test_chart_dependency_pinned():
    chart = yaml.safe_load((CHART / "Chart.yaml").read_text())
    dep = chart["dependencies"][0]
    assert dep["name"] == "altinity-clickhouse-operator" and re.fullmatch(
        r"0\.24\.\d+", dep["version"]
    )


# ---- local profile (09 section 10 G38 item 7) ---------------------------------------------------------------------------
def test_local_profile():
    docs = render(values=LOCAL)
    assert not of_kind(docs, "SecretProviderClass")
    assert named(docs, "Gateway", "gitai")["spec"]["gatewayClassName"] == "envoy"
    assert not of_kind(docs, "WebApplicationFirewallPolicy")
    for d in pods(docs):
        assert "azure.workload.identity/use" not in d["spec"]["template"][
            "metadata"
        ].get("labels", {})
    api = env_of(app_pods(docs)[0]["spec"]["template"]["spec"]["containers"][0])
    assert (
        "BLOB_ACCOUNT_URL" not in api
        and api["BLOB_CONNECTION_STRING"]["valueFrom"]["secretKeyRef"]["name"]
        == "gitai-secrets"
    )
    assert api["APP_ENV"]["value"] == "prod" and "DEV_AUTH" not in api
    assert api["HTTPS_PROXY"]["value"].startswith("http://")
    claim = named(docs, "StatefulSet", "worker")["spec"]["volumeClaimTemplates"][0]
    assert claim["spec"]["storageClassName"] == "standard"
    assert not of_kind(docs, "StorageClass")
    assert all(
        i.startswith("localhost:5001/")
        for d in pods(docs)
        for c in containers(d)
        for i in [c["image"]]
    )
