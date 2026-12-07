# Mirror the pinned git-ai release

## When to use
- Upstream removed the pinned release `v1.7.7` of `git-ai-project/git-ai` from GitHub (or it is blocked for developers), so the install scripts can no longer download the binaries (D56). The pin is in
  `deploy/client-config/releases/PINNED_VERSION` and `GITAI_PINNED_VERSION` (09 TS23).
- **Not ready on main:** the api has no route that serves release binaries. Only `GET /downloads/gitai-otel-helper/{version}/{file}` exists (T20, `server/packages/api/src/routes/releases.ts`); `GET /downloads/git-ai/{tag}/{file}` does not, and
  the api refuses to start unless the vendored `install.sh` and `install.ps1` match `releases/SCRIPTS.sha256`, so re-vendoring them also needs T20's files. Steps 1 to 3 (getting and storing the binaries) work today; Steps 4 and 5 need
  a T20 follow-up first (route plus a configurable download base), recorded in docs/questions/T43-q2.md.

## Prerequisites
- A cached copy of the release assets (a developer machine or CI cache that still has them, with the upstream `SHA256SUMS`), or the ability to rebuild them at the pinned commit `cb36be43183841dfb378921eeb167469732667ce`.
- `az` with Storage Blob Data Contributor on the storage account, `sha256sum` or `shasum -a 256`.

## Steps
1. Collect the files of the release: `git-ai-linux-x64`, `git-ai-linux-arm64`, `git-ai-macos-x64`, `git-ai-macos-arm64`, `git-ai-windows-x64.exe`, `git-ai-windows-arm64.exe`, `git-ai-windows-x64.msi`, `git-ai-windows-arm64.msi` (the eight names in the `EMBEDDED_CHECKSUMS` line of the vendored `install.sh`) and `SHA256SUMS`. To rebuild instead, build `OSS_BUILD=1 cargo install --locked --git https://github.com/git-ai-project/git-ai --rev cb36be43183841dfb378921eeb167469732667ce git-ai`
   per platform (the e2e runner's Dockerfile shows the exact command) and write your own `SHA256SUMS`.
2. Check every file against the checksums embedded in the vendored installer (those are the ones a client enforces):
   ```sh
   cd <folder with the files>
   shasum -a 256 -c SHA256SUMS
   grep -n '^EMBEDDED_CHECKSUMS' <repo>/deploy/client-config/releases/install.sh | tr '|' '\n'     # the same hashes, one per line
   ```
3. Upload them with `SHA256SUMS` to the `downloads` container under `git-ai/<tag>/`. Never overwrite a published version (clients and caches hold it for a day: use a new tag path if the content changes):
   ```sh
   az storage blob upload-batch --account-name <storage account> --destination downloads --destination-path git-ai/<tag> --source <folder> --auth-mode login --overwrite false
   ```
4. (Needs the T20 follow-up.) Re-vendor `install.sh` and `install.ps1` with their download base pointed at `{PUBLIC_BASE_URL}/downloads/git-ai/<tag>/` instead of
   `https://github.com/git-ai-project/git-ai/releases/download/<tag>/`; update `releases/SCRIPTS.sha256` and `releases/SOURCE.md` (the api checks the hashes at startup) and keep the upstream licence text.
5. (Needs the T20 follow-up.) Ship the api (`helm upgrade` with the new image tag), then install on a clean machine: run the one-liner of the `/install` page and check `git-ai --version` prints the pinned tag.

## Verify
- `curl -fsS {PUBLIC_BASE_URL}/worker/releases/latest/download/SHA256SUMS` matches `channels.latest.checksum` of `GET {PUBLIC_BASE_URL}/worker/releases` (the client's own check).
- A fresh install on a machine that cannot reach `github.com` ends with the right version and the binary's checksum accepted.
- The upload is complete: `az storage blob list --account-name <storage account> --container-name downloads --prefix git-ai/<tag>/ --auth-mode login --query "[].name" -o tsv` lists every platform file and `SHA256SUMS`.

Run in compose: nothing of the upload (there is no `git-ai` download route yet; compose's Azurite takes the same `az storage blob upload-batch` with `--connection-string` for Steps 2 and 3). Steps 4 and 5 need unbuilt code.

## Rollback
The uploaded blobs are inert until the api points at them, so delete them with `az storage blob delete-batch --account-name <storage account> --source downloads --pattern 'git-ai/<tag>/*' --auth-mode login` (soft delete keeps them 14 days).
If Step 4's installer broke installs, deploy the previous api image (the old scripts are in git).
