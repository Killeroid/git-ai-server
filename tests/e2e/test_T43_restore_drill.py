"""T43 end-to-end tests: the restore drill against the compose stack (task file, tests 2 and 3).

Requirement IDs: NFR-010 (a restore from the latest backup plus a replay of raw/ rebuilds ClickHouse), NFR-011 (ClickHouse backups),
OPS-008 (the drill prints PASS or FAIL and exits 0 or 1), FCT-013 (the restore procedure: fact rows come back), ING-013 (the replay
step re-ingests the batches received after the backup).

The drill is `deploy/backup/restore-drill.sh local`: it restores the latest backup (taken by `restore-drill.sh local-backup`, which
stands in for the CronJobs) into the scratch ClickHouse `clickhouse-drill`, replays raw/ through `api-drill` (an api whose
ClickHouse is the scratch one) and compares counts with the live ClickHouse.
"""

import base64
import hashlib
import hmac
import os
import re
import subprocess
import uuid
from datetime import UTC, datetime
from email.utils import formatdate
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest

# needs the scratch ClickHouse and api of the `drill` compose profile: task test:e2e:drill (the default task test:e2e skips these)
pytestmark = pytest.mark.drill

ROOT = Path(__file__).resolve().parents[2]
DRILL = ROOT / "deploy" / "backup" / "restore-drill.sh"
CORE = ("gitai_events_raw", "fact_committed", "fact_checkpoint", "fact_session_events")


def unique_email(prefix="dev"):
    return f"{prefix}-{uuid.uuid4().hex[:8]}@acme.test"


def drill(args, key=None, since=None):
    """Run restore-drill.sh with the stack's environment; the runner reaches every service by name."""
    env = {
        **os.environ,
        "DRILL_MIN_AGE_SECONDS": "0",
        "DRILL_CLICKHOUSE_URL": "http://clickhouse-drill:8123",
        "DRILL_API_URL": "http://api-drill:8080",
    }
    if key is not None:
        env["DRILL_API_KEY"] = key
    if since is not None:
        env["DRILL_SINCE"] = since.strftime("%Y-%m-%dT%H:%M:%SZ")
    return subprocess.run(
        ["bash", str(DRILL), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=280,
        check=False,
    )


def table_counts(output):
    """`{table: (live, scratch, result)}` from the drill's comparison table."""
    found = {}
    for line in output.splitlines():
        match = re.match(r"^(\w+)\s+(core|info)\s+(\d+)\s+(\d+)\s+(.+)$", line)
        if match:
            found[match.group(1)] = (
                int(match.group(3)),
                int(match.group(4)),
                match.group(5),
            )
    return found


def restored_counts(output):
    """`{table: rows}` the drill printed right after the restore and before the replay."""
    for line in output.splitlines():
        if line.startswith("restored before the replay:"):
            return {
                name: int(n)
                for name, n in (
                    item.split("=") for item in line.split(":", 1)[1].split()
                )
            }
    raise AssertionError(f"no 'restored before the replay' line in:\n{output}")


def make_commits(dev, repo, fake_agent, count):
    """A base commit, then `count` agent commits; returns the SHAs of the agent commits."""
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo)
    shas = []
    for n in range(count):
        agent.write(
            f"src/feature_{n}.py", "".join(f"print({i})\n" for i in range(10 + n))
        )
        shas.append(dev.commit(repo, f"add feature {n}"))
    return shas


def live_counts(ch_query, since):
    """Counts of the core tables for events since `since`: other tests share the stack, the drill is told the same (DRILL_SINCE)."""
    stamp = since.strftime("%Y-%m-%d %H:%M:%S")
    return {
        table: int(
            ch_query(
                f"SELECT count() AS n FROM {table} FINAL "
                f"WHERE event_ts >= toDateTime64('{stamp}', 3, 'UTC')"
            )[0]["n"]
        )
        for table in CORE
    }


def wait_for_shas(ch_query, wait_for, shas):
    def landed():
        found = ch_query(
            "SELECT count(DISTINCT commit_sha) AS n FROM fact_committed FINAL "
            "WHERE commit_sha IN {shas:Array(String)}",
            {"shas": "['" + "','".join(shas) + "']"},
        )
        return int(found[0]["n"]) == len(shas) or None

    wait_for(landed, timeout=150, message="the commits did not reach fact_committed")


def replay_key(stack):
    # a new sign-in, not the cached `stack.admin`: tests before this one move the server clock (T33, T41), which expires cached sessions
    admin = stack.session("admin@acme.test", role="admin")
    made = admin.post(
        "/v1/api-keys",
        json={
            "name": f"t43-drill-{uuid.uuid4().hex[:6]}",
            "principal_type": "ci",
            "scopes": ["admin:replay"],
        },
    )
    assert made.status_code == 201, made.text
    return made.json()["key"]


