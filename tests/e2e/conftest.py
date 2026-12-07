"""E2E fixtures (owned by T09; names and behaviour fixed by 09 section 8.2 and docs/tasks/T09-e2e-harness.md).

Tests run inside the `e2e-runner` container against the compose test stack. Later tasks only add
`test_<TASKID>_*.py` files; they never add fixtures here.
"""

import os
import re

import pytest
from lib import db
from lib.agent import FakeAgent
from lib.dev import make_dev_user
from lib.github import deep_merge, load_payload, post_webhook
from lib.mocks import Mailbox, MockEntra, MockGithub
from lib.orgs import create_org, delete_org
from lib.remote import Remote
from lib.stack import Clock, Stack, base_url
from lib.wait import wait_for as wait_for_impl


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_makereport(item, call):
    """Keep each phase's report on the item so fixtures can tell whether the test failed."""
    report = yield
    setattr(item, f"rep_{report.when}", report)
    return report


def _failed(request):
    report = getattr(request.node, "rep_call", None)
    return report is not None and report.failed


@pytest.fixture(scope="session")
def stack():
    """The running stack: base URL (E2E_BASE_URL), TLS client, web sessions. Waits for /readyz once per session."""
    instance = Stack()
    instance.wait_ready()
    yield instance
    instance.client.close()


@pytest.fixture
def dev_user(request, tmp_path):
    """`dev_user(email, role="member", teams=(), login=True, notes_backend="http", **dev_login_options) -> DevUser`.

    Extra keyword arguments (`orgs`, `home`, `platform_role`, `pending_org`, `name`, `parent_teams`) go to
    `POST /auth/dev-login`. Every daemon started is stopped at teardown, also when the test fails.
    """
    created = []

    def make(
        email,
        role="member",
        teams=(),
        login=True,
        notes_backend="http",
        **login_options,
    ):
        running_stack = request.getfixturevalue("stack") if login else None
        dev = make_dev_user(
            base_url(),
            running_stack,
            tmp_path,
            email,
            role,
            teams,
            login,
            notes_backend,
            **login_options,
        )
        created.append(dev)
        return dev

    yield make
    test_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", request.node.name)
    for dev in created:
        dev.stop(failed=_failed(request), test_name=test_name)


@pytest.fixture
def bare_remote():
    """`bare_remote(full_name) -> Remote`: an empty bare repo `/remotes/<full_name>.git` (branch `main`), removed at teardown."""
    created = []

    def make(full_name):
        remote = Remote(full_name)
        remote.create()
        created.append(remote)
        return remote

    yield make
    for remote in created:
        remote.remove()


@pytest.fixture
def fake_agent():
    """`fake_agent(dev, repo_dir, session_id=None, model="claude-sonnet-4-5") -> FakeAgent`."""
    return FakeAgent


@pytest.fixture
def github_webhook(stack):
    """`github_webhook(event, payload_file, patch=None, delivery_id=None)`: sign a fixture and POST it to /hooks/github."""

    def send(event, payload_file, patch=None, delivery_id=None):
        payload = load_payload(event, payload_file)
        return post_webhook(stack, event, deep_merge(payload, patch or {}), delivery_id)

    return send


@pytest.fixture
def mock_github():
    """Handle on mock-github; runtime routes and the request log are reset after each test."""
    handle = MockGithub()
    handle.clear()
    yield handle
    handle.clear()


@pytest.fixture
def mock_entra():
    """Handle on mock-entra's Graph: `set_graph(...)`, `fail(status)`, `heal()`, `requests()`. Additive (not in 09
    section 8.2); Graph state, failure injection and the request log are reset before and after each test."""
    handle = MockEntra()
    handle.clear()
    yield handle
    handle.clear()


@pytest.fixture
def clock(stack):
    """The api and worker clock; reset to real time after each test."""
    handle = Clock(stack)
    yield handle
    handle.reset()


@pytest.fixture
def wait_for():
    return wait_for_impl


@pytest.fixture
def ch_query():
    return db.ch_query


@pytest.fixture
def pg_query():
    return db.pg_query


@pytest.fixture
def org():
    """`org(slug, entra_groups=(), directory_source="entra", settings={}) -> {"id", "slug"}`; deleted at teardown (G39 item 8)."""
    created = []

    def make(slug, entra_groups=(), directory_source="entra", settings=None):
        record = create_org(
            os.environ["MIGRATE_DATABASE_URL"],
            slug,
            entra_groups,
            directory_source,
            settings,
        )
        created.append(record["id"])
        return record

    yield make
    for org_id in created:
        delete_org(os.environ["MIGRATE_DATABASE_URL"], org_id)


@pytest.fixture
def mailbox():
    """Mailpit's API: `latest(address)` and `code_for(address)`."""
    return Mailbox()


@pytest.fixture
def oidc_login(stack):
    """`oidc_login(email, provider="entra-default") -> WebSession`: drive the mock OIDC flow (needs T10)."""
    return stack.oidc_login
