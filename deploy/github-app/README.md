# GitHub App

The server reads GitHub only through a GitHub App (GH-001). `manifest.json` is the App definition for GitHub's
"create an App from a manifest" flow: eight read-only permissions (GH-002, no write permission in the MVP) and the
14 webhook events of GH-003.

## Create the App

1. Replace every `<PUBLIC_BASE_URL host>` in `manifest.json` with the host of `PUBLIC_BASE_URL` (for example
   `gitai.example.com`), then submit the manifest from the GitHub organization (Settings, Developer settings,
   GitHub Apps, New GitHub App from a manifest).
2. Set a webhook secret (a long random string). GitHub signs every delivery with it (`X-Hub-Signature-256`); the server
   rejects an unsigned or wrongly signed request with 401 and stores nothing.
3. Generate a private key and download it. GitHub downloads a PKCS#1 PEM (`BEGIN RSA PRIVATE KEY`); the server accepts
   that form and PKCS#8. Store it in Key Vault and mount it as a file: never commit it.
4. Install the App on the organization, with access to all repositories.

## Configure the server

| Variable | Value |
|---|---|
| `GITHUB_APP_ID` | The App's numeric id (App settings, About) |
| `GITHUB_APP_PRIVATE_KEY_PATH` | Path of the mounted private key file |
| `GITHUB_WEBHOOK_SECRET` | The webhook secret of step 2 |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | The App's OAuth client id and secret (App settings); used by the user link flow (T27) |

Without `GITHUB_APP_ID` or the key file the worker still starts, and every job that needs GitHub fails with
`not_configured`. Without `GITHUB_WEBHOOK_SECRET` the webhook endpoint answers 401 to everything.

## Notes

- GitHub sends `installation` events to every App without being asked, and a manifest cannot list them, so the manifest
  has 14 events and the server handles 15.
- `POST /hooks/github` answers 202 within a second and never calls GitHub. A redelivery of the same `X-GitHub-Delivery`
  id answers 200 and changes nothing.
- A new installation lands in the default org until a platform admin maps it to its org (09 section 10 G34).
- `checks: write` (a check run on each PR) is a Phase 2 change (F12, GH-040): it needs a new permission and the
  installation owner's approval.
