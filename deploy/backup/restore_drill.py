#!/usr/bin/env python3
"""Restore drill for the ClickHouse backups (T43; NFR-010, NFR-011, FCT-013, ING-013). Run it through restore-drill.sh.

    restore-drill.sh local            compose stack: scratch ClickHouse service, backup in Azurite (native BACKUP, see README)
    restore-drill.sh staging          AKS: temporary ClickHouseInstallation `drill`, clickhouse-backup restore_remote (UNVERIFIED, I6)
    restore-drill.sh local-backup     local only: take a backup into Azurite and write the success marker (what the CronJobs do on Azure)

The drill reads the success marker, restores the latest backup into a scratch ClickHouse (never the live one), replays the raw/
uploads received since the backup into the scratch instance, then compares row counts of live and scratch and prints PASS or FAIL.
Exit code 0 on PASS, 1 on FAIL, 2 on a setup error. Standard library only.

Environment (local): CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD (live, an admin login), BLOB_CONNECTION_STRING,
DRILL_CLICKHOUSE_URL (default http://clickhouse-drill:8123), DRILL_API_URL (default http://api-drill:8080) and DRILL_API_KEY (an org API
key with scope admin:replay: the HTTP route replays one org, see README), DRILL_MIN_AGE_SECONDS (default 600), DRILL_SINCE (optional RFC 3339: replay and compare only data after it; for a stack other tests used).
Environment (staging): DRILL_NAMESPACE (default gitai), DRILL_STORAGE_ACCOUNT_URL, DRILL_SCRATCH_STORAGE (default 200Gi), kubectl and az logged in.
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

UTC = timezone.utc  # noqa: UP017  (the host's python3 may be 3.9, which has no datetime.UTC)
DATABASES = ("gitai", "gitai_landing", "otel_quarantine")
MAIN_DB = "gitai"
# git-ai-derived tables: the drill passes only when each matches exactly (FINAL counts).
CORE_TABLES = (
    "gitai_events_raw",
    "fact_committed",
    "fact_checkpoint",
    "fact_session_events",
)
REPLAY_KINDS = ("metrics", "logs")
MAX_WINDOW = timedelta(
    days=7
)  # POST /v1/admin/raw/replay and replay-raw refuse a longer range (T15)
HOUR = timedelta(hours=1)
NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class DrillError(Exception):
    """A setup or environment problem (exit code 2), not a verdict on the backup."""


def now() -> datetime:
    return datetime.now(UTC)


def stamp(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def log(message: str) -> None:
    sys.stdout.write(f"{message}\n")
    sys.stdout.flush()


def require_env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise DrillError(f"{name} is not set")
    return value


# --- ClickHouse over HTTP -------------------------------------------------------------------------------------------


class Clickhouse:
    def __init__(self, url: str, user: str, password: str) -> None:
        self.url = url.rstrip("/")
        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        self.auth = f"Basic {token}"

    def run(self, sql: str, params: dict[str, str] | None = None) -> str:
        query = {f"param_{key}": value for key, value in (params or {}).items()}
        request = urllib.request.Request(
            f"{self.url}/?{urllib.parse.urlencode(query)}",
            data=sql.encode(),
            headers={"Authorization": self.auth},
            method="POST",
        )
        try:
            with NO_PROXY.open(request, timeout=7200) as response:
                return response.read().decode()
        except urllib.error.HTTPError as e:
            raise DrillError(
                f"ClickHouse {self.url} {e.code}: {e.read().decode()[:600]}"
            ) from e
        except OSError as e:
            raise DrillError(f"ClickHouse {self.url} unreachable: {e}") from e

    def rows(self, sql: str, params: dict[str, str] | None = None) -> list[dict]:
        text = self.run(f"{sql.rstrip().rstrip(';')} FORMAT JSONEachRow", params)
        return [json.loads(line) for line in text.splitlines() if line.strip()]

    def scalar(self, sql: str, params: dict[str, str] | None = None) -> str:
        return self.run(f"{sql.rstrip().rstrip(';')} FORMAT TSV", params).strip()


MARKER_NAME = re.compile(r"^(full|inc)-[0-9-]+$")


def check_marker_name(name: str) -> str:
    """The name goes into a shell command (staging) and into SQL (local): only what the CronJobs write is accepted."""
    if not isinstance(name, str) or not MARKER_NAME.fullmatch(name):
        raise DrillError(
            f"backup name {name!r} in the marker does not match {MARKER_NAME.pattern}"
        )
    return name


def refuse_same_server(live: Clickhouse, scratch: Clickhouse) -> None:
    """Two URLs can reach one server (service name and pod address): the server's own UUID is the proof they do not."""
    if live.scalar("SELECT serverUUID()") == scratch.scalar("SELECT serverUUID()"):
        raise DrillError(
            "the scratch and the live ClickHouse are the same server (equal serverUUID()); refusing to run"
        )


