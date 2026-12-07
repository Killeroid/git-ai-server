"""T18: the collector config files agree with allowlist.json and with the auth-mode contract (09 section 10 G33, G36 item 15).

Pure file checks (no stack). The `otelcol validate` runs for the three overlays are `deploy/otel-collector/validate.sh` (needs Docker).
Requirement IDs: OTL-001, OTL-002, OTL-007, OTL-008, OTL-009, OTL-021, ORG-014.
"""

import json
import re
from pathlib import Path

import pytest
import yaml

DIR = Path(__file__).resolve().parents[2] / "deploy" / "otel-collector"
if not DIR.is_dir():
    DIR = Path("/work/deploy/otel-collector")


def load(name):
    return yaml.safe_load((DIR / name).read_text())


def keep_keys(statement):
    m = re.fullmatch(r"keep_keys\(attributes, (\[.*\])\)", statement)
    assert m, statement
    return json.loads(m.group(1))


def statements(processor, signal, context):
    for block in processor[f"{signal}_statements"]:
        if block["context"] == context:
            return block["statements"]
    raise AssertionError((signal, context))


def test_T18_allowlist_matches_config():  # OTL-008, OTL-009
    allow = json.loads((DIR / "allowlist.json").read_text())
    proc = load("config.yaml")["processors"]["transform/claude_allowlist"]
    for signal, context, key in (
        ("metric", "resource", "resource"),
        ("metric", "datapoint", "metrics"),
        ("log", "resource", "resource"),
        ("log", "log", "logs"),
        ("trace", "resource", "resource"),
        ("trace", "span", "traces"),
    ):
        assert keep_keys(statements(proc, signal, context)[0]) == allow[key], (
            signal,
            context,
        )
    assert (
        statements(proc, "log", "log")[1] == 'set(body, "")'
    )  # the body is always emptied
    assert allow["keep_log_body"] is False


def test_T18_allowlist_has_no_content_attributes():  # OTL-009
    allow = json.loads((DIR / "allowlist.json").read_text())
    every = {k for key in ("resource", "metrics", "logs", "traces") for k in allow[key]}
    assert not every & {
        "prompt",
        "response",
        "tool_input",
        "tool_parameters",
        "tool_output",
        "content",
        "body",
    }


def test_T18_base_config_has_no_authenticator_or_org_stamp():  # OTL-021, 09 section 10 G36 item 15
    base = load("config.yaml")
    protocols = base["receivers"]["otlp"]["protocols"]
    assert "auth" not in protocols["http"] and "auth" not in protocols["grpc"]
    assert "resource/org" not in base["processors"]
    assert "${env:ORG_ID}" not in (DIR / "config.yaml").read_text()


def test_T18_routing_sends_only_claude_code_to_the_allowlist():  # OTL-008
    base = load("config.yaml")
    for signal in ("metrics", "logs", "traces"):
        route = base["connectors"][f"routing/{signal}"]
        assert route["default_pipelines"] == [f"{signal}/quarantine"]
        assert [(r["condition"], r["pipelines"]) for r in route["table"]] == [
            ('attributes["service.name"] == "claude-code"', [f"{signal}/claude_code"])
        ]
        pipelines = base["service"]["pipelines"]
        assert pipelines[f"{signal}/quarantine"]["processors"] == [
            "batch/quarantine"
        ]  # unfiltered (D34)
        assert pipelines[f"{signal}/quarantine"]["exporters"] == [
            "clickhouse/quarantine"
        ]
        assert (
            pipelines[f"{signal}/claude_code"]["processors"][0]
            == "transform/claude_allowlist"
        )
        assert pipelines[f"{signal}/claude_code"]["exporters"] == ["clickhouse"]
        # identity and org are stamped before routing and before any batch (batch drops the request context)
        assert pipelines[f"{signal}/in"]["processors"] == [
            "memory_limiter",
            "attributes/identity",
            "resource/org",
        ]
    assert (
        base["exporters"]["clickhouse"]["database"] == "gitai_landing"
    )  # scrubbed into gitai.* by migration 1804
    assert base["exporters"]["clickhouse/quarantine"]["database"] == "otel_quarantine"
    assert all(
        base["exporters"][e]["create_schema"] is False
        for e in ("clickhouse", "clickhouse/quarantine")
    )


def test_T18_proxy_overlay():  # OTL-002, OTL-021, ORG-014
    o = load("auth-proxy.yaml")
    assert (
        o["extensions"]["bearertokenauth/proxy"]["token"] == "${env:OTEL_PROXY_TOKEN}"
    )
    http = o["receivers"]["otlp"]["protocols"]["http"]
    assert http["include_metadata"] is True
    assert http["auth"]["authenticator"] == "bearertokenauth/proxy"
    assert (
        o["receivers"]["otlp"]["protocols"]["grpc"]["auth"]["authenticator"]
        == "bearertokenauth/proxy"
    )
    # fail closed (T18-R3): a client-supplied stamp is deleted before the header value is written
    assert o["processors"]["attributes/identity"]["actions"] == [
        {"key": "gitai.auth.subject", "action": "delete"},
        {
            "key": "gitai.auth.subject",
            "from_context": "metadata.x-gitai-subject",
            "action": "insert",
        },
    ]
    assert o["processors"]["resource/org"]["attributes"] == [
        {"key": "gitai.org_id", "action": "delete"},
        {
            "key": "gitai.org_id",
            "from_context": "metadata.x-gitai-org-id",
            "action": "insert",
        },
    ]
    assert "bearertokenauth/proxy" in o["service"]["extensions"]


