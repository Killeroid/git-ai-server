# Rotate the OTel proxy token

## When to use
- On suspected compromise, and when staff who had access to the vault leave (09 section 10 G33, G36 item 19). Only for `otel.authenticator: proxy` (the default).
- The token is a shared secret between the api and the collector: the api forwards authenticated OTLP requests to the collector with it, and the collector accepts nothing else. Key Vault secret `otel-proxy-token`
  (`OTEL_PROXY_TOKEN` on both).

## Prerequisites
- `openssl`, `az` with Key Vault Secrets Officer, `kubectl` access ([README](README.md) for `NS`, `KV`).

## Steps
1. Generate a random value of at least 32 bytes (this makes 48 characters):
   ```sh
   NEW="$(openssl rand -base64 36 | tr -d '\n')"
   [ "${#NEW}" -ge 43 ] && echo ok
   ```
2. Store it as a new version of the secret:
   ```sh
   az keyvault secret set --vault-name $KV --name otel-proxy-token --value "$NEW" -o none; unset NEW
   ```
3. Restart the collector and the api together, so they pick the value up at the same moment:
   ```sh
   kubectl -n $NS rollout restart deployment/otel-collector deployment/api
   kubectl -n $NS rollout status deployment/otel-collector; kubectl -n $NS rollout status deployment/api
   ```
   OTLP requests fail with 401 for the seconds the two are out of step; Claude Code retries them, so nothing is lost.

## Verify
- A test session sends data and rows arrive. On a managed machine start Claude Code, run a prompt, then (about a minute later):
  ```sh
  chq --query "SELECT count() FROM gitai.otel_logs FINAL WHERE Timestamp > now() - INTERVAL 10 MINUTE"
  ```
  The count is above zero. `kubectl -n $NS logs deployment/otel-collector --since=5m | grep -ci 'unauthorized'` is 0 after the restart finished.
- The old value is dead: `kubectl -n $NS exec deploy/api -- printenv OTEL_PROXY_TOKEN | wc -c` shows the new length, and a request to the collector with the old token (if you kept it) answers 401.

Run in compose: the `chq` equivalent (`docker exec gitai-t43-clickhouse-1 clickhouse-client ...`) and the `openssl` command; the proxy mode is the default of the test stack, so a rotation there is: change `OTEL_PROXY_TOKEN` in `deploy/compose/.env`, then
`docker compose ... up -d otel-collector api`. The Key Vault and `kubectl` steps need the cluster and have not been run.

## Rollback
Set the previous version of the secret again (`az keyvault secret show --vault-name $KV --name otel-proxy-token --version <old version> --query value -o tsv`, then `az keyvault secret set` with it) and repeat Step 3. The old value is only safe to
restore when the reason for the rotation was housekeeping, not compromise.
