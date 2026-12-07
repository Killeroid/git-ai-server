# Rotate the secrets encryption key

## When to use
- On suspected compromise of `SECRETS_ENCRYPTION_KEY` (09 section 10 G35 item 2, G36 item 19). The key encrypts what the database stores at rest: today every `oidc_providers.client_secret_enc` (the client secrets of non-Entra
  sign-in providers).
- **Not ready on main:** the subcommand this runbook needs, `reencrypt-secrets`, is still a stub (it prints `not implemented: reencrypt-secrets (owner T47)` and exits non-zero), and the chart has no place for the
  previous key (`SECRETS_ENCRYPTION_KEY_PREVIOUS`), see the Prerequisites. Run this runbook once T47 has merged; until then the only protection is the access control on the vault.

## Prerequisites
- T47 merged (`reencrypt-secrets` implemented, 09 section 10 G39 item 13). Check: `kubectl -n $NS exec deploy/api -- node server/packages/api/dist/main.js reencrypt-secrets --help` must not print `not implemented`.
- `openssl`, `az` with Key Vault Secrets Officer, `kubectl` and `helm` access, `psql` as the schema owner ([README](README.md)).
- The chart reads `SECRETS_ENCRYPTION_KEY` from Key Vault but has no Key Vault entry for the previous key. For the one deploy that needs it, pass it as a value on the command line (never in a values file), which is visible in the pod
  spec and the Helm release until Step 8 removes it. Chart follow-up for T42: an optional Key Vault secret `secrets-encryption-key-previous` (recorded in docs/handoffs/T43.md).
- Maintenance note: sign-in through non-Entra providers fails while the key and the stored ciphertext disagree, so do Steps 3 to 6 in one sitting.

## Steps
1. Keep the old key: `OLD="$(az keyvault secret show --vault-name $KV --name secrets-encryption-key --query value -o tsv)"`.
2. Generate the new 32-byte key (base64) and store it as a new version:
   ```sh
   NEW="$(openssl rand -base64 32)"
   az keyvault secret set --vault-name $KV --name secrets-encryption-key --value "$NEW" -o none; unset NEW
   ```
3. Deploy with both keys. The api opens ciphertext with the current key first and then with the previous one:
   ```sh
   helm upgrade gitai deploy/helm/gitai -n $NS -f deploy/helm/gitai/values-<env>.yaml --set image.tag=<current tag> --set env.SECRETS_ENCRYPTION_KEY_PREVIOUS="$OLD"
   kubectl -n $NS rollout restart deploy/api statefulset/worker
   ```
4. Re-encrypt every stored secret with the new key, in one transaction, as a one-off from the api pod (it is audit-logged):
   ```sh
   kubectl -n $NS exec deploy/api -- node server/packages/api/dist/main.js reencrypt-secrets
   ```
   Run it as a Job instead if your policy forbids exec: a Job from the `gitai-server` image with the api's environment and the same command.
5. Verify (next section) before removing the old key.
6. Remove the previous key from the deployment: `unset OLD`, then `helm upgrade ...` as in Step 3 without `--set env.SECRETS_ENCRYPTION_KEY_PREVIOUS=...`, and restart api and worker.
7. Disable the old Key Vault version: `az keyvault secret set-attributes --vault-name $KV --name secrets-encryption-key --version <old version id> --enabled false`.

## Verify
- Every row opens with the new key alone: after Step 6, sign in through every non-Entra provider listed by `SELECT id, name FROM oidc_providers;` (the web login page lists them). A provider that fails shows `oidc` errors in
  `kubectl -n $NS logs deploy/api --since=5m`.
- The audit log has the re-encryption: `SELECT action, at FROM audit_log ORDER BY at DESC LIMIT 5;`.
- Running `reencrypt-secrets` a second time changes nothing (idempotent).

Run in compose: nothing (the subcommand is a stub on main, and `SECRETS_ENCRYPTION_KEY_PREVIOUS` is read by the api from the environment: setting it in `deploy/compose/.env` works there). The procedure has not been run.

## Rollback
Until Step 6 the old key is still deployed as the previous key, so everything stays readable: if sign-in breaks, put the old value back as `secrets-encryption-key` (`az keyvault secret set ... --value "$OLD"`) and keep the new
value as the previous key, then redeploy. After Step 6 the old key is only in the disabled Key Vault version: enable it (`--enabled true`) to recover.
