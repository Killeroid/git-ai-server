# mock-entra (T09)

A FastAPI app (port 8080) that replaces Microsoft Entra ID, a generic OIDC provider and Microsoft Graph in the test stack
(09 section 10 G35, G36 item 19, G38 item 3). Compose points `ENTRA_AUTHORITY_URL`, `GRAPH_API_URL` and `MOCK_OIDC_ISSUER` here.

| Flavour | Endpoints |
|---|---|
| Entra v2.0 (issuer `<base>/<tenant>/v2.0`) | `/<tenant>/v2.0/.well-known/openid-configuration`, `/<tenant>/oauth2/v2.0/authorize`, `/<tenant>/oauth2/v2.0/token`, `/<tenant>/discovery/v2.0/keys` |
| Generic OIDC (issuer `<base>/oidc`) | `/oidc/.well-known/openid-configuration`, `/oidc/authorize`, `/oidc/token`, `/oidc/jwks` |
| Microsoft Graph | `/graph/v1.0/users[/{id or mail}]`, `/users/{id}/transitiveMemberOf/microsoft.graph.group`, `/groups[/{id}]`, `/groups/{id}/members` (direct users), `/groups/{id}/members/microsoft.graph.group` (nested groups), `/groups/{id}/transitiveMembers/microsoft.graph.user`, `/groups/{id}/owners` |
| Control | `GET /_mock/health`, `PUT /_mock/graph` (set the Graph state), `GET /_mock/graph/requests` (the Graph calls received), `DELETE /_mock/graph` (state, failure injection and log) |

- `/authorize` has no login page: it auto-approves the `login_hint` user (400 without it) and redirects to `redirect_uri` with
  `code` and `state`. PKCE (`S256` or `plain`) is checked when a challenge was sent.
- `/token` with `grant_type=authorization_code` returns an RS256 ID token (`iss`, `aud`, `sub`, `email`, `email_verified: true`,
  `name`, `preferred_username`, `nonce`; for Entra also `tid`, `oid`, `ver`, `groups` from the Graph state) signed with a key
  generated at start-up and published at the JWKS URL. `grant_type=client_credentials` returns a bearer for Graph.
- Graph state: `PUT /_mock/graph` with `{"users": [{id, mail, displayName, accountEnabled}], "groups": [{id, displayName,
  members: [user or group id], owners: [user id]}], "page_size": N, "fail": 503, "retry_after": 7}`. `members` lists direct members;
  a group listed as a member makes nested groups (transitive calls follow them, cycles are ignored).
- Graph query options: `$select`, `$top`, `$filter=startswith(displayName,'...')` (groups only; any other filter is a 400), paging with
  `@odata.nextLink` (`$skiptoken`); `page_size` forces a smaller page than `$top`. `ConsistencyLevel` is accepted and recorded in the
  request log.
- Errors are Graph-shaped, `{"error": {"code", "message"}}` (404 `Request_ResourceNotFound`, 400 `Request_UnsupportedQuery`).
- Failure injection: `fail` makes every `/graph/` call answer that status (429 adds `Retry-After` from `retry_after`); `/_mock/` and the
  OIDC endpoints keep working. `DELETE /_mock/graph` heals and clears. The `mock_entra` fixture wraps these.