def normalise(url: str) -> str:
    parts = urllib.parse.urlsplit(url.strip().lower())
    return f"{parts.scheme}://{parts.hostname}:{parts.port or (443 if parts.scheme == 'https' else 80)}"


def refuse_equal(live_url: str, scratch_url: str) -> None:
    """The drill never writes to the live ClickHouse (task rule): the same URL is a setup error."""
    if normalise(live_url) == normalise(scratch_url):
        raise DrillError(
            f"scratch ClickHouse URL equals the live URL ({live_url}); refusing to run"
        )


def count_sql(
    client: Clickhouse, table: str, cutoff: str | None, since: str | None = None
) -> str:
    """FINAL count, restricted to events older than the cutoff and newer than `since` (event_ts, which a replay does not change; received_at it does)."""
    bounds = []
    if table in CORE_TABLES:
        if cutoff:
            bounds.append(f"event_ts < toDateTime64('{cutoff}', 3, 'UTC')")
        if since:
            bounds.append(f"event_ts >= toDateTime64('{since}', 3, 'UTC')")
    where = f"WHERE {' AND '.join(bounds)}" if bounds else ""
    final = (
        "FINAL"
        if "Replacing"
        in client.scalar(
            "SELECT engine FROM system.tables WHERE database = {db:String} AND name = {t:String}",
            {"db": MAIN_DB, "t": table},
        )
        else ""
    )
    columns = (
        "count(), sum(cityHash64(event_hash))" if table in CORE_TABLES else "count()"
    )
    return f"SELECT {columns} FROM {MAIN_DB}.{table} {final} {where}"


def table_stats(
    client: Clickhouse, table: str, cutoff: str | None, since: str | None = None
) -> tuple[int, int]:
    """(rows, checksum): the checksum is the sum of cityHash64(event_hash) of the core tables, so equal counts of different rows differ."""
    parts = client.scalar(count_sql(client, table, cutoff, since)).split("\t")
    return int(parts[0]), int(parts[1]) if len(parts) > 1 else 0


# --- backup sources: local (Azurite, native BACKUP) and staging (AKS, clickhouse-backup) -----------------------------


def azure_function(connection: str, blob: str, extra: str = "") -> str:
    quoted = connection.replace("'", "\\'")
    return f"AzureBlobStorage('{quoted}', 'backups', '{blob}'{extra})"