# --- Azurite blob access with the account key (no SDK in the runner) --------------------------------------------------


def _signed(method, path, body=b"", extra=None, content_type=""):
    """URL and headers of a SharedKey-signed Blob request against Azurite (account key from BLOB_CONNECTION_STRING)."""
    parts = dict(
        item.split("=", 1)
        for item in os.environ["BLOB_CONNECTION_STRING"].strip("'").split(";")
        if "=" in item
    )
    endpoint = parts["BlobEndpoint"]
    account = parts["AccountName"]
    url = f"{endpoint}/{path}"
    headers = {
        "x-ms-date": formatdate(usegmt=True),
        "x-ms-version": "2021-08-06",
        **(extra or {}),
    }
    canonical_headers = "".join(
        f"{name}:{value}\n" for name, value in sorted(headers.items())
    )
    length = str(len(body)) if body else ""
    resource = f"/{account}{urlsplit(url).path}"
    to_sign = f"{method}\n\n\n{length}\n\n{content_type}\n\n\n\n\n\n\n{canonical_headers}{resource}"
    key = base64.b64decode(parts["AccountKey"])
    signature = base64.b64encode(
        hmac.new(key, to_sign.encode(), hashlib.sha256).digest()
    ).decode()
    headers["Authorization"] = f"SharedKey {account}:{signature}"
    if content_type:
        headers["Content-Type"] = content_type
    return url, headers


def blob_get(path):
    """The blob's bytes exactly as stored (not decoded), with the headers a PUT needs to store them back unchanged."""
    url, headers = _signed("GET", path)
    with httpx.stream("GET", url, headers=headers, timeout=30, trust_env=False) as r:
        assert r.status_code == 200, f"GET {path}: {r.status_code}"
        return (
            b"".join(r.iter_raw()),
            r.headers.get("content-type", ""),
            r.headers.get("content-encoding", ""),
        )


def blob_exists(path):
    url, headers = _signed("HEAD", path)
    return (
        httpx.head(url, headers=headers, timeout=30, trust_env=False).status_code == 200
    )


def blob_delete(path):
    url, headers = _signed("DELETE", path)
    r = httpx.delete(url, headers=headers, timeout=30, trust_env=False)
    assert r.status_code == 202, f"DELETE {path}: {r.status_code} {r.text[:200]}"


def blob_put(path, saved):
    body, content_type, encoding = saved
    extra = {"x-ms-blob-type": "BlockBlob"}
    if encoding:
        extra["x-ms-blob-content-encoding"] = encoding
    url, headers = _signed("PUT", path, body, extra, content_type)
    r = httpx.put(url, headers=headers, content=body, timeout=30, trust_env=False)
    assert r.status_code == 201, f"PUT {path}: {r.status_code} {r.text[:200]}"


def test_T43_drill_restores_and_replays(
    stack, clock, dev_user, bare_remote, fake_agent, ch_query, wait_for
):
    """NFR-010, NFR-011, OPS-008, FCT-013, ING-013: backup at t0, more events after t0, drill: scratch equals live, exit 0, PASS."""
    clock.reset()  # earlier tests (T33, T41) move the server clock; batches must be stamped with real time
    started = datetime.now(
        UTC
    )  # the drill looks at data after this: other tests share the stack
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t43-{uuid.uuid4().hex[:8]}"))
    before_shas = make_commits(dev, repo, fake_agent, 2)
    wait_for_shas(ch_query, wait_for, before_shas)

    at_backup = live_counts(
        ch_query, started
    )  # before the backup: the restored data holds at least this
    taken = drill(["local-backup"])
    assert taken.returncode == 0, taken.stdout + taken.stderr

    after_shas = []
    for n in range(8):
        agent = fake_agent(dev, repo)
        agent.write(
            f"src/later_{n}.py", "".join(f"print({i})\n" for i in range(12 + n))
        )
        after_shas.append(dev.commit(repo, f"later {n}"))
    wait_for_shas(ch_query, wait_for, after_shas)
    live = live_counts(ch_query, started)
    assert live["gitai_events_raw"] > at_backup["gitai_events_raw"], (
        "no events after the backup"
    )

    done = drill(["local"], key=replay_key(stack), since=started)
    out = done.stdout + done.stderr
    assert done.returncode == 0, out
    assert out.strip().splitlines()[-1] == "PASS", out
    counts = table_counts(done.stdout)
    for table in ("gitai_events_raw", "fact_committed", "fact_checkpoint"):
        live_n, scratch_n, result = counts[table]
        assert live_n == scratch_n and result == "ok", (table, counts[table], out)
    # the restore itself carries the rows from before the backup: they are in the scratch instance before any replay, so a
    # restore that does nothing fails here (the replay window cannot produce them in this assertion's place)
    before_replay = restored_counts(out)
    for table in ("gitai_events_raw", "fact_committed"):
        assert before_replay[table] >= at_backup[table] > 0, (
            table,
            before_replay,
            at_backup,
        )
    assert before_replay["gitai_events_raw"] < counts["gitai_events_raw"][1], (
        "the rows written after the backup are not in the restored data"
    )
    # the drill empties its scratch instance when it ends, so growth is read from its table: the restored backup alone has the
    # at-backup counts, so the rows written after t0 can only have come from the replay of raw/
    for table in ("gitai_events_raw", "fact_committed"):
        assert counts[table][1] > at_backup[table], (table, counts[table], at_backup)
    # the drill prints its phases, the restore throughput and the backup age (hand-off notes)
    assert "phase restore" in out and "GB/min" in out and "RPO" in out, out


