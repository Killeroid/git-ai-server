"""Route audit (I1): request every route of 09 section 4.2 and section 10 F1 with a minimal request, list the 501s by owner.

The stack is only reachable inside the e2e runner, so run it there (the stack must be up):

    docker compose -p gitai-<id> -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile test \
        run --rm e2e-runner uv run --group e2e python tests/e2e/tools/route_audit.py

`test_I1_route_audit` runs the same code through pytest. The exit status is 1 when a route owned by T08, T10, T11, T12 or T14
answers 501 (a stub), 5xx or does not answer; routes of later tasks may still be stubs and are only reported.

The route table is the table of `server/packages/api/src/routes/*.ts`, grouped by the owner of 09 section 4.2. Requests carry an
org-admin web session (a platform superuser session for `/v1/platform/*`), the CSRF header and an empty JSON body: enough to get
past routing. A stub answers 501 whatever the caller is.
"""

import json
import os
import ssl
import sys
from collections import defaultdict

import httpx

# Owners that must have no stub left at I1 (T08 owns health and the test clock; T13 owns pages only, no api routes).
MUST_BE_IMPLEMENTED = {"T08", "T10", "T11", "T12", "T14"}

# Routes of the must-be-implemented owners that answer 404 to the audit's placeholder id or code, by design: the route is
# reached and looks the object up, so the answer carries the error code `not_found`. Any other 404 or 405 on a
# must-be-implemented route is a failure (a missing route is a 404 without that code).
EXPECTED_404 = {
    ("GET", "/v1/device/:user_code"),  # no such device code
    ("POST", "/v1/device/:user_code/approve"),
    ("POST", "/v1/device/:user_code/deny"),
    ("DELETE", "/v1/api-keys/:id"),  # no such key
}

PLACEHOLDERS = {
    "user_code": "BCDF-GHJK",
    "provider_id": "entra-default",
    "channel": "stable",
    "file": "SHA256SUMS",
    "version": "0.0.0",
    "session_key": "s_aaaaaaaaaaaaaa",
    "dataset": "prs",
    "url_key": "github.com%2Facme%2Falpha",
    "domain": "audit.example",
    "key": "audit_key",
    "product": "copilot",
    "service_name": "audit-service",
    "signal": "metrics",
}
ZERO_UUID = "00000000-0000-4000-8000-000000000000"

