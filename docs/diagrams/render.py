#!/usr/bin/env python3
"""Extract Mermaid diagrams from docs/*.md and export them to PNG.

Each diagram in the docs is a ```mermaid block preceded by a marker line:

    <!-- diagram: <name> -->

The script writes diagrams/src/<name>.mmd and renders diagrams/png/<name>.png
with the Mermaid CLI (mmdc).

mmdc lookup order: $MMDC, `mmdc` on PATH, then `npx -y @mermaid-js/mermaid-cli@11.4.0`.
To use an installed Chrome instead of Puppeteer's bundled one, set
PUPPETEER_EXECUTABLE_PATH (e.g. "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome").

Usage: uv run docs/diagrams/render.py [name ...]
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DIAGRAMS_DIR = Path(__file__).resolve().parent
DOCS_DIR = DIAGRAMS_DIR.parent
SRC_DIR = DIAGRAMS_DIR / "src"
PNG_DIR = DIAGRAMS_DIR / "png"

BLOCK_RE = re.compile(
    r"<!--\s*diagram:\s*([A-Za-z0-9_.-]+)\s*-->\s*\n```mermaid\n(.*?)\n```",
    re.DOTALL,
)


def find_mmdc() -> list[str]:
    if os.environ.get("MMDC"):
        return [os.environ["MMDC"]]
    if shutil.which("mmdc"):
        return ["mmdc"]
    if shutil.which("npx"):
        return ["npx", "-y", "@mermaid-js/mermaid-cli@11.4.0"]
    sys.exit("mmdc not found: install @mermaid-js/mermaid-cli or set $MMDC")


def extract() -> dict[str, tuple[str, str]]:
    diagrams: dict[str, tuple[str, str]] = {}
    for md in sorted(DOCS_DIR.glob("*.md")):
        for name, body in BLOCK_RE.findall(md.read_text(encoding="utf-8")):
            if name in diagrams:
                sys.exit(f"duplicate diagram name {name!r} in {md.name} and {diagrams[name][0]}")
            diagrams[name] = (md.name, body)
    return diagrams


def main() -> None:
    only = set(sys.argv[1:])
    diagrams = extract()
    if only - diagrams.keys():
        sys.exit(f"unknown diagram(s): {', '.join(sorted(only - diagrams.keys()))}")

    SRC_DIR.mkdir(exist_ok=True)
    PNG_DIR.mkdir(exist_ok=True)
    mmdc = find_mmdc()

    with tempfile.TemporaryDirectory() as tmp:
        puppeteer_cfg = Path(tmp) / "puppeteer.json"
        cfg = {"args": ["--no-sandbox"]}
        if os.environ.get("PUPPETEER_EXECUTABLE_PATH"):
            cfg["executablePath"] = os.environ["PUPPETEER_EXECUTABLE_PATH"]
        puppeteer_cfg.write_text(json.dumps(cfg))

        failed = []
        for name, (doc, body) in sorted(diagrams.items()):
            if only and name not in only:
                continue
            src = SRC_DIR / f"{name}.mmd"
            src.write_text(body + "\n", encoding="utf-8")
            out = PNG_DIR / f"{name}.png"
            cmd = [*mmdc, "-i", str(src), "-o", str(out), "-b", "white", "-s", "2",
                   "-w", "1600", "-p", str(puppeteer_cfg)]
            res = subprocess.run(cmd, capture_output=True, text=True)
            status = "ok" if res.returncode == 0 else "FAILED"
            print(f"{status:6} {name}  ({doc})")
            if res.returncode != 0:
                failed.append(name)
                print(res.stderr.strip(), file=sys.stderr)

    # Remove sources/PNGs for diagrams that no longer exist in the docs.
    if not only:
        for stale in [*SRC_DIR.glob("*.mmd"), *PNG_DIR.glob("*.png")]:
            if stale.stem not in diagrams:
                stale.unlink()
                print(f"removed stale {stale.relative_to(DIAGRAMS_DIR)}")

    if failed:
        sys.exit(f"{len(failed)} diagram(s) failed: {', '.join(failed)}")


if __name__ == "__main__":
    main()
