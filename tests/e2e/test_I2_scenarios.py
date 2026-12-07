"""I2 integration scenarios: everything a developer machine sends arrives correctly and safely (docs/tasks/I2-telemetry.md).

Requirement IDs: ORG-014, OTL-020, ING-001, ING-002, ING-003, ING-005, ING-006, ING-007, ING-010, ING-011, ING-012,
ING-013, ING-015, TRN-001, TRN-003, TRN-004, TRN-005, TRN-009, TRN-010, TRN-011, TRN-012, OTL-001, OTL-002, OTL-003,
OTL-004, OTL-008, OTL-009, OTL-012, OTL-013, OTL-014, OTL-017, CMP-004, CMP-005, CMP-012, CMP-013, CMP-014, NFR-009,
PRV-014, PRV-017.

Helpers of earlier checkpoints and tasks are imported, not copied (I1's Azurite reader, T19's token signing and OTLP
poster, T18's job runner, T21's CAS helpers). Rows are found by a unique session id, SHA or service name per test, so
nothing assumes an empty database. Skips: `test_I2_pending_otlp_held` when T48 is not merged (only when every answer is
403 `pending_approval`), and `test_I2_user_token` when the Linux helper binary is absent (`task otel-helper:linux`).
"""

import hashlib
import importlib.util
import itertools
import json
import os
import re
import subprocess
import time
import uuid
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
from lib.dev import kill_processes_with_home
from lib.stack import new_client
from test_I1_scenarios import _blob_get, _raw_bytes
from test_T18_otel import ch_exec, run_job
from test_T19_otel_tokens import (
    DEFAULT_ORG,
    HELPER_BIN,
    MODE,
    ORGS_SQL,
    access_token,
    count_rows,
    decode,
    emails_for,
    fixture_requests,
    mint,
    otel_token,
    post_otlp,
    shared_token,
)
from test_T21_cas_bundles import _auth, _obj, _read, _unique, _upload

FIXTURES = (
    Path("/fixtures/otel")
    if Path("/fixtures/otel").is_dir()
    else Path(__file__).resolve().parents[1] / "fixtures" / "otel"
)
CLIENT_CONFIG = Path(__file__).resolve().parents[2] / "deploy" / "client-config"
PINNED = os.environ.get(
    "GITAI_PINNED_VERSION",
    (CLIENT_CONFIG / "releases" / "PINNED_VERSION").read_text().strip(),
)
CHANNELS = ["latest", "next", "enterprise-latest", "enterprise-next"]
PROMPT_KEYS = {
    "prompt",
    "prompt_text",
    "user_prompt",
    "response",
    "tool_input",
    "tool_parameters",
    "tool_result",
}

proxy_only = pytest.mark.skipif(
    MODE != "proxy", reason="the api proxy is off outside proxy mode (OTL-021)"
)


def _email(label, domain="acme.test"):
    return f"{label}-{uuid.uuid4().hex[:8]}@{domain}"


def _remote(bare_remote, label="i2"):
    return bare_remote(f"acme/{label}-{uuid.uuid4().hex[:8]}")


def _ai_session(dev, repo, fake_agent, lines=12, path="src/feature.py"):
    """The M3 scenario: a base commit, then an agent writes `lines` lines and the developer commits them."""
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo)
    agent.write(path, "".join(f"value_{i} = {i}\n" for i in range(lines)))
    return agent, dev.commit(repo, "add feature")


def _default_org(pg_query):
    row = pg_query("SELECT id::text AS id, slug FROM orgs WHERE is_default")[0]
    return row["id"], row["slug"]


def _committed_event(sha, repo_url, author, ai=0, human=3):
    """One valid Committed event in the wire format of tests/fixtures/metrics/committed_basic.json."""
    return {
        "t": int(time.time()),
        "e": 1,
        "v": {"0": human, "3": ["all"], "5": [ai]},
        "a": {"0": "1.7.7", "1": repo_url, "2": author, "3": sha},
    }


def _upload_metrics(stack, dev, events, headers=None):
    body = json.dumps({"v": 1, "events": events}).encode()
    return stack.client.post(
        f"{stack.base_url}/worker/metrics/upload",
        headers={**_auth(dev), "Content-Type": "application/json", **(headers or {})},
        content=body,
    )


def _committed_rows(ch_query, sha):
    return int(
        ch_query(
            "SELECT count() AS n FROM fact_committed FINAL WHERE commit_sha = {sha:String}",
            {"sha": sha},
        )[0]["n"]
    )


def _raw_rows(ch_query, sha):
    return int(
        ch_query(
            "SELECT count() AS n FROM gitai_events_raw FINAL WHERE JSONExtractString(attrs, '3') = {sha:String}",
            {"sha": sha},
        )[0]["n"]
    )


# ---- metrics: committed, checkpoints, large commits, partial errors, replays (T16) --------------------------------------


def test_I2_committed_matches_stats(
    dev_user, bare_remote, fake_agent, ch_query, wait_for
):
    """ING-001, ING-006: the agent writes 30 lines, alice edits 5 of them; the server's fact equals `git-ai stats`."""
    alice = dev_user(_email("alice"))
    repo = alice.clone(_remote(bare_remote))
    alice.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(alice, repo)
    agent.write("src/feature.py", "".join(f"value_{i} = {i}\n" for i in range(30)))
    lines = (repo / "src/feature.py").read_text().splitlines()
    for index in range(5):
        lines[index * 3] = f"edited_by_alice_{index} = {index}"
    alice.human_edit(repo, "src/feature.py", "\n".join(lines) + "\n")
    sha = alice.commit(repo, "add feature")
    stats = json.loads(alice.git_ai("stats", sha, "--json", cwd=repo).stdout)
    assert stats["ai_additions"] > 0

    def per_tool():
        return (
            ch_query(
                "SELECT sum(ai_additions) AS ai_additions, sum(ai_accepted) AS ai_accepted FROM fact_committed FINAL "
                "WHERE commit_sha = {sha:String} AND tool != 'all' HAVING count() > 0",
                {"sha": sha},
            )
            or None
        )

    row = wait_for(per_tool, timeout=90, message=f"no fact_committed row for {sha}")[0]
    assert int(row["ai_additions"]) == stats["ai_additions"]
    assert int(row["ai_accepted"]) == stats["ai_accepted"]
    total = ch_query(
        "SELECT git_diff_added_lines, ai_additions FROM fact_committed FINAL WHERE commit_sha = {sha:String} AND tool = 'all'",
        {"sha": sha},
    )
    assert len(total) == 1
    assert int(total[0]["git_diff_added_lines"]) == stats["git_diff_added_lines"]


