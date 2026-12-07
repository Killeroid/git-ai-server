"""Mock GitHub REST and GraphQL API (owned by T09; 09 section 8.3, docs/tasks/T09-e2e-harness.md).

Serves JSON from routes/*.json (loaded alphabetically at startup) and from routes added at runtime. Matching:
runtime routes (most recent first), then file routes; the first match wins; no match is
404 {"message": "Not Found (mock)"}.
"""

import json
import re
import time
import uuid
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

ROUTES_DIR = Path(__file__).parent / "routes"
LOGGED_HEADERS = ("authorization", "accept", "x-github-api-version")

app = FastAPI(title="mock-github")
file_routes = []
runtime_routes = []
request_log = []


def compile_path(template):
    """`/repos/{owner}/{repo}` becomes a regex whose groups are the `{name}` segments (one path segment each)."""
    pattern = re.sub(
        r"\{(\w+)\}",
        lambda m: f"(?P<{m.group(1)}>[^/]+)",
        re.escape(template).replace(r"\{", "{").replace(r"\}", "}"),
    )
    return re.compile(f"^{pattern}$")


def response_headers(route_headers):
    """GitHub's usual headers; a route's own headers win (compared case-insensitively)."""
    headers = {
        "X-RateLimit-Limit": "5000",
        "X-RateLimit-Remaining": "4999",
        "X-RateLimit-Reset": str(int(time.time()) + 3600),
        "X-GitHub-Request-Id": str(uuid.uuid4()).upper(),
    }
    own = {name.lower() for name in (route_headers or {})}
    return {
        **{k: v for k, v in headers.items() if k.lower() not in own},
        **(route_headers or {}),
    }


def load_route(raw):
    route = dict(raw)
    route["left"] = route.get("times")
    route["method"] = route["method"].upper()
    route["regex"] = compile_path(route["path"])
    return route


def substitute(value, params):
    """Replace `{name}` inside every string of `value`, recursively."""
    if isinstance(value, str):
        return re.sub(r"\{(\w+)\}", lambda m: params.get(m.group(1), m.group(0)), value)
    if isinstance(value, list):
        return [substitute(item, params) for item in value]
    if isinstance(value, dict):
        return {key: substitute(item, params) for key, item in value.items()}
    return value


def matches(route, method, path, query, body_text):
    if route["method"] != method:
        return None
    found = route["regex"].match(path)
    if found is None:
        return None
    if any(
        query.get(key) != value for key, value in (route.get("query") or {}).items()
    ):
        return None
    if route.get("body_contains") and route["body_contains"] not in body_text:
        return None
    return found.groupdict()


@app.on_event("startup")
def load_file_routes():
    for path in sorted(ROUTES_DIR.glob("*.json")):
        document = json.loads(path.read_text())
        for raw in document if isinstance(document, list) else [document]:
            file_routes.append(load_route(raw))


@app.get("/_mock/health")
def health():
    return {"ok": True}


@app.post("/_mock/routes", status_code=201)
async def add_route(request: Request):
    runtime_routes.insert(0, load_route(await request.json()))
    return {"ok": True}


@app.delete("/_mock/routes")
def clear_routes():
    runtime_routes.clear()
    return {"ok": True}


@app.get("/_mock/requests")
def list_requests():
    return request_log


@app.delete("/_mock/requests")
def clear_requests():
    request_log.clear()
    return {"ok": True}


@app.api_route(
    "/{full_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]
)
async def serve(full_path: str, request: Request):
    path = "/" + full_path
    body = await request.body()
    text = body.decode("utf-8", errors="replace")
    query = dict(request.query_params)
    try:
        logged_body = json.loads(text) if text else None
    except ValueError:
        logged_body = text
    request_log.append(
        {
            "method": request.method,
            "path": path,
            "query": query,
            "body": logged_body,
            "headers": {
                name: request.headers[name]
                for name in LOGGED_HEADERS
                if name in request.headers
            },
        }
    )
    for route in [*runtime_routes, *file_routes]:
        params = matches(route, request.method, path, query, text)
        if params is not None:
            if (
                route["left"] is not None
            ):  # `times`: the route is consumed after N matches
                route["left"] -= 1
                if route["left"] == 0:
                    for routes in (runtime_routes, file_routes):
                        if route in routes:
                            routes.remove(route)
            return JSONResponse(
                substitute(route.get("body"), params),
                status_code=route.get("status", 200),
                headers=response_headers(route.get("headers")),
            )
    return JSONResponse({"message": "Not Found (mock)"}, status_code=404)
