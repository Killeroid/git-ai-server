#!/usr/bin/env python3
"""Replay recorded OTLP-JSON requests through the stack's OTLP proxy with timestamps shifted to now.

Owned by T09 (09 section 10 G38 item 3). Input: `tests/fixtures/otel/*.jsonl` (one OTLP-JSON request per line;
`resourceMetrics`, `resourceLogs` or `resourceSpans` at the top level). Every `*TimeUnixNano` is shifted by one
offset so the latest timestamp across all inputs becomes "now" and the spacing is kept.

    uv run --group e2e python tools/otlp-replay/replay.py --token "$TOKEN" [--base-url URL] [--speed N] [FILE ...]

Dependencies: the standard library plus `httpx` (the `e2e` group in pyproject.toml).
"""

import argparse
import json
import sys
import time
from pathlib import Path

import httpx

SIGNALS = {
    "resourceMetrics": "/v1/otlp/v1/metrics",
    "resourceLogs": "/v1/otlp/v1/logs",
    "resourceSpans": "/v1/otlp/v1/traces",
}
TIME_KEYS = (
    "timeUnixNano",
    "startTimeUnixNano",
    "observedTimeUnixNano",
    "endTimeUnixNano",
)
DEFAULT_FILES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "otel"


def walk_times(node, visit):
    """Call `visit(parent, key)` for every timestamp field in a parsed OTLP-JSON document."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key in TIME_KEYS and isinstance(value, str | int) and int(value) > 0:
                visit(node, key)
            else:
                walk_times(value, visit)
    elif isinstance(node, list):
        for item in node:
            walk_times(item, visit)


def latest_time(request):
    found = []
    walk_times(request, lambda parent, key: found.append(int(parent[key])))
    return max(found, default=0)


def shift_times(request, offset_ns):
    def apply(parent, key):
        shifted = int(parent[key]) + offset_ns
        parent[key] = str(shifted) if isinstance(parent[key], str) else shifted

    walk_times(request, apply)


def load_requests(paths):
    requests = []
    for path in paths:
        for number, line in enumerate(Path(path).read_text().splitlines(), start=1):
            if line.strip():
                requests.append(json.loads(line))
                if not any(signal in requests[-1] for signal in SIGNALS):
                    raise SystemExit(
                        f"{path}:{number}: no resourceMetrics, resourceLogs or resourceSpans"
                    )
    return requests


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "files",
        nargs="*",
        help="OTLP-JSON lines files (default: tests/fixtures/otel/*.jsonl)",
    )
    parser.add_argument("--base-url", default="https://gitai.localtest.me")
    parser.add_argument(
        "--token",
        required=True,
        help="bearer token for the OTLP proxy (the shared JWT or a user token)",
    )
    parser.add_argument(
        "--speed",
        type=float,
        default=0.0,
        help="replay at N times real time; 0 (default) sends everything at once",
    )
    args = parser.parse_args(argv)

    paths = args.files or sorted(DEFAULT_FILES.glob("*.jsonl"))
    if not paths:
        raise SystemExit(f"no input: pass files or add {DEFAULT_FILES}/*.jsonl")
    requests = load_requests(paths)
    original = [latest_time(request) for request in requests]
    offset_ns = time.time_ns() - max(original, default=0)

    failures = 0
    with httpx.Client(timeout=30) as client:
        for index, request in enumerate(requests):
            if args.speed > 0 and index > 0:
                time.sleep(
                    max(original[index] - original[index - 1], 0) / 1e9 / args.speed
                )
            shift_times(request, offset_ns)
            signal = next(name for name in SIGNALS if name in request)
            response = client.post(
                args.base_url.rstrip("/") + SIGNALS[signal],
                json=request,
                headers={"Authorization": f"Bearer {args.token}"},
            )
            if response.status_code >= 300:
                failures += 1
                print(
                    f"request {index + 1} ({signal}): HTTP {response.status_code}: {response.text[:200]}",
                    file=sys.stderr,
                )
    print(f"replayed {len(requests) - failures} of {len(requests)} requests")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