class LocalSource:
    """Compose stack: services clickhouse (live), clickhouse-drill (scratch, schema made by migrate-drill) and api-drill."""

    name = "local"

    def __init__(self) -> None:
        self.connection = require_env("BLOB_CONNECTION_STRING")
        self.live = Clickhouse(
            require_env("CLICKHOUSE_URL"),
            require_env("CLICKHOUSE_USER"),
            require_env("CLICKHOUSE_PASSWORD"),
        )
        scratch_url = os.environ.get(
            "DRILL_CLICKHOUSE_URL", "http://clickhouse-drill:8123"
        )
        refuse_equal(self.live.url, scratch_url)
        self.scratch = Clickhouse(
            scratch_url,
            require_env("CLICKHOUSE_USER"),
            require_env("CLICKHOUSE_PASSWORD"),
        )
        refuse_same_server(self.live, self.scratch)  # before anything is truncated
        self.api_url = os.environ.get("DRILL_API_URL", "http://api-drill:8080").rstrip(
            "/"
        )

    def take_backup(self) -> str:
        """What the CronJobs do on Azure: a backup of the three databases plus the marker blob (dev and tests only)."""
        name = "full-" + now().strftime("%Y%m%d-%H%M%S")
        dbs = ", ".join(f"DATABASE {db}" for db in DATABASES)
        self.live.run(
            f"BACKUP {dbs} TO {azure_function(self.connection, f'clickhouse/{name}')}"
        )
        self.write_marker(name)
        return name

    def write_marker(self, name: str) -> None:
        target = f"azureBlobStorage('{self.connection}', 'backups', 'clickhouse/_last_success.json', 'JSONEachRow', 'auto', 'name String, at String')"
        self.live.run(
            f"INSERT INTO FUNCTION {target} SETTINGS azure_truncate_on_insert = 1 "
            f"SELECT '{name}' AS name, '{stamp(now())}' AS at"
        )

    def marker(self) -> dict:
        source = f"azureBlobStorage('{self.connection}', 'backups', 'clickhouse/_last_success.json', 'JSONEachRow', 'auto', 'name String, at String')"
        found = self.scratch.rows(f"SELECT name, at FROM {source}")
        if not found:
            raise DrillError(
                "backups/clickhouse/_last_success.json is empty or missing: no successful backup yet"
            )
        return found[0]

    def prepare_scratch(self) -> None:
        """Empty every table of the scratch instance (the schema stays: migrate-drill made it, with the users and definers)."""
        self.empty_scratch()

    def empty_scratch(self) -> None:
        tables = self.scratch.rows(
            "SELECT database, name FROM system.tables WHERE database IN ('gitai', 'gitai_landing', 'otel_quarantine') "
            "AND engine NOT LIKE '%View' AND engine NOT IN ('Dictionary', 'Null') AND name != '_migrations'"
        )
        for table in tables:
            self.scratch.run(f"TRUNCATE TABLE {table['database']}.{table['name']} SYNC")

    def restore(self, name: str) -> None:
        for db in DATABASES:
            self.scratch.run(
                f"RESTORE DATABASE {db} FROM {azure_function(self.connection, f'clickhouse/{name}')} "
                "SETTINGS create_table = 'if not exists', create_database = 'if not exists', allow_non_empty_tables = true"
            )

    def replay(self, kind: str, start: datetime, stop: datetime) -> dict:
        key = require_env("DRILL_API_KEY")
        body = json.dumps(
            {"kind": kind, "from": stamp(start), "to": stamp(stop)}
        ).encode()
        request = urllib.request.Request(
            f"{self.api_url}/v1/admin/raw/replay",
            data=body,
            headers={"Content-Type": "application/json", "X-Api-Key": key},
            method="POST",
        )
        try:
            with NO_PROXY.open(request, timeout=3600) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as e:
            raise DrillError(
                f"replay {kind}: HTTP {e.code} {e.read().decode()[:300]}"
            ) from e
        except OSError as e:
            raise DrillError(f"replay {kind}: {self.api_url} unreachable: {e}") from e

    def teardown(self) -> None:
        self.empty_scratch()


def scratch_chi(
    chi: dict, namespace: str, storage: str, node_selector: dict | None = None
) -> dict:
    """The live ClickHouseInstallation as a scratch one named `drill`: same users, a smaller disk and smaller requests so it can schedule.

    `node_selector` None keeps the live one (the ClickHouse pool and its tolerations, the only nodes that accept it); {} removes it.
    """
    chi = json.loads(json.dumps(chi))
    chi["metadata"] = {
        "name": "drill",
        "namespace": namespace,
        "labels": {"gitai/drill": "true"},
    }
    chi.pop("status", None)
    templates = chi["spec"]["templates"]
    for claim in templates["volumeClaimTemplates"]:
        claim["spec"]["resources"]["requests"]["storage"] = storage
    for template in templates.get("podTemplates", []):
        pod_spec = template["spec"]
        for container in pod_spec.get("containers", []):
            if container.get("name") == "clickhouse":
                container["resources"] = {
                    "requests": {"cpu": "1", "memory": "4Gi"},
                    "limits": {"memory": "16Gi"},
                }
        if node_selector is not None:
            pod_spec["nodeSelector"] = node_selector
    return chi


