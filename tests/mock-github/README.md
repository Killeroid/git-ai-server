# mock-github (T09)

A FastAPI app (port 8080) that stands in for the GitHub REST and GraphQL API in the test stack (09 section 8.3). It loads every
`routes/*.json` at startup, in alphabetical order. Tasks add route files named `routes/<taskid>_*.json`; they do not edit `app.py`.

## Route file

One object (or an array of objects):

```json
{"method": "GET", "path": "/repos/{owner}/{repo}/pulls", "query": {"state": "all"}, "body_contains": "query RepoPRs",
 "status": 200, "headers": {"Link": "..."}, "body": {"any": "JSON"}}
```

- `{name}` segments match one path segment; their values replace `{name}` inside every string of `body`, recursively.
- `query` and `body_contains` are optional filters (every listed query parameter must equal; the request body must contain the text,
  which is how GraphQL operations are told apart).
- Matching: routes added at runtime (most recent first), then file routes; the first match wins. No match is
  `404 {"message": "Not Found (mock)"}`.

## Control endpoints

| Endpoint | Does |
|---|---|
| `GET /_mock/health` | `{"ok": true}` |
| `POST /_mock/routes` (a route object) | adds a runtime route, 201 |
| `DELETE /_mock/routes` | removes runtime routes only |
| `GET /_mock/requests` | the request log: `{method, path, query, body, headers}` (only `authorization`, `accept`, `x-github-api-version` are kept) |
| `DELETE /_mock/requests` | clears the log |

The `mock_github` e2e fixture wraps these and resets both after each test. `routes/app_installation_token.json` answers
`POST /app/installations/{installation_id}/access_tokens` with `ghs_mock_{installation_id}`.

## Matching rules to know

- Routes match **identically forever**: a route is not consumed by a request unless it has `times`. For "403 rate limited, then 200" add the 200 route first, then the 403 route with `"times": 1` (the 403 route is removed after one match); or replace a runtime route between calls (`DELETE /_mock/routes`, then add again).
- `times` (optional integer, route files and runtime routes): the route is removed after that many matches. `mock_github.add_route(..., times=1)`.
- Runtime routes are tried **most recent first**, then file routes in file order; the first match wins.
- Every response carries `X-RateLimit-Limit: 5000`, `X-RateLimit-Remaining: 4999`, `X-RateLimit-Reset` (now plus one hour) and `X-GitHub-Request-Id` unless the route's own `headers` set them (compared case-insensitively). Set `X-RateLimit-Remaining: 0` and `Retry-After` on a route to simulate rate limiting.
