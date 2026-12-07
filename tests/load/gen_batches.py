#!/usr/bin/env python3
"""Generate unique load-test payloads from the scrubbed fixtures (T44, NFR-003).

Usage: uv run tests/load/gen_batches.py --count 2000 --out tests/load/data

Writes <out>/metrics/NNNN.json, <out>/otel/NNNN.json, <out>/notes/NNNN.json and <out>/manifest.json.
Standard library only. Every variant gets fresh commit SHAs (40 hex), 64-hex hashes, session ids
(`s_` + 14 hex) and UUIDs. OTel timestamps become the literal `__NOW__` and OTel resources get
`loadtest.run_id = __RUN_ID__`; k6 fills both at send time.
"""

from __future__ import annotations

import argparse
import json
import random
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_FIXTURES = HERE.parent / "fixtures"
NOTES_PER_FILE = 10
NOW_PLACEHOLDER = "__NOW__"
RUN_ID_PLACEHOLDER = "__RUN_ID__"
TIME_KEYS = ("timeUnixNano", "startTimeUnixNano", "observedTimeUnixNano")
# Not valid encoder output or not a valid note: never sent as load.
SKIP_METRICS = {"bad_events.json"}
SKIP_NOTES = {"invalid.txt"}

HEX64 = re.compile(r"(?<![0-9a-fA-F])[0-9a-f]{64}(?![0-9a-fA-F])")
HEX40 = re.compile(r"(?<![0-9a-fA-F])[0-9a-f]{40}(?![0-9a-fA-F])")
SESSION = re.compile(r"(?<![A-Za-z0-9_])s_[0-9a-f]{14}(?![0-9a-fA-F])")
UUID = re.compile(
    r"(?<![0-9a-fA-F])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-fA-F])"
)
# 64 before 40 so a hash is never split; the lookarounds keep a 40-hex out of a 64-hex string anyway.
ID_PATTERNS = (HEX64, HEX40, SESSION, UUID)


def _fresh(rng: random.Random, pattern: re.Pattern[str]) -> str:
    if pattern is UUID:
        h = f"{rng.getrandbits(128):032x}"
        return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"
    if pattern is SESSION:
        return f"s_{rng.getrandbits(56):014x}"
    width = 64 if pattern is HEX64 else 40
    return f"{rng.getrandbits(width * 4):0{width}x}"


def refresh_ids(text: str, rng: random.Random) -> str:
    """Replace every id in `text` with fresh random hex; one old id always maps to one new id."""
    for pattern in ID_PATTERNS:
        mapping: dict[str, str] = {}

        def swap(
            m: re.Match[str],
            pattern: re.Pattern[str] = pattern,
            mapping: dict[str, str] = mapping,
        ) -> str:
            old = m.group(0)
            if old not in mapping:
                mapping[old] = _fresh(rng, pattern)
            return mapping[old]

        text = pattern.sub(swap, text)
    return text


def original_ids(text: str) -> set[str]:
    """Every id (SHA, hash, session id, UUID) found in `text`."""
    return {m.group(0) for pattern in ID_PATTERNS for m in pattern.finditer(text)}


def _set_times(node: object) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if key in TIME_KEYS:
                node[key] = NOW_PLACEHOLDER
            else:
                _set_times(value)
    elif isinstance(node, list):
        for item in node:
            _set_times(item)


def _add_run_id(request: dict) -> None:
    for key in ("resourceMetrics", "resourceLogs", "resourceSpans"):
        for entry in request.get(key, []):
            attrs = entry.setdefault("resource", {}).setdefault("attributes", [])
            attrs.append(
                {"key": "loadtest.run_id", "value": {"stringValue": RUN_ID_PLACEHOLDER}}
            )


