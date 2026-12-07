"""The running stack as the tests see it: base URL, TLS client, web sessions, test clock."""

import os
import ssl
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import httpx
import pytest

from .wait import wait_for

CA_BUNDLE = "/certs/rootCA.pem"
SESSION_COOKIE = "gitai_session"
MUTATING = {"POST", "PUT", "PATCH", "DELETE"}


def base_url():
    """`E2E_BASE_URL` (task test:e2e:waf routes through the WAF), default the public name (09 section 10 G43 item 8)."""
    return os.environ.get("E2E_BASE_URL", "https://gitai.localtest.me").rstrip("/")


def new_client(**kwargs):
    """An httpx client that trusts the mkcert root CA (`/certs/rootCA.pem`) and ignores HTTP(S)_PROXY (the stack is internal)."""
    context = ssl.create_default_context(cafile=CA_BUNDLE)
    return httpx.Client(verify=context, timeout=30, trust_env=False, **kwargs)


class WebSession:
    """A signed-in browser: a cookie jar of its own; `X-Requested-With: gitai-web` on mutating requests (09 section 4.1)."""

    def __init__(self, stack, email, client):
        self.stack = stack
        self.email = email
        self.client = client
        self._person_id = None

    def request(self, method, path, **kwargs):
        headers = dict(kwargs.pop("headers", None) or {})
        if method in MUTATING:
            headers.setdefault("X-Requested-With", "gitai-web")
        return self.client.request(
            method, self.stack.base_url + path, headers=headers, **kwargs
        )

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)

    def post(self, path, **kwargs):
        return self.request("POST", path, **kwargs)

    def put(self, path, **kwargs):
        return self.request("PUT", path, **kwargs)

    def delete(self, path, **kwargs):
        return self.request("DELETE", path, **kwargs)

    @property
    def person_id(self):
        if self._person_id is None:
            response = self.get("/v1/session")
            response.raise_for_status()
            self._person_id = response.json()["person_id"]
        return self._person_id


class Stack:
    def __init__(self):
        self.base_url = base_url()
        self.client = new_client()
        self._admin = None

    def get(self, path, **kwargs):
        return self.client.get(self.base_url + path, **kwargs)

    def post(self, path, **kwargs):
        return self.client.post(self.base_url + path, **kwargs)

    def wait_ready(self, timeout=180):
        wait_for(
            lambda: self.get("/readyz").status_code == 200,
            timeout=timeout,
            interval=2,
            message="/readyz is not 200",
        )

    def session(
        self,
        email,
        role="member",
        teams=(),
        name=None,
        parent_teams=None,
        orgs=None,
        home=None,
        platform_role=None,
        pending_org=None,
    ):
        """Sign in through `POST /auth/dev-login` (09 section 10 B3, G36 item 3); optional fields are omitted when None."""
        body = {
            "email": email,
            "name": name,
            "role": role,
            "teams": list(teams) or None,
            "parent_teams": parent_teams,
            "orgs": orgs,
            "home": home,
            "platform_role": platform_role,
            "pending_org": pending_org,
        }
        client = new_client()
        response = client.post(
            self.base_url + "/auth/dev-login",
            json={key: value for key, value in body.items() if value is not None},
            headers={"X-Requested-With": "gitai-web"},
        )
        if response.status_code in (404, 501):
            pytest.skip("dev-login not available (T10 not merged or DEV_AUTH off)")
        response.raise_for_status()
        return WebSession(self, email, client)

    @property
    def admin(self):
        if self._admin is None:
            self._admin = self.session("admin@acme.test", role="admin")
        return self._admin

    def oidc_login(self, email, provider="entra-default"):
        """Drive the mock OIDC flow of `provider` for `email` and return the resulting session (needs T10).

        The authorize hop goes to mock-entra, which auto-approves the `login_hint` user; the harness adds
        `login_hint` to that hop when the api did not.
        """
        client = new_client()
        url = f"{self.base_url}/auth/oidc/{provider}/login"
        for _ in range(10):
            response = client.get(url, follow_redirects=False)
            if response.status_code in (404, 501) and url.endswith("/login"):
                pytest.skip("OIDC login not available (needs T10)")
            if response.status_code not in (301, 302, 303, 307, 308):
                response.raise_for_status()
                break
            if client.cookies.get(SESSION_COOKIE) is not None:
                break  # the callback set the session; its redirect targets the web app, which the test stack does not run
            url = urljoin(url, response.headers["location"])
            parts = urlsplit(url)
            query = parse_qsl(parts.query)
            if parts.hostname == "mock-entra" and "login_hint" not in dict(query):
                url = urlunsplit(
                    parts._replace(query=urlencode([*query, ("login_hint", email)]))
                )
        if client.cookies.get(SESSION_COOKIE) is None:
            raise AssertionError(
                f"OIDC login for {email} ended without a {SESSION_COOKIE} cookie"
            )
        return WebSession(self, email, client)


class Clock:
    """The server clock of the api and the worker (`/v1/test/clock`, 09 section 4.2, PLT-010)."""

    def __init__(self, stack):
        self.stack = stack

    def now(self):
        response = self.stack.get("/v1/test/clock")
        response.raise_for_status()
        return datetime.fromisoformat(response.json()["now"])

    def set(self, at):
        if at.tzinfo is None:
            at = at.replace(tzinfo=UTC)
        response = self.stack.post("/v1/test/clock", json={"now": at.isoformat()})
        response.raise_for_status()

    def advance(self, delta: timedelta):
        self.set(self.now() + delta)

    def reset(self):
        self.stack.post("/v1/test/clock", json={"now": None}).raise_for_status()
