"""Checks on the backup templates of the gitai chart (T43; 09 section 10 A6, G38, TS27).

Every test renders with `helm template`; nothing here needs a cluster or Azure. Requirement ids: NFR-010 (hourly
backups, RTO), NFR-011 (ClickHouse backups and disk snapshots), OPS-008 and OPS-009 (alerts on failed Jobs need
Jobs that exit non-zero and a success marker).
"""

import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

CHART = Path(__file__).resolve().parents[1] / "gitai"
STAGING = ["-f", str(CHART / "values-staging.yaml")]
CRONJOBS = {
    "clickhouse-backup-full": "0 1 * * *",
    "clickhouse-backup-incremental": "5 * * * *",
    "clickhouse-snapshot": "0 */6 * * *",
}


def helm(*args: str) -> str:
    out = subprocess.run(["helm", *args], capture_output=True, text=True, check=False)
    assert out.returncode == 0, f"helm {' '.join(args)}\n{out.stderr}"
    return out.stdout


@pytest.fixture(scope="session", autouse=True)
def chart_dependencies():
    assert shutil.which("helm"), "helm 3.16 is required (09 section 1)"
    helm("repo", "add", "altinity", "https://helm.altinity.com", "--force-update")
    helm("dependency", "build", str(CHART))


def render(*args: str) -> list[dict]:
    text = helm("template", "gitai", str(CHART), "-n", "gitai", *STAGING, *args)
    return [d for d in yaml.safe_load_all(text) if d]


def of_kind(docs, kind: str) -> list[dict]:
    return [d for d in docs if d["kind"] == kind]


def named(docs, kind: str, name: str) -> dict:
    found = [d for d in of_kind(docs, kind) if d["metadata"]["name"] == name]
    assert len(found) == 1, f"{kind}/{name}: {len(found)} found"
    return found[0]


def pod(doc: dict) -> dict:
    return doc["spec"]["jobTemplate"]["spec"]["template"]["spec"]


def containers(doc: dict) -> list[dict]:
    spec = pod(doc)
    return [*spec.get("initContainers", []), *spec["containers"]]


def config_yml(docs) -> dict:
    config = named(docs, "ConfigMap", "clickhouse-backup-config")
    return yaml.safe_load(config["data"]["config.yml"])


def test_backup_cronjobs_NFR_011():
    """NFR-011: three CronJobs with the contract's schedules, Forbid, backoffLimit 2."""
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    jobs = {d["metadata"]["name"]: d for d in of_kind(docs, "CronJob")}
    assert {name: jobs[name]["spec"]["schedule"] for name in CRONJOBS} == CRONJOBS
    for name in CRONJOBS:
        spec = jobs[name]["spec"]
        assert spec["concurrencyPolicy"] == "Forbid", name
        assert spec["jobTemplate"]["spec"]["backoffLimit"] == 2, name
        assert pod(jobs[name])["restartPolicy"] == "Never", name


def test_nothing_rendered_when_disabled_NFR_011():
    docs = render("--set", "backup.enabled=false")
    assert not [
        d for d in of_kind(docs, "CronJob") if d["metadata"]["name"] in CRONJOBS
    ]
    for kind in ("ConfigMap", "Role", "RoleBinding", "NetworkPolicy"):
        # allow-clickhouse-backup-blob-egress is T42's row of the NetworkPolicy table and is always rendered
        left = [
            d["metadata"]["name"]
            for d in of_kind(docs, kind)
            if (
                "backup" in d["metadata"]["name"] or "snapshot" in d["metadata"]["name"]
            )
            and d["metadata"]["name"] != "allow-clickhouse-backup-blob-egress"
        ]
        assert not left, f"{kind} {left} rendered with backup.enabled=false"
    assert "clickhouse-snapshot" not in [
        d["metadata"]["name"] for d in of_kind(docs, "ServiceAccount")
    ]