def test_I2_checkpoint_rows(dev_user, bare_remote, fake_agent, ch_query, wait_for):
    """ING-007: `fact_checkpoint` rows of kind ai_agent, one per file per checkpoint, `lines_added` > 0."""
    alice = dev_user(_email("alice"))
    repo = alice.clone(_remote(bare_remote))
    alice.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(alice, repo)
    files = ["src/one.py", "src/two.py"]
    for name in files:
        agent.write(name, "".join(f"value_{i} = {i}\n" for i in range(10)))
    alice.commit(repo, "add two files")

    def checkpoints():
        found = ch_query(
            "SELECT file_path, checkpoint_ts, lines_added FROM fact_checkpoint FINAL "
            "WHERE session_id = {s:String} AND kind = 'ai_agent'",
            {"s": agent.session_key},
        )
        return found if {row["file_path"] for row in found} >= set(files) else None

    found = wait_for(
        checkpoints, timeout=90, message="no ai_agent checkpoint rows for both files"
    )
    assert all(int(row["lines_added"]) > 0 for row in found)
    pairs = [(row["file_path"], row["checkpoint_ts"]) for row in found]
    assert len(pairs) == len(set(pairs)), "two rows for one file at one checkpoint"
    for name in files:
        assert sum(1 for path, _ in pairs if path == name) == 1


def test_I2_large_commit_no_committed(
    dev_user, bare_remote, fake_agent, ch_query, wait_for
):
    """05 section 0 F7, CMP-013 (large commits): 7,000 added lines give a note and no Committed metric, with no error."""
    alice = dev_user(_email("alice"))
    repo = alice.clone(_remote(bare_remote, "i2big"))
    alice.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(alice, repo)
    agent.write("src/big.py", "".join(f"value_{i} = {i}\n" for i in range(7000)))
    sha = alice.commit(repo, "add a large file")
    assert alice.wait_note_server(sha, timeout=60)
    # a small commit afterwards is the clock: when its row has arrived, the large commit's flush has had its turn
    control = alice.commit(repo, "small", {"small.txt": "one\ntwo\nthree\n"})
    wait_for(
        lambda: _committed_rows(ch_query, control),
        timeout=90,
        message="the control commit's fact_committed row never arrived",
    )
    assert _committed_rows(ch_query, sha) == 0


def test_I2_metrics_batch_partial_error(stack, dev_user, ch_query, wait_for):
    """ING-002, CMP-014: one malformed event is reported by index, the other events are stored; the status is 200."""
    alice = dev_user(_email("alice"))
    repo_url = f"https://github.com/acme/i2-partial-{uuid.uuid4().hex[:8]}"
    author = f"Alice <{alice.email}>"
    first, second = uuid.uuid4().hex + "00000000", uuid.uuid4().hex + "11111111"
    shas = [first[:40], second[:40]]
    events = [
        _committed_event(shas[0], repo_url, author),
        {"t": "oops", "e": 1},
        _committed_event(shas[1], repo_url, author),
    ]
    response = _upload_metrics(stack, alice, events)
    assert response.status_code == 200, response.text
    errors = response.json()["errors"]
    assert [error["index"] for error in errors] == [1]
    assert isinstance(errors[0]["error"], str) and errors[0]["error"]
    for sha in shas:
        wait_for(
            lambda sha=sha: _committed_rows(ch_query, sha),
            timeout=60,
            message=f"event {sha} was not stored",
        )


def test_I2_metrics_replay_idempotent(stack, dev_user, pg_query, ch_query, wait_for):
    """ING-010: the same batch posted three times leaves one row (FINAL counts unchanged after the first)."""
    alice = dev_user(_email("alice"))
    sha = (uuid.uuid4().hex + uuid.uuid4().hex)[:40]
    # one event, posted as is three times: the event hash covers the event, not the upload
    events = [
        _committed_event(
            sha,
            f"https://github.com/acme/i2-replay-{uuid.uuid4().hex[:8]}",
            f"Alice <{alice.email}>",
        )
    ]
    assert _upload_metrics(stack, alice, events).status_code == 200
    wait_for(
        lambda: _committed_rows(ch_query, sha),
        timeout=60,
        message="the first post was not stored",
    )
    counts = (_committed_rows(ch_query, sha), _raw_rows(ch_query, sha))
    assert counts[0] == 1
    for _ in range(2):
        assert _upload_metrics(stack, alice, events).status_code == 200
    # barrier instead of a sleep: a control event posted after the repeats is stored, so the repeats had their turn
    control = (uuid.uuid4().hex + uuid.uuid4().hex)[:40]
    assert (
        _upload_metrics(
            stack,
            alice,
            [_committed_event(control, events[0]["a"]["1"], f"Alice <{alice.email}>")],
        ).status_code
        == 200
    )
    wait_for(
        lambda: _committed_rows(ch_query, control),
        timeout=60,
        message="the control event was not stored",
    )
    assert (_committed_rows(ch_query, sha), _raw_rows(ch_query, sha)) == counts
    # every post was archived (D52) although the rows did not multiply
    archived = [
        row
        for row in pg_query(
            "SELECT blob_key FROM raw_batches WHERE kind = 'metrics' AND principal_id = %s",
            (alice.session.person_id,),
        )
        if sha.encode() in _raw_bytes(_blob_get(row["blob_key"]))
    ]
    assert len(archived) == 3


