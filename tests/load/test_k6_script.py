"""Run tests/load/k6/ingest.js under Node with stubbed k6 modules (T44: NFR-003).

k6 itself is not installed here, so this proves the script's own logic (rates, stages, thresholds, URLs,
headers, placeholder filling, counters, summary) and its syntax, not k6's scheduling or the live server.
"""

import json
import math
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

NODE = shutil.which("node") or "node"
LOAD = Path(__file__).resolve().parent
sys.path.insert(0, str(LOAD))

import gen_batches

STUBS = {
    "http.js": """export default { post(url, body, params) {
  globalThis.__calls.push({ url, body, headers: params.headers });
  return { status: globalThis.__status ?? 200 };
} };""",
    "data.js": "export function SharedArray(name, fn) { return fn(); }",
    "metrics.js": """export class Counter {
  constructor(name) { this.total = 0; (globalThis.__counters ??= {})[name] = this; }
  add(v) { this.total += v; }
}""",
    "execution.js": "export default { scenario: { get iterationInTest() { return globalThis.__iter; } } };",
    "package.json": json.dumps(
        {
            "name": "k6",
            "type": "module",
            "exports": {
                f"./{n[:-3]}": f"./{n}"
                for n in ("http.js", "data.js", "metrics.js", "execution.js")
            },
        }
    ),
}

DRIVER = """
import fs from "node:fs";
import path from "node:path";
const env = JSON.parse(process.env.K6_ENV);
globalThis.__ENV = env;
globalThis.__calls = [];
globalThis.__status = process.env.K6_STATUS ? Number(process.env.K6_STATUS) : 200;
const dir = process.cwd() + "/k6";
globalThis.open = (p) => fs.readFileSync(path.resolve(dir, p), "utf8");
const m = await import("./k6/ingest.js");
const failing = { values: { rate: 0.5 } };
const data = { state: { testRunDurationMs: 60000 }, metrics: {
  "http_req_failed{scenario:metrics}": { values: { rate: 0 } },
  "http_req_failed{scenario:otel}": { values: { rate: 0 } },
  "http_req_failed{scenario:notes}": failing,
  "http_req_duration{scenario:metrics}": { values: { "p(95)": 200 } },
  "http_req_duration{scenario:otel}": { values: { "p(95)": 900 } },
  "http_req_duration{scenario:notes}": { values: { "p(95)": 10 } },
  events_sent: { values: { count: 12 } },
} };
for (let i = 0; i < 3; i++) { globalThis.__iter = i; m.metrics(); m.otel(); m.notes(); }
console.log(JSON.stringify({
  options: m.options,
  calls: globalThis.__calls,
  counters: Object.fromEntries(Object.entries(globalThis.__counters).map(([k, v]) => [k, v.total])),
  summary: m.handleSummary(data),
}));
"""