def test_backup_config_NFR_010():
    """NFR-010: azblob, container backups, path clickhouse, managed identity, 175 remote copies (7 fulls plus 7 days hourly), local copies deleted after upload."""
    config = config_yml(
        render("--set", "backup.enabled=true", "--set", "backup.credentialsReady=true")
    )
    assert config["general"]["remote_storage"] == "azblob"
    assert (
        config["general"]["backups_to_keep_local"] == -1
    )  # delete after create_remote; 0 keeps every local copy
    assert (
        config["general"]["backups_to_keep_remote"] == 175
    )  # 7 fulls plus 7 days of hourly incrementals
    azblob = config["azblob"]
    assert azblob["container"] == "backups"
    assert azblob["path"] == "clickhouse"
    assert azblob["use_managed_identity"] is True
    assert azblob["account_name"] == "stgitaistggast01"
    assert config["clickhouse"]["host"] == "clickhouse-gitai"
    # OTEL1 (_pre_otel1 copies) and the landing and quarantine databases are in scope; system is not
    patterns = config["clickhouse"]["skip_tables"]
    assert "system.*" in patterns
    assert not any(
        p.startswith(("gitai.", "gitai_landing.", "otel_quarantine."))
        and "_pre_otel1" in p
        for p in patterns
    )
    assert not any(
        p in ("gitai.*", "gitai_landing.*", "otel_quarantine.*") for p in patterns
    )
    assert "password" not in config["clickhouse"], (
        "the password comes from the environment, never from the ConfigMap"
    )


def test_backup_jobs_commands_NFR_010():
    """NFR-010: the full job names full-YYYYMMDD, the incremental job diffs from the latest full, both write the marker."""
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    full = " ".join(
        c
        for ctr in containers(named(docs, "CronJob", "clickhouse-backup-full"))
        for c in [*(ctr.get("command") or []), *(ctr.get("args") or [])]
    )
    inc = " ".join(
        c
        for ctr in containers(named(docs, "CronJob", "clickhouse-backup-incremental"))
        for c in [*(ctr.get("command") or []), *(ctr.get("args") or [])]
    )
    assert "create_remote" in full and "full-$(date -u +%Y%m%d)" in full
    assert (
        "create_remote" in inc
        and "--diff-from-remote" in inc
        and "inc-$(date -u +%Y%m%d-%H)" in inc
    )
    for text in (full, inc):
        assert "_last_success.json" in text
        assert "set -e" in text or "set -eu" in text, (
            "a failed step must fail the Job (the failed-Job alert)"
        )
        assert "clickhouse/_last_success.json" in text


def test_marker_comes_after_the_backup_OPS_008():
    """OPS-008: the marker is written by a step that only runs when create_remote succeeded (init container, then main)."""
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    for name in ("clickhouse-backup-full", "clickhouse-backup-incremental"):
        spec = pod(named(docs, "CronJob", name))
        assert [c["name"] for c in spec["initContainers"]] == ["backup"]
        assert [c["name"] for c in spec["containers"]] == ["marker"]
        assert "_last_success.json" in " ".join(spec["containers"][0]["args"])


def test_images_are_pinned_and_from_the_registry_NFR_018():
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    for name in CRONJOBS:
        for ctr in containers(named(docs, "CronJob", name)):
            image = ctr["image"]
            assert image.startswith("acrgitaistggast01.azurecr.io/"), image
            tag = image.rsplit(":", 1)[1]
            assert tag != "latest" and re.fullmatch(r"\d+\.\d+\.\d+", tag), image
    backup = named(docs, "CronJob", "clickhouse-backup-full")
    assert re.search(r"clickhouse-backup:2\.6\.\d+$", containers(backup)[0]["image"])


