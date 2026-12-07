"""T11 end-to-end tests: the stock git-ai CLI logs in, refreshes and exchanges an install nonce against the stack.

The binary is the pinned, unmodified release build (09 section 1); the server sees only what the real CLI sends.
"""

import json
import re
import subprocess
import threading
import time
from uuid import uuid4

USER_CODE = re.compile(r"^\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})\s*$")
HOSTNAME = "https://gitai.localtest.me"


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _credentials_path(dev):
    return dev.home / ".git-ai" / "internal" / "credentials"


def _login(dev, approve):
    """Run `git-ai login`, read the user code it prints, call `approve(code)`, wait for it to finish."""
    process = subprocess.Popen(
        ["git-ai", "login"],
        cwd=dev.home,
        env=dev.env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    watchdog = threading.Timer(120, process.kill)
    watchdog.start()
    try:
        lines = []
        code = None
        for line in process.stdout:
            lines.append(line)
            match = USER_CODE.match(line)
            if match:
                code = match.group(1)
                break
        assert code, "git-ai login printed no user code:\n" + "".join(lines)
        approve(code)
        rest = process.stdout.read()
        process.wait(timeout=100)
    finally:
        watchdog.cancel()
        if process.poll() is None:
            process.kill()
    return process.returncode, "".join(lines) + rest, code


def test_T11_git_ai_login_and_whoami(stack, dev_user, pg_query):
    """IDN-015, IDN-016, IDN-037: `git-ai login` completes after approval; `git-ai whoami` shows the user."""
    email = _email("dev1")
    dev = dev_user(email, login=False)
    session = stack.session(email, name="Dev One")

    def approve(code):
        info = session.get(f"/v1/device/{code}")
        assert info.status_code == 200 and info.json()["status"] == "pending"
        done = session.post(f"/v1/device/{code}/approve")
        assert done.status_code == 204

    returncode, output, code = _login(dev, approve)
    assert returncode == 0, output
    assert "Successfully logged in" in output

    whoami = dev.whoami()
    assert email in whoami

    # IDN-037 AC1: whoami reads the token only; with the api unreachable it still prints the user
    config = dev.home / ".git-ai" / "config.json"
    settings = json.loads(config.read_text())
    settings["api_base_url"] = "https://127.0.0.1:9"
    config.write_text(json.dumps(settings))
    assert email in dev.whoami()

    # the credentials are a JWT whose payload names the person; only hashes are stored
    stored = json.loads(_credentials_path(dev).read_text())
    assert stored["access_token"].count(".") == 2
    rows = pg_query(
        "SELECT t.access_hash, t.refresh_hash, p.primary_email FROM oauth_tokens t "
        "JOIN people p ON p.id = t.person_id WHERE lower(p.primary_email) = %s",
        (email,),
    )
    assert len(rows) == 1
    assert len(rows[0]["access_hash"]) == 64 and len(rows[0]["refresh_hash"]) == 64
    assert stored["refresh_token"] not in json.dumps(rows)

    # the device code is single use and gone for the web page
    assert session.get(f"/v1/device/{code}").status_code == 404


def test_T11_refresh_after_expiry(stack, dev_user, bare_remote, pg_query, wait_for):
    """IDN-018: the CLI refreshes from its own stored expiry; the next upload works with the refreshed token."""
    email = _email("dev2")
    dev = dev_user(email)
    remote = bare_remote(f"acme/t11-{uuid4().hex[:8]}")
    repo = dev.clone(remote)

    path = _credentials_path(dev)
    credentials = json.loads(path.read_text())
    before = pg_query(
        "SELECT count(*) AS n FROM oauth_access_tokens a JOIN oauth_tokens t ON t.id = a.token_id "
        "JOIN people p ON p.id = t.person_id WHERE lower(p.primary_email) = %s",
        (email,),
    )[0]["n"]
    credentials["access_token_expires_at"] = int(time.time()) - 10
    path.write_text(json.dumps(credentials))

    sha = dev.commit(repo, "T11 refresh", {"a.txt": "one\n"})
    dev.push(repo)
    assert sha

    def refreshed():
        stored = json.loads(path.read_text())
        return stored if stored["access_token_expires_at"] > time.time() + 600 else None

    after = wait_for(refreshed, timeout=60, message="credentials were not refreshed")
    assert (
        after["refresh_token"] == credentials["refresh_token"]
    )  # not rotated (09 section 10 B1)
    assert after["access_token"] != credentials["access_token"]
    count = pg_query(
        "SELECT count(*) AS n FROM oauth_access_tokens a JOIN oauth_tokens t ON t.id = a.token_id "
        "JOIN people p ON p.id = t.person_id WHERE lower(p.primary_email) = %s",
        (email,),
    )[0]["n"]
    assert count > before
    assert email in dev.whoami()


def test_T11_refreshed_token_uploads_note(stack, dev_user, bare_remote):
    """IDN-018 AC2: after the stored access token expires, the next upload (the note) succeeds with the refreshed token."""
    dev = dev_user(_email("dev2b"))
    remote = bare_remote(f"acme/t11-{uuid4().hex[:8]}")
    repo = dev.clone(remote)
    path = _credentials_path(dev)
    credentials = json.loads(path.read_text())
    credentials["access_token_expires_at"] = int(time.time()) - 10
    path.write_text(json.dumps(credentials))
    sha = dev.commit(repo, "T11 refresh upload", {"a.txt": "one\n"})
    dev.push(repo)
    assert dev.wait_note_server(sha)


def test_T11_install_nonce_exchange(stack, dev_user, pg_query):
    """IDN-021, IDN-022: `git-ai exchange-nonce` with a nonce from the install page logs the CLI in, once."""
    email = _email("dev3")
    dev = dev_user(email, login=False)
    session = stack.session(email)
    created = session.post("/v1/install-nonce")
    assert created.status_code == 201
    nonce = created.json()["nonce"]

    dev.git_ai(
        "exchange-nonce", extra_env={"INSTALL_NONCE": nonce, "API_BASE": HOSTNAME}
    )
    assert email in dev.whoami()
    used = pg_query(
        "SELECT used_at FROM install_nonces WHERE person_id = (SELECT id FROM people WHERE lower(primary_email) = %s)",
        (email,),
    )
    assert len(used) == 1 and used[0]["used_at"] is not None

    # the nonce is single use: a second exchange exits non-zero (the installer falls back to `git-ai login`)
    other = dev_user(_email("dev3b"), login=False)
    refused = other.git_ai(
        "exchange-nonce",
        check=False,
        extra_env={"INSTALL_NONCE": nonce, "API_BASE": HOSTNAME},
    )
    assert refused.returncode != 0
