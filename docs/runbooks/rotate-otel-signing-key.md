# Rotate the OTel token signing key

## When to use
- Once a year, and when the key may have leaked (D56). The key signs the short-lived RS256 JWTs that Claude Code sends to the collector; it is Key Vault secret `otel-jwt-private-key`, mounted by the api at
  `OTEL_JWT_PRIVATE_KEY_PATH` (`/secrets/otel-jwt.pem`). The api starts with the new key, adds its `kid` to `signing_keys`, and keeps validating tokens signed with the old `kid` until you retire it.

## Prerequisites
- `openssl`, `az` (Key Vault Secrets Officer), `kubectl` access, `psql` as the schema owner ([README](README.md) for `NS`, `KV`, `PGURL`).
- `BASE=https://<public host>` of the deployment.

## Steps
1. Note the current key id:
   ```sql
   SELECT kid, created_at, retired_at FROM signing_keys ORDER BY created_at;
   ```
   The row with `retired_at IS NULL` is the old key: `<old kid>`.
2. Generate a new PKCS#8 RSA key (the default output format of `genpkey`):
   ```sh
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out otel-jwt-new.pem
   head -1 otel-jwt-new.pem        # -----BEGIN PRIVATE KEY-----
   ```
3. Store it as a new version of the secret with a one-year expiry, and delete the file:
   ```sh
   az keyvault secret set --vault-name $KV --name otel-jwt-private-key --file otel-jwt-new.pem --expires "$(date -u -d '+1 year' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+1y +%Y-%m-%dT%H:%M:%SZ)" -o none
   shred -u otel-jwt-new.pem 2>/dev/null || rm -P otel-jwt-new.pem
   ```
4. Restart the api so it mounts the new key (the new `kid` is added at start):
   ```sh
   kubectl -n $NS rollout restart deploy/api && kubectl -n $NS rollout status deploy/api
   ```
5. Mint a new shared token if the deployment uses one (pilot managed settings, `otel-shared-token`): it is signed with the key that was current, so it stops validating when its key is retired. Mint with the new key,
   store it as a new version of `otel-shared-token`, roll out the managed settings that carry it, and restart what reads the secret:
   ```sh
   kubectl -n $NS exec deploy/api -- node server/packages/api/dist/bin/mint-otel-token.js --shared --days 365
   az keyvault secret set --vault-name $KV --name otel-shared-token --value '<token printed above>' -o none
   kubectl -n $NS rollout restart deploy/api deployment/otel-collector
   ```
   Skip this step when every developer uses per-person tokens (`gitai-otel-helper`).
6. Retire the old key. Tokens it signed keep validating for 2 hours (the token lifetime is at most 1 hour); after that the old `kid` is gone from the JWKS:
   ```sql
   UPDATE signing_keys SET retired_at = now() WHERE kid = '<old kid>' AND retired_at IS NULL;
   ```
   Do this only after Step 4 finished: a pod that still mounted the old PEM would not start any more (never roll back to the old key).

## Verify
- Both key ids are published right after Step 4, then only the new one 2 hours after Step 6:
  ```sh
  curl -fsS $BASE/.well-known/jwks.json | python3 -c 'import json,sys; print([k["kid"] for k in json.load(sys.stdin)["keys"]])'
  ```
- A fresh token validates: sign in to the web app, `POST /v1/otel/token` (or run `gitai-otel-helper headers` on a managed machine) returns a token whose header `kid` is the new one, and OTel rows keep arriving:
  `chq --query "SELECT count() FROM gitai.otel_logs FINAL WHERE Timestamp > now() - INTERVAL 15 MINUTE"` is above zero after a Claude Code session.
- `SELECT kid, retired_at FROM signing_keys ORDER BY created_at;` shows the old row retired.
- Note for support: an inactive person's cached helper token keeps working until it expires (at most 1 hour), and a person who was pending when you rotated may need up to 1 hour to see the change (T19).

Run in compose: the `signing_keys` SQL, the `openssl genpkey` command, the JWKS request (`/.well-known/jwks.json`) and `mint-otel-token --shared`. The Key Vault and `kubectl` steps need the cluster and have not been run.

## Rollback
Before Step 6 only: the old key is still valid, so tokens keep working; if the new pods misbehave, fix the new key and restart (the `kid` of a corrected key is a new row). Never restore the old PEM into the secret after Step 4:
a pod with it will not start (T19). After Step 6, issue new tokens (Step 5) instead.