def test_I2_ingest_throughput(stack, dev_user, ch_query, wait_for):
    """ING-003, NFR-009 (measurement): a 2,000 event batch is stored in full; the observed rate goes to the report."""
    alice = dev_user(_email("alice"))
    repo_url = f"https://github.com/acme/i2-rate-{uuid.uuid4().hex[:8]}"
    stamp = uuid.uuid4().hex[:12]
    events = [
        _committed_event(
            hashlib.sha1(f"{stamp}-{index}".encode()).hexdigest(),
            repo_url,
            f"Alice <{alice.email}>",
        )
        for index in range(2000)
    ]
    started = time.monotonic()
    response = _upload_metrics(stack, alice, events)
    elapsed = time.monotonic() - started
    assert response.status_code == 200, response.text
    assert response.json()["errors"] == []

    def stored():
        found = int(
            ch_query(
                "SELECT count() AS n FROM fact_committed FINAL WHERE repo_url = {r:String} AND tool = 'all'",
                {"r": repo_url},
            )[0]["n"]
        )
        return found if found == 2000 else None

    wait_for(stored, timeout=90, message="not all 2,000 events were stored")
    print(
        f"I2 THROUGHPUT: 2000 events accepted in {elapsed:.2f} s = {2000 / elapsed:.0f} events/s (request time)"
    )


# ---- transcripts (T17) -------------------------------------------------------------------------------------------------


def test_I2_transcript_stored_and_owner_only(
    stack, dev_user, bare_remote, fake_agent, pg_query, ch_query, wait_for
):
    """TRN-001, TRN-003, TRN-004, TRN-005: owner 200, a member 403, an org admin 200 with an audit row, a platform
    superuser 200 with an audit row in alice's org, a platform analyst 403 (09 section 10 G34 item 10)."""
    alice = dev_user(_email("alice"))
    repo = alice.clone(_remote(bare_remote))
    agent, _ = _ai_session(alice, repo, fake_agent)
    org_id, org_slug = _default_org(pg_query)
    path = f"/v1/sessions/{agent.session_key}/transcript"

    def owner_read():
        response = alice.session.get(path)
        if response.status_code != 200:
            return None
        return response.json() if response.json()["events"] else None

    body = wait_for(owner_read, timeout=90, message="alice cannot read her transcript")
    assert body["owner_person_id"] == alice.session.person_id
    assert all(event["external_event_id"] for event in body["events"])
    assert any(event["raw_json"] is not None for event in body["events"])

    bob = stack.session(_email("bob"))
    refused = bob.get(path)
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "forbidden"

    def audits(actor_email):
        return pg_query(
            "SELECT count(*) AS n FROM audit_log a JOIN people p ON p.id = a.actor_person_id "
            "WHERE a.action = 'transcript.read' AND a.target = %s AND a.org_id = %s AND lower(p.primary_email) = %s",
            (agent.session_key, org_id, actor_email.lower()),
        )[0]["n"]

    # PRV2: an admin and a superuser read another person's transcript only inside an access window
    reason = {"reason": "I2 scenario: reading a transcript for the test"}
    admin = stack.session(_email("admin"), role="admin")
    closed = admin.get(path)
    assert closed.status_code == 403
    assert closed.json()["error"]["code"] == "person_access_reason_required"
    assert audits(admin.email) == 0
    assert admin.post("/v1/admin/person-access", json=reason).status_code == 201
    assert admin.get(path).status_code == 200
    assert audits(admin.email) == 1

    superuser = stack.session(_email("super"), platform_role="superuser")
    org_header = {"X-Gitai-Org": org_slug}
    no_window = superuser.get(path, headers=org_header)
    assert no_window.status_code == 403
    assert no_window.json()["error"]["code"] == "person_access_reason_required"
    opened = superuser.post("/v1/admin/person-access", json=reason, headers=org_header)
    assert opened.status_code == 201, opened.text
    as_super = superuser.get(path, headers=org_header)
    assert as_super.status_code == 200, as_super.text
    assert audits(superuser.email) == 1

    analyst = stack.session(_email("analyst"), platform_role="analyst")
    as_analyst = analyst.get(path, headers={"X-Gitai-Org": org_slug})
    assert as_analyst.status_code == 403, as_analyst.text
    assert audits(analyst.email) == 0
    # the owner's own reads write no audit row
    assert audits(alice.email) == 0


_CLOCK_STEPS = itertools.count()


def _excluded_session(dev_user, bare_remote, fake_agent, pg_query, clock):
    """An agent session in `acme/secret-repo`-like repo whose URL is on prompt_exclusion_patterns (D25); returns what the tests need."""
    name = f"acme/i2-secret-{uuid.uuid4().hex[:8]}"
    org_id, _ = _default_org(pg_query)
    pg_query(
        "INSERT INTO settings (org_id, key, value) VALUES (%s, 'prompt_exclusion_patterns', %s::jsonb) "
        "ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
        (org_id, json.dumps({"add": [f"https://github.com/{name}"], "remove": []})),
    )
    # the matcher caches the list for 60 s of server time and only counts forward (core/src/exclusion.ts). The clock fixture
    # resets to real time after a test, so a second test within a minute would still see the first test's cache entry
    # (fetched at its own advanced time); every use therefore advances 300 s further than the one before.
    clock.advance(timedelta(seconds=61 + 300 * next(_CLOCK_STEPS)))
    alice = dev_user(_email("alice"))
    repo = alice.clone(bare_remote(name))
    agent, sha = _ai_session(alice, repo, fake_agent)
    return alice, agent, sha, org_id


def _drop_exclusion(pg_query, org_id):
    pg_query(
        "DELETE FROM settings WHERE org_id = %s AND key = 'prompt_exclusion_patterns'",
        (org_id,),
    )


def test_I2_prompt_exclusion(
    dev_user, bare_remote, fake_agent, pg_query, ch_query, wait_for, clock
):
    """ING-011, PRV-017: an excluded repo keeps session metadata and loses `raw_json` (D25)."""
    alice, agent, _, org_id = _excluded_session(
        dev_user, bare_remote, fake_agent, pg_query, clock
    )
    try:

        def rows():
            return (
                ch_query(
                    "SELECT external_event_id, excluded, raw_json, tool, repo_url FROM fact_session_events FINAL "
                    "WHERE session_id = {s:String}",
                    {"s": agent.session_key},
                )
                or None
            )

        found = wait_for(rows, timeout=120, message="no session event rows")
        assert all(row["excluded"] == 1 and row["raw_json"] == "" for row in found)
        assert all(
            row["external_event_id"] and row["tool"] == "claude" for row in found
        )
        body = alice.session.get(f"/v1/sessions/{agent.session_key}/transcript").json()
        assert body["events"] and all(
            event["raw_json"] is None for event in body["events"]
        )
    finally:
        _drop_exclusion(pg_query, org_id)