def test_backup_pods_use_the_backup_identity_OPS_009():
    """The ServiceAccount is T42's `clickhouse-backup` (workload identity); the pod carries the identity label and the app label of the NetworkPolicy."""
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    for name in ("clickhouse-backup-full", "clickhouse-backup-incremental"):
        job = named(docs, "CronJob", name)
        assert pod(job)["serviceAccountName"] == "clickhouse-backup"
        labels = job["spec"]["jobTemplate"]["spec"]["template"]["metadata"]["labels"]
        assert labels["azure.workload.identity/use"] == "true"
        assert labels["app"] == "clickhouse-backup"
        # the data directory is shared with the ClickHouse pod: same node, same claim
        affinity = pod(job)["affinity"]["podAffinity"][
            "requiredDuringSchedulingIgnoredDuringExecution"
        ][0]
        assert affinity["topologyKey"] == "kubernetes.io/hostname"
        assert affinity["labelSelector"]["matchLabels"] == {
            "clickhouse.altinity.com/chi": "gitai"
        }
        claims = [
            v["persistentVolumeClaim"]["claimName"]
            for v in pod(job)["volumes"]
            if "persistentVolumeClaim" in v
        ]
        assert claims == ["data-clickhouse-chi-gitai-main-0-0-0"]


def test_no_secret_values_NFR_025():
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    for name in CRONJOBS:
        for ctr in containers(named(docs, "CronJob", name)):
            for env in ctr.get("env", []):
                assert "value" not in env or not re.search(
                    r"pass|secret|key|token", env["name"], re.IGNORECASE
                ), env
    password = [
        e
        for ctr in containers(named(docs, "CronJob", "clickhouse-backup-full"))
        for e in ctr.get("env", [])
        if e["name"] == "CLICKHOUSE_PASSWORD"
    ]
    assert (
        password
        and password[0]["valueFrom"]["secretKeyRef"]["name"] == "gitai-clickhouse-users"
    )


def test_snapshot_cronjob_NFR_011():
    """NFR-011: ch-YYYYMMDD-HH snapshots of the ClickHouse PVC, newest 8 kept, class csi-azuredisk-vsc, Role limited to volumesnapshots."""
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    job = named(docs, "CronJob", "clickhouse-snapshot")
    text = " ".join(
        c
        for ctr in containers(job)
        for c in [*(ctr.get("command") or []), *(ctr.get("args") or [])]
    )
    assert "ch-$(date -u +%Y%m%d-%H)" in text
    assert "volumeSnapshotClassName: csi-azuredisk-vsc" in text
    assert "persistentVolumeClaimName: data-clickhouse-chi-gitai-main-0-0-0" in text
    assert re.search(r"tail -n \+9|--keep[= ]8", text), "keep the newest 8"
    account = pod(job)["serviceAccountName"]
    assert account == "clickhouse-snapshot"
    role = named(docs, "Role", "clickhouse-snapshot")
    assert role["metadata"]["namespace"] == "gitai"
    rules = role["rules"]
    assert all(
        rule["apiGroups"] == ["snapshot.storage.k8s.io"]
        and rule["resources"] == ["volumesnapshots"]
        for rule in rules
    )
    verbs = {v for rule in rules for v in rule["verbs"]}
    assert verbs == {"get", "list", "watch", "create", "delete"}
    binding = named(docs, "RoleBinding", "clickhouse-snapshot")
    assert binding["subjects"] == [
        {"kind": "ServiceAccount", "name": account, "namespace": "gitai"}
    ]
    assert binding["roleRef"]["name"] == "clickhouse-snapshot"
    assert named(docs, "ServiceAccount", "clickhouse-snapshot")


def test_network_policies_let_the_backup_reach_clickhouse_and_azure_NFR_018():
    """Default deny is on: the backup pod needs ClickHouse (both directions), Entra for the token, and the API server for the snapshot Job."""
    docs = render(
        "--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"
    )
    names = {d["metadata"]["name"] for d in of_kind(docs, "NetworkPolicy")}
    assert {
        "allow-clickhouse-backup-clickhouse-egress",
        "allow-clickhouse-backup-clickhouse-ingress",
        "allow-clickhouse-backup-aad-egress",
        "allow-clickhouse-snapshot-apiserver-egress",
        "allow-clickhouse-drill-ingress",
        "allow-api-clickhouse-drill-egress",
        "allow-clickhouse-drill-postgres-egress",
    } <= names


def test_a_values_override_changes_the_image_tag():
    docs = render(
        "--set",
        "backup.enabled=true",
        "--set",
        "backup.credentialsReady=true",
        "--set",
        "backup.image.tag=2.6.9",
    )
    assert containers(named(docs, "CronJob", "clickhouse-backup-full"))[0][
        "image"
    ].endswith("clickhouse-backup:2.6.9")


