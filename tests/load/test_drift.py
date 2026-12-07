"""Tests for the upstream drift workflow and scripts (T44: CMP-011, OPS-010).

actionlint is not required here: the workflow is parsed as YAML and its pins are checked; CI and the task's
Definition of done also run `actionlint .github/workflows/upstream-drift.yml`.
"""

import os
import re
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
DRIFT = ROOT / "scripts" / "drift"
WORKFLOW = ROOT / ".github" / "workflows" / "upstream-drift.yml"
PIN_SHA = "cb36be43183841dfb378921eeb167469732667ce"

JUNIT = """<?xml version="1.0"?>
<testsuites><testsuite name="pytest" tests="3">
<testcase classname="tests.e2e.test_T09_harness" name="test_ok"/>
<testcase classname="tests.e2e.test_T14_notes" name="test_upload_contract"><failure message="boom">x</failure></testcase>
<testcase classname="tests.e2e.test_T16_events" name="test_metrics_contract"><error message="err">y</error></testcase>
</testsuite></testsuites>
"""


def run_issue(
    tmp_path: Path, junit: str | None, diff: str
) -> subprocess.CompletedProcess[str]:
    diff_file = tmp_path / "drift-diff.txt"
    diff_file.write_text(diff)
    junit_file = tmp_path / "contract.xml"
    if junit is not None:
        junit_file.write_text(junit)
    return subprocess.run(
        [
            str(DRIFT / "open_issue.sh"),
            "abc123",
            "v1.8.0",
            "v1.7.7",
            str(diff_file),
            str(junit_file),
        ],
        env={**os.environ, "DRY_RUN": "1"},
        capture_output=True,
        text=True,
        check=False,
    )


def test_open_issue_dry_run_prints_four_sections(tmp_path: Path) -> None:
    """CMP-011: the dry run prints all four sections, names failing tests, and calls no gh."""
    r = run_issue(tmp_path, JUNIT, " src/metrics/events.rs | 4 ++--\n 1 file changed\n")
    assert r.returncode == 0, r.stderr
    for heading in (
        "## Upstream HEAD",
        "## Release tags",
        "## Contract path changes",
        "## Failing tests",
    ):
        assert heading in r.stdout
    assert "abc123" in r.stdout
    assert (
        "v1.8.0" in r.stdout
        and "v1.7.7" in r.stdout
        and "newer upstream release" in r.stdout
    )
    assert "src/metrics/events.rs" in r.stdout
    assert "tests.e2e.test_T14_notes::test_upload_contract" in r.stdout
    assert "tests.e2e.test_T16_events::test_metrics_contract" in r.stdout
    assert "test_ok" not in r.stdout


def test_open_issue_without_results_or_diff(tmp_path: Path) -> None:
    r = run_issue(tmp_path, None, "")
    assert r.returncode == 0, r.stderr
    assert "no test results" in r.stdout
    assert "no changes in the contract paths" in r.stdout


def test_open_issue_passing_junit(tmp_path: Path) -> None:
    r = run_issue(
        tmp_path,
        '<testsuites><testsuite><testcase classname="a" name="b"/></testsuite></testsuites>',
        "",
    )
    assert "no failing tests" in r.stdout


GH_STUB = r"""#!/usr/bin/env bash
# Stateful stub: one issue at most, kept in $GH_STATE; every call is logged.
echo "$*" >> "$GH_STATE/calls.log"
case "$1 $2" in
  "issue list")
    if [ -f "$GH_STATE/issue" ]; then echo 7; else echo "${GH_EMPTY_LIST:-}"; fi ;;
  "issue view")
    cat "$GH_STATE/issue"
    for f in "$GH_STATE"/comment-*; do if [ -f "$f" ]; then cat "$f"; fi; done ;;
  "issue create") cat > "$GH_STATE/issue" ;;
  "issue comment") cat > "$GH_STATE/comment-$(date +%s%N)" ;;
  *) cat > /dev/null ;;
esac
"""


def gh_env(tmp_path: Path, **extra: str) -> dict[str, str]:
    gh = tmp_path / "bin" / "gh"
    gh.parent.mkdir(exist_ok=True)
    gh.write_text(GH_STUB)
    gh.chmod(gh.stat().st_mode | stat.S_IXUSR)
    state = tmp_path / "state"
    state.mkdir(exist_ok=True)
    return {
        **os.environ,
        "PATH": f"{gh.parent}:{os.environ['PATH']}",
        "GH_STATE": str(state),
        "GITHUB_REPOSITORY": "acme/server",
        **extra,
    }


def issue_args(tmp_path: Path, latest: str = "v1.7.7", diff: str = "x") -> list[str]:
    (tmp_path / "d.txt").write_text(diff)
    (tmp_path / "j.xml").write_text("")
    return [
        str(DRIFT / "open_issue.sh"),
        "h",
        latest,
        "v1.7.7",
        str(tmp_path / "d.txt"),
        str(tmp_path / "j.xml"),
    ]