def _archived_session_events(pg_query, session_key, since):
    """The SessionEvent events (event id 5) of `session_key` in every metrics batch archived since `since`, from Azurite."""
    found = []
    for row in pg_query(
        "SELECT blob_key FROM raw_batches WHERE kind = 'metrics' AND received_at >= %s ORDER BY received_at",
        (since,),
    ):
        response = _blob_get(row["blob_key"])
        if response.status_code != 200:
            continue
        text = _raw_bytes(response).decode()
        if session_key not in text:
            continue
        found.extend(
            event
            for event in json.loads(text)["events"]
            if isinstance(event, dict)
            and event.get("e") == 5
            and event.get("a", {}).get("24") == session_key
        )
    return found


def test_I2_exclusion_before_archive(
    dev_user, bare_remote, fake_agent, pg_query, ch_query, wait_for, clock
):
    """09 section 10 C1, PRV-017: the archived blob of an excluded repo's batch holds no SessionEvent payload; a normal
    repo's archived batch does (the control that proves the check can see a payload)."""
    started = pg_query("SELECT now() AS t")[0]["t"]
    alice, agent, _, org_id = _excluded_session(
        dev_user, bare_remote, fake_agent, pg_query, clock
    )
    try:
        events = wait_for(
            lambda: _archived_session_events(pg_query, agent.session_key, started),
            timeout=90,
            message="no archived batch holds the excluded session's events",
        )
    finally:
        _drop_exclusion(pg_query, org_id)
    payloads = [event["v"].get("0") for event in events]
    assert all(payload is None for payload in payloads), (
        f"a payload reached the raw archive: {str(payloads)[:600]}"
    )
    assert all(event["v"].get("1") for event in events), (
        "the event ids (metadata) must stay"
    )
    blobs = " ".join(
        _raw_bytes(_blob_get(row["blob_key"])).decode()
        for row in pg_query(
            "SELECT blob_key FROM raw_batches WHERE kind = 'metrics' AND received_at >= %s",
            (started,),
        )
        if agent.session_key in _raw_bytes(_blob_get(row["blob_key"])).decode()
    )
    assert "tool_use" not in blobs and "tool_result" not in blobs

    # control: the same shape of session in a repo that is not excluded keeps its payload in the archive
    normal = alice.clone(bare_remote(f"acme/i2-open-{uuid.uuid4().hex[:8]}"))
    other, _ = _ai_session(alice, normal, fake_agent)
    kept = wait_for(
        lambda: _archived_session_events(pg_query, other.session_key, started),
        timeout=90,
        message="no archived batch for the control session",
    )
    assert any(isinstance(event["v"].get("0"), dict) for event in kept)


def test_I2_client_install_tracked(
    stack, dev_user, bare_remote, fake_agent, pg_query, wait_for
):
    """ING-015, ING-014: after alice's uploads there is a `client_installs` row for her install with the client version,
    her person and the upload times; the OS arrives with the daemon's heartbeat (every 15 minutes, 05 section 4), which
    this test posts for the same install with her own credentials."""
    alice = dev_user(_email("alice"))
    repo = alice.clone(_remote(bare_remote))
    _ai_session(alice, repo, fake_agent)

    def install():
        found = pg_query(
            "SELECT i.install_id, i.git_ai_version, i.last_metrics_at, i.last_notes_at FROM client_installs i "
            "JOIN people p ON p.id = i.person_id WHERE lower(p.primary_email) = %s",
            (alice.email.lower(),),
        )
        return (
            found[0]
            if found and found[0]["last_metrics_at"] and found[0]["last_notes_at"]
            else None
        )

    row = wait_for(
        install,
        timeout=90,
        message="no client_installs row of alice with metrics and notes times",
    )
    assert re.match(r"^\d+\.\d+\.\d+", row["git_ai_version"])
    beat = {
        "version": 1,
        "install_id": row["install_id"],
        "git_ai_version": row["git_ai_version"],
        "events": [
            {
                "id": str(uuid.uuid4()),
                "kind": "heartbeat",
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "level": "info",
                "message": "alive",
                "fields": {"uptime_seconds": 60, "os": "linux", "arch": "x86_64"},
            }
        ],
    }
    response = stack.client.post(
        f"{stack.base_url}/worker/logs/upload",
        headers={
            **_auth(alice),
            "X-Distinct-ID": row["install_id"],
            "User-Agent": f"git-ai/{row['git_ai_version']}",
        },
        json=beat,
    )
    assert response.status_code == 200, response.text
    wait_for(
        lambda: (
            pg_query(
                "SELECT os FROM client_installs WHERE install_id = %s",
                (row["install_id"],),
            )[0]["os"]
            == "linux"
        ),
        timeout=30,
        message="the heartbeat did not set the OS",
    )


# ---- OTel through the api proxy (T18, T19) -----------------------------------------------------------------------------


def _log_rows(ch_query, sid):
    return ch_query(
        "SELECT Body, mapKeys(LogAttributes) AS keys, LogAttributes FROM gitai.otel_logs FINAL WHERE LogAttributes['session.id'] = {s:String}",
        {"s": sid},
    )


@proxy_only
def test_I2_otel_fixture_to_facts(stack, ch_query, wait_for):
    """OTL-001, OTL-002, OTL-009, OTL-012: with one org, the shared (pilot) token through `/v1/otlp/v1/*` fills the facts."""
    sid = str(uuid.uuid4())
    post_otlp(stack, fixture_requests(sid), shared_token(), expect=200)
    wait_for(
        lambda: ch_query(
            "SELECT count() AS n FROM gitai.fact_edit_decisions FINAL WHERE session_id = {s:String}",
            {"s": sid},
        )[0]["n"],
        timeout=60,
        message="no fact_edit_decisions rows",
    )
    wait_for(
        lambda: ch_query(
            "SELECT count() AS n FROM gitai.fact_cc_cost FINAL WHERE session_id = {s:String}",
            {"s": sid},
        )[0]["n"],
        timeout=60,
        message="no fact_cc_cost rows",
    )
    wait_for(lambda: _log_rows(ch_query, sid), timeout=60, message="no otel_logs rows")
    assert [row["o"] for row in ch_query(ORGS_SQL, {"s": sid})] == [DEFAULT_ORG]
    for row in _log_rows(ch_query, sid):
        assert not PROMPT_KEYS & set(row["keys"]), row["keys"]
        assert row["Body"] == ""


