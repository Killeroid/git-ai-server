"""I1: the notes backend conformance checklist (docs/reference/notes-backend-spec.md section 9), one parametrized test per item.

Requirement IDs: NOT-001 (upload), NOT-002 (read, bulk read with unknown SHAs), NOT-003 (path forms), NOT-004 (content
verbatim), NOT-008 (idempotent upsert, last writer wins), NOT-009 (version history), NOT-015 (read after write), CMP-001
(the notes endpoints as the stock client calls them). The caller is a logged-in developer: the bearer token the stock CLI
stored is what the CLI sends.
"""

import json
from pathlib import Path
from uuid import uuid4

import pytest

NOTE_A = Path("/fixtures/notes/ai_session.txt")
NOTE_B = Path("/fixtures/notes/human_only.txt")


def _sha():
    return (uuid4().hex + uuid4().hex)[:40]


@pytest.fixture
def caller(stack, dev_user):
    """`(upload, read)` as the CLI of a freshly logged-in developer calls the routes; paths are passed in."""
    dev = dev_user(f"conf-{uuid4().hex[:8]}@acme.test")
    token = json.loads((dev.home / ".git-ai" / "internal" / "credentials").read_text())[
        "access_token"
    ]
    headers = {"Authorization": f"Bearer {token}"}

    def upload(body, path="/worker/notes/upload", raw=False):
        return stack.client.post(
            stack.base_url + path,
            headers={**headers, "Content-Type": "application/json"},
            content=body if raw else json.dumps(body),
        )

    def read(shas, path="/worker/notes/"):
        return stack.client.get(
            stack.base_url + path, params={"commits": ",".join(shas)}, headers=headers
        )

    return upload, read, headers


def test_I1_conformance_1_upload_counts(caller):  # NOT-001
    """Item 1: a valid upload is 200 with success_count == entries.length."""
    upload, _, _ = caller
    entries = [
        {"commit_sha": _sha(), "content": NOTE_A.read_text()},
        {"commit_sha": _sha(), "content": NOTE_B.read_text()},
    ]
    response = upload({"entries": entries})
    assert response.status_code == 200, response.text
    assert response.json() == {"success_count": 2, "failure_count": 0}


def test_I1_conformance_2_read_back_byte_for_byte(caller):  # NOT-002, NOT-004, NOT-015
    """Item 2: GET returns the uploaded content byte for byte."""
    upload, read, _ = caller
    sha = _sha()
    content = NOTE_A.read_text()
    assert (
        upload({"entries": [{"commit_sha": sha, "content": content}]}).status_code
        == 200
    )
    response = read([sha])
    assert response.status_code == 200
    assert response.json()["notes"][sha] == content


def test_I1_conformance_3_unknown_sha(caller):  # NOT-002
    """Item 3: an unknown SHA is 404 or 200 with {"notes": {}}."""
    _, read, _ = caller
    response = read([_sha()])
    assert response.status_code in (200, 404)
    assert response.json() == {"notes": {}}


def test_I1_conformance_4_mixed_bulk_read(caller):  # NOT-002
    """Item 4: a bulk read of known and unknown SHAs is 200 and holds only the known ones."""
    upload, read, _ = caller
    known, unknown = _sha(), _sha()
    content = NOTE_B.read_text()
    upload({"entries": [{"commit_sha": known, "content": content}]})
    response = read([known, unknown])
    assert response.status_code == 200
    assert response.json() == {"notes": {known: content}}


def test_I1_conformance_5_last_writer_wins(caller, pg_query):  # NOT-008, NOT-009
    """Item 5: a second upload with other content replaces the first."""
    upload, read, _ = caller
    sha = _sha()
    upload({"entries": [{"commit_sha": sha, "content": NOTE_A.read_text()}]})
    second = NOTE_B.read_text()
    assert (
        upload({"entries": [{"commit_sha": sha, "content": second}]}).status_code == 200
    )
    assert read([sha]).json()["notes"][sha] == second
    versions = pg_query(
        "SELECT version FROM note_versions WHERE commit_sha = %s ORDER BY version",
        (sha,),
    )
    assert [v["version"] for v in versions] == [1, 2]  # NOT-009: both contents are kept


@pytest.mark.parametrize(
    "body",
    ["{not json", json.dumps({"entries": [{"commit_sha": "abcd1234"}]}), "{}", "[]"],
    ids=["malformed_json", "missing_content", "missing_entries", "not_an_object"],
)
def test_I1_conformance_6_bad_request(caller, body):  # NOT-008
    """Item 6: malformed JSON or a missing required field is 400 with a JSON error body."""
    upload, _, _ = caller
    response = upload(body, raw=True)
    assert response.status_code == 400, response.text
    assert isinstance(response.json()["error"], str)


def test_I1_conformance_6_missing_commits_param(caller, stack):  # NOT-008
    """Item 6 for the read: a missing `commits` parameter is 400 with a JSON error body."""
    _, _, headers = caller
    response = stack.client.get(stack.base_url + "/worker/notes/", headers=headers)
    assert response.status_code == 400
    assert isinstance(response.json()["error"], str)


def test_I1_conformance_7_trailing_slash(caller):  # NOT-003
    """Item 7: both endpoints accept the path with and without a trailing slash."""
    upload, read, _ = caller
    for path in ("/worker/notes/upload", "/worker/notes/upload/"):
        sha = _sha()
        response = upload(
            {"entries": [{"commit_sha": sha, "content": NOTE_B.read_text()}]}, path=path
        )
        assert response.status_code == 200, (path, response.text)
        for read_path in ("/worker/notes", "/worker/notes/"):
            got = read([sha], path=read_path)
            assert got.status_code == 200, (read_path, got.text)
            assert sha in got.json()["notes"]


@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/worker/notes/nothing-here"),
        ("POST", "/worker/notes/nothing-here"),
        ("GET", "/worker/nothing-here"),
        ("GET", "/nothing-here"),
    ],
)
def test_I1_conformance_8_unknown_path(caller, stack, method, path):  # CMP-001
    """Item 8: unknown paths are 404."""
    _, _, headers = caller
    response = stack.client.request(method, stack.base_url + path, headers=headers)
    assert response.status_code == 404