# (method, path, owner)
ROUTES = [
    ("GET", "/healthz", "T08"),
    ("GET", "/readyz", "T08"),
    ("GET", "/v1/test/clock", "T08"),
    ("POST", "/v1/test/clock", "T08"),
    ("GET", "/auth/login", "T10"),
    ("GET", "/auth/oidc/:provider_id/login", "T10"),
    ("GET", "/auth/callback", "T10"),
    ("POST", "/auth/logout", "T10"),
    ("POST", "/auth/dev-login", "T10"),
    ("POST", "/auth/discover", "T10"),
    ("GET", "/v1/session", "T10"),
    ("POST", "/auth/email-code/request", "T48"),
    ("POST", "/auth/email-code/verify", "T48"),
    ("POST", "/worker/oauth/device/code", "T11"),
    ("POST", "/worker/oauth/token", "T11"),
    ("GET", "/v1/device/:user_code", "T11"),
    ("POST", "/v1/device/:user_code/approve", "T11"),
    ("POST", "/v1/device/:user_code/deny", "T11"),
    ("POST", "/v1/install-nonce", "T11"),
    ("GET", "/v1/api-keys", "T12"),
    ("POST", "/v1/api-keys", "T12"),
    ("DELETE", "/v1/api-keys/:id", "T12"),
    ("POST", "/worker/notes/upload", "T14"),
    ("POST", "/worker/notes/upload/", "T14"),
    ("GET", "/worker/notes/", "T14"),
    ("GET", "/worker/notes", "T14"),
    ("POST", "/worker/metrics/upload", "T16"),
    ("POST", "/worker/logs/upload", "T16"),
    ("POST", "/v1/admin/raw/replay", "T15"),
    ("POST", "/internal/held-batches/:id/release", "T15"),
    ("GET", "/v1/sessions/:session_key/transcript", "T17"),
    ("POST", "/v1/otel/token", "T19"),
    ("GET", "/.well-known/jwks.json", "T19"),
    ("GET", "/.well-known/openid-configuration", "T19"),
    ("POST", "/v1/otlp/v1/:signal", "T19"),
    ("GET", "/worker/releases", "T20"),
    ("GET", "/worker/releases/", "T20"),
    ("GET", "/worker/releases/:channel/download/:file", "T20"),
    ("GET", "/downloads/gitai-otel-helper/:version/:file", "T20"),
    ("POST", "/worker/cas/upload", "T21"),
    ("GET", "/worker/cas/", "T21"),
    ("GET", "/worker/cas", "T21"),
    ("POST", "/api/bundles", "T21"),
    ("POST", "/hooks/github", "T22"),
    ("GET", "/v1/github/link/start", "T27"),
    ("GET", "/v1/github/link/callback", "T27"),
    ("GET", "/v1/coverage", "T31"),
    ("GET", "/v1/clients", "T31"),
    ("POST", "/api/cube/load", "T35"),
    ("GET", "/api/cube/meta", "T35"),
    ("POST", "/v1/cube/load", "T35"),
    ("GET", "/v1/cube/meta", "T35"),
    ("POST", "/internal/cube/sql-auth", "T35"),
    ("GET", "/v1/prs", "T36"),
    ("GET", "/v1/prs/:id", "T36"),
    ("GET", "/v1/prs/:id/attribution", "T36"),
    ("GET", "/v1/repos", "T36"),
    ("GET", "/v1/teams", "T36"),
    ("GET", "/v1/me", "T36"),
    ("GET", "/v1/export/:dataset.csv", "T36"),
    ("POST", "/v1/deployments", "T38"),
    ("GET", "/v1/admin/settings", "T40"),
    ("GET", "/v1/admin/settings/:key", "T40"),
    ("PUT", "/v1/admin/settings/:key", "T40"),
    ("DELETE", "/v1/admin/settings/:key", "T40"),
    ("GET", "/v1/admin/agent-identities", "T40"),
    ("POST", "/v1/admin/agent-identities", "T40"),
    ("DELETE", "/v1/admin/agent-identities/:id", "T40"),
    ("GET", "/v1/admin/repo-aliases", "T40"),
    ("POST", "/v1/admin/repo-aliases", "T40"),
    ("DELETE", "/v1/admin/repo-aliases/:url_key", "T40"),
    ("GET", "/v1/admin/identity-queue", "T40"),
    ("POST", "/v1/admin/identity-queue/resolve", "T40"),
    ("GET", "/v1/admin/audit-log", "T40"),
    ("GET", "/v1/admin/production-config", "T40"),
    ("PUT", "/v1/admin/production-config", "T40"),
    ("GET", "/v1/admin/people", "T40"),
    ("PUT", "/v1/admin/people/:id/role", "T40"),
    ("GET", "/v1/admin/teams/:id/managers", "T40"),
    ("POST", "/v1/admin/teams/:id/managers", "T40"),
    ("DELETE", "/v1/admin/teams/:id/managers/:person_id", "T40"),
    ("PUT", "/v1/admin/teams/:id/parent", "T40"),
    ("POST", "/v1/admin/prompt-exclusion/preview", "T40"),
    ("GET", "/v1/admin/budgets", "T50"),
    ("PUT", "/v1/admin/budgets", "T50"),
    ("DELETE", "/v1/admin/budgets/:id", "T50"),
    ("GET", "/v1/budgets/status", "T50"),
    ("POST", "/v1/admin/invites", "T48"),
    ("POST", "/v1/admin/invites/import", "T48"),
    ("DELETE", "/v1/admin/memberships/:person_id", "T48"),
    ("GET", "/v1/admin/email-domains", "T48"),
    ("POST", "/v1/admin/email-domains", "T48"),
    ("DELETE", "/v1/admin/email-domains/:domain", "T48"),
    ("GET", "/v1/admin/join-requests", "T48"),
    ("POST", "/v1/admin/join-requests/:id/approve", "T48"),
    ("POST", "/v1/admin/join-requests/:id/reject", "T48"),
    ("POST", "/v1/admin/teams", "T48"),
    ("PATCH", "/v1/admin/teams/:id", "T48"),
    ("DELETE", "/v1/admin/teams/:id", "T48"),
    ("PUT", "/v1/admin/teams/:id/members", "T48"),
    ("PATCH", "/v1/admin/org", "T48"),
    ("PUT", "/v1/admin/seats/:product", "T48"),
    ("POST", "/v1/admin/erasure", "T41"),
    ("GET", "/v1/admin/erasure", "T41"),
    ("GET", "/v1/admin/erasure/pending", "T41"),
    ("GET", "/v1/admin/erasure/:id", "T41"),
    ("GET", "/v1/platform/orgs", "T47"),
    ("POST", "/v1/platform/orgs", "T47"),
    ("PATCH", "/v1/platform/orgs/:id", "T47"),
    ("GET", "/v1/platform/orgs/:id/entra-groups/:group_id", "T47"),
    ("PUT", "/v1/platform/orgs/:id/entra-groups/:group_id", "T47"),
    ("DELETE", "/v1/platform/orgs/:id/entra-groups/:group_id", "T47"),
    ("GET", "/v1/platform/installations", "T47"),
    ("PUT", "/v1/platform/installations/:id", "T47"),
    ("GET", "/v1/platform/settings", "T47"),
    ("PUT", "/v1/platform/settings/:key", "T47"),
    ("GET", "/v1/platform/roles", "T47"),
    ("POST", "/v1/platform/roles", "T47"),
    ("DELETE", "/v1/platform/roles/:id", "T47"),
    ("PUT", "/v1/platform/people/:id/home-org", "T47"),
    ("GET", "/v1/platform/overview", "T47"),
    ("GET", "/v1/platform/health", "T47"),
    ("GET", "/v1/platform/oidc-providers", "T47"),
    ("POST", "/v1/platform/oidc-providers", "T47"),
    ("PATCH", "/v1/platform/oidc-providers/:id", "T47"),
    ("DELETE", "/v1/platform/oidc-providers/:id", "T47"),
    ("GET", "/v1/platform/agent-identities", "T47"),
    ("POST", "/v1/platform/agent-identities", "T47"),
    ("DELETE", "/v1/platform/agent-identities/:id", "T47"),
    ("GET", "/v1/platform/otel-sources", "T47"),
    ("POST", "/v1/platform/otel-sources/:service_name/onboard", "T47"),
    ("GET", "/v1/platform/erasure-requests", "T47"),
    ("POST", "/v1/platform/erasure-requests/:id/approve", "T47"),
    ("POST", "/v1/platform/erasure-requests/:id/reject", "T47"),
    ("POST", "/v1/platform/erasure", "T47"),
]

