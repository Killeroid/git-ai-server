"""T10 end-to-end tests: dev login and the session (task file, test 17; 09 section 8.2 fixtures)."""


def test_dev_login_session(stack, pg_query):
    """IDN-011, IDN-005: dev login creates the person, the teams and the hierarchy, and the cookie opens the session."""
    body = {
        "email": "dev1@acme.test",
        "role": "manager",
        "teams": ["alpha"],
        "parent_teams": {"alpha": "platform"},
    }
    login = stack.client.post(f"{stack.base_url}/auth/dev-login", json=body)
    assert login.status_code == 200
    cookie = stack.client.cookies.get("gitai_session")
    assert cookie is not None

    session = stack.client.get(f"{stack.base_url}/v1/session")
    assert session.status_code == 200
    info = session.json()
    assert info["org"]["role"] == "manager"
    assert [t["name"] for t in info["org"]["teams"]] == ["alpha"]

    rows = pg_query(
        "SELECT a.parent_team_id AS parent, p.id AS platform_id FROM teams a "
        "JOIN teams p ON p.name = 'platform' AND p.org_id = a.org_id WHERE a.name = 'alpha'"
    )
    assert len(rows) == 1
    assert rows[0]["parent"] == rows[0]["platform_id"]

    # only the sha256 hex of the cookie is stored
    stored = pg_query("SELECT id_hash FROM web_sessions")
    assert stored
    assert all(len(r["id_hash"]) == 64 for r in stored)

    # logout needs the CSRF header and revokes the session
    refused = stack.client.post(f"{stack.base_url}/auth/logout")
    assert refused.status_code == 403
    done = stack.client.post(
        f"{stack.base_url}/auth/logout", headers={"X-Requested-With": "gitai-web"}
    )
    assert done.status_code == 204
    assert stack.client.get(f"{stack.base_url}/v1/session").status_code == 401


def test_mock_entra_login(stack, oidc_login):
    """IDN-001, IDN-002: the entra-default flow against tests/mock-entra ends in a session for the user."""
    session = oidc_login("alice@acme.test")
    info = session.get("/v1/session").json()
    assert info["email"] == "alice@acme.test"
    assert info["pending"] is False