def count_otel_records(request: dict) -> tuple[str, int]:
    """Return (kind, records): sum data points for a metrics request, log records for a logs request."""
    if "resourceLogs" in request:
        n = sum(
            len(s.get("logRecords", []))
            for r in request["resourceLogs"]
            for s in r.get("scopeLogs", [])
        )
        return "logs", n
    n = 0
    for res in request.get("resourceMetrics", []):
        for scope in res.get("scopeMetrics", []):
            for metric in scope.get("metrics", []):
                # check_results.py reads gitai.otel_metrics_sum only, so only sum points count.
                n += len(metric.get("sum", {}).get("dataPoints", []))
    return "metrics", n


def _read_fixtures(
    fixtures: Path, otel_fixture: str
) -> tuple[list[str], list[dict], list[str]]:
    metrics = [
        p.read_text(encoding="utf-8")
        for p in sorted((fixtures / "metrics").glob("*.json"))
        if not p.name.endswith(".decoded.json") and p.name not in SKIP_METRICS
    ]
    otel_lines = (
        (fixtures / "otel" / otel_fixture).read_text(encoding="utf-8").splitlines()
    )
    otel = [json.loads(line) for line in otel_lines if line.strip()]
    notes = [
        p.read_text(encoding="utf-8")
        for p in sorted((fixtures / "notes").glob("*.txt"))
        if p.name not in SKIP_NOTES
    ]
    if not metrics or not otel or not notes:
        raise SystemExit(f"no fixtures found under {fixtures}")
    return metrics, otel, notes


def _make_note(base: str, rng: random.Random) -> dict[str, str]:
    content = refresh_ids(base, rng)
    sha = HEX40.search(content)
    return {
        "commit_sha": sha.group(0) if sha else f"{rng.getrandbits(160):040x}",
        "content": content,
    }


def generate(
    count: int,
    out: Path,
    fixtures: Path = DEFAULT_FIXTURES,
    seed: int | None = None,
    otel_fixture: str = "claude-code-session.jsonl",
) -> dict:
    """Write `count` variants of each kind under `out` and return the manifest."""
    rng = random.Random(seed)
    metrics, otel, notes = _read_fixtures(fixtures, otel_fixture)
    for sub in ("metrics", "otel", "notes"):
        (out / sub).mkdir(parents=True, exist_ok=True)
    manifest: dict = {
        "count": count,
        "metrics_events": [],
        "otel": [],
        "notes_per_file": NOTES_PER_FILE,
    }
    for i in range(count):
        name = f"{i:04d}.json"
        text = refresh_ids(metrics[i % len(metrics)], rng)
        manifest["metrics_events"].append(len(json.loads(text)["events"]))
        (out / "metrics" / name).write_text(text, encoding="utf-8")

        request = json.loads(json.dumps(otel[i % len(otel)]))
        kind, records = count_otel_records(request)
        _set_times(request)
        _add_run_id(request)
        manifest["otel"].append({"kind": kind, "records": records})
        text = refresh_ids(json.dumps(request, separators=(",", ":")), rng)
        (out / "otel" / name).write_text(text, encoding="utf-8")

        entries = [
            _make_note(notes[(i * NOTES_PER_FILE + j) % len(notes)], rng)
            for j in range(NOTES_PER_FILE)
        ]
        (out / "notes" / name).write_text(
            json.dumps({"entries": entries}), encoding="utf-8"
        )
    (out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--count", type=int, default=2000, help="variants per kind (default 2000)"
    )
    ap.add_argument("--out", type=Path, default=HERE / "data")
    ap.add_argument("--fixtures", type=Path, default=DEFAULT_FIXTURES)
    ap.add_argument(
        "--seed", type=int, default=None, help="deterministic output (tests only)"
    )
    args = ap.parse_args(argv)
    if args.count < 1:
        ap.error("--count must be at least 1")
    manifest = generate(args.count, args.out, args.fixtures, args.seed)
    events = sum(manifest["metrics_events"])
    records = sum(o["records"] for o in manifest["otel"])
    print(
        f"wrote {args.count} metrics ({events} events), {args.count} otel ({records} records), {args.count} notes to {args.out}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
