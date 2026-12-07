"""T14 end-to-end tests: the notes upload and read routes with the stock, pinned git-ai CLI (`notes_backend = http`).

Requirement IDs: NOT-017 (cross-machine attribution, the M2 acceptance), NOT-012 and NOT-019 (a human-only commit has a
note with no ranges), ORG-005 (a note across orgs), ORG-021 (held uploads of a pending person).
"""

import json
from uuid import uuid4

import pytest


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _token(dev):
    """The access token the CLI stores after login (the same file T11's tests read)."""
    return json.loads((dev.home / ".git-ai" / "internal" / "credentials").read_text())[
        "access_token"
    ]


def _read_note(stack, dev, sha):
    """`GET /worker/notes/?commits=<sha>` as `dev`'s CLI would call it; the `notes` map of the answer."""
    response = stack.client.get(
        f"{stack.base_url}/worker/notes/?commits={sha}",
        headers={"Authorization": f"Bearer {_token(dev)}"},
    )
    assert response.status_code == 200, response.text
    return response.json()["notes"]


def _add_repo_commit(pg_query, org_id, sha):
    """A repo of `org_id` that holds commit `sha` (what the GitHub sync records)."""
    repo = str(uuid4())
    url = f"https://github.com/t14/{repo}"
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        (repo, org_id, repo, f"t14/{repo}", url, url),
    )
    pg_query(
        "INSERT INTO repo_commits (org_id, repo_id, commit_sha) VALUES (%s, %s, %s)",
        (org_id, repo, sha),
    )


@pytest.mark.contract
def test_cross_machine_attribution(dev_user, bare_remote, fake_agent):  # NOT-017
    """Dev A commits agent work and pushes; dev B clones on a fresh HOME and `git-ai blame` and `stats` show the AI."""
    remote = bare_remote(f"acme/t14-{uuid4().hex[:8]}")
    a = dev_user(_email("dev-a"))
    repo_a = a.clone(remote)
    a.commit(repo_a, "base", {"README.md": "base\n"})
    agent = fake_agent(a, repo_a)
    agent.write("src/ai.py", "".join(f"print({i})\n" for i in range(6)))
    sha = a.commit(repo_a, "ai work")
    a.push(repo_a)
    note = a.wait_note_server(sha)
    assert agent.session_key in note

    b = dev_user(_email("dev-b"))
    repo_b = b.clone(remote)
    assert b.git("rev-parse", "HEAD", cwd=repo_b).stdout.strip() == sha
    # warm the CLI's note cache from the server (what a pull does; 05 section 5.1 item 10)
    b.git_ai("fetch-notes", cwd=repo_b)
    blame = b.git_ai("blame", "src/ai.py", cwd=repo_b).stdout
    assert "claude" in blame.lower(), blame
    stats = json.loads(b.git_ai("stats", "--json", cwd=repo_b).stdout)
    assert stats["ai_additions"] > 0, stats


@pytest.mark.contract
def test_human_only_commit_has_note(dev_user, bare_remote, pg_query):  # NOT-012
    """A commit with no AI lines still gets a note on the server (D38), with no AI ranges, and it parsed."""
    remote = bare_remote(f"acme/t14-{uuid4().hex[:8]}")
    dev = dev_user(_email("dev-h"))
    repo = dev.clone(remote)
    sha = dev.commit(repo, "human only", {"a.txt": "one\ntwo\n"})
    dev.push(repo)
    dev.wait_note_server(sha)
    assert pg_query("SELECT parse_status FROM notes WHERE commit_sha = %s", (sha,)) == [
        {"parse_status": "ok"}
    ]
    assert pg_query("SELECT 1 FROM note_ranges WHERE commit_sha = %s", (sha,)) == []


def test_T14_note_across_orgs(stack, org, dev_user, bare_remote, pg_query):  # ORG-005
    """erin (home Acme) uploads a note for a commit in a Globex repo; frank (Globex only) reads it; a third org does not."""
    globex = org(f"globex-{uuid4().hex[:6]}", directory_source="manual")
    initech = org(f"initech-{uuid4().hex[:6]}", directory_source="manual")
    remote = bare_remote(f"acme/t14-{uuid4().hex[:8]}")
    erin = dev_user(_email("erin"))
    repo = erin.clone(remote)
    sha = erin.commit(repo, "work in a Globex repo", {"a.txt": "one\n"})
    erin.push(repo)
    erin.wait_note_server(sha)
    _add_repo_commit(pg_query, globex["id"], sha)
    # the note is stored under erin's home org, not Globex's
    stored = pg_query(
        "SELECT org_id::text AS org_id FROM notes WHERE commit_sha = %s", (sha,)
    )
    assert len(stored) == 1 and stored[0]["org_id"] != globex["id"]

    frank = dev_user(_email("frank"), orgs=[{"slug": globex["slug"], "role": "member"}])
    carol = dev_user(
        _email("carol"), orgs=[{"slug": initech["slug"], "role": "member"}]
    )
    assert sha in _read_note(stack, frank, sha)
    assert _read_note(stack, carol, sha) == {}


def test_T14_pending_upload_held(stack, org, pg_query):  # ORG-021
    """A pending person's upload returns 200, lands under raw/pending/{person_id}/ and creates no notes row; their read is empty."""
    from test_T19_otel_tokens import (
        access_token,
    )  # the real device flow, approved from the pending person's session

    rec = org(f"t14-pend-{uuid4().hex[:6]}", directory_source="manual")
    pending = stack.session(_email("pend"), orgs=[], pending_org=rec["slug"])
    headers = {"Authorization": f"Bearer {access_token(stack, pending)}"}
    sha = uuid4().hex + uuid4().hex[:8]
    uploaded = stack.client.post(
        f"{stack.base_url}/worker/notes/upload",
        headers=headers,
        json={"entries": [{"commit_sha": sha, "content": "not a real note"}]},
    )
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json() == {"success_count": 1, "failure_count": 0}
    held = pg_query(
        "SELECT blob_key, held_until FROM raw_batches WHERE held_for_person_id = %s AND kind = 'notes'",
        (pending.person_id,),
    )
    assert len(held) == 1 and held[0]["held_until"] is not None
    assert held[0]["blob_key"].startswith(f"raw/pending/{pending.person_id}/notes/")
    assert pg_query("SELECT 1 FROM notes WHERE commit_sha = %s", (sha,)) == []
    read = stack.client.get(
        f"{stack.base_url}/worker/notes/?commits={sha}", headers=headers
    )
    assert read.status_code == 200 and read.json()["notes"] == {}
