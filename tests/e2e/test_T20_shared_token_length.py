"""Follow-up to T45-q1: render.py accepts the length of a real OTLP shared token (667 characters from mint-otel-token)."""

import json
import subprocess
import sys
from pathlib import Path

CONFIG_DIR = Path(__file__).resolve().parents[2] / "deploy" / "client-config"
RENDER = CONFIG_DIR / "render.py"
TEMPLATE = CONFIG_DIR / "claude-code" / "managed-settings.pilot.json.tmpl"


def _render(token: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            str(RENDER),
            str(TEMPLATE),
            "--set",
            "API_BASE_URL=https://gitai.example.com",
            "--set",
            f"OTEL_SHARED_TOKEN={token}",
        ],
        capture_output=True,
        text=True,
        check=False,
    )


def _sample_token(length: int) -> str:
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"
    return "".join(alphabet[i % len(alphabet)] for i in range(length))


def test_T20_real_length_shared_token_renders():
    out = _render(_sample_token(667))
    assert out.returncode == 0, out.stderr
    assert _sample_token(667) in out.stdout
    json.loads(out.stdout)


def test_T20_shared_token_cap_is_2048():
    assert _render(_sample_token(2048)).returncode == 0
    assert _render(_sample_token(2049)).returncode != 0
