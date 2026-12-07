"""Mock Entra ID and generic OIDC provider plus Microsoft Graph (owned by T09; 09 section 10 G35, G36, G38 item 3).

Two OIDC flavours share one implementation:
  /{tenant}/v2.0/...                 Entra v2.0: discovery, /{tenant}/oauth2/v2.0/authorize, /token, /{tenant}/discovery/v2.0/keys
  /oidc/...                          generic provider: discovery, /oidc/authorize, /oidc/token, /oidc/jwks
`/authorize` has no login page: it auto-approves the `login_hint` user and redirects back with a code.
`/token` issues an RS256 ID token with `email`, `email_verified`, `name`, `sub`, `nonce` and, for Entra, `tid`, `oid`
and `groups` (the user's groups in the Graph state). `grant_type=client_credentials` returns a bearer for Graph.

Graph (`/graph/v1.0`): see the Graph section below and README.md.
"""

import base64
import hashlib
import json
import re
import secrets
import time
import uuid
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

app = FastAPI(title="mock-entra")

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = "mock-entra-key-1"
CODES = {}
GRAPH = {}  # filled by reset_graph() in the Graph section
TOKEN_TTL = 3600


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def int_b64(number):
    return b64url(number.to_bytes((number.bit_length() + 7) // 8, "big"))


def jwks():
    numbers = KEY.public_key().public_numbers()
    return {
        "keys": [
            {
                "kty": "RSA",
                "use": "sig",
                "alg": "RS256",
                "kid": KID,
                "n": int_b64(numbers.n),
                "e": int_b64(numbers.e),
            }
        ]
    }


def sign_jwt(claims):
    head = b64url(json.dumps({"alg": "RS256", "typ": "JWT", "kid": KID}).encode())
    body = b64url(json.dumps(claims).encode())
    signature = KEY.sign(f"{head}.{body}".encode(), padding.PKCS1v15(), hashes.SHA256())
    return f"{head}.{body}.{b64url(signature)}"


def base(request):
    return str(request.base_url).rstrip("/")


def discovery(issuer, authorize, token, keys):
    return {
        "issuer": issuer,
        "authorization_endpoint": authorize,
        "token_endpoint": token,
        "jwks_uri": keys,
        "response_types_supported": ["code"],
        "subject_types_supported": ["pairwise"],
        "id_token_signing_alg_values_supported": ["RS256"],
        "code_challenge_methods_supported": ["S256", "plain"],
        "scopes_supported": ["openid", "email", "profile"],
        "claims_supported": [
            "sub",
            "iss",
            "aud",
            "exp",
            "iat",
            "email",
            "email_verified",
            "name",
        ],
    }


def authorize(request, issuer, entra):
    query = dict(request.query_params)
    login_hint = query.get("login_hint")
    redirect_uri = query.get("redirect_uri")
    if not login_hint or not redirect_uri:
        return JSONResponse(
            {
                "error": "invalid_request",
                "error_description": "login_hint and redirect_uri are required",
            },
            status_code=400,
        )
    code = secrets.token_urlsafe(24)
    CODES[code] = {
        "email": login_hint,
        "nonce": query.get("nonce"),
        "client_id": query.get("client_id"),
        "redirect_uri": redirect_uri,
        "challenge": query.get("code_challenge"),
        "method": query.get("code_challenge_method", "plain"),
        "issuer": issuer,
        "entra": entra,
    }
    parts = urlsplit(redirect_uri)
    params = [("code", code)] + (
        [("state", query["state"])] if "state" in query else []
    )
    separator = "&" if parts.query else ""
    return RedirectResponse(
        urlunsplit(parts._replace(query=parts.query + separator + urlencode(params))),
        status_code=302,
    )


def find_user(email):
    return next(
        (u for u in GRAPH["users"] if (u.get("mail") or "").lower() == email.lower()),
        None,
    )


def id_token(record, audience):
    now = int(time.time())
    email = record["email"]
    user = find_user(email)
    oid = user["id"] if user else str(uuid.uuid5(uuid.NAMESPACE_DNS, email.lower()))
    claims = {
        "iss": record["issuer"],
        "aud": audience,
        "sub": oid,
        "iat": now,
        "nbf": now,
        "exp": now + TOKEN_TTL,
        "email": email,
        "email_verified": True,
        "preferred_username": email,
        "name": (user or {}).get("displayName") or email.split("@")[0],
    }
    if record["nonce"]:
        claims["nonce"] = record["nonce"]
    if record["entra"]:
        claims.update(
            {
                "ver": "2.0",
                "oid": oid,
                "tid": record["issuer"].rstrip("/").split("/")[-2],
            }
        )
        claims["groups"] = transitive_group_ids(oid)
    return sign_jwt(claims)


async def token(request):
    form = {
        key: values[0]
        for key, values in parse_qs((await request.body()).decode()).items()
    }
    grant = form.get("grant_type")
    if grant == "client_credentials":
        return {
            "token_type": "Bearer",
            "expires_in": TOKEN_TTL,
            "access_token": "mock-graph-" + secrets.token_urlsafe(16),
        }
    record = CODES.pop(form.get("code", ""), None)
    if grant != "authorization_code" or record is None:
        return JSONResponse({"error": "invalid_grant"}, status_code=400)
    if form.get("redirect_uri") not in (None, record["redirect_uri"]) or form.get(
        "client_id"
    ) not in (None, record["client_id"]):
        return JSONResponse(
            {
                "error": "invalid_grant",
                "error_description": "client_id or redirect_uri mismatch",
            },
            status_code=400,
        )
    if record["challenge"]:
        verifier = form.get("code_verifier", "")
        expected = (
            b64url(hashlib.sha256(verifier.encode()).digest())
            if record["method"] == "S256"
            else verifier
        )
        if expected != record["challenge"]:
            return JSONResponse(
                {
                    "error": "invalid_grant",
                    "error_description": "PKCE verification failed",
                },
                status_code=400,
            )
    audience = form.get("client_id") or record["client_id"] or "mock-client"
    return {
        "token_type": "Bearer",
        "expires_in": TOKEN_TTL,
        "scope": "openid email profile",
        "access_token": "mock-at-" + secrets.token_urlsafe(16),
        "id_token": id_token(record, audience),
    }


@app.get("/_mock/health")
def health():
    return {"ok": True}


# ---- Entra v2.0 flavour -------------------------------------------------------------------------------------------


@app.get("/{tenant}/v2.0/.well-known/openid-configuration")
def entra_discovery(tenant: str, request: Request):
    root = f"{base(request)}/{tenant}"
    return discovery(
        f"{root}/v2.0",
        f"{root}/oauth2/v2.0/authorize",
        f"{root}/oauth2/v2.0/token",
        f"{root}/discovery/v2.0/keys",
    )


@app.get("/{tenant}/oauth2/v2.0/authorize")
def entra_authorize(tenant: str, request: Request):
    return authorize(request, f"{base(request)}/{tenant}/v2.0", entra=True)


@app.post("/{tenant}/oauth2/v2.0/token")
async def entra_token(tenant: str, request: Request):
    return await token(request)


@app.get("/{tenant}/discovery/v2.0/keys")
def entra_keys(tenant: str):
    return jwks()


# ---- generic OIDC flavour ------------------------------------------------------------------------------------------


@app.get("/oidc/.well-known/openid-configuration")
def oidc_discovery(request: Request):
    root = f"{base(request)}/oidc"
    return discovery(root, f"{root}/authorize", f"{root}/token", f"{root}/jwks")


@app.get("/oidc/authorize")
def oidc_authorize(request: Request):
    return authorize(request, f"{base(request)}/oidc", entra=False)


@app.post("/oidc/token")
async def oidc_token(request: Request):
    return await token(request)


@app.get("/oidc/jwks")
def oidc_keys():
    return jwks()


# ---- Microsoft Graph ------------------------------------------------------------------------------------------------
# State (PUT /_mock/graph): users, groups (members = direct member ids, users or groups; owners), plus
#   page_size  force at most this many items per page, so `@odata.nextLink` paging is exercised
#   fail       an HTTP status every /graph call answers with (503 or 429 for example); `retry_after` adds Retry-After
# `DELETE /_mock/graph` clears everything (state, failure injection, request log). `GET /_mock/graph/requests`
# lists the Graph calls received: {method, path, query, headers: {consistencylevel}}.

DEFAULT_PAGE = 100


class GraphError(Exception):
    def __init__(self, status, code, message, headers=None):
        self.status, self.code, self.message, self.headers = (
            status,
            code,
            message,
            headers or {},
        )


def reset_graph():
    GRAPH.clear()
    GRAPH.update(
        {
            "users": [],
            "groups": [],
            "page_size": None,
            "fail": None,
            "retry_after": None,
            "requests": [],
        }
    )


reset_graph()


def error_response(status, code, message, headers=None):
    return JSONResponse(
        {"error": {"code": code, "message": message}},
        status_code=status,
        headers=headers,
    )


@app.exception_handler(GraphError)
async def graph_error(request: Request, error: GraphError):
    return error_response(error.status, error.code, error.message, error.headers)


@app.exception_handler(StarletteHTTPException)
async def http_error(request: Request, error: StarletteHTTPException):
    """Graph-shaped errors instead of FastAPI's {"detail": ...}."""
    code = "Request_ResourceNotFound" if error.status_code == 404 else "BadRequest"
    return error_response(error.status_code, code, str(error.detail))


@app.middleware("http")
async def graph_guard(request: Request, call_next):
    if request.url.path.startswith("/graph/"):
        GRAPH["requests"].append(
            {
                "method": request.method,
                "path": request.url.path,
                "query": dict(request.query_params),
                "headers": {
                    "consistencylevel": request.headers.get("consistencylevel")
                },
            }
        )
        if GRAPH["fail"]:
            headers = (
                {"Retry-After": str(GRAPH["retry_after"])}
                if GRAPH["retry_after"] is not None
                else None
            )
            return error_response(
                GRAPH["fail"],
                "TooManyRequests" if GRAPH["fail"] == 429 else "ServiceUnavailable",
                "Injected failure (mock-entra).",
                headers,
            )
    return await call_next(request)


def user_view(user):
    return {
        "@odata.type": "#microsoft.graph.user",
        "id": user["id"],
        "mail": user.get("mail"),
        "userPrincipalName": user.get("userPrincipalName") or user.get("mail"),
        "displayName": user.get("displayName"),
        "accountEnabled": user.get("accountEnabled", True),
    }


def group_view(group):
    return {
        "@odata.type": "#microsoft.graph.group",
        "id": group["id"],
        "displayName": group.get("displayName"),
    }


def get_group(group_id):
    group = next((g for g in GRAPH["groups"] if g["id"] == group_id), None)
    if group is None:
        raise GraphError(404, "Request_ResourceNotFound", "Resource does not exist.")
    return group


def get_user(ref):
    for user in GRAPH["users"]:
        if ref in (user["id"], user.get("mail"), user.get("userPrincipalName")):
            return user
    raise GraphError(404, "Request_ResourceNotFound", "Resource does not exist.")


def direct_members(group):
    """The direct members of `group` as (kind, object): users and groups."""
    found = []
    for member_id in group.get("members", []):
        user = next((u for u in GRAPH["users"] if u["id"] == member_id), None)
        child = next((g for g in GRAPH["groups"] if g["id"] == member_id), None)
        if user is not None:
            found.append(("user", user))
        elif child is not None:
            found.append(("group", child))
    return found


def transitive_users(group, seen=None):
    seen = seen if seen is not None else set()
    if group["id"] in seen:
        return []
    seen.add(group["id"])
    users = []
    for kind, member in direct_members(group):
        if kind == "user":
            users.append(member)
        else:
            users.extend(transitive_users(member, seen))
    return list({u["id"]: u for u in users}.values())


def transitive_group_ids(oid):
    """Every group the user is in directly or through nested groups."""
    return [
        g["id"]
        for g in GRAPH["groups"]
        if any(u["id"] == oid for u in transitive_users(g))
    ]


def select_fields(item, select):
    if not select:
        return item
    wanted = {name.strip() for name in select.split(",")}
    return {k: v for k, v in item.items() if k in wanted or k.startswith("@odata")}


def page(request, items):
    """Apply $select, $top and the forced page size to `items` and add `@odata.nextLink` when more remain."""
    query = dict(request.query_params)
    top = int(query.get("$top", DEFAULT_PAGE))
    size = min(top, GRAPH["page_size"] or top)
    start = int(query.get("$skiptoken", 0))
    chunk = items[start : start + size]
    body = {"value": [select_fields(i, query.get("$select")) for i in chunk]}
    if start + size < len(items):
        next_query = {**query, "$skiptoken": str(start + size)}
        body["@odata.nextLink"] = f"{request.url.replace(query='')}?" + urlencode(
            next_query
        )
    return body


FILTER_STARTSWITH = re.compile(
    r"^startswith\(\s*displayName\s*,\s*'((?:[^']|'')*)'\s*\)$", re.IGNORECASE
)


def filtered_groups(request):
    expression = request.query_params.get("$filter")
    if not expression:
        return GRAPH["groups"]
    found = FILTER_STARTSWITH.match(expression.strip())
    if found is None:
        raise GraphError(
            400, "Request_UnsupportedQuery", f"Unsupported $filter: {expression}"
        )
    prefix = found.group(1).replace("''", "'").lower()
    return [
        g
        for g in GRAPH["groups"]
        if (g.get("displayName") or "").lower().startswith(prefix)
    ]


@app.put("/_mock/graph")
async def set_graph(request: Request):
    state = await request.json()
    reset_graph()
    for key in ("users", "groups", "page_size", "fail", "retry_after"):
        if key in state:
            GRAPH[key] = state[key]
    return {"ok": True}


@app.delete("/_mock/graph")
def clear_graph():
    reset_graph()
    return {"ok": True}


@app.get("/_mock/graph/requests")
def graph_requests():
    return GRAPH["requests"]


@app.get("/graph/v1.0/users")
def graph_users(request: Request):
    return page(request, [user_view(u) for u in GRAPH["users"]])


@app.get("/graph/v1.0/users/{ref}")
def graph_user(ref: str, request: Request):
    return select_fields(user_view(get_user(ref)), request.query_params.get("$select"))


@app.get("/graph/v1.0/users/{ref}/transitiveMemberOf/microsoft.graph.group")
def graph_user_groups(ref: str, request: Request):
    user = get_user(ref)
    groups = [get_group(gid) for gid in transitive_group_ids(user["id"])]
    return page(request, [group_view(g) for g in groups])


@app.get("/graph/v1.0/groups")
def graph_groups(request: Request):
    return page(request, [group_view(g) for g in filtered_groups(request)])


@app.get("/graph/v1.0/groups/{group_id}")
def graph_group(group_id: str, request: Request):
    return select_fields(
        group_view(get_group(group_id)), request.query_params.get("$select")
    )


@app.get("/graph/v1.0/groups/{group_id}/members")
def graph_members(group_id: str, request: Request):
    """Direct member users (what Graph returns as users; nested groups are under /members/microsoft.graph.group)."""
    users = [m for kind, m in direct_members(get_group(group_id)) if kind == "user"]
    return page(request, [user_view(u) for u in users])


@app.get("/graph/v1.0/groups/{group_id}/members/microsoft.graph.group")
def graph_member_groups(group_id: str, request: Request):
    groups = [m for kind, m in direct_members(get_group(group_id)) if kind == "group"]
    return page(request, [group_view(g) for g in groups])


@app.get("/graph/v1.0/groups/{group_id}/transitiveMembers/microsoft.graph.user")
def graph_transitive_users(group_id: str, request: Request):
    return page(request, [user_view(u) for u in transitive_users(get_group(group_id))])


@app.get("/graph/v1.0/groups/{group_id}/owners")
def graph_owners(group_id: str, request: Request):
    group = get_group(group_id)
    owners = [u for u in GRAPH["users"] if u["id"] in group.get("owners", [])]
    return page(request, [user_view(u) for u in owners])