def test_local_profile_renders_no_backup_objects_NFR_011():
    """The local profile has no workload identity and no Azure storage: backups there are the compose drill (restore-drill.sh local-backup)."""
    local = ["-f", str(CHART / "values-local.yaml")]
    text = helm("template", "gitai", str(CHART), "-n", "gitai", *local)
    names = [d["metadata"]["name"] for d in yaml.safe_load_all(text) if d]
    assert not [
        n
        for n in names
        if n.startswith(("clickhouse-backup-", "clickhouse-snapshot", "mirror-repack"))
    ]


def test_mirror_repack_never_prunes_T23_R9():
    """T23-R9: a weekly repack of every mirror (repack -d), never gc or prune, on the worker's node and claim; off with backup.mirrorRepack.enabled=false."""
    docs = render()
    job = named(docs, "CronJob", "mirror-repack")
    assert job["spec"]["schedule"] == "0 3 * * 0"
    assert job["spec"]["concurrencyPolicy"] == "Forbid"
    text = " ".join(containers(job)[0]["args"])
    assert "repack -d" in text and "prune" not in text and " gc" not in text
    claims = [
        v["persistentVolumeClaim"]["claimName"]
        for v in pod(job)["volumes"]
        if "persistentVolumeClaim" in v
    ]
    assert claims == ["mirrors-worker-0"]
    affinity = pod(job)["affinity"]["podAffinity"][
        "requiredDuringSchedulingIgnoredDuringExecution"
    ][0]
    assert affinity["labelSelector"]["matchLabels"] == {"app": "worker"}
    off = render("--set", "backup.mirrorRepack.enabled=false")
    assert not [
        d for d in of_kind(off, "CronJob") if d["metadata"]["name"] == "mirror-repack"
    ]


ON = ["--set", "backup.enabled=true", "--set", "backup.credentialsReady=true"]
BACKUP_JOBS = ("clickhouse-backup-full", "clickhouse-backup-incremental")


def script(job, container):
    return " ".join(
        c for ctr in containers(job) if ctr["name"] == container for c in ctr["args"]
    )


def test_nothing_renders_by_default_until_the_credentials_exist_NFR_011():
    """T42's ClickHouse has no gitai_backup user or secret yet: with backup.enabled (the default) and no credentialsReady, no backup object is rendered."""
    # the staging values turn credentialsReady on since T42F1 (user and secret exist), so the "not yet" cases set it off explicitly
    off = ["--set", "backup.credentialsReady=false"]
    for extra in (
        off,
        [*off, "--set", "backup.enabled=true"],
        ["--set", "backup.credentialsReady=true", "--set", "backup.enabled=false"],
    ):
        docs = render(*extra)
        names = [d["metadata"]["name"] for d in docs]
        assert not [
            n for n in names if n in CRONJOBS or n == "clickhouse-backup-config"
        ], extra
        assert "clickhouse-snapshot" not in names
    on = [d["metadata"]["name"] for d in render(*ON)]
    assert set(CRONJOBS) <= set(on)


def test_create_remote_is_in_the_init_container_OPS_008():
    """The marker container runs only if the init container succeeded, so create_remote must be in the init container and never in the marker."""
    docs = render(*ON)
    for name in BACKUP_JOBS:
        job = named(docs, "CronJob", name)
        assert "create_remote" in script(job, "backup")
        assert "create_remote" not in script(job, "marker")
        assert "_last_success.json" in script(job, "marker")
        assert "_last_success.json" not in script(job, "backup")


def test_incremental_skips_broken_and_uploading_fulls_NFR_010():
    docs = render(*ON)
    inc = script(named(docs, "CronJob", "clickhouse-backup-incremental"), "backup")
    assert "tolower($0) !~ /broken/" in inc, "a broken line is never a base"
    assert "grep -qi broken" in inc and "/work/skip" in inc and "exit 0" in inc
    assert 'clickhouse-backup delete local "$name" || true' in inc
    assert "skip" in script(
        named(docs, "CronJob", "clickhouse-backup-incremental"), "marker"
    )
    full = script(named(docs, "CronJob", "clickhouse-backup-full"), "backup")
    assert 'clickhouse-backup delete local "$name" || true' in full
    assert full.index("delete local") < full.index("create_remote")


