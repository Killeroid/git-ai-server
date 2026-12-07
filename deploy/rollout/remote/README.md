# Remote dev boxes and Codespaces-style VMs (T45)

Treat them as Linux machines with their own credentials. As the developer, or as root with `--user`:

```sh
# copy linux/install-gitai.sh from the kit to the box (scp), then:
bash install-gitai.sh --base-url https://gitai.example.com --env-tag remote \
  --settings helper --helper-url <helper url> --helper-sha256 <hex>        # or: --settings pilot, token in GITAI_SHARED_TOKEN (or --shared-token-stdin)
```

Without root the script does the per-user steps and prints a `WARN` with what IT must do for `/etc/claude-code/managed-settings.json` and the helper in
`/usr/local/bin`. Run it as root (`--user NAME`) to get both. With no systemd user manager (typical for containers and many VMs) the background service starts
from `~/.profile` (`verify.sh` reports `WARN`); `loginctl enable-linger NAME` plus a user session gives the systemd unit.

Sign-in works over SSH: `git-ai login` prints a URL and a code; open the URL in the browser on your laptop and approve the code. Do the same for
`gitai-otel-helper login`. Refresh tokens last 90 days (IDN-019); after that sign in again. Each box needs its own sign-in, and a shared box with several
users needs one per user. Run `verify.sh` afterwards.

Tag: `--env-tag remote` shows up as `custom_attributes.gitai_env` on metrics events; until the server reads it, coverage groups by operating system.
