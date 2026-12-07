# Rotate the GitHub SAML token

## When to use
- Once a year, before the Key Vault expiry alert for `github-saml-token` fires, and on suspected compromise (D57, 09 section 10 G28).
- The token is a classic personal access token of the identity-sync machine account. The worker's `identity_sync {scope: "saml"}` job reads SAML identities with it (`GITHUB_SAML_TOKEN`).

## Prerequisites
- Sign-in to GitHub as the identity-sync machine account, `az` with Key Vault Secrets Officer, `kubectl` access, `psql` as the schema owner ([README](README.md)).

## Steps
1. As the machine account: GitHub, Settings, Developer settings, Personal access tokens, "Tokens (classic)", "Generate new token (classic)". Scopes `read:org` and `read:enterprise`, expiry one year. Copy the token once.
2. Store it as a new version of the secret with the same one-year expiry (put the token in a shell variable, not in the command history of a shared host):
   ```sh
   read -rs SAML_TOKEN
   az keyvault secret set --vault-name $KV --name github-saml-token --value "$SAML_TOKEN" --expires "$(date -u -d '+1 year' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+1y +%Y-%m-%dT%H:%M:%SZ)" -o none
   unset SAML_TOKEN
   ```
3. Restart the worker so it mounts the new value:
   ```sh
   kubectl -n $NS rollout restart statefulset/worker && kubectl -n $NS rollout status statefulset/worker
   ```
4. Run the sync now, for every org (dedupe key `identity:saml`):
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), id, 'identity_sync', '{"scope": "saml"}'::jsonb, 'identity:saml' FROM orgs
   ON CONFLICT DO NOTHING RETURNING id, org_id;
   ```
5. After Verify passes, in GitHub revoke the old token (Settings, Developer settings, Personal access tokens, delete the previous one).

## Verify
- The jobs reach `done`:
  ```sql
  SELECT org_id, status, attempts, last_error FROM jobs WHERE kind = 'identity_sync' AND dedupe_key = 'identity:saml' ORDER BY created_at DESC LIMIT 5;
  ```
- No new `saml_unavailable` audit row appeared after the restart (that row is written when the token is missing or rejected):
  ```sql
  SELECT count(*) FROM audit_log WHERE action = 'saml_unavailable' AND at > now() - interval '15 minutes';
  ```
  The count must be 0.

Run in compose: the SQL of Steps 4 and Verify against `gitai-t43-postgres-1` (the job needs the mock GitHub and finishes `done` or reports `saml_unavailable` there, which is the behaviour the check reads). The Key Vault, GitHub and `kubectl` steps need the cluster and GitHub and have not been run.

## Rollback
Before Step 5 the old token still works: set the previous version of the secret again (`az keyvault secret show --vault-name $KV --name github-saml-token --version <old version> --query value -o tsv`, then `az keyvault secret set` with that value) and repeat Step 3.
After revoking it, create a new token (Step 1) and continue from Step 2.