@proxy_only
def test_I2_otel_identity_from_token(stack, ch_query, wait_for):
    """OTL-020, OTL-003: with alice's OTel token and `user.email` rewritten to bob's, rows carry alice's email only."""
    alice_email, bob_email = (
        _email("alice", "example.com"),
        _email("bob", "example.com"),
    )
    alice = stack.session(alice_email)
    token = otel_token(stack, access_token(stack, alice)).json()["token"]
    sid = str(uuid.uuid4())
    post_otlp(
        stack, fixture_requests(sid, {"dev1@example.com": bob_email}), token, expect=200
    )
    wait_for(lambda: emails_for(ch_query, sid), timeout=60, message="no rows")
    assert emails_for(ch_query, sid) == [alice_email]
    assert (
        int(
            ch_query(
                "SELECT count() AS n FROM gitai.otel_metrics_sum FINAL WHERE Attributes['session.id'] = {s:String} "
                "AND Attributes['user.email'] = {e:String}",
                {"s": sid, "e": bob_email},
            )[0]["n"]
        )
        == 0
    )


@proxy_only
def test_I2_otel_org_from_home(stack, org, ch_query, wait_for):
    """ORG-014: erin, whose home is Globex, posts through the proxy; the rows carry Globex's `gitai.org_id`."""
    slug = f"globex-{uuid.uuid4().hex[:6]}"
    globex = org(slug)
    erin_email = _email("erin", "example.com")
    erin = stack.session(erin_email, orgs=[{"slug": slug, "role": "member"}], home=slug)
    token = otel_token(stack, access_token(stack, erin)).json()["token"]
    assert decode(token)["org_id"] == globex["id"]
    sid = str(uuid.uuid4())
    post_otlp(stack, fixture_requests(sid), token, expect=200)
    wait_for(lambda: emails_for(ch_query, sid), timeout=60, message="no rows")
    assert [row["o"] for row in ch_query(ORGS_SQL, {"s": sid})] == [globex["id"]]
    assert emails_for(ch_query, sid) == [erin_email]


@proxy_only
def test_I2_pending_otlp_held(stack, pg_query, ch_query, wait_for):
    """ORG-021 (09 section 10 G35 item 8): a pending person's OTLP post is 2xx, held under raw/pending/{person_id}/,
    and reaches no `otel_*` table."""
    org_id, org_slug = _default_org(pg_query)
    address = _email("pending", "example.com")
    stack.session(address, pending_org=org_slug)
    person_id = pg_query(
        "SELECT id::text AS id FROM people WHERE lower(primary_email) = %s",
        (address.lower(),),
    )[0]["id"]
    sid = str(uuid.uuid4())
    token = mint(person_id, address, org_id, pending=True)
    responses = post_otlp(stack, fixture_requests(sid), token)
    assert all(200 <= response.status_code < 300 for response in responses), [
        (r.status_code, r.text[:200]) for r in responses
    ]
    held = pg_query(
        "SELECT kind, blob_key FROM raw_batches WHERE held_for_person_id = %s ORDER BY kind",
        (person_id,),
    )
    assert {row["kind"] for row in held} >= {"otlp_metrics", "otlp_logs"}
    assert all(row["blob_key"].startswith(f"raw/pending/{person_id}/") for row in held)
    # barrier instead of a sleep: a control session posted afterwards reaches the tables, so the pending batch had its turn
    control = str(uuid.uuid4())
    post_otlp(stack, fixture_requests(control), shared_token(), expect=200)
    wait_for(
        lambda: _log_rows(ch_query, control),
        timeout=60,
        message="the control session did not arrive",
    )
    assert count_rows(ch_query, sid) == 0
    assert _log_rows(ch_query, sid) == []


@proxy_only
def test_I2_otel_content_stripped(stack, ch_query, wait_for):
    """OTL-009, PRV-017: `claude-code-with-content.jsonl` is stored without `prompt`, `tool_input` and their text."""
    session_id = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    sid = str(uuid.uuid4())
    text = (
        (FIXTURES / "claude-code-with-content.jsonl")
        .read_text()
        .replace(session_id, sid)
    )
    requests = [
        ("logs" if "resourceLogs" in line else "metrics", json.loads(line))
        for line in text.splitlines()
        if line.strip()
    ]
    post_otlp(stack, requests, shared_token(), expect=200)
    rows = wait_for(
        lambda: _log_rows(ch_query, sid), timeout=60, message="no otel_logs rows"
    )
    for row in rows:
        assert not PROMPT_KEYS & set(row["keys"]), row["keys"]
        assert row["Body"] == ""
        assert "FAKE-" not in json.dumps(row["LogAttributes"])
    assert rows


def _unique_codex(svc):
    text = (FIXTURES / "codex-cli-session.jsonl").read_text().replace("codex-cli", svc)
    return [
        ("logs" if "resourceLogs" in line else "metrics", json.loads(line))
        for line in text.splitlines()
        if line.strip()
    ]


def _quarantined(ch_query, svc, table):
    return int(
        ch_query(
            f"SELECT count() AS n FROM otel_quarantine.{table} WHERE ServiceName = {{s:String}}",
            {"s": svc},
        )[0]["n"]
    )


