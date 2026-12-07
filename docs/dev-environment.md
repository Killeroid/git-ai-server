# Dev environment ledger (planning side)

What this project installed or created on the developer's Mac, so it can be removed when development is done. **Rule:** any session or agent that installs a tool, adds a CA, or creates something outside the repo directory records it here first (the orchestrator adds the row; build agents never install, they ask). Nothing below is needed by other projects unless noted.

## Installed for this project
| Date | What | Command used | Why | Uninstall |
|---|---|---|---|---|
| 2026-12-02 | `mkcert` (Homebrew formula) | `brew install mkcert gitleaks` | local TLS certificates for `https://gitai.localtest.me` (T02, `task certs`) | `brew uninstall mkcert` |
| 2026-12-02 | `gitleaks` 8.30.1 (Homebrew formula) | same command | history secret scan from worktrees, where the Docker scan cannot see `.git` | `brew uninstall gitleaks` |
| 2026-12-02 | `helm@3` 3.22.1 (Homebrew formula, keg-only, force-linked) | `brew install helm@3 && brew link --force helm@3` | T42/T49 chart lint and `helm template` (09 pins the Helm 3 line; `helm` 4.3.2 was installed first and removed again the same day) | `brew unlink helm@3 && brew uninstall helm@3` |
| 2026-12-02 | `kubeconform` 0.8.0 (Homebrew formula) | `brew install helm kubeconform` | T42 manifest validation | `brew uninstall kubeconform` |
| 2026-12-02 | mkcert root CA in the macOS login keychain (and Firefox/Java stores if present) | `mkcert -install` (run by the owner) | browsers trust the dev certificates | `mkcert -uninstall` (run before `brew uninstall mkcert`), then `rm -rf "$(mkcert -CAROOT)"` |
| 2026-12-04 | `kind` 0.33.0 (Homebrew formula; the T49 kit pins 0.25.0 in `deploy/kind/versions.env`, the node image is pinned separately) | `brew install kind` (approved by the owner) | T49 local Kubernetes profile (`task kind:up`) | `brew uninstall kind` |
| 2026-12-04 | `terraform` 1.17.3 from the `hashicorp/tap` Homebrew tap (not in Homebrew core; T46 pins 1.9.8 in `.terraform-version`) | `brew tap hashicorp/tap && brew install hashicorp/tap/terraform` (approved by the owner) | T46 `terraform fmt`, `init -backend=false`, `validate` | `brew uninstall terraform && brew untap hashicorp/tap` |
| 2026-12-04 | `tflint` 0.66.0 (GitHub release zip, sha256 checked against the release `checksums.txt`, installed to `~/.local/bin/tflint`; no Homebrew formula) | `gh release download v0.66.0 --repo terraform-linters/tflint` then `install -m 755 tflint ~/.local/bin/tflint` (approved by the owner) | T46 lint | `rm ~/.local/bin/tflint` |
| 2026-12-03 | Playwright browsers (Chromium 1255: chromium, chromium_headless_shell, ffmpeg; about 100 MiB) in `~/Library/Caches/ms-playwright` | `pnpm -C web exec playwright install chromium` (approved by the owner) | web e2e (T13 and later web tasks) | `rm -rf ~/Library/Caches/ms-playwright` (shared with other Playwright projects: or remove only the `chromium*-1255` and `ffmpeg-1013` directories) |