# Routes whose minimal request needs a query string or a body to get past input validation.
SHA = "0123456789abcdef0123456789abcdef01234567"
QUERY = {
    ("GET", "/worker/notes/"): {"commits": SHA},
    ("GET", "/worker/notes"): {"commits": SHA},
    ("GET", "/v1/admin/people"): {"q": "audit"},
}
BODY = {
    ("POST", "/v1/test/clock"): {"now": None},
    ("POST", "/worker/notes/upload"): {"entries": []},
    ("POST", "/worker/notes/upload/"): {"entries": []},
    ("POST", "/auth/discover"): {"email": "audit-nobody@audit.example"},
    ("POST", "/auth/dev-login"): {
        "email": "route-audit-plain@audit.example",
        "role": "member",
    },
}


def fill(path):
    """Replace `:name` segments with a placeholder value (a zero UUID unless PLACEHOLDERS knows the name)."""
    out = []
    for part in path.split("/"):
        if part.startswith(":"):
            name, suffix = (
                (part[1:-4], ".csv") if part.endswith(".csv") else (part[1:], "")
            )
            out.append(PLACEHOLDERS.get(name, ZERO_UUID) + suffix)
        else:
            out.append(part)
    return "/".join(out)


def make_client(cafile):
    return httpx.Client(
        verify=ssl.create_default_context(cafile=cafile), timeout=30, trust_env=False
    )