@pytest.fixture(scope="module")
def project(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("k6")
    (root / "package.json").write_text('{"type":"module"}')
    (root / "k6").mkdir()
    (root / "k6" / "ingest.js").write_text((LOAD / "k6" / "ingest.js").read_text())
    (root / "driver.mjs").write_text(DRIVER)
    for name, text in STUBS.items():
        (root / "node_modules" / "k6").mkdir(parents=True, exist_ok=True)
        (root / "node_modules" / "k6" / name).write_text(text)
    gen_batches.generate(6, root / "data", seed=1)
    return root


def run(
    project: Path, profile: str, status: int = 200, **env: str
) -> subprocess.CompletedProcess[str]:
    k6_env = {
        "BASE_URL": "http://api:3000/",
        "API_KEY": "gai_key",
        "OTEL_TOKEN": "tok",
        "RUN_ID": "run-1",
        "PROFILE": profile,
    }
    k6_env.update(env)
    k6_env = {k: v for k, v in k6_env.items() if v is not None}
    return subprocess.run(
        [NODE, "driver.mjs"],
        cwd=project,
        env={
            "PATH": "/usr/bin:/bin",
            "K6_ENV": json.dumps(k6_env),
            "K6_STATUS": str(status),
        },
        capture_output=True,
        text=True,
        check=False,
    )


def result(project: Path, profile: str, **kw: str) -> dict:
    r = run(project, profile, **kw)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def manifest(project: Path) -> dict:
    return json.loads((project / "data" / "manifest.json").read_text())


def minutes(duration: str) -> float:
    return {"1s": 1 / 60, "5m": 5, "10m": 10, "25m": 25, "30m": 30}[duration]


def test_syntax_is_valid_module() -> None:
    r = subprocess.run(
        [NODE, "--input-type=module", "--check"],
        input=(LOAD / "k6" / "ingest.js").read_text(),
        capture_output=True,
        text=True,
        check=False,
    )
    assert r.returncode == 0, r.stderr


def test_full_profile_rates_stages_thresholds(project: Path) -> None:
    """NFR-003: 3M events, 5M OTel records, 100,000 notes per day; 30 + 5 (10x) + 25 minutes; the six thresholds."""
    mf = manifest(project)
    events = sum(mf["metrics_events"]) / mf["count"]
    records = sum(o["records"] for o in mf["otel"]) / mf["count"]
    opts = result(project, "full")["options"]
    sc = opts["scenarios"]
    want = {
        "metrics": math.ceil(3_000_000 / 86_400 / events),
        "otel": math.ceil(5_000_000 / 86_400 / records),
        "notes": 7,
    }
    for name, base in want.items():
        s = sc[name]
        assert s["executor"] == "ramping-arrival-rate" and s["exec"] == name
        assert s["startRate"] == base
        targets = [st["target"] for st in s["stages"]]
        assert targets == [base, base * 10, base * 10, base, base]
        assert round(sum(minutes(st["duration"]) for st in s["stages"]), 1) == 60.0
    assert sc["notes"]["timeUnit"] == "1m" and sc["metrics"]["timeUnit"] == "1s"
    th = {k: v[0] for k, v in opts["thresholds"].items()}
    assert th == {
        "http_req_failed{scenario:metrics}": "rate<0.001",
        "http_req_failed{scenario:otel}": "rate<0.001",
        "http_req_failed{scenario:notes}": "rate<0.001",
        "http_req_duration{scenario:metrics}": "p(95)<1000",
        "http_req_duration{scenario:notes}": "p(95)<1000",
        "http_req_duration{scenario:otel}": "p(95)<500",
    }


def test_smoke_is_ten_percent_for_five_minutes_without_spike(project: Path) -> None:
    full = result(project, "full")["options"]["scenarios"]
    smoke = result(project, "smoke")["options"]
    for name, s in smoke["scenarios"].items():
        assert len(s["stages"]) == 1 and s["stages"][0]["duration"] == "5m"
        assert s["stages"][0]["target"] == max(
            1, math.ceil(full[name]["startRate"] / 10)
        )
    assert smoke["thresholds"]["http_req_duration{scenario:otel}"] == ["p(95)<500"]


def test_local_profile_reports_but_does_not_enforce(project: Path) -> None:
    """G38 item 9: PROFILE=local is one tenth for 10 minutes and its thresholds cannot fail the run."""
    out = result(project, "local")
    assert all(
        s["stages"][0]["duration"] == "10m"
        for s in out["options"]["scenarios"].values()
    )
    assert all(
        v[0] in ("rate<=1", "p(95)<3600000")
        for v in out["options"]["thresholds"].values()
    )
    assert (
        json.loads(out["summary"]["/load/out/summary.json"])["thresholds_enforced"]
        is False
    )


def test_requests_headers_and_placeholders(project: Path) -> None:
    mf = manifest(project)
    out = result(project, "smoke")
    calls = out["calls"]
    assert len(calls) == 9
    for c in calls:
        assert c["headers"]["Content-Type"] == "application/json"
    metrics = [c for c in calls if c["url"].endswith("/worker/metrics/upload")]
    notes = [c for c in calls if c["url"].endswith("/worker/notes/upload")]
    otel = [c for c in calls if "/v1/otlp/v1/" in c["url"]]
    assert len(metrics) == len(notes) == len(otel) == 3
    assert all(
        c["url"].startswith("http://api:3000/worker") for c in metrics + notes
    )  # trailing slash stripped
    assert all(
        c["headers"]["X-API-Key"] == "gai_key"
        and c["headers"]["User-Agent"] == "git-ai/loadtest"
        for c in metrics + notes
    )
    assert all(c["headers"]["Authorization"] == "Bearer tok" for c in otel)
    assert [c["url"].rsplit("/", 1)[1] for c in otel] == [
        o["kind"] for o in mf["otel"][:3]
    ]
    for c in otel:
        assert (
            "__NOW__" not in c["body"]
            and "__RUN_ID__" not in c["body"]
            and "run-1" in c["body"]
        )
        assert json.loads(c["body"])
    assert out["counters"]["events_sent"] == sum(mf["metrics_events"][:3])
    assert out["counters"]["otel_records_sent"] == sum(
        o["records"] for o in mf["otel"][:3]
    )
    assert (
        out["counters"]["notes_sent"] == 30 and out["counters"]["notes_requests"] == 3
    )


def test_failed_responses_are_not_counted_as_sent(project: Path) -> None:
    out = result(project, "smoke", status=503)
    assert all(v == 0 for v in out["counters"].values())


def test_summary_json(project: Path) -> None:
    summary = result(project, "full")["summary"]
    s = json.loads(summary["/load/out/summary.json"])
    assert s["run_id"] == "run-1" and s["profile"] == "full" and s["events"] == 12
    by_metric = {c["metric"]: c["ok"] for c in s["checks"]}
    assert by_metric["http_req_failed{scenario:notes}"] is False
    assert (
        by_metric["http_req_duration{scenario:otel}"] is False
    )  # 900 ms is over the 500 ms OTLP target
    assert by_metric["http_req_duration{scenario:metrics}"] is True
    assert "OVER" in summary["stdout"]


@pytest.mark.parametrize("missing", ["BASE_URL", "API_KEY", "OTEL_TOKEN", "RUN_ID"])
def test_required_env(project: Path, missing: str) -> None:
    r = run(project, "smoke", **{missing: None})  # type: ignore[arg-type]
    assert r.returncode != 0 and "required" in r.stderr


def test_unknown_profile_rejected(project: Path) -> None:
    assert run(project, "huge").returncode != 0