def calls(tmp_path: Path) -> list[str]:
    return (tmp_path / "state" / "calls.log").read_text().splitlines()


def test_open_issue_first_run_creates_then_comments_only_on_change(
    tmp_path: Path,
) -> None:
    """One open drift issue at a time. An empty list (gh prints `null`) CREATES the issue; the same state
    again adds nothing; a changed state (a newer release) adds exactly one comment. Every gh call has --repo."""
    env = gh_env(tmp_path, GH_EMPTY_LIST="null")
    run = lambda args: subprocess.run(args, env=env, check=True, capture_output=True)
    run(issue_args(tmp_path))
    log = calls(tmp_path)
    assert any(c.startswith("issue create") for c in log)
    assert not any("comment" in c for c in log)
    assert any("label create upstream-drift" in c for c in log)

    run(issue_args(tmp_path))  # second weekly run, nothing changed
    assert not any(c.startswith("issue comment") for c in calls(tmp_path))
    assert sum(c.startswith("issue create") for c in calls(tmp_path)) == 1

    run(issue_args(tmp_path, latest="v1.8.0"))  # a newer release appeared
    comments = [c for c in calls(tmp_path) if c.startswith("issue comment")]
    assert len(comments) == 1 and comments[0].startswith("issue comment 7")
    run(issue_args(tmp_path, latest="v1.8.0"))  # and again unchanged
    assert len([c for c in calls(tmp_path) if c.startswith("issue comment")]) == 1
    assert all("--repo acme/server" in c for c in calls(tmp_path))
    assert not any("comment null" in c for c in calls(tmp_path))


def test_open_issue_requires_repository(tmp_path: Path) -> None:
    env = {k: v for k, v in gh_env(tmp_path).items() if k != "GITHUB_REPOSITORY"}
    r = subprocess.run(issue_args(tmp_path), env=env, capture_output=True, check=False)
    assert r.returncode != 0 and b"GITHUB_REPOSITORY" in r.stderr