def dev_login(client, base, email, role, platform_role=None):
    body = {"email": email, "role": role}
    if platform_role:
        body["platform_role"] = platform_role
    response = client.post(
        base + "/auth/dev-login", json=body, headers={"X-Requested-With": "gitai-web"}
    )
    response.raise_for_status()


def audit(base, cafile):
    """Request every route once; return `[{method, path, owner, status, code}]`."""
    admin = make_client(cafile)
    platform = make_client(cafile)
    plain = make_client(cafile)
    dev_login(admin, base, "route-audit-admin@audit.example", "admin")
    dev_login(
        platform,
        base,
        "route-audit-root@audit.example",
        "member",
        platform_role="superuser",
    )
    rows = []
    for method, path, owner in ROUTES:
        if path in ("/auth/logout", "/auth/dev-login"):
            client = plain  # a throw-away client: logout and login must not end the audit's own sessions
        elif path.startswith("/v1/platform/"):
            client = platform
        elif path.startswith("/v1/"):
            client = admin
        else:
            client = plain
        kwargs = {
            "headers": {"X-Requested-With": "gitai-web"} if method != "GET" else {}
        }
        if method in ("POST", "PUT", "PATCH"):
            kwargs["json"] = BODY.get((method, path), {})
        if (method, path) in QUERY:
            kwargs["params"] = QUERY[(method, path)]
        try:
            response = client.request(
                method, base + fill(path), follow_redirects=False, **kwargs
            )
            status = response.status_code
            try:
                code = response.json()["error"]["code"]
            except (ValueError, KeyError, TypeError):
                code = ""
        except httpx.HTTPError as error:
            status, code = 0, type(error).__name__
        rows.append(
            {
                "method": method,
                "path": path,
                "owner": owner,
                "status": status,
                "code": code,
            }
        )
    for client in (admin, platform, plain):
        client.close()
    return rows


def summarize(rows):
    """`(report_text, failures)`: the 501s by owner for the record; failures are routes that must be implemented."""
    by_owner = defaultdict(list)
    for row in rows:
        by_owner[row["owner"]].append(row)
    lines = [f"routes audited: {len(rows)}"]
    lines.append(f"answering 501: {sum(1 for r in rows if r['status'] == 501)}")
    for owner in sorted(by_owner, key=lambda o: int(o[1:])):
        owned = by_owner[owner]
        stubs = [r for r in owned if r["status"] == 501]
        detail = (
            ""
            if not stubs
            else ": " + ", ".join(f"{r['method']} {r['path']}" for r in stubs)
        )
        lines.append(f"  {owner}: {len(owned)} routes, {len(stubs)} x 501{detail}")
    failures = [
        r
        for r in rows
        if r["owner"] in MUST_BE_IMPLEMENTED
        and (
            r["status"] in (0, 405, 501)
            or r["status"] >= 500
            or (
                r["status"] == 404
                and not (
                    (r["method"], r["path"]) in EXPECTED_404
                    and r["code"] == "not_found"
                )
            )
        )
    ]
    lines.append(
        f"routes of {', '.join(sorted(MUST_BE_IMPLEMENTED))} with 501, 5xx, 405, an unexpected 404 or no answer: {len(failures)}"
    )
    for r in failures:
        lines.append(
            f"  FAIL {r['owner']} {r['method']} {r['path']} -> {r['status']} {r['code']}"
        )
    lines.append("status of every route:")
    for r in rows:
        lines.append(
            f"  {r['status']:>3} {r['owner']:<4} {r['method']:<6} {r['path']} {r['code']}"
        )
    return "\n".join(lines), failures


def main():
    base = os.environ.get("E2E_BASE_URL", "https://gitai.localtest.me").rstrip("/")
    cafile = os.environ.get("E2E_CA_BUNDLE", "/certs/rootCA.pem")
    rows = audit(base, cafile)
    report, failures = summarize(rows)
    print(report)
    if "--json" in sys.argv:
        print(json.dumps(rows))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