@pytest.mark.parametrize(
    "name,extension,authenticator",
    [
        ("auth-shared.yaml", "bearertokenauth", "bearertokenauth"),
        ("auth-oidc.yaml", "oidc", "oidc"),
    ],
)
def test_T18_single_org_overlays(
    name, extension, authenticator
):  # OTL-002, OTL-007, OTL-021
    o = load(name)
    assert extension in o["extensions"]
    for proto in ("http", "grpc"):
        assert (
            o["receivers"]["otlp"]["protocols"][proto]["auth"]["authenticator"]
            == authenticator
        )
    org = o["processors"]["resource/org"]["attributes"]
    # the stamp is ORG_ID; a client-supplied value is overwritten (shared: upsert) or deleted first (oidc, T18-R3)
    assert org[-1]["key"] == "gitai.org_id" and org[-1]["value"] == "${env:ORG_ID}"
    assert org[-1]["action"] == ("insert" if len(org) == 2 else "upsert")
    assert len(org) == 1 or org[0] == {"key": "gitai.org_id", "action": "delete"}
    assert (
        extension in o["service"]["extensions"]
        and "health_check" in o["service"]["extensions"]
    )
    assert (DIR / name).read_text().count("OTEL_PROXY_TOKEN") == 0
    if extension == "oidc":
        assert o["extensions"]["oidc"] == {
            "issuer_url": "${env:PUBLIC_BASE_URL}",
            "audience": "gitai-otel",
            "username_claim": "email",
        }
    else:
        assert o["extensions"]["bearertokenauth"]["token"] == "${env:OTEL_SHARED_TOKEN}"


MIGRATIONS = DIR.parents[1] / "server" / "migrations" / "clickhouse"
if not MIGRATIONS.is_dir():
    MIGRATIONS = Path("/work/server/migrations/clickhouse")


def sql_arrays(text):
    return [
        re.findall(r"'([^']*)'", m)
        for m in re.findall(r"has\((\[[^\]]*\]), (?:k|SpanKind|StatusCode)\)", text)
    ]


def test_T18_scrub_migration_lists_match_allowlist():  # OTL-009 (one allow-list for the live scrub, the config and the replay)
    allow = json.loads((DIR / "allowlist.json").read_text())
    # OTEL2: 1804 holds the first lists; 1811 replaces every view's query with the lists of the real recording (the current ones)
    text = (MIGRATIONS / "1811_otel_real_names_scrub.sql").read_text()
    lists = [
        a
        for a in sql_arrays(text)
        if "service.name" in a or "session.id" in a or "event.name" in a
    ]
    seen = {tuple(a) for a in lists}
    assert tuple(allow["resource"]) in seen
    assert tuple(allow["metrics"]) in seen
    assert tuple(allow["logs"]) in seen
    assert tuple(allow["traces"]) in seen
    # every list in the migration is one of the four
    assert seen <= {tuple(allow[k]) for k in ("resource", "metrics", "logs", "traces")}


def test_T18_live_claude_exporter_writes_to_the_landing_database():  # OTL-009, OTL-011, T18-R1, T18-R4
    base = load("config.yaml")["exporters"]
    assert base["clickhouse"]["database"] == "gitai_landing"
    assert (
        base["clickhouse"]["connection_params"][
            "deduplicate_blocks_in_dependent_materialized_views"
        ]
        == "1"
    )
    text = (MIGRATIONS / "1804_otel_landing_scrub.sql").read_text()
    assert text.count("ENGINE = Null") == 7
    assert text.count("CREATE MATERIALIZED VIEW") == 7
    # deny by default: these columns of the exporter tables are never selected into gitai.otel_*
    selects = "\n".join(re.findall(r"SELECT .*?FROM", text, re.DOTALL))
    for col in (
        "ScopeName",
        "ScopeVersion",
        "ScopeAttributes",
        "MetricDescription",
        "MetricUnit",
        "Exemplars",
        "SeverityText",
        "Body",
        "SpanName",
        "StatusMessage",
        "TraceState",
        "Events",
        "Links",
    ):
        assert col not in selects, col


def test_T18_dedup_and_ingested_at_migrations():  # T18-R4, T18-R5
    dedup = (MIGRATIONS / "1803_otel_dedup.sql").read_text()
    assert (
        dedup.count("non_replicated_deduplication_window = 1000") == 11
    )  # 7 otel tables + 4 fact tables
    assert (
        "IngestedAt"
        in (MIGRATIONS / "1805_otel_quarantine_ingested_at.sql").read_text()
    )


def test_T18_quarantine_pipelines_are_bounded():  # T18-R6
    base = load("config.yaml")
    assert base["processors"]["batch/quarantine"]["send_batch_max_size"] <= 10000
    assert (
        base["receivers"]["otlp"]["protocols"]["http"]["max_request_body_size"]
        <= 16 * 1024 * 1024
    )


def test_T18_shared_overlay_deletes_client_subject():  # OTL-003, T18-V5
    o = load("auth-shared.yaml")
    assert o["processors"]["attributes/identity"]["actions"] == [
        {"key": "gitai.auth.subject", "action": "delete"}
    ]