def test_build_upstream_runs_pinned_toolchain_image(tmp_path: Path) -> None:
    """CMP-011: builds in rust:1.90-bookworm with OSS_BUILD=1, prints the binary path only on stdout."""
    (tmp_path / "upstream").mkdir()
    (tmp_path / "upstream" / "Cargo.toml").write_text("[package]\n")
    docker = tmp_path / "bin" / "docker"
    docker.parent.mkdir()
    docker.write_text(
        '#!/usr/bin/env bash\necho "build output"\necho "$*" > "$DOCKER_LOG"\n'
    )
    docker.chmod(docker.stat().st_mode | stat.S_IXUSR)
    log = tmp_path / "docker.log"
    env = {
        **os.environ,
        "PATH": f"{docker.parent}:{os.environ['PATH']}",
        "DOCKER_LOG": str(log),
    }
    r = subprocess.run(
        [str(DRIFT / "build_upstream.sh"), "upstream"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "upstream/target/release/git-ai"
    args = log.read_text()
    assert (
        "rust:1.90-bookworm" in args
        and "OSS_BUILD=1" in args
        and "cargo build --release --locked" in args
    )
    assert "-w /work" in args and f"{tmp_path}/upstream:/work" in args
    assert (
        f"{tmp_path}:/work" not in args
    )  # the repo (and its .git/config) is not mounted


def test_build_upstream_failure_and_bad_args(tmp_path: Path) -> None:
    (tmp_path / "upstream").mkdir()
    (tmp_path / "upstream" / "Cargo.toml").write_text("[package]\n")
    docker = tmp_path / "bin" / "docker"
    docker.parent.mkdir()
    docker.write_text("#!/usr/bin/env bash\nexit 101\n")
    docker.chmod(docker.stat().st_mode | stat.S_IXUSR)
    env = {**os.environ, "PATH": f"{docker.parent}:{os.environ['PATH']}"}
    script = str(DRIFT / "build_upstream.sh")
    assert (
        subprocess.run(
            [script, "upstream"],
            cwd=tmp_path,
            env=env,
            capture_output=True,
            check=False,
        ).returncode
        == 101
    )
    assert (
        subprocess.run(
            [script, "/etc"], cwd=tmp_path, env=env, capture_output=True, check=False
        ).returncode
        == 2
    )
    assert (
        subprocess.run(
            [script, "nowhere"], cwd=tmp_path, env=env, capture_output=True, check=False
        ).returncode
        == 2
    )


def test_contract_paths_list() -> None:
    paths = (DRIFT / "contract_paths.txt").read_text().split()
    for required in (
        "src/metrics/",
        "src/api/",
        "src/auth/",
        "src/commands/upgrade.rs",
        "src/commands/analyze/",
        "src/ci/",
        "install.sh",
        "install.ps1",
    ):
        assert required in paths
    assert "src/authorship/authorship_log*.rs" in paths


@pytest.fixture(scope="module")
def workflow() -> dict:
    return yaml.safe_load(WORKFLOW.read_text())


def test_workflow_triggers_and_permissions(workflow: dict) -> None:
    on = workflow.get(True) or workflow["on"]  # YAML 1.1 reads the key `on` as True
    assert on["schedule"] == [{"cron": "0 6 * * 1"}]
    assert "workflow_dispatch" in on
    assert workflow["permissions"] == {"contents": "read", "issues": "write"}
    assert workflow["jobs"]["drift"]["timeout-minutes"] == 90


def test_workflow_actions_are_pinned(workflow: dict) -> None:
    """09 section 1 and G41: no floating action refs, no latest tags."""
    uses = [s["uses"] for s in workflow["jobs"]["drift"]["steps"] if "uses" in s]
    assert uses
    for u in uses:
        assert re.fullmatch(r"[\w./-]+@v?\d[\w.]*", u), u
    assert "latest" not in WORKFLOW.read_text().replace("latest_tag", "")


def test_workflow_diffs_against_the_pin_and_runs_the_scripts(workflow: dict) -> None:
    text = WORKFLOW.read_text()
    assert "${PIN_SHA}..HEAD" in text and PIN_SHA in text
    assert 'git -C upstream cat-file -e "${PIN_SHA}^{commit}"' in text
    assert "mapfile -t paths < scripts/drift/contract_paths.txt" in text
    assert "|| true" not in text  # git failures are not hidden
    assert (
        "scripts/drift/build_upstream.sh upstream" in text
        and "scripts/drift/open_issue.sh" in text
    )
    assert (
        "-m contract" in text
        and "E2E_CLIENT_GITAI_BIN" in text
        and "FIXTURES_DIR" in text
    )
    assert "@gitai/compat test -- -t decode" in text
    steps = {s.get("id") for s in workflow["jobs"]["drift"]["steps"]}
    assert {"v", "diff", "build", "decoder", "e2e"} <= steps


def test_pin_matches_contract() -> None:
    assert (
        PIN_SHA in (ROOT / "server" / "packages" / "native" / "Cargo.toml").read_text()
    )
    assert (
        ROOT / "deploy" / "client-config" / "releases" / "PINNED_VERSION"
    ).read_text().strip() == "v1.7.7"


def test_workflow_has_no_script_injection(workflow: dict) -> None:
    """No `${{ }}` expression inside a run: script; values reach scripts through env."""
    for step in workflow["jobs"]["drift"]["steps"]:
        assert "${{" not in step.get("run", ""), step.get("name")
    steps = {s.get("id"): s for s in workflow["jobs"]["drift"]["steps"] if "id" in s}
    env = steps["e2e"]["env"]
    assert env == {"BUILD_BIN": "${{ steps.build.outputs.bin }}"}
    assert '"/work/$BUILD_BIN"' in steps["e2e"]["run"]


def test_workflow_build_failure_is_not_masked(workflow: dict) -> None:
    """The build output is captured on its own line (so a failure stops the step) and steps.build.outcome gates
    the later steps, the issue and the final failure."""
    steps = {s.get("id"): s for s in workflow["jobs"]["drift"]["steps"] if "id" in s}
    run = steps["build"]["run"]
    assert 'bin="$(scripts/drift/build_upstream.sh upstream)"' in run
    assert 'echo "bin=$(' not in run
    assert "continue-on-error" not in steps["build"]
    assert steps["decoder"]["if"] == "steps.build.outcome == 'success'"
    assert steps["e2e"]["if"] == "steps.build.outcome == 'success'"
    all_steps = workflow["jobs"]["drift"]["steps"]
    issue = next(s for s in all_steps if s.get("name", "").startswith("Open or update"))
    final = next(s for s in all_steps if s.get("name", "").startswith("Fail the run"))
    for step in (issue, final):
        assert "steps.build.outcome != 'success'" in step["if"]


def test_workflow_credentials_and_tokens(workflow: dict) -> None:
    steps = workflow["jobs"]["drift"]["steps"]
    checkouts = [s for s in steps if s.get("uses", "").startswith("actions/checkout")]
    assert len(checkouts) == 2
    assert all(c["with"]["persist-credentials"] is False for c in checkouts)
    task = next(s for s in steps if s.get("uses", "").startswith("arduino/setup-task"))
    assert task["with"]["repo-token"] == "${{ secrets.GITHUB_TOKEN }}"
    issue = next(s for s in steps if s.get("name", "").startswith("Open or update"))
    assert issue["env"]["GITHUB_REPOSITORY"] == "${{ github.repository }}"


def test_contract_paths_cover_cas_prompts_and_cargo() -> None:
    paths = (DRIFT / "contract_paths.txt").read_text().split()
    for required in (
        "Cargo.toml",
        "Cargo.lock",
        "src/api/",
        "src/git/notes_api.rs",
        "src/authorship/prompt_utils.rs",
    ):
        assert required in paths
