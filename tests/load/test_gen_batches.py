"""Tests for tests/load/gen_batches.py (T44: NFR-003, NFR-001 load evidence)."""

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

LOAD = Path(__file__).resolve().parent
FIXTURES = LOAD.parent / "fixtures"
sys.path.insert(0, str(LOAD))

import gen_batches

HEX40 = re.compile(r"(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])")


@pytest.fixture(scope="module")
def out(tmp_path_factory: pytest.TempPathFactory) -> Path:
    dest = tmp_path_factory.mktemp("load-data")
    gen_batches.generate(5, dest, FIXTURES, seed=7)
    return dest


def test_unique_shas(out: Path) -> None:
    """NFR-003: 5 metrics and 5 OTel files and a manifest; no two metrics files share a 40-hex string."""
    assert len(list((out / "metrics").glob("*.json"))) == 5
    assert len(list((out / "otel").glob("*.json"))) == 5
    assert len(list((out / "notes").glob("*.json"))) == 5
    manifest = json.loads((out / "manifest.json").read_text())
    assert manifest["count"] == 5
    assert len(manifest["metrics_events"]) == 5 and all(
        n >= 1 for n in manifest["metrics_events"]
    )
    assert len(manifest["otel"]) == 5 and all(
        o["records"] >= 1 for o in manifest["otel"]
    )
    seen: dict[str, str] = {}
    for f in sorted((out / "metrics").glob("*.json")):
        for sha in set(HEX40.findall(f.read_text())):
            assert sha not in seen, f"{sha} in {f.name} and {seen[sha]}"
            seen[sha] = f.name
    assert seen, "metrics fixtures carry commit SHAs"


def test_placeholders(out: Path) -> None:
    """NFR-003: OTel files carry __NOW__ and __RUN_ID__; no file keeps an original id."""
    for f in (out / "otel").glob("*.json"):
        text = f.read_text()
        assert "__NOW__" in text and "__RUN_ID__" in text
        assert re.search(r"\d{19}", text) is None, (
            "a real nanosecond timestamp survived"
        )
        body = json.loads(text)
        assert "loadtest.run_id" in text and body
    fixture_text = "".join(
        p.read_text()
        for p in FIXTURES.rglob("*")
        if p.is_file() and p.parent.name in ("metrics", "notes")
    )
    fixture_text += (FIXTURES / "otel" / "claude-code-session.jsonl").read_text()
    originals = gen_batches.original_ids(fixture_text)
    assert any(i.startswith("s_") for i in originals)
    generated = "".join(p.read_text() for p in out.rglob("*.json"))
    for old in originals:
        assert old not in generated, f"original id {old} survived"


def test_notes_shape(out: Path) -> None:
    """Each notes file is an upload body of 10 entries, each on a fresh commit SHA."""
    shas: list[str] = []
    for f in (out / "notes").glob("*.json"):
        entries = json.loads(f.read_text())["entries"]
        assert len(entries) == 10
        for e in entries:
            assert HEX40.fullmatch(e["commit_sha"])
            shas.append(e["commit_sha"])
    assert len(set(shas)) == len(shas) == 50


def test_ids_replaced_consistently() -> None:
    import random

    text = "a " + "ab" * 20 + " b " + "ab" * 20 + " s_0123456789abcd s_0123456789abcd"
    new = gen_batches.refresh_ids(text, random.Random(1))
    parts = new.split()
    assert parts[1] == parts[3] != "ab" * 20
    assert parts[4] == parts[5] != "s_0123456789abcd"


def test_cli_count_and_seed(tmp_path: Path) -> None:
    """The documented command line works and a seed makes the output repeatable."""
    for name in ("a", "b"):
        subprocess.run(
            [
                sys.executable,
                str(LOAD / "gen_batches.py"),
                "--count",
                "2",
                "--out",
                str(tmp_path / name),
                "--seed",
                "3",
            ],
            check=True,
            capture_output=True,
        )
    assert (tmp_path / "a" / "metrics" / "0001.json").read_bytes() == (
        tmp_path / "b" / "metrics" / "0001.json"
    ).read_bytes()
    with pytest.raises(subprocess.CalledProcessError):
        subprocess.run(
            [
                sys.executable,
                str(LOAD / "gen_batches.py"),
                "--count",
                "0",
                "--out",
                str(tmp_path / "c"),
            ],
            check=True,
            capture_output=True,
        )
