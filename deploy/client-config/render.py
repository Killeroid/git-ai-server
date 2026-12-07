#!/usr/bin/env python3
"""Renders a client-config template (stdlib only).

    uv run deploy/client-config/render.py <template> --set API_BASE_URL=https://gitai.example.com [--set KEY=VALUE ...] [--out FILE]

Placeholders are `{{NAME}}`. Every value is validated against a strict pattern before it is substituted, so a
hostile value can never break out of the JSON string or the shell quoting of a template. Exit 1 when a value is
invalid, `API_BASE_URL` is not `https://`, or a placeholder is left unreplaced.

NAME                         meaning                                              default
API_BASE_URL                 the server's public HTTPS origin (no trailing slash) required
PINNED_VERSION               the pinned release tag                               releases/PINNED_VERSION
NONCE                        one-time install nonce (POST /v1/install-nonce)      none (required by the install templates)
OTEL_SHARED_TOKEN            shared OTLP bearer token (pilot templates only)      none (required by the pilot templates)
OTEL_HELPER_COMMAND          command Claude Code runs for OTLP headers            /usr/local/bin/gitai-otel-helper headers
GIT_AI_CONFIG_JSON_ONELINE   computed: compact JSON of the git-ai config template computed, cannot be set
INSTALL_SH_SHA256            computed: releases/SCRIPTS.sha256 line of install.sh  computed, cannot be set
INSTALL_PS1_SHA256           computed: releases/SCRIPTS.sha256 line of install.ps1 computed, cannot be set
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

# https only, a plain host (and optional port and path); no userinfo, query, fragment, quote or space.
# `valid_api_base_url` adds what a regex says badly: empty host labels, port range, "." and ".." segments, length.
API_BASE_URL = re.compile(r"https://([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?((?:/[A-Za-z0-9._~-]+)*)")
MAX_URL_LENGTH = 253
PATTERNS: dict[str, re.Pattern[str]] = {
    "PINNED_VERSION": re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+$"),
    "NONCE": re.compile(r"^[A-Za-z0-9_-]{1,128}$"),
    "OTEL_SHARED_TOKEN": re.compile(r"^[A-Za-z0-9._~+/=-]{1,2048}$"),
    "OTEL_HELPER_COMMAND": re.compile(r"^[A-Za-z0-9_./\\: -]{1,256}$"),
}
DEFAULTS = {"OTEL_HELPER_COMMAND": "/usr/local/bin/gitai-otel-helper headers"}


def valid_api_base_url(v: str) -> bool:
    m = API_BASE_URL.fullmatch(v)
    if m is None or len(v) > MAX_URL_LENGTH:
        return False
    host, port, path = m.groups()
    if any(not label or label.startswith("-") or label.endswith("-") for label in host.split(".")):
        return False
    if port is not None and not 1 <= int(port) <= 65535:
        return False
    return all(segment not in (".", "..") for segment in path.split("/"))


PLACEHOLDER = re.compile(r"\{\{([A-Z0-9_]+)\}\}")


class RenderError(Exception):
    pass


def substitute(text: str, values: dict[str, str], *, json_escape: bool) -> str:
    def one(m: re.Match[str]) -> str:
        name = m.group(1)
        if name not in values:
            raise RenderError(f"no value for placeholder {{{{{name}}}}}")
        v = values[name]
        return json.dumps(v)[1:-1] if json_escape else v

    return PLACEHOLDER.sub(one, text)


def render(template: Path, given: dict[str, str]) -> str:
    unknown = set(given) - set(PATTERNS) - {"API_BASE_URL"}
    if unknown:
        raise RenderError(f"unknown or computed placeholder(s): {', '.join(sorted(unknown))}")
    values = {**DEFAULTS, **given}
    if "PINNED_VERSION" not in values:
        values["PINNED_VERSION"] = (HERE / "releases" / "PINNED_VERSION").read_text(encoding="utf-8").strip()
    if "API_BASE_URL" not in values:
        raise RenderError("API_BASE_URL is required")
    if not valid_api_base_url(values["API_BASE_URL"]):
        raise RenderError("API_BASE_URL must be a plain https:// origin (the CLI refuses OAuth over http)")
    for name, v in values.items():
        if name != "API_BASE_URL" and not PATTERNS[name].fullmatch(v):  # fullmatch: `$` would accept a newline
            raise RenderError(f"invalid value for {name}")
    recorded = (HERE / "releases" / "SCRIPTS.sha256").read_text(encoding="utf-8").splitlines()
    for line in recorded:
        digest, _, name = line.partition("  ")
        values["INSTALL_SH_SHA256" if name == "install.sh" else "INSTALL_PS1_SHA256"] = digest
    config = json.loads(substitute((HERE / "git-ai" / "config.json.tmpl").read_text(encoding="utf-8"), values, json_escape=True))
    values["GIT_AI_CONFIG_JSON_ONELINE"] = json.dumps(config, separators=(",", ":"))
    is_json = template.name.endswith(".json.tmpl")
    out = substitute(template.read_text(encoding="utf-8"), values, json_escape=is_json)
    if "{{" in out:
        raise RenderError("a placeholder is left unreplaced")
    if is_json:
        json.loads(out)
    return out


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="Render a client-config template.")
    ap.add_argument("template", type=Path)
    ap.add_argument("--set", action="append", default=[], metavar="KEY=VALUE")
    ap.add_argument("--out", type=Path)
    args = ap.parse_args(argv)
    given: dict[str, str] = {}
    for item in args.set:
        key, sep, value = item.partition("=")
        if not sep:
            print(f"render.py: --set needs KEY=VALUE, got {key!r}", file=sys.stderr)
            return 1
        given[key] = value
    try:
        out = render(args.template, given)
    except (RenderError, OSError, json.JSONDecodeError) as e:
        print(f"render.py: {e}", file=sys.stderr)
        return 1
    if args.out is None:
        sys.stdout.write(out)
    else:
        args.out.write_text(out, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
