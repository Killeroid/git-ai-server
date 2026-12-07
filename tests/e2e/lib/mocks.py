"""Handles on the mock services: mock-github, mock-entra and Mailpit (09 section 8.3, section 10 G35, G38 item 3)."""

import base64
import hashlib
import json
import re

import httpx

from .wait import wait_for

MOCK_GITHUB_URL = "http://mock-github:8080"
MOCK_ENTRA_URL = "http://mock-entra:8080"
MAILPIT_URL = "http://mailpit:8025"

# DigestInfo prefix of an RSASSA-PKCS1-v1_5 SHA-256 signature (RFC 8017, section 9.2)
SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


class MockGithub:
    """Adds routes to mock-github at runtime and reads its request log. The fixture resets both after each test."""

    base_url = MOCK_GITHUB_URL

    def __init__(self):
        self.client = httpx.Client(
            base_url=MOCK_GITHUB_URL, timeout=10, trust_env=False
        )

    def add_route(
        self,
        method,
        path,
        body,
        status=200,
        headers=None,
        query=None,
        body_contains=None,
        times=None,
    ):
        """`times=N` consumes the route after N matches (a sequence: add the later route first, it matches
        last; for "403 then 200" add the 200 route, then the 403 route with `times=1`)."""
        route = {
            "method": method,
            "path": path,
            "status": status,
            "headers": headers or {},
            "body": body,
        }
        if query is not None:
            route["query"] = query
        if body_contains is not None:
            route["body_contains"] = body_contains
        if times is not None:
            route["times"] = times
        self.client.post("/_mock/routes", json=route).raise_for_status()

    def requests(self):
        response = self.client.get("/_mock/requests")
        response.raise_for_status()
        return response.json()

    def clear(self):
        self.client.delete("/_mock/routes").raise_for_status()
        self.client.delete("/_mock/requests").raise_for_status()


class MockEntra:
    """Sets mock-entra's Graph state and injects failures. The `mock_entra` fixture resets it after each test."""

    base_url = MOCK_ENTRA_URL

    def __init__(self):
        self.client = httpx.Client(base_url=MOCK_ENTRA_URL, timeout=10, trust_env=False)
        self.state = {}

    def _put(self):
        self.client.put("/_mock/graph", json=self.state).raise_for_status()

    def set_graph(self, users=None, groups=None, page_size=None):
        """Replace the Graph state (users, groups with direct `members` ids and `owners`; `page_size` forces paging)."""
        self.state = {"users": users or [], "groups": groups or []}
        if page_size is not None:
            self.state["page_size"] = page_size
        self._put()

    def fail(self, status, retry_after=None):
        """Every Graph call answers `status` (503, or 429 with Retry-After) until `heal()`."""
        self.state["fail"] = status
        if retry_after is not None:
            self.state["retry_after"] = retry_after
        self._put()

    def heal(self):
        self.state.pop("fail", None)
        self.state.pop("retry_after", None)
        self._put()

    def requests(self):
        """The Graph calls received: `{method, path, query, headers: {consistencylevel}}`."""
        return self.client.get("/_mock/graph/requests").json()

    def clear(self):
        self.state = {}
        self.client.delete("/_mock/graph").raise_for_status()


class Mailbox:
    """Mailpit's API: the messages the stack sent (sign-in codes, join requests)."""

    def __init__(self):
        self.client = httpx.Client(base_url=MAILPIT_URL, timeout=10, trust_env=False)

    def latest(self, address, timeout=10):
        """The newest message sent to `address` (full message, with `Text`), waiting up to `timeout` seconds."""

        def find():
            messages = (
                self.client.get("/api/v1/messages", params={"limit": 200})
                .json()
                .get("messages", [])
            )
            for message in messages:  # newest first
                if any(
                    to["Address"].lower() == address.lower()
                    for to in message.get("To", [])
                ):
                    return self.client.get(f"/api/v1/message/{message['ID']}").json()
            return None

        return wait_for(find, timeout=timeout, message=f"no message for {address}")

    def code_for(self, address, timeout=10):
        """The six-digit sign-in code in the newest message to `address`."""
        text = self.latest(address, timeout)["Text"]
        match = re.search(r"\b(\d{6})\b", text)
        if match is None:
            raise AssertionError(
                f"no six-digit code in the message to {address}: {text!r}"
            )
        return match.group(1)


def _b64url(data):
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def jwt_claims(token):
    """The payload of a JWT, without verifying it (see `verify_rs256`)."""
    return json.loads(_b64url(token.split(".")[1]))


def verify_rs256(token, jwks):
    """True when `token` is an RS256 JWT signed by a key of `jwks` (stdlib only: RSASSA-PKCS1-v1_5 with SHA-256)."""
    head, payload, signature = token.split(".")
    header = json.loads(_b64url(head))
    if header["alg"] != "RS256":
        return False
    key = next(k for k in jwks["keys"] if k["kid"] == header["kid"])
    n = int.from_bytes(_b64url(key["n"]), "big")
    e = int.from_bytes(_b64url(key["e"]), "big")
    size = (n.bit_length() + 7) // 8
    decrypted = pow(int.from_bytes(_b64url(signature), "big"), e, n).to_bytes(
        size, "big"
    )
    digest = hashlib.sha256(f"{head}.{payload}".encode()).digest()
    padding = (
        b"\x00\x01" + b"\xff" * (size - len(SHA256_PREFIX) - len(digest) - 3) + b"\x00"
    )
    return decrypted == padding + SHA256_PREFIX + digest
