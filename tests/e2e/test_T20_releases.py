"""T20 end-to-end tests: `/worker/releases*`, the helper downloads and the client config templates.

Requirement IDs: CMP-002, CMP-004, CMP-005, CMP-006, CMP-008, CMP-009, CMP-010, OTL-016, OTL-019, PRV-014.
"""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
CONFIG_DIR = ROOT / "deploy" / "client-config"
RENDER = CONFIG_DIR / "render.py"
PINNED = (CONFIG_DIR / "releases" / "PINNED_VERSION").read_text().strip()
CHANNELS = ["latest", "next", "enterprise-latest", "enterprise-next"]
BASE = "https://gitai.example.com"
FLAGS = [
    "OTEL_LOG_USER_PROMPTS",
    "OTEL_LOG_ASSISTANT_RESPONSES",
    "OTEL_LOG_RAW_API_BODIES",
    "OTEL_LOG_TOOL_CONTENT",
]


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def render(template, *pairs, base=BASE):
    """Run render.py; returns the CompletedProcess (stdout is the rendered text)."""
    args = [sys.executable, str(RENDER), str(CONFIG_DIR / template)]
    if base is not None:
        args += ["--set", f"API_BASE_URL={base}"]
    for pair in pairs:
        args += ["--set", pair]
    return subprocess.run(args, capture_output=True, text=True, check=False)


def settings_env(name):
    out = render(
        f"claude-code/managed-settings.{name}.json.tmpl",
        "OTEL_SHARED_TOKEN=sample-token",
    )
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_channels_document(stack):
    """CMP-004, CMP-002: four channels, every one on the pinned version, the checksum of its SHA256SUMS."""
    response = stack.get("/worker/releases")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    assert response.headers["cache-control"] == "no-cache"
    channels = response.json()["channels"]
    assert list(channels) == CHANNELS
    sums = stack.get("/worker/releases/latest/download/SHA256SUMS").content
    for name in CHANNELS:
        assert channels[name] == {"version": PINNED, "checksum": sha256(sums)}


def test_checksum_chain(stack):
    """CMP-005, CMP-010: verify the chain as the CLI does, on every channel, against the vendored scripts."""
    for channel in CHANNELS:
        listed = stack.get("/worker/releases").json()["channels"][channel]
        sums = stack.get(f"/worker/releases/{channel}/download/SHA256SUMS")
        assert sums.status_code == 200
        assert sums.headers["content-type"].startswith("text/plain")
        assert sha256(sums.content) == listed["checksum"]
        lines = sums.content.decode().splitlines()
        assert sums.content.endswith(b"\n")
        by_name = {line.split("  ", 1)[1]: line.split("  ", 1)[0] for line in lines}
        assert list(by_name) == sorted(by_name) == ["install.ps1", "install.sh"]
        for name, expected in by_name.items():
            script = stack.get(f"/worker/releases/{channel}/download/{name}")
            assert script.status_code == 200
            assert sha256(script.content) == expected
            assert script.content == (CONFIG_DIR / "releases" / name).read_bytes()
    installer = stack.get("/worker/releases/latest/download/install.sh").text
    assert (
        f'PINNED_VERSION="{PINNED}"' in installer
    )  # CMP-010: installs exactly the pinned tag


def test_unknown_channel_404(stack):
    """CMP-005: unknown channel or file is a 404 in the CLI error shape, never another file."""
    for path in [
        "/worker/releases/beta/download/install.sh",
        "/worker/releases/latest/download/evil.sh",
        "/worker/releases/latest/download/..%2Finstall.sh",
        "/worker/releases/latest/download/INSTALL.SH",
    ]:
        response = stack.get(path)
        assert response.status_code == 404, path
        assert isinstance(response.json()["error"], str), path
    wrong_method = stack.post("/worker/releases")
    assert wrong_method.status_code == 404
    assert isinstance(wrong_method.json()["error"], str)


