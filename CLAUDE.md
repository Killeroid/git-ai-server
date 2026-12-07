@AGENTS.md

## Toolchain managers (full rules: AGENTS.md §3)
- **Node.js: fnm only.** `fnm install && fnm use` (reads `.nvmrc`); pnpm via `corepack enable`.
- **Rust: rustup only.** `rust-toolchain.toml` pins 1.90.0; `rustup show` installs it. Rust is used only for the native addon and `tools/otel-helper`.
- **Python: uv only.** `uv python install`, `uv sync --group e2e`, run with `uv run`. Never `pip install` or use system Python.
- Never install a runtime any other way (no `brew install node`/`rust`/`python`, no `nvm`, no installer scripts), and **ask the owner before installing anything that is missing**: say what and why, propose the command, wait for approval. Check first with `command -v`, `fnm list`, `rustup show`, `uv python list`.

## Claude Code notes
- Use a subagent (Explore) for broad searches across `docs/` so the task file and 09 stay in your context.
- Before saying a task is done, run its Definition of done commands on a committed tree and keep their real output for the PR's Evidence block (AGENTS.md §4 item 4); don't report success from memory.
- Copy the AGENTS.md §2 checklist into your todo list at the start of a task and tick items as you go.
- The repo may sit under OneDrive on some machines: quote paths, and prefer a clone outside OneDrive for `node_modules` and `target` (large, slow to sync).
