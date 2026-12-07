# Rotate the GitHub App private key

## When to use
- On the yearly rotation, when someone with access to the key leaves, or when the key may have leaked.
- The key is Key Vault secret `github-app-private-key`; the pods read it as the file `/secrets/github-app.pem`
  (`GITHUB_APP_PRIVATE_KEY_PATH`). GitHub allows several keys per App, so the old and the new key work side by side until you delete the old one.

## Prerequisites
- Owner of the GitHub App (settings page of the App in the organisation) and `Key Vault Secrets Officer` on the vault.
- `kubectl` access to namespace `gitai` and `az login` done. See [README](README.md) for `NS` and `KV`.

## Steps
1. In the App's settings, "Private keys", click "Generate a private key". A `.pem` file downloads. Keep both keys listed until step 6.
2. Upload it as a new version of the Key Vault secret (the file never goes into git or chat):
   ```sh
   az keyvault secret set --vault-name $KV --name github-app-private-key --file <downloaded>.pem --encoding utf-8
   ```
3. Delete the downloaded file: `shred -u <downloaded>.pem` (macOS: `rm -P <downloaded>.pem`).
4. The CSI driver reads the secret when a pod starts, so restart the pods that use it:
   ```sh
   kubectl -n $NS rollout restart deploy/api statefulset/worker
   kubectl -n $NS rollout status deploy/api
   kubectl -n $NS rollout status statefulset/worker
   ```
5. Verify (next section). Only after it passes:
6. In the App's settings, delete the old private key.

## Verify
1. Webhook path: in the App's settings, "Advanced", "Recent Deliveries", pick one recent delivery and click "Redeliver". The response in
   that page is 202 (a duplicate delivery id is answered with 200 and ignored, which is also fine: it proves the endpoint is up).
2. App token path: enqueue a repo sync and watch it finish, which calls GitHub with a token signed by the new key:
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), org_id, 'repo_sync', jsonb_build_object('repo_id', id), 'repo_sync:' || id
   FROM repos WHERE active ORDER BY updated_at DESC LIMIT 1
   RETURNING id;
   SELECT status, last_error FROM jobs WHERE id = '<id from the insert>';   -- done within a minute
   ```
   `status` must reach `done`. `failed` with an authentication error in `last_error` means the new key is not the one mounted.
3. `kubectl -n $NS logs deploy/api --since=10m | grep -c '"level":50'` shows no new errors from the GitHub client.

Run in compose: the `INSERT INTO jobs` and `SELECT` statements (against `gitai-t43-postgres-1`, as the schema owner). The Key Vault, rollout and
GitHub steps need the cluster and GitHub and have not been run.

## Rollback
- Before step 6 the old key still works in GitHub. Key Vault keeps old versions: download the old one and make it the newest version again, then repeat step 4:
  ```sh
  az keyvault secret download --vault-name $KV --name github-app-private-key --version <old version id> --file old.pem
  az keyvault secret set --vault-name $KV --name github-app-private-key --file old.pem -o none; shred -u old.pem 2>/dev/null || rm -P old.pem
  ```
  (`az keyvault secret list-versions --vault-name $KV --name github-app-private-key -o table` shows the version ids.)
- After step 6 the old key is gone for good: generate another key (step 1) and continue from step 2.