def test_no_auth_needed(stack):
    """CMP-004: no credentials needed; credentials present are ignored; a doubled slash is tolerated."""
    assert stack.get("/worker/releases").status_code == 200
    for headers in (
        {"Authorization": "Bearer not-a-token"},
        {"X-API-Key": "gai_bogus"},
    ):
        response = stack.get("/worker/releases", headers=headers)
        assert response.status_code == 200
        assert response.json()["channels"]["latest"]["version"] == PINNED
    assert (
        stack.get("//worker/releases").status_code == 200
    )  # 05 section 1.1: the CLI does not trim
    assert stack.get("/worker/releases/").status_code == 200
    assert stack.get("//worker//releases/latest/download/SHA256SUMS").status_code == 200


def test_helper_downloads_404(stack):
    """OTL-019: an unknown version or a path trick is 404 `{"error": ...}` with no credentials."""
    for path in [
        "/downloads/gitai-otel-helper/v9.9.9/SHA256SUMS",
        "/downloads/gitai-otel-helper/v9.9.9/gitai-otel-helper-darwin-arm64",
        "/downloads/gitai-otel-helper/v0.1.0/..%2Fx",
        "/downloads/gitai-otel-helper/..%2Fv0.1.0/SHA256SUMS",
    ]:
        response = stack.get(path)
        assert response.status_code == 404, path
        assert isinstance(response.json()["error"], str), path


@pytest.mark.parametrize("channel", CHANNELS)
def test_cli_does_not_upgrade(dev_user, channel):
    """CMP-004 AC2, CMP-010: the pinned CLI's own update check on each channel sees only its own version."""
    dev = dev_user("t20-dev@acme.test", login=False)
    config = json.loads((dev.home / ".git-ai" / "config.json").read_text())
    config.update(
        {
            "update_channel": channel,
            "disable_version_checks": False,
            "disable_auto_updates": False,
        }
    )
    (dev.home / ".git-ai" / "config.json").write_text(json.dumps(config))
    result = dev.git_ai("upgrade")
    assert f"channel: {channel}" in result.stdout
    assert "You are already on the latest version" in result.stdout
    assert "Fetching and verifying release artifacts" not in result.stdout


def test_templates_render():
    """CMP-008, CMP-009, CMP-010: every template renders with sample values and leaves no placeholder."""
    samples = {
        "git-ai/config.json.tmpl": [],
        "claude-code/managed-settings.pilot.json.tmpl": ["OTEL_SHARED_TOKEN=tok"],
        "claude-code/managed-settings.traces-pilot.json.tmpl": [
            "OTEL_SHARED_TOKEN=tok"
        ],
        "claude-code/managed-settings.helper.json.tmpl": [],
        "install/install-unix.sh.tmpl": ["NONCE=abc_DEF-123"],
        "install/install-windows.ps1.tmpl": ["NONCE=abc_DEF-123"],
    }
    for template, pairs in samples.items():
        out = render(template, *pairs)
        assert out.returncode == 0, f"{template}: {out.stderr}"
        assert "{{" not in out.stdout
        if template.endswith(".json.tmpl"):
            json.loads(out.stdout)
    unix = render("install/install-unix.sh.tmpl", "NONCE=n1").stdout
    assert f"{BASE}/worker/releases/latest/download/install.sh" in unix
    assert f"GIT_AI_RELEASE_TAG={PINNED}" in unix
    assert f"API_BASE={BASE}" in unix
    shell = subprocess.run(
        ["bash", "-n"], input=unix, text=True, capture_output=True, check=False
    )
    assert shell.returncode == 0, shell.stderr  # shell syntax


def test_verified_install_variant():
    """R3: the checked install renders the hash of the served install.sh and passes `bash -n`."""
    out = render("install/install-unix-verified.sh.tmpl", "NONCE=n1")
    assert out.returncode == 0, out.stderr
    served = (CONFIG_DIR / "releases" / "install.sh").read_bytes()
    assert f'echo "{sha256(served)}  $f"' in out.stdout
    assert "{{" not in out.stdout
    shell = subprocess.run(
        ["bash", "-n"], input=out.stdout, text=True, capture_output=True, check=False
    )
    assert shell.returncode == 0, shell.stderr
    # the hashes cannot be overridden from the command line
    assert (
        render(
            "install/install-unix-verified.sh.tmpl",
            "NONCE=n1",
            "INSTALL_SH_SHA256=" + "0" * 64,
        ).returncode
        == 1
    )


