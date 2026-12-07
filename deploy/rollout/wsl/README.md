# WSL (T45)

Claude Code and git used **inside WSL** are tracked only when git-ai is installed **inside that distribution**. A Windows-side install does not cover
repositories opened in WSL. Each distribution is its own environment: own `~/.git-ai`, own sign-in, own managed settings
(`/etc/claude-code/managed-settings.json` inside the distribution).

From the developer's own Windows session (not SYSTEM):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install-in-wsl.ps1 -BaseUrl https://gitai.example.com `
  -Settings helper -HelperUrl <helper url> -HelperSha256 <hex>       # or: -Settings pilot with GITAI_SHARED_TOKEN set in your session
```

For every distribution in `wsl.exe -l -q` (`docker-desktop*` skipped) it copies `..\linux\install-gitai.sh` in and runs it with `--env-tag wsl`:
as root with `--user <default user>` when `sudo -n true` works (this also writes the managed settings), otherwise per user, and it prints the exact
`sudo bash /tmp/gitai-install.sh ...` command the developer must run for the managed settings. Distributions without a normal default user are skipped with a `WARN`.

Then, inside each distribution: `git-ai login` and `gitai-otel-helper login`, and `verify.sh`. Without systemd in the distribution the background service
starts from `~/.profile` (shown as `WARN` by verify); enable systemd in `/etc/wsl.conf` (`[boot] systemd=true`) for the unit.

Not tested on Windows by the author (see ../README.md, "Tested on").