def scratch_backup_config(config_map: dict) -> dict:
    """The chart's clickhouse-backup ConfigMap with the host of the scratch installation instead of the live one."""
    text = config_map["data"]["config.yml"]
    if "host: clickhouse-gitai" not in text:
        raise DrillError(
            "clickhouse-backup-config has no `host: clickhouse-gitai` line to point at the scratch host"
        )
    text = text.replace("host: clickhouse-gitai", "host: clickhouse-drill")
    if "clickhouse-gitai" in text:
        raise DrillError("the live host is still in the scratch backup config")
    return {
        "apiVersion": "v1",
        "kind": "ConfigMap",
        "metadata": {
            "name": "drill-clickhouse-backup-config",
            "namespace": config_map["metadata"]["namespace"],
        },
        "data": {"config.yml": text},
    }


def restore_pod_spec(backup_job: dict, name: str) -> dict:
    """A pod spec from the full-backup CronJob that restores `name` into the scratch installation (its claim, its host, its node)."""
    check_marker_name(name)
    spec = json.loads(
        json.dumps(backup_job["spec"]["jobTemplate"]["spec"]["template"]["spec"])
    )
    container = spec["initContainers"][0]
    container["args"] = [f'set -eu\nclickhouse-backup restore_remote --rm "{name}"']
    container["env"] = [
        {
            "name": "CLICKHOUSE_BACKUP_CONFIG",
            "value": "/etc/clickhouse-backup/config.yml",
        },
        {"name": "CLICKHOUSE_USERNAME", "value": "gitai_admin"},
        {
            "name": "CLICKHOUSE_PASSWORD",
            "valueFrom": {
                "secretKeyRef": {
                    "name": "gitai-clickhouse-users",
                    "key": "clickhouse-admin-password",
                }
            },
        },
    ]
    for volume in spec["volumes"]:
        if "persistentVolumeClaim" in volume:
            volume["persistentVolumeClaim"]["claimName"] = (
                "data-clickhouse-chi-drill-main-0-0-0"
            )
        if "configMap" in volume:
            volume["configMap"]["name"] = "drill-clickhouse-backup-config"
    spec["affinity"]["podAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"][
        0
    ]["labelSelector"]["matchLabels"] = {"clickhouse.altinity.com/chi": "drill"}
    spec["containers"] = [
        {
            "name": "done",
            "image": container["image"],
            "command": ["true"],
            "resources": container["resources"],
        }
    ]
    spec["restartPolicy"] = "Never"
    spec.setdefault("securityContext", {})["fsGroupChangePolicy"] = "OnRootMismatch"
    return spec


