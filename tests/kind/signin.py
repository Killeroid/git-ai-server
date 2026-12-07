"""Sign-in helpers for the kind smoke tests (T49-q1): OIDC against mock-entra, the device flow over HTTP."""

import os
import ssl
import time
from urllib.parse import urljoin, urlsplit

import httpx

HOST = "gitai.kind.localtest.me"
CA_BUNDLE = os.path.join(
    os.path.dirname(__file__), "..", "..", "deploy", "compose", "certs", "rootCA.pem"
)
HTTPS_PORT = os.environ.get(
    "KIND_HTTPS_PORT", "443"
)  # the host port of the gateway (up.sh)
MOCK_ENTRA_PORT = os.environ.get(
    "KIND_MOCK_ENTRA_PORT", "18443"
)  # up.sh's forwarder to the TLS front of mock-entra (https://mock-entra:8443)
ENTRA_HOST = "mock-entra"
SESSION_COOKIE = "gitai_session"
DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"


def new_client():
    context = ssl.create_default_context(cafile=CA_BUNDLE)
    return httpx.Client(
        verify=context, timeout=30, trust_env=False, follow_redirects=False
    )


class Session:
    """A browser or CLI: its own cookie jar, talking to the gateway on 127.0.0.1 with the public Host and SNI."""

    def __init__(self, email):
        self.email = email
        self.http = new_client()

    def request(self, method, path, **kwargs):
        headers = dict(kwargs.pop("headers", None) or {})
        headers["Host"] = HOST
        if method in {"POST", "PUT", "PATCH", "DELETE"}:
            headers.setdefault("X-Requested-With", "gitai-web")
        return self.http.request(
            method,
            f"https://127.0.0.1:{HTTPS_PORT}{path}",
            headers=headers,
            extensions={"sni_hostname": HOST},
            **kwargs,
        )

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)

    def post(self, path, **kwargs):
        return self.request("POST", path, **kwargs)


def oidc_login(email):
    """Drive `entra-default` against mock-entra: follow redirects, sending both public names to 127.0.0.1.

    mock-entra approves the `login_hint` user. The hops to `https://mock-entra:8443` (the issuer the pods use) go through
    up.sh's forwarder, with the real Host header and SNI so the compose CA's certificate for `mock-entra` verifies and the
    issuer in the ID token equals the one the api discovered.
    """
    session = Session(email)
    url = f"https://{HOST}/auth/oidc/entra-default/login"
    response = None
    for _ in range(12):
        parts = urlsplit(url)
        query = parts.query
        if parts.hostname == ENTRA_HOST:
            if "login_hint=" not in query:
                query += ("&" if query else "") + f"login_hint={email}"
            response = session.http.get(
                f"https://127.0.0.1:{MOCK_ENTRA_PORT}{parts.path}?{query}",
                headers={"Host": f"{ENTRA_HOST}:8443"},
                extensions={"sni_hostname": ENTRA_HOST},
            )
        elif parts.hostname == HOST:
            response = session.request(
                "GET", parts.path + (f"?{query}" if query else "")
            )
        else:
            raise AssertionError(f"unexpected redirect host in sign-in: {url}")
        if response.status_code not in (301, 302, 303, 307, 308):
            break
        url = urljoin(url, response.headers["location"])
    assert session.http.cookies.get(SESSION_COOKIE) is not None, (
        f"sign-in for {email} ended without a {SESSION_COOKIE} cookie at {url} ({response.status_code})"
    )
    return session


def device_login(session):
    """The CLI's device flow (IDN-013 to IDN-015): code, approval by the signed-in person, token. Returns the token JSON."""
    cli = Session(session.email)
    code = cli.post("/worker/oauth/device/code", content=b"{}")
    assert code.status_code == 200, code.text
    flow = code.json()
    approved = session.post(f"/v1/device/{flow['user_code']}/approve")
    assert approved.status_code == 204, approved.text
    for _ in range(10):
        token = cli.post(
            "/worker/oauth/token",
            json={
                "client_id": "git-ai-cli",
                "grant_type": DEVICE_GRANT,
                "device_code": flow["device_code"],
            },
        )
        if token.status_code == 200:
            return token.json()
        time.sleep(flow.get("interval", 2))
    raise AssertionError(f"no token after approval: {token.status_code} {token.text}")