def test_T43_drill_is_idempotent(
    stack, clock, dev_user, bare_remote, fake_agent, ch_query, wait_for
):
    """OPS-008: the drill empties its scratch instance, so a second run gives the same verdict and the same counts."""
    clock.reset()
    started = datetime.now(UTC)
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t43-{uuid.uuid4().hex[:8]}"))
    shas = make_commits(dev, repo, fake_agent, 2)
    wait_for_shas(ch_query, wait_for, shas)
    assert drill(["local-backup"]).returncode == 0
    key = replay_key(stack)
    first = drill(["local"], key=key, since=started)
    second = drill(["local"], key=key, since=started)
    assert first.returncode == 0, first.stdout + first.stderr
    assert second.returncode == 0, second.stdout + second.stderr
    assert (
        table_counts(first.stdout)["fact_committed"]
        == table_counts(second.stdout)["fact_committed"]
    )


def test_T43_drill_refuses_the_live_clickhouse():
    """NFR-010 (rule: the drill never writes to the live ClickHouse): a scratch URL equal to the live one is refused with exit 2."""
    env = {
        **os.environ,
        "DRILL_CLICKHOUSE_URL": os.environ["CLICKHOUSE_URL"],
        "DRILL_API_KEY": "gai_unused",
    }
    done = subprocess.run(
        ["bash", str(DRILL), "local"],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert done.returncode == 2, done.stdout + done.stderr
    assert "refusing to run" in done.stderr


def test_T43_drill_detects_gap(
    stack, clock, dev_user, bare_remote, fake_agent, pg_query, ch_query, wait_for
):
    """NFR-010, OPS-008: with one raw batch missing from Azurite the replay cannot rebuild it: FAIL, exit 1, the mismatching table is named."""
    clock.reset()
    started = datetime.now(UTC)
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t43-{uuid.uuid4().hex[:8]}"))
    base = make_commits(dev, repo, fake_agent, 1)
    wait_for_shas(ch_query, wait_for, base)
    assert drill(["local-backup"]).returncode == 0
    taken_at = datetime.now(UTC)

    agent = fake_agent(dev, repo)
    agent.write("src/gap.py", "".join(f"print({i})\n" for i in range(15)))
    sha = dev.commit(repo, "the commit whose batch goes missing")
    wait_for_shas(ch_query, wait_for, [sha])
    batches = pg_query(
        "SELECT id, blob_key FROM raw_batches WHERE kind = 'metrics' AND received_at > %s AND received_at <= now() AND org_id = %s "
        "AND held_for_person_id IS NULL ORDER BY size_bytes DESC",
        (taken_at, os.environ["ORG_ID"]),
    )
    assert batches, "no metrics batch was archived after the backup"
    victim = batches[0]
    path = f"raw/{victim['blob_key']}"
    saved = blob_get(path)
    blob_delete(path)
    assert not blob_exists(path), f"{path} is still there after the delete"
    try:
        done = drill(["local"], key=replay_key(stack), since=started)
    finally:
        blob_put(path, saved)
    out = done.stdout + done.stderr
    assert done.returncode == 1, out
    assert "FAIL" in out.splitlines()[-1], out
    counts = table_counts(done.stdout)
    assert any(
        table in CORE and result == "MISMATCH"
        for table, (_, _, result) in counts.items()
    ), out
    assert str(victim["id"]) in out, "the failed batch id is printed"