@proxy_only
def test_I2_unknown_tool_quarantined(stack, pg_query, ch_query, wait_for):
    """OTL-008, OTL-013: an unknown tool lands in `otel_quarantine.*` only; discovery adds a `pending` source."""
    svc = f"codex-{uuid.uuid4().hex[:8]}"
    post_otlp(stack, _unique_codex(svc), shared_token(), expect=200)
    wait_for(
        lambda: _quarantined(ch_query, svc, "otel_logs"),
        timeout=60,
        message="no quarantined log row",
    )
    wait_for(
        lambda: _quarantined(ch_query, svc, "otel_metrics_sum"),
        timeout=60,
        message="no quarantined metric row",
    )
    for table in ("otel_logs", "otel_metrics_sum"):
        assert (
            int(
                ch_query(
                    f"SELECT count() AS n FROM gitai.{table} WHERE ServiceName = {{s:String}}",
                    {"s": svc},
                )[0]["n"]
            )
            == 0
        )
    for table in (
        "fact_edit_decisions",
        "fact_cc_cost",
        "fact_active_time",
        "fact_cc_api_errors",
    ):
        assert (
            int(
                ch_query(
                    f"SELECT count() AS n FROM gitai.{table} WHERE email = 'dev2@example.com'"
                )[0]["n"]
            )
            == 0
        )
    assert run_job(pg_query, wait_for, "otel_source_discovery", {})["status"] == "done"
    sources = pg_query(
        "SELECT status FROM otel_sources WHERE service_name = %s", (svc,)
    )
    assert [row["status"] for row in sources] == ["pending"]


