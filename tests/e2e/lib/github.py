"""Signed GitHub webhook delivery (09 section 8.2 `github_webhook`; the receiving route is T22's)."""

import copy
import hashlib
import hmac
import json
import os
import uuid
from pathlib import Path

FIXTURES = Path("/fixtures/github")


def sign(body, secret):
    """The `X-Hub-Signature-256` header value for `body` (bytes)."""
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def deep_merge(base, patch):
    """A copy of `base` with `patch` merged in: dicts merge key by key, everything else is replaced."""
    merged = copy.deepcopy(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = deep_merge(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def load_payload(event, payload_file):
    return json.loads((FIXTURES / event / payload_file).read_text())


def post_webhook(stack, event, payload, delivery_id=None):
    """Sign `payload` (a dict) with GITHUB_WEBHOOK_SECRET and POST it to /hooks/github."""
    body = json.dumps(payload, separators=(",", ":")).encode()
    headers = {
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": delivery_id or str(uuid.uuid4()),
        "X-Hub-Signature-256": sign(body, os.environ["GITHUB_WEBHOOK_SECRET"]),
        "Content-Type": "application/json",
        "User-Agent": "GitHub-Hookshot/mock",
    }
    return stack.post("/hooks/github", content=body, headers=headers)