## Created by the build (inside or outside the repo)
| What | Where | Remove |
|---|---|---|
| Dev certificates | `deploy/compose/certs/` (git-ignored) | `rm -rf deploy/compose/certs` |
| `node_modules`, `dist`, `*.tsbuildinfo` | every package and the repo root (git-ignored) | `git clean -fdX` in the repo (check first with `-n`) |
| Rust build output (`target/`, `.node` files) | `server/packages/native/` (git-ignored) | `cargo clean --manifest-path server/packages/native/Cargo.toml` |
| Cargo registry and git caches (crates, the pinned `git-ai` checkout) | `~/.cargo/registry`, `~/.cargo/git` | shared with other Rust projects: `rm -rf ~/.cargo/git/checkouts/git-ai-*` removes only the git-ai checkout |
| pnpm content store | `~/Library/pnpm/store` (shared by all pnpm projects) | `pnpm store prune` |
| Corepack downloads (pnpm 9.15.9 and 12.25.1) | `~/.cache/node/corepack` | `rm -rf ~/.cache/node/corepack` (shared with other Node projects) |
| `.venv` and uv caches for the e2e group | repo `.venv` (git-ignored), `~/.cache/uv` | `rm -rf .venv` (the uv cache is shared) |
| Docker images pulled or built | local Docker image store: `postgres:16`, `clickhouse/clickhouse-server:25.8`, `mcr.microsoft.com/azure-storage/azurite:3.34.0`, `axllent/mailpit`, `alpine/socat`, `caddy:2.8`, Squid, `zricethezav/gitleaks:v8.21.2`, `node:22.23.5-bookworm*`, `rust:1.90-bookworm`, and the locally built `gitai-*` images | `task stack:down` (removes containers and volumes), then `docker image rm <ids>`; `docker system df` shows the size |
| Per-stack Docker state when `STACK_ID` is set (parallel agent stacks) | compose project `gitai-<id>`: containers `gitai-<id>-*`, networks `gitai-<id>_default` and `gitai-<id>_gitai-internal`, volumes `gitai-<id>_pgdata`, `_chdata`, `_azurite`, `_mirrors`, `_remotes`, `_egress-log`, images `gitai-<id>-api`, `-migrate`, `-worker`, `-mock-github`, `-mock-entra`, `-e2e-runner` (and `-web` once it exists); the default stack keeps `gitai_*` and `gitai-*` | `STACK_ID=<id> task stack:down` removes containers, networks and volumes; images: `docker image rm gitai-<id>-api gitai-<id>-migrate gitai-<id>-worker gitai-<id>-mock-github gitai-<id>-mock-entra gitai-<id>-e2e-runner` (exact names, never a prefix match); `task stack:ls` shows what runs. A forgotten id: `docker volume ls --filter label=com.docker.compose.project=gitai-<id>` |
| Git worktrees for agents | `.claude/worktrees/` (removed after each merge) | `git worktree prune` |
| Scratch files and a pinned `git-ai` binary built for tests | the Claude scratchpad under `/private/tmp/claude-502/...` and `/tmp/T0*.owned*` | cleared by a reboot, or `rm -rf` them |
| Repo-local git identity | `.git/config`: `user.name=Killeroid`, a credential username for github.com | disappears with the repo |

## Tools that were already on the machine (not installed by this project; do not remove)
`fnm` with Node 22.23.5, `rustup` with Rust 1.90.0 (also `stable` and nightly), `uv` with Python 3.14, `go-task`, Docker (OrbStack), `az` (Azure CLI, Bicep 0.48.1; 09 pins 0.30.23, see the T42 hand-off), `kubectl`, `gh`. The project only selects versions of them (`fnm use`, `rust-toolchain.toml`, `.python-version`).

## Full removal checklist
1. `task stack:down` for the default stack and `STACK_ID=<id> task stack:down` for every stack id still around (`task stack:ls`), then remove the Docker images listed above.
2. `mkcert -uninstall`, `rm -rf "$(mkcert -CAROOT)"`, then `brew uninstall mkcert gitleaks kubeconform` and `brew unlink helm@3 && brew uninstall helm@3`.
3. Delete the repo directory (this removes `node_modules`, `target`, `.venv`, certificates and the git identity), or run the individual removals in the table above.
4. Optional shared caches: `pnpm store prune`, `rm -rf ~/.cache/node/corepack`, `rm -rf ~/.cargo/git/checkouts/git-ai-*`.

## Found and cleaned (2026-12-02)
| What | Where | Status |
|---|---|---|
| A `git-ai bg run` daemon started by an agent's test run against the REAL home directory (pid 21568, from the pinned test binary under `/private/tmp/claude-502/t06/gitai-bin/`) | process, plus `~/.git-ai/` (about 180 MB of internal databases: `metrics-db`, `token-usage-db`, `transcripts-db`, daemon sockets and logs, created 18:52) | daemon shut down with `git-ai bg shutdown`; the `~/.git-ai/` directory is left for the owner to remove (`rm -rf ~/.git-ai`) because it is outside the repo. Agents must always set `HOME`, `GIT_CONFIG_GLOBAL` to a scratch directory when running the git-ai binary on the host. Your real `~/.claude/settings.json` and `~/.gitconfig` hold no git-ai hooks or trace2 settings. |
