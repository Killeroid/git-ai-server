# Diagrams

- **Source of truth:** the Mermaid blocks embedded in `docs/*.md`. Each one has a `<!-- diagram: <name> -->` marker on the line before it.
- `src/*.mmd` and `png/*.png` are **generated**. Don't edit them by hand.

## Setup

The Python tooling is a [uv](https://docs.astral.sh/uv/) project at the repo root (`pyproject.toml`, Python pinned in `.python-version`). Run `uv sync` once; the scripts use only the standard library.

## Re-render

```bash
# Needs Node + @mermaid-js/mermaid-cli (mmdc), or npx on PATH.
# Without Node, use Docker: MMDC=docs/diagrams/mmdc-docker.sh uv run docs/diagrams/render.py
# Optional: use an installed Chrome instead of Puppeteer's bundled one
export PUPPETEER_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
uv run docs/diagrams/render.py            # all diagrams
uv run docs/diagrams/render.py arch-05-merge-reconciliation   # one diagram
```

## Check the Markdown

```bash
uv run docs/diagrams/lint.py   # exits 1 on issues
```

Catches what breaks rendering on GitHub: blank lines inside a table, rows whose cell count doesn't match the header (including a `|` inside backticks), unclosed code fences, and broken relative links or section anchors. Run it, and `render.py`, after every doc edit.

## Index

| Name | Doc | Shows |
|---|---|---|
| `arch-01-system-overview` | 03 §1 | Components and data flows |
| `arch-02-device-login` | 03 §3.1 | CLI device-flow login via Entra ID |
| `arch-03-commit-sync` | 03 §3.2 | Note and event upload after a commit |
| `arch-04-pr-lifecycle` | 03 §3.3 | GitHub webhooks → jobs, including production marking (D33) |
| `arch-05-merge-reconciliation` | 03 §3.4 | Squash/rebase merge attribution via `git-ai ci local merge` |
| `arch-06-commit-tracking-states` | 03 §3.5 | pending / tracked / untracked state machine |
| `arch-07-rejection-funnel` | 03 §3.6 | Funnel stages 0–5 and their sources |
| `arch-08-line-lifecycle` | 03 §3.8 | Births, deaths and causes for line survival |
| `arch-09-telemetry` | 03 §3.9 | OTel ingest, per-tool routing and quarantine (D34), joins |
| `arch-10-azure-deployment` | 03 §5 | Azure resources |
| `data-01-postgres-er` | 04 §1 | Postgres entity relationships |
| `data-02-lineage` | 04 §3 | Source → ClickHouse → Cube lineage |
| `plan-01-milestones` | 06 | Milestone dependencies |
| `plan-02-task-graph` | 08 | Build task dependencies |