@proxy_only
def test_I2_quarantine_replay(stack, pg_query, ch_query, wait_for):
    """OTL-014: onboarding with an allow-list moves the quarantined rows with only allow-listed attributes, and
    deletes them from quarantine. T47's onboard route is still a stub, so the job is enqueued directly (the card allows it)."""
    svc = f"codex-{uuid.uuid4().hex[:8]}"
    post_otlp(stack, _unique_codex(svc), shared_token(), expect=200)
    wait_for(
        lambda: _quarantined(ch_query, svc, "otel_logs"),
        timeout=60,
        message="no quarantined log row",
    )
    wait_for(
        lambda: ch_query(
            "SELECT count() > 0 AND max(IngestedAt) < now64(3) - toIntervalSecond(20) AS old "
            "FROM otel_quarantine.otel_metrics_sum WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["old"],
        timeout=90,
        message="quarantined rows missing or younger than the replay cutoff",
    )
    run_job(pg_query, wait_for, "otel_source_discovery", {})
    allow = {
        "resource": ["service.name"],
        "logs": ["event.name"],
        "metrics": [],
        "traces": [],
        "keep_log_body": False,
    }
    pg_query(
        "UPDATE otel_sources SET status = 'onboarded', allow_list = %s::jsonb, onboarded_at = now() WHERE service_name = %s",
        (json.dumps(allow), svc),
    )
    assert (
        run_job(pg_query, wait_for, "otel_quarantine_replay", {"service_name": svc})[
            "status"
        ]
        == "done"
    )
    assert _quarantined(ch_query, svc, "otel_logs") == 0
    assert _quarantined(ch_query, svc, "otel_metrics_sum") == 0
    rows = ch_query(
        "SELECT Body, mapKeys(LogAttributes) AS keys, mapKeys(ResourceAttributes) AS rkeys FROM gitai.otel_logs "
        "WHERE ServiceName = {s:String}",
        {"s": svc},
    )
    assert len(rows) == 1
    assert rows[0]["Body"] == "" and set(rows[0]["keys"]) == {"event.name"}
    assert {key for key in rows[0]["rkeys"] if not key.startswith("gitai.")} == {
        "service.name"
    }
    assert (
        int(
            ch_query(
                "SELECT count() AS n FROM gitai.otel_metrics_sum FINAL WHERE ServiceName = {s:String}",
                {"s": svc},
            )[0]["n"]
        )
        == 1
    )


def _run_helper(*args, home):
    env = {
        "HOME": str(home),
        "PATH": os.environ["PATH"],
        "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
    }
    return subprocess.run(
        [str(HELPER_BIN), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


@proxy_only
@pytest.mark.skipif(
    not (HELPER_BIN.is_file() and os.access(HELPER_BIN, os.X_OK)),
    reason="needs the Linux helper binary: run `task otel-helper:linux` first (E2E_OTEL_HELPER_BIN)",
)
def test_I2_user_token(stack, ch_query, wait_for, tmp_path):
    """OTL-004, OTL-020 (T19's prototype): the helper obtains alice's token; a forged `user.email` is overwritten."""
    alice_email = _email("alice", "example.com")
    session = stack.session(alice_email)
    home = tmp_path / "home"
    home.mkdir()
    login = subprocess.Popen(
        [str(HELPER_BIN), "login", "--base-url", stack.base_url],
        env={
            "HOME": str(home),
            "PATH": os.environ["PATH"],
            "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
        },
        stderr=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    seen = []
    try:
        code = None
        for line in login.stderr:
            seen.append(line)
            found = re.match(r"GITAI_USER_CODE=(\S+)", line)
            if found:
                code = found.group(1)
                break
        assert code, "the helper printed no user code:\n" + "".join(seen)
        assert session.post(f"/v1/device/{code}/approve").status_code == 204
        login.stderr.read()
        login.wait(timeout=120)
    finally:
        if login.poll() is None:
            login.kill()
    assert login.returncode == 0, "".join(seen)
    headers = json.loads(
        _run_helper("headers", "--base-url", stack.base_url, home=home).stdout
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    assert decode(token)["email"] == alice_email
    sid = str(uuid.uuid4())
    post_otlp(
        stack,
        fixture_requests(sid, {"dev1@example.com": "bob@acme.test"}),
        token,
        expect=200,
    )
    wait_for(lambda: emails_for(ch_query, sid), timeout=60, message="no rows")
    assert emails_for(ch_query, sid) == [alice_email]


def test_I2_session_id_join(
    dev_user, bare_remote, fake_agent, stack, ch_query, wait_for
):
    """F5, OTL-017 (06 M3): the OTel `session.id` of a Claude Code session is the session id of the hook payload, which is
    git-ai's `external_session_id`. The git-ai side runs with the stock client; the OTel side posts the session id the
    hook carried and joins the two fact tables on it."""
    alice = dev_user(_email("alice"))
    repo = alice.clone(_remote(bare_remote))
    agent, _ = _ai_session(alice, repo, fake_agent)

    def external():
        found = ch_query(
            "SELECT DISTINCT external_session_id FROM fact_checkpoint FINAL WHERE session_id = {s:String}",
            {"s": agent.session_key},
        )
        return found or None

    external_ids = wait_for(
        external, timeout=90, message="no checkpoint rows for the session"
    )
    assert [row["external_session_id"] for row in external_ids] == [agent.session_id]
    if MODE == "proxy":
        post_otlp(stack, fixture_requests(agent.session_id), shared_token(), expect=200)
        wait_for(
            lambda: emails_for(ch_query, agent.session_id),
            timeout=60,
            message="no OTel facts for the session",
        )
        joined = ch_query(
            "SELECT count() AS n FROM gitai.fact_edit_decisions e INNER JOIN gitai.fact_checkpoint c "
            "ON e.session_id = c.external_session_id WHERE c.session_id = {s:String}",
            {"s": agent.session_key},
        )
        assert int(joined[0]["n"]) > 0


def test_I2_prompt_storage_is_noop(
    dev_user, bare_remote, fake_agent, pg_query, ch_query, wait_for
):
    """CMP-012 (05 section 1 and Findings 1): `prompt_storage = local` in the client config changes nothing at the pinned
    commit: the transcript still uploads in full, and the client never calls the CAS or bundle endpoints."""
    alice = dev_user(_email("alice"))
    config_path = alice.home / ".git-ai" / "config.json"
    config = json.loads(config_path.read_text())
    config["prompt_storage"] = "local"
    config_path.write_text(json.dumps(config))
    # the daemon reads the config at start: stop it for good (as `DevUser.stop` does) and start a new one
    alice.git_ai("bg", "shutdown", check=False)
    kill_processes_with_home(alice.home)
    wait_for(
        lambda: alice.git_ai("bg", "start", check=False).returncode == 0,
        timeout=30,
        message="the daemon did not restart",
    )
    repo = alice.clone(_remote(bare_remote))
    agent, _ = _ai_session(alice, repo, fake_agent)

    def payloads():
        found = ch_query(
            "SELECT excluded, raw_json FROM fact_session_events FINAL WHERE session_id = {s:String}",
            {"s": agent.session_key},
        )
        return found or None

    rows = wait_for(
        payloads, timeout=90, message="no session events with prompt_storage = local"
    )
    assert all(row["excluded"] == 0 and row["raw_json"] for row in rows)
    person = alice.session.person_id
    assert (
        pg_query(
            "SELECT count(*) AS n FROM cas_objects WHERE uploaded_by = %s", (person,)
        )[0]["n"]
        == 0
    )
    assert (
        pg_query(
            "SELECT count(*) AS n FROM raw_batches WHERE kind IN ('cas', 'bundle') AND principal_id = %s",
            (person,),
        )[0]["n"]
        == 0
    )


# ---- raw replay (T15) --------------------------------------------------------------------------------------------------


def test_I2_raw_replay(stack, dev_user, pg_query, ch_query, wait_for):
    """ING-012, ING-013: delete one batch's rows from ClickHouse, replay its hour from the raw archive: restored once."""
    alice = dev_user(_email("alice"))
    sha = (uuid.uuid4().hex + uuid.uuid4().hex)[:40]
    repo_url = f"https://github.com/acme/i2-raw-{uuid.uuid4().hex[:8]}"
    assert (
        _upload_metrics(
            stack, alice, [_committed_event(sha, repo_url, f"Alice <{alice.email}>")]
        ).status_code
        == 200
    )
    wait_for(
        lambda: _committed_rows(ch_query, sha),
        timeout=60,
        message="the batch was not stored",
    )

    # the daemon of alice's HOME may upload batches of its own: the batch under test is the one that holds the SHA
    def holding():
        return [
            row
            for row in pg_query(
                "SELECT id::text AS id, blob_key, received_at, replayed_at FROM raw_batches "
                "WHERE kind = 'metrics' AND principal_id = %s ORDER BY received_at",
                (alice.session.person_id,),
            )
            if sha.encode() in _raw_bytes(_blob_get(row["blob_key"]))
        ]

    found = wait_for(holding, timeout=30, message="no archived batch holds the SHA")
    assert len(found) == 1
    batch = found[0]
    start = batch["received_at"].replace(minute=0, second=0, microsecond=0)
    for table, column in (
        ("gitai.fact_committed", "commit_sha"),
        ("gitai.gitai_events_raw", "JSONExtractString(attrs, '3')"),
    ):
        done = ch_exec(
            f"ALTER TABLE {table} DELETE WHERE {column} = {{sha:String}} SETTINGS mutations_sync = 2",
            {"sha": sha},
        )
        assert done.status_code == 200, done.text
    assert _committed_rows(ch_query, sha) == 0 and _raw_rows(ch_query, sha) == 0
    request = {
        "kind": "metrics",
        "from": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "to": (start + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    replay = stack.admin.post("/v1/admin/raw/replay", json=request)
    assert replay.status_code == 200, replay.text
    assert replay.json()["failed_batches"] == []
    wait_for(
        lambda: _committed_rows(ch_query, sha),
        timeout=60,
        message="the replay did not restore the row",
    )
    assert replay.json()["batches"] >= 1
    assert (_committed_rows(ch_query, sha), _raw_rows(ch_query, sha)) == (1, 1)

    def archives():
        return [(row["id"], row["replayed_at"] is not None) for row in holding()]

    assert archives() == [
        (batch["id"], True)
    ]  # a replay marks the batch and archives nothing new
    again = stack.admin.post("/v1/admin/raw/replay", json=request)
    assert again.status_code == 200, again.text
    assert again.json()["batches"] >= 1 and again.json()["failed_batches"] == []
    wait_for(
        lambda: (
            (_committed_rows(ch_query, sha), _raw_rows(ch_query, sha)) == (1, 1)
            and archives() == [(batch["id"], True)]
        ),
        timeout=30,
        message="the second replay changed the rows or the archive",
    )


# ---- releases, CAS, bundles (T20, T21) ---------------------------------------------------------------------------------


def test_I2_releases_pinned(stack):
    """CMP-004, CMP-005, PRV-014: every channel reports the pinned version and the checksum of SHA256SUMS, and the
    installer for `latest` verifies against it; no credentials are involved."""
    channels = stack.get("/worker/releases").json()["channels"]
    assert list(channels) == CHANNELS
    sums = stack.get("/worker/releases/latest/download/SHA256SUMS")
    assert sums.status_code == 200
    for name in CHANNELS:
        assert channels[name]["version"] == PINNED
        assert channels[name]["checksum"] == hashlib.sha256(sums.content).hexdigest()
    listed = {
        line.split("  ", 1)[1]: line.split("  ", 1)[0]
        for line in sums.text.splitlines()
    }
    assert "install.sh" in listed
    installer = stack.get("/worker/releases/latest/download/install.sh")
    assert installer.status_code == 200
    assert hashlib.sha256(installer.content).hexdigest() == listed["install.sh"]
    assert f'PINNED_VERSION="{PINNED}"' in installer.text
    with new_client() as anonymous:  # a client with no cookie, key or token
        assert anonymous.get(stack.base_url + "/worker/releases").status_code == 200


def test_I2_cas_bundles_contract(stack, dev_user):
    """TRN-009, TRN-010, TRN-011, TRN-012: with credentials the CAS and bundle answers match 05 sections 6 and 7;
    without, 401 (09 section 10 C3)."""
    alice = dev_user(_email("alice"))
    obj = _obj(_unique("i2"), {"source": "i2"})
    uploaded = _upload(stack, alice, [obj])
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json() == {
        "results": [{"hash": obj["hash"], "status": "ok"}],
        "success_count": 1,
        "failure_count": 0,
    }
    read = _read(stack, alice, [obj["hash"]])
    assert read.status_code == 200
    assert read.json()["results"] == [
        {"hash": obj["hash"], "status": "ok", "content": obj["content"]}
    ]
    bundle = stack.client.post(
        f"{stack.base_url}/api/bundles",
        headers=_auth(alice),
        json={"title": "I2", "data": {"prompts": {}, "files": {}}},
    )
    assert bundle.status_code == 200, bundle.text
    assert bundle.json()["success"] is True and bundle.json()["url"].endswith(
        f"/bundles/{bundle.json()['id']}"
    )
    for method, path, body in (
        ("POST", "/worker/cas/upload", {"objects": [obj]}),
        ("GET", f"/worker/cas/?hashes={obj['hash']}", None),
        ("POST", "/api/bundles", {"title": "I2", "data": {"prompts": {}}}),
    ):
        response = stack.client.request(method, stack.base_url + path, json=body)
        assert response.status_code == 401, (path, response.text)


# ---- route audit (card step 2) -----------------------------------------------------------------------------------------


# routes whose one audit request names an id, session or version that does not exist: a 404 is their real answer
UNKNOWN_ID_404 = {
    ("POST", "/internal/held-batches/:id/release"),
    ("GET", "/v1/sessions/:session_key/transcript"),
    ("GET", "/worker/releases/:channel/download/:file"),
    ("GET", "/downloads/gitai-otel-helper/:version/:file"),
}


def test_I2_route_audit(stack):
    """09 section 4.2: no route of T15 to T21 answers 501, 5xx or 405 (the audit table is I1's `tools/route_audit.py`)."""
    spec = importlib.util.spec_from_file_location(
        "i2_route_audit", Path(__file__).parent / "tools" / "route_audit.py"
    )
    route_audit = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(route_audit)
    owners = {f"T{n}" for n in range(15, 22)}
    rows = [
        row
        for row in route_audit.audit(stack.base_url, "/certs/rootCA.pem")
        if row["owner"] in owners
    ]
    assert {row["owner"] for row in rows} >= owners - {"T18"}, (
        "the audit table lost routes of T15 to T21"
    )
    bad = [
        row
        for row in rows
        if row["status"] in (0, 405, 501)
        or row["status"] >= 500
        or (row["status"] == 404 and (row["method"], row["path"]) not in UNKNOWN_ID_404)
    ]
    print(
        "\n".join(
            f"  {r['status']:>3} {r['owner']} {r['method']} {r['path']}" for r in rows
        )
    )
    assert not bad, bad

    # a bare 404 would also be the answer of an unregistered route: the 404s of the audit must carry the handler's own
    # message ("route not found" is the answer of no handler, errors.ts)
    # /internal/* is not routed to the api by Caddy (the web app answers it), so ask the api itself
    env_test = (
        Path(__file__).resolve().parents[2] / "deploy" / "compose" / ".env.test"
    )  # the stack's own (fake) env file
    service_key = os.environ.get("GITAI_SERVICE_API_KEY") or next(
        (
            line.split("=", 1)[1].split()[0]
            for line in env_test.read_text().splitlines()
            if line.startswith("GITAI_SERVICE_API_KEY=")
        ),
        "",
    )
    assert service_key, (
        "no service key: the held-batch route cannot be shown to be registered"
    )
    with httpx.Client(trust_env=False, timeout=30) as direct:
        held = direct.post(
            f"http://api:8080/internal/held-batches/{uuid.uuid4()}/release",
            headers={"X-API-Key": service_key},
        )
    assert held.status_code == 404, held.text
    assert held.json()["error"]["code"] == "not_found"
    assert held.json()["error"]["message"] == "no held batch with that id"
    transcript = stack.admin.get("/v1/sessions/s_00000000000000/transcript")
    assert transcript.status_code == 404, transcript.text
    assert transcript.json()["error"]["code"] == "not_found"
    assert transcript.json()["error"]["message"] == "session not found"
    for path in (
        "/worker/releases/beta/download/install.sh",
        "/downloads/gitai-otel-helper/v9.9.9/SHA256SUMS",
    ):
        response = stack.get(path)
        assert response.status_code == 404, path
        assert response.json() == {"error": "not found", "details": "not_found"}, (
            path,
            response.text,
        )
    unregistered = stack.get(
        "/worker/no-such-route"
    )  # the control: no handler says "route not found"
    assert unregistered.status_code == 404
    assert unregistered.json()["error"] == "route not found"