def test_every_container_has_resources_and_a_security_context_NFR_001():
    docs = render(*ON)
    for name in (*CRONJOBS, "mirror-repack"):
        job = named(docs, "CronJob", name)
        assert job["spec"]["successfulJobsHistoryLimit"] == 3
        assert job["spec"]["failedJobsHistoryLimit"] == 3
        for ctr in containers(job):
            res = ctr["resources"]
            assert set(res["requests"]) == {"cpu", "memory"}, (name, ctr["name"])
            assert set(res["limits"]) >= {"memory"}, (name, ctr["name"])
            sc = ctr["securityContext"]
            assert sc["allowPrivilegeEscalation"] is False
            assert sc["capabilities"] == {"drop": ["ALL"]}
            assert sc["runAsNonRoot"] is True


def test_service_account_token_and_deadlines_NFR_001():
    docs = render(*ON)
    for name in (*BACKUP_JOBS, "mirror-repack"):
        assert (
            pod(named(docs, "CronJob", name))["automountServiceAccountToken"] is False
        )
    assert (
        pod(named(docs, "CronJob", "clickhouse-snapshot"))[
            "automountServiceAccountToken"
        ]
        is True
    )
    spec = lambda n: named(docs, "CronJob", n)["spec"]["jobTemplate"]["spec"]
    assert spec("clickhouse-backup-full")["activeDeadlineSeconds"] == 21600
    assert spec("clickhouse-backup-incremental")["activeDeadlineSeconds"] == 7200
    assert spec("clickhouse-snapshot")["activeDeadlineSeconds"] == 1800


def test_fsgroup_change_policy_on_the_big_disks_NFR_010():
    docs = render(*ON)
    for name in (*BACKUP_JOBS, "mirror-repack"):
        assert (
            pod(named(docs, "CronJob", name))["securityContext"]["fsGroupChangePolicy"]
            == "OnRootMismatch"
        )


def test_snapshot_image_has_a_shell_and_is_pinned_NFR_018():
    docs = render(*ON)
    image = containers(named(docs, "CronJob", "clickhouse-snapshot"))[0]["image"]
    assert image == "acrgitaistggast01.azurecr.io/alpine/k8s:1.31.4", image
    assert (
        containers(named(docs, "CronJob", "clickhouse-snapshot"))[0]["command"][0]
        == "/bin/sh"
    )


def test_operator_can_reach_the_scratch_installation_NFR_018():
    docs = render(*ON)
    names = {d["metadata"]["name"] for d in of_kind(docs, "NetworkPolicy")}
    assert {
        "allow-clickhouse-operator-drill-egress",
        "allow-clickhouse-drill-operator-ingress",
    } <= names