def test_scripts_sha256_matches_vendored_files():
    """R2: SCRIPTS.sha256 lists the real hashes of the vendored scripts."""
    recorded = (CONFIG_DIR / "releases" / "SCRIPTS.sha256").read_text().splitlines()
    by_name = {line.split("  ", 1)[1]: line.split("  ", 1)[0] for line in recorded}
    for name, digest in by_name.items():
        assert sha256((CONFIG_DIR / "releases" / name).read_bytes()) == digest


def test_content_flags_off():
    """CMP-009, PRV-014, OTL-016: flags are 0, endpoint is https, helper and trace variants differ as specified."""
    for name in ["pilot", "traces-pilot", "helper"]:
        doc = settings_env(name)
        env = doc["env"]
        for flag in FLAGS:
            assert env[flag] == "0", f"{name}: {flag}"
        assert env["OTEL_EXPORTER_OTLP_ENDPOINT"] == f"{BASE}/v1/otlp"
        assert env["CLAUDE_CODE_ENABLE_TELEMETRY"] == "1"
        assert env["OTEL_METRICS_EXPORTER"] == "otlp"
        assert env["OTEL_LOGS_EXPORTER"] == "otlp"
        assert env["OTEL_EXPORTER_OTLP_PROTOCOL"] == "http/protobuf"
        assert env["OTEL_METRICS_INCLUDE_REPOSITORY"] == "true"
        assert ("OTEL_TRACES_EXPORTER" in env) == (name == "traces-pilot")
        assert ("otelHeadersHelper" in doc) == (name == "helper")
        assert ("OTEL_EXPORTER_OTLP_HEADERS" in env) == (name != "helper")
    helper = settings_env("helper")
    assert helper["otelHeadersHelper"] == "/usr/local/bin/gitai-otel-helper headers"
    assert helper["env"]["CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS"] == "1500000"


def test_git_ai_config_template():
    """CMP-008: notes_backend http, https base URL, explicit update flags, no api_key."""
    out = render("git-ai/config.json.tmpl")
    assert out.returncode == 0, out.stderr
    config = json.loads(out.stdout)
    assert config["notes_backend"]["kind"] == "http"
    assert config["api_base_url"] == BASE
    assert config["disable_version_checks"] is False
    assert config["disable_auto_updates"] is False
    assert "api_key" not in config


def test_render_rejects_http_and_hostile_values():
    """CMP-006: http base URLs, shell or JSON metacharacters and odd values exit 1 and print nothing."""
    hostile = [
        "http://x",
        "ftp://x.test",
        "https://x.test/'; rm -rf ~; '",
        'https://x.test/"},{"a":"b',
        "https://x.test\n",
        "https://x.test/ evil",
        "https://user:pw@x.test",
        "https://x.test?q=1",
        "https://x.test/$(id)",
        "https://x.test/`id`",
        "https://x.test/a/../b",
        "https://x.test/..",
        "https://x.test/./b",
        "https://x.test:0",
        "https://x.test:65536",
        "https://x.test:99999",
        "https://h..example.com",
        "https://.example.com",
        "https://example.com.",
        "https://-bad.example.com",
        "https://" + "a" * 250 + ".com",
        "",
    ]
    for base in hostile:
        for template in [
            "git-ai/config.json.tmpl",
            "install/install-unix.sh.tmpl",
            "claude-code/managed-settings.helper.json.tmpl",
        ]:
            out = render(template, "NONCE=n1", base=base)
            assert out.returncode == 1, f"{template} {base!r}"
            assert out.stdout == ""
    missing = render("git-ai/config.json.tmpl", base=None)
    assert missing.returncode == 1
    for pair in [
        "NONCE=a b",
        "NONCE=a;b",
        "NONCE=$(id)",
        "NONCE=a'b",
        "PINNED_VERSION=latest",
    ]:
        out = render(
            "install/install-unix.sh.tmpl",
            pair,
            "NONCE=ok" if "NONCE" not in pair else pair,
        )
        assert out.returncode == 1, pair
    assert (
        render("install/install-unix.sh.tmpl").returncode == 1
    )  # NONCE left unreplaced
    token = render(
        "claude-code/managed-settings.pilot.json.tmpl", 'OTEL_SHARED_TOKEN=a"b'
    )
    assert token.returncode == 1