class StagingSource:
    """AKS: a temporary ClickHouseInstallation `drill` copied from `gitai`, restored with clickhouse-backup, replayed with a one-off api pod."""

    name = "staging"

    def __init__(self) -> None:
        self.ns = os.environ.get("DRILL_NAMESPACE", "gitai")
        self.account_url = require_env("DRILL_STORAGE_ACCOUNT_URL")
        self.scratch_storage = os.environ.get("DRILL_SCRATCH_STORAGE", "200Gi")
        self.forwards: list[subprocess.Popen] = []
        self.created: list[str] = []
        try:
            password = self.sh(
                "kubectl",
                "-n",
                self.ns,
                "get",
                "secret",
                "gitai-clickhouse-users",
                "-o",
                "jsonpath={.data.clickhouse-admin-password}",
            )
            secret = base64.b64decode(password).decode()
            self.live = Clickhouse(
                self.forward("svc/clickhouse-gitai", 18124), "gitai_admin", secret
            )
            self.secret = secret
        except Exception:
            self.teardown()
            raise
        self.scratch: Clickhouse | None = None

    def sh(self, *args: str, stdin: str | None = None) -> str:
        done = subprocess.run(
            args, input=stdin, capture_output=True, text=True, check=False
        )
        if done.returncode != 0:
            raise DrillError(
                f"{' '.join(args[:4])} failed: {done.stderr.strip()[:600]}"
            )
        return done.stdout

    def forward(self, target: str, port: int) -> str:
        process = subprocess.Popen(
            ["kubectl", "-n", self.ns, "port-forward", target, f"{port}:8123"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.forwards.append(process)
        url = f"http://127.0.0.1:{port}"
        for _ in range(60):
            try:
                NO_PROXY.open(f"{url}/ping", timeout=2).read()
                return url
            except OSError:
                time.sleep(1)
        raise DrillError(f"port-forward to {target} did not come up")

    def marker(self) -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "marker.json")
            self.sh(
                "az", "storage", "blob", "download", "--blob-endpoint", self.account_url, "--container-name", "backups",
                "--name", "clickhouse/_last_success.json", "--file", path, "--auth-mode", "login", "-o", "none",
            )  # fmt: skip
            with open(path) as handle:
                return json.load(handle)

    def prepare_scratch(self) -> None:
        exists = subprocess.run(
            ["kubectl", "-n", self.ns, "get", "clickhouseinstallation", "drill"],
            capture_output=True,
            check=False,
        )
        if exists.returncode == 0:
            raise DrillError(
                "a ClickHouseInstallation named drill already exists (another drill, or a leftover): not touching it"
            )
        live_chi = json.loads(
            self.sh(
                "kubectl",
                "-n",
                self.ns,
                "get",
                "clickhouseinstallation",
                "gitai",
                "-o",
                "json",
            )
        )
        selector = os.environ.get("DRILL_NODE_SELECTOR")
        chi = scratch_chi(
            live_chi,
            self.ns,
            self.scratch_storage,
            json.loads(selector) if selector else None,
        )
        self.sh("kubectl", "apply", "-f", "-", stdin=json.dumps(chi))
        self.created.append("chi")
        self.sh(
            "kubectl",
            "-n",
            self.ns,
            "wait",
            "--for=jsonpath={.status.status}=Completed",
            "clickhouseinstallation/drill",
            "--timeout=30m",
        )
        self.scratch = Clickhouse(
            self.forward("svc/clickhouse-drill", 18123), "gitai_admin", self.secret
        )
        refuse_equal(self.live.url, self.scratch.url)
        refuse_same_server(self.live, self.scratch)

    def pod(self, name: str, spec: dict, labels: dict) -> str:
        manifest = {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": name, "namespace": self.ns, "labels": labels},
            "spec": spec,
        }
        self.sh("kubectl", "apply", "-f", "-", stdin=json.dumps(manifest))
        self.created.append(f"pod/{name}")
        for _ in range(int(os.environ.get("DRILL_POD_WAIT", "720"))):
            phase = self.sh(
                "kubectl",
                "-n",
                self.ns,
                "get",
                "pod",
                name,
                "-o",
                "jsonpath={.status.phase}",
            ).strip()
            if phase in ("Succeeded", "Failed"):
                out = self.sh("kubectl", "-n", self.ns, "logs", name)
                if phase == "Failed":
                    raise DrillError(f"pod {name} failed: {out[-600:]}")
                return out
            time.sleep(5)
        raise DrillError(f"pod {name} did not finish")

    def restore(self, name: str) -> None:
        """clickhouse-backup restore_remote of the latest backup (schema and data) into the scratch instance from a pod that shares its data directory."""
        backup_job = json.loads(
            self.sh(
                "kubectl",
                "-n",
                self.ns,
                "get",
                "cronjob",
                "clickhouse-backup-full",
                "-o",
                "json",
            )
        )
        config_map = json.loads(
            self.sh(
                "kubectl",
                "-n",
                self.ns,
                "get",
                "configmap",
                "clickhouse-backup-config",
                "-o",
                "json",
            )
        )
        self.sh(
            "kubectl",
            "apply",
            "-f",
            "-",
            stdin=json.dumps(scratch_backup_config(config_map)),
        )
        self.created.append("cm")
        spec = restore_pod_spec(backup_job, name)
        labels = backup_job["spec"]["jobTemplate"]["spec"]["template"]["metadata"][
            "labels"
        ]
        self.pod("drill-restore", spec, labels)

    def replay(self, kind: str, start: datetime, stop: datetime) -> dict:
        api = json.loads(
            self.sh("kubectl", "-n", self.ns, "get", "deployment", "api", "-o", "json")
        )["spec"]["template"]
        spec = api["spec"]
        container = spec["containers"][0]
        for drop in ("readinessProbe", "livenessProbe", "startupProbe", "ports"):
            container.pop(drop, None)
        container["command"] = [
            "node",
            "server/packages/api/dist/main.js",
            "replay-raw",
            "--kind",
            kind,
            "--from",
            stamp(start),
            "--to",
            stamp(stop),
        ]
        container["args"] = []
        container["env"] = [
            e for e in container["env"] if e["name"] != "CLICKHOUSE_URL"
        ] + [{"name": "CLICKHOUSE_URL", "value": "http://clickhouse-drill:8123"}]
        spec["restartPolicy"] = "Never"
        out = self.pod(f"drill-replay-{kind}", spec, api["metadata"]["labels"])
        return json.loads(
            out.strip().splitlines()[-1]
        )  # the stores' logger writes JSON lines first (T15 hand-off)

    def teardown(self) -> None:
        for process in self.forwards:
            process.terminate()
        self.forwards = []
        for item in [c for c in self.created if c.startswith("pod/")]:
            subprocess.run(
                ["kubectl", "-n", self.ns, "delete", item, "--ignore-not-found"],
                capture_output=True,
                check=False,
            )
        if "cm" in self.created:
            subprocess.run(
                [
                    "kubectl",
                    "-n",
                    self.ns,
                    "delete",
                    "configmap",
                    "drill-clickhouse-backup-config",
                    "--ignore-not-found",
                ],
                capture_output=True,
                check=False,
            )
        if "chi" in self.created:
            subprocess.run(
                [
                    "kubectl",
                    "-n",
                    self.ns,
                    "delete",
                    "clickhouseinstallation",
                    "drill",
                    "--ignore-not-found",
                ],
                capture_output=True,
                check=False,
            )
            subprocess.run(
                [
                    "kubectl",
                    "-n",
                    self.ns,
                    "delete",
                    "pvc",
                    "-l",
                    "clickhouse.altinity.com/chi=drill",
                    "--ignore-not-found",
                ],
                capture_output=True,
                check=False,
            )


# --- the drill ----------------------------------------------------------------------------------------------------------


def windows(start: datetime, stop: datetime) -> list[tuple[datetime, datetime]]:
    out = []
    while start < stop:
        out.append((start, min(start + MAX_WINDOW, stop)))
        start += MAX_WINDOW
    return out


def parse_time(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(UTC)  # noqa: FURB162  (3.9 cannot parse a Z suffix)


def info_tables(live: Clickhouse, scratch: Clickhouse) -> list[str]:
    sql = (
        "SELECT name FROM system.tables WHERE database = 'gitai' AND engine LIKE '%MergeTree' "
        "AND name NOT LIKE '%_pre_otel1' AND name != '_migrations' ORDER BY name"
    )
    names = {row["name"] for row in live.rows(sql)} & {
        row["name"] for row in scratch.rows(sql)
    }
    return sorted(names - set(CORE_TABLES))


def run(source: LocalSource | StagingSource) -> int:
    phases: list[tuple[str, datetime, datetime]] = []
    log(f"== restore drill ({source.name}) started {stamp(now())} ==")
    try:
        marker = source.marker()
        check_marker_name(marker.get("name"))
        taken = parse_time(marker["at"])
        log(
            f"backup: {marker['name']} taken {marker['at']} (RPO: backup is {int((now() - taken).total_seconds())} s old)"
        )
        source.prepare_scratch()
        scratch = source.scratch
        if scratch is None:
            raise DrillError("no scratch ClickHouse after prepare_scratch")
        before = int(
            scratch.scalar(
                "SELECT coalesce(sum(bytes_on_disk), 0) FROM system.parts WHERE active"
            )
        )

        started = now()
        source.restore(marker["name"])
        phases.append(("restore", started, now()))
        restored = (
            int(
                scratch.scalar(
                    "SELECT coalesce(sum(bytes_on_disk), 0) FROM system.parts WHERE active"
                )
            )
            - before
        )
        minutes = max((phases[-1][2] - started).total_seconds() / 60, 1e-9)
        log(
            f"restore: {restored / 1e9:.3f} GB in {minutes * 60:.1f} s = {restored / 1e9 / minutes:.3f} GB/min"
        )

        newest = scratch.scalar(
            f"SELECT formatDateTime(max(received_at), '%Y-%m-%dT%H:%i:%SZ') FROM {MAIN_DB}.gitai_events_raw FINAL HAVING count() > 0"
        )
        # A backup cannot hold uploads received after it was taken, so a later `received_at` (a clock that ran ahead)
        # never moves the start of the replay past the backup time; no raw events restored: the backup time bounds it.
        t_backup = min(parse_time(newest), taken) if newest else taken
        log(
            f"T_backup (max received_at of gitai_events_raw in the restored data): {stamp(t_backup)}"
        )

        # DRILL_SINCE (RFC 3339) limits the replay and the comparison to newer data: for runs on a stack that other tests used
        since = os.environ.get("DRILL_SINCE")
        replay_from = parse_time(since) if since else t_backup - HOUR
        since_sql = replay_from.strftime("%Y-%m-%d %H:%M:%S") if since else None
        restored_counts = {
            table: table_stats(scratch, table, None, since_sql)[0]
            for table in CORE_TABLES
        }
        log(
            "restored before the replay: "
            + " ".join(f"{table}={n}" for table, n in restored_counts.items())
        )
        started = now()
        failed: list[str] = []
        for kind in REPLAY_KINDS:
            for start, stop in windows(replay_from, now() + timedelta(minutes=1)):
                report = source.replay(kind, start, stop)
                log(
                    f"replay {kind} {stamp(start)}..{stamp(stop)}: batches={report['batches']} events={report['events']} failed={len(report['failed_batches'])}"
                )
                failed += report["failed_batches"]
        phases.append(("replay raw", started, now()))
        at = now()
        phases.append(("re-queue fact jobs", at, at))

        min_age = int(os.environ.get("DRILL_MIN_AGE_SECONDS", "600"))
        cutoff = (now() - timedelta(seconds=min_age)).strftime("%Y-%m-%d %H:%M:%S")
        log(
            f"compare: rows with event_ts older than {min_age} s ({cutoff} UTC), FINAL counts"
        )
        log(f"{'table':<32}{'kind':<8}{'live':>12}{'scratch':>12}  result")
        mismatched: list[str] = []
        for table in (*CORE_TABLES, *info_tables(source.live, scratch)):
            core = table in CORE_TABLES
            stats = [
                table_stats(client, table, cutoff, since_sql)
                for client in (source.live, scratch)
            ]
            counts = [stat[0] for stat in stats]
            same = counts[0] == counts[1]
            checksum_same = stats[0][1] == stats[1][1]
            if core and not (same and checksum_same):
                mismatched.append(table)
            if same and checksum_same:
                verdict = "ok"
            elif core:
                verdict = (
                    "MISMATCH" if not same else "MISMATCH (same count, different rows)"
                )
            else:
                verdict = "differs (information only)"
            log(
                f"{table:<32}{'core' if core else 'info':<8}{counts[0]:>12}{counts[1]:>12}  {verdict}"
            )
        for name, begin, end in phases:
            note = (
                "  (not run by the drill: see restore-clickhouse.md)"
                if name.startswith("re-queue")
                else ""
            )
            log(
                f"phase {name:<20} {stamp(begin)} -> {stamp(end)}  {(end - begin).total_seconds():.1f} s{note}"
            )
        if failed:
            log(f"replay failed for {len(failed)} batch(es): {', '.join(failed[:10])}")
        if mismatched or failed:
            log(
                f"FAIL: mismatching table(s): {', '.join(mismatched) if mismatched else 'none'}; failed batches: {len(failed)}"
            )
            return 1
        log("PASS")
        return 0
    finally:
        source.teardown()


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in ("local", "staging", "local-backup"):
        sys.stderr.write("usage: restore-drill.sh local | staging | local-backup\n")
        return 2
    try:
        if argv[1] == "local-backup":
            name = LocalSource().take_backup()
            log(
                f"backup {name} written to Azurite (container backups, path clickhouse/{name}); marker updated"
            )
            return 0
        return run(LocalSource() if argv[1] == "local" else StagingSource())
    except DrillError as e:
        sys.stderr.write(f"drill setup error: {e}\n")
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