# --- the drill's own manifests (deploy/backup/restore_drill.py), checked without a cluster ---------------------------------------
def drill_module():
    import importlib.util

    path = Path(__file__).resolve().parents[2] / "backup" / "restore_drill.py"
    spec = importlib.util.spec_from_file_location("restore_drill", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def live_chi():
    return named(render(), "ClickHouseInstallation", "gitai")


def test_scratch_chi_manifest_NFR_010():
    drill = drill_module()
    live = live_chi()
    chi = drill.scratch_chi(live, "gitai", "200Gi")
    assert chi["metadata"]["name"] == "drill" and "status" not in chi
    claim = chi["spec"]["templates"]["volumeClaimTemplates"][0]
    assert claim["spec"]["resources"]["requests"]["storage"] == "200Gi"
    pod_spec = chi["spec"]["templates"]["podTemplates"][0]["spec"]
    container = pod_spec["containers"][0]
    assert container["resources"]["requests"] == {"cpu": "1", "memory": "4Gi"}, (
        "the live 6 cpu and 48 Gi requests would not schedule"
    )
    assert (
        pod_spec["nodeSelector"] == {"pool": "clickhouse"} and pod_spec["tolerations"]
    )
    other = drill.scratch_chi(live, "gitai", "1Gi", {})
    assert other["spec"]["templates"]["podTemplates"][0]["spec"]["nodeSelector"] == {}
    # the live object is untouched
    live_claim = live["spec"]["templates"]["volumeClaimTemplates"][0]
    assert live_claim["spec"]["resources"]["requests"]["storage"] == "1Ti"


def full_job():
    return named(render(*ON), "CronJob", "clickhouse-backup-full")


def test_restore_pod_points_at_the_scratch_installation_NFR_010():
    drill = drill_module()
    spec = drill.restore_pod_spec(full_job(), "inc-20261204-13")
    text = yaml.safe_dump(spec)
    assert "clickhouse-gitai" not in text and "CLICKHOUSE_HOST" not in text
    claims = [
        v["persistentVolumeClaim"]["claimName"]
        for v in spec["volumes"]
        if "persistentVolumeClaim" in v
    ]
    assert claims == ["data-clickhouse-chi-drill-main-0-0-0"]
    maps = [v["configMap"]["name"] for v in spec["volumes"] if "configMap" in v]
    assert maps == ["drill-clickhouse-backup-config"]
    assert spec["securityContext"]["fsGroupChangePolicy"] == "OnRootMismatch"
    affinity = spec["affinity"]["podAffinity"][
        "requiredDuringSchedulingIgnoredDuringExecution"
    ][0]
    assert affinity["labelSelector"]["matchLabels"] == {
        "clickhouse.altinity.com/chi": "drill"
    }
    config_map = named(render(*ON), "ConfigMap", "clickhouse-backup-config")
    config_map["metadata"]["namespace"] = "gitai"
    scratch = drill.scratch_backup_config(config_map)
    config = scratch["data"]["config.yml"]
    assert "host: clickhouse-drill" in config and "clickhouse-gitai" not in config


def test_marker_names_are_validated_before_use_NFR_010():
    drill = drill_module()
    for good in ("full-20261204", "inc-20261204-13"):
        assert drill.check_marker_name(good) == good
    for bad in ("x; rm -rf /", "full-1'; DROP TABLE x --", "inc-", "latest", None):
        with pytest.raises(drill.DrillError):
            drill.check_marker_name(bad)
    with pytest.raises(drill.DrillError):
        drill.restore_pod_spec(full_job(), 'full-1"; id #')


def test_same_server_is_refused_NFR_010():
    drill = drill_module()

    class Fake:
        def __init__(self, uuid):
            self.uuid = uuid

        def scalar(self, sql):
            return self.uuid

    with pytest.raises(drill.DrillError):
        drill.refuse_same_server(Fake("a"), Fake("a"))
    drill.refuse_same_server(Fake("a"), Fake("b"))


def test_staging_values_turn_the_backup_on_T42F1():
    """gitai_backup and clickhouse-backup-password exist in the chart (CHI user, gitai-kv-clickhouse), Bicep and Terraform:
    staging renders the backup objects with no --set; the local profile (no workload identity) still renders none."""
    on = [d["metadata"]["name"] for d in render()]
    assert set(CRONJOBS) <= set(on) and "clickhouse-backup-config" in on
    local = helm(
        "template",
        "gitai",
        str(CHART),
        "-n",
        "gitai",
        "-f",
        str(CHART / "values-local.yaml"),
    )
    assert "clickhouse-backup-full" not in local
    chi = named(render(), "ClickHouseInstallation", "gitai")["spec"]["configuration"][
        "users"
    ]
    assert chi["gitai_backup/password"]["valueFrom"]["secretKeyRef"] == {
        "name": "gitai-clickhouse-users",
        "key": "clickhouse-backup-password",
    }
    full = named(render(), "CronJob", "clickhouse-backup-full")
    env = {e["name"]: e for c in containers(full) for e in c.get("env", [])}
    assert env["CLICKHOUSE_PASSWORD"]["valueFrom"]["secretKeyRef"] == {
        "name": "gitai-clickhouse-users",
        "key": "clickhouse-backup-password",
    }
