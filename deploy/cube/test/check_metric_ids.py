# /// script
# requires-python = ">=3.12"
# dependencies = ["pyyaml==6.0.2"]
# ///
"""T35: static checks of the Cube model (MET-001, DSH-011, FCT-010, PRV-003).

Run `uv run deploy/cube/test/check_metric_ids.py`. Exit 1 when:
  - a measure has no `meta.metric_id`;
  - a measure of a cube that is not `public_v1_*` uses `compat`;
  - a metric id other than `compat` does not appear in docs/07-metrics.md (regex \\bM\\d{2}\\b);
  - the model or cube.js mentions Postgres (Cube reads ClickHouse only, FCT-010);
  - cube.js and the model disagree about which dimensions are person-level (queryRewrite cannot read the model);
  - the api's PERSON_LEVEL_NAMES (server/packages/api/src/cube-client.ts) differs from the one in cube.js;
  - a cost metric of REQUIRED_METRICS (M34 to M39, 09 section 10 G40 item 3; T35F1) has no measure in the model (M44 is not a
    cube: it is served by GET /v1/budgets/status, it reads Postgres);
  - a model hides a dimension (`public: false`) whose name is in none of HIDDEN_MEMBER_NAMES, HIDDEN_MEMBERS and HIDDEN_HARMLESS_NAMES of
    cube.js (Cube 1.3 does not enforce `public: false`, so queryRewrite must know every hidden member);
  - a cost cube (SessionCost, CommitCost) is missing from OWN_MEMBER or TEAM_CUBES of cube.js, or its `session_id` from
    SESSION_GRAIN_MEMBERS.
"""

import argparse
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
METRIC_ID = re.compile(r"\bM\d{2}\b")
# Cost metrics that a cube must implement (M44 reads the budgets table in Postgres, so it is not a cube metric).
REQUIRED_METRICS = {"M34", "M35", "M36", "M37", "M38", "M39"}
# Cubes over the cost facts: each is own-scoped for a personal key, repeated per team and session-grain for `session_id`.
COST_CUBES = ("SessionCost", "CommitCost")


def cube_js_person_members(cube_js: Path) -> tuple[set[str], set[str]]:
    """The `PERSON_LEVEL_NAMES` and `PERSON_LEVEL_MEMBERS` sets of cube.js."""
    text = cube_js.read_text()
    found = []
    for name in ("PERSON_LEVEL_NAMES", "PERSON_LEVEL_MEMBERS"):
        match = re.search(rf"const {name} = new Set\(\[(.*?)\]\);", text, re.S)
        found.append(set(re.findall(r"'([^']+)'", match.group(1))) if match else set())
    return found[0], found[1]


def cube_js_set(cube_js: Path, name: str, pattern: str) -> set[str]:
    """The quoted names inside `const <name> = <pattern>` of cube.js (a `{ ... }` object or a `new Set([ ... ])`)."""
    match = re.search(rf"const {name} = {pattern}", cube_js.read_text(), re.S)
    return set(re.findall(r"'([^']+)'", match.group(1))) if match else set()


def api_person_names(cube_client: Path) -> set[str] | None:
    """`PERSON_LEVEL_NAMES` of the api's cube-client.ts (None when the file is absent, as in a copied model folder test)."""
    if not cube_client.exists():
        return None
    match = re.search(r"const PERSON_LEVEL_NAMES = new Set\(\[(.*?)\]\);", cube_client.read_text(), re.S)
    return set(re.findall(r'"([^"]+)"', match.group(1))) if match else set()


def check(model_dir: Path, metrics_doc: Path, cube_js: Path, cube_client: Path | None = None) -> list[str]:
    problems: list[str] = []
    known_ids = set(METRIC_ID.findall(metrics_doc.read_text()))
    names, members = cube_js_person_members(cube_js) if cube_js.exists() else (set(), set())
    files = sorted(model_dir.glob("*.yml"))
    hidden = (
        cube_js_set(cube_js, "HIDDEN_MEMBER_NAMES", r"new Set\(\[(.*?)\]\);")
        | cube_js_set(cube_js, "HIDDEN_MEMBERS", r"new Set\(\[(.*?)\]\);")
        | cube_js_set(cube_js, "HIDDEN_HARMLESS_NAMES", r"new Set\(\[(.*?)\]\);")
        if cube_js.exists()
        else set()
    )
    seen_ids: set[str] = set()
    cost_cubes_found: set[str] = set()
    if not files:
        problems.append(f"no cube files under {model_dir}")
    for path in files:
        text = path.read_text()
        if re.search(r"postgres", text, re.I):
            problems.append(f"{path.name}: mentions Postgres (Cube reads ClickHouse only, FCT-010)")
        for cube in (yaml.safe_load(text) or {}).get("cubes", []):
            cube_name = cube["name"]
            if cube_name in COST_CUBES:
                cost_cubes_found.add(cube_name)
            for measure in cube.get("measures", []):
                metric_id = (measure.get("meta") or {}).get("metric_id")
                if metric_id:
                    seen_ids.add(metric_id)
                label = f"{cube_name}.{measure['name']}"
                if not metric_id:
                    problems.append(f"{label}: no meta.metric_id")
                elif metric_id == "compat":
                    if not cube_name.startswith("public_v1_"):
                        problems.append(f"{label}: compat is for public_v1_* cubes only")
                elif metric_id not in known_ids:
                    problems.append(f"{label}: {metric_id} is not in docs/07-metrics.md")
            for dim in cube.get("dimensions", []):
                label = f"{cube_name}.{dim['name']}"
                if dim.get("public") is False and cube_js.exists() and dim["name"] not in hidden and label not in hidden:
                    problems.append(f"{label}: public: false but not classified in HIDDEN_MEMBER_NAMES, HIDDEN_MEMBERS or HIDDEN_HARMLESS_NAMES of cube.js")
                marked = (dim.get("meta") or {}).get("person_level") is True
                if marked and dim["name"] not in names and label not in members:
                    problems.append(f"{label}: person_level in the model but not in cube.js")
                if dim["name"] in names and not marked:
                    problems.append(f"{label}: listed as person-level in cube.js but not marked in the model")
    if len(files) > 3:  # only a full model has to cover the cost metrics (a test may check a small folder)
        for missing in sorted(REQUIRED_METRICS - seen_ids):
            problems.append(f"{missing}: no measure implements it (09 section 10 G40 item 3)")
        for name in COST_CUBES:
            if name not in cost_cubes_found:
                problems.append(f"{name}: cube file missing")
        if cube_js.exists():
            own_block = re.search(r"const OWN_MEMBER = \{(.*?)\};", cube_js.read_text(), re.S)
            own = set(re.findall(r"^\s*(\w+):", own_block.group(1), re.M)) if own_block else set()
            team = cube_js_set(cube_js, "TEAM_CUBES", r"new Set\(\[(.*?)\]\);")
            grain = cube_js_set(cube_js, "SESSION_GRAIN_MEMBERS", r"new Set\(\[(.*?)\]\);")
            for name in sorted(cost_cubes_found):
                if name not in own:
                    problems.append(f"{name}: not in OWN_MEMBER of cube.js (a personal key must be own-scoped)")
                if name not in team:
                    problems.append(f"{name}: not in TEAM_CUBES of cube.js")
                if f"{name}.session_id" not in grain:
                    problems.append(f"{name}.session_id: not in SESSION_GRAIN_MEMBERS of cube.js")
    if cube_client is not None and cube_js.exists():
        in_api = api_person_names(cube_client)
        if in_api is not None and in_api != names:
            problems.append(f"PERSON_LEVEL_NAMES differ: cube.js {sorted(names)} and cube-client.ts {sorted(in_api)}")
    if cube_js.exists() and re.search(r"postgres", cube_js.read_text(), re.I):
        problems.append("cube.js: mentions Postgres (FCT-010)")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model-dir", type=Path, default=ROOT / "deploy/cube/model/cubes")
    parser.add_argument("--metrics-doc", type=Path, default=ROOT / "docs/07-metrics.md")
    parser.add_argument("--cube-js", type=Path, default=ROOT / "deploy/cube/cube.js")
    parser.add_argument("--cube-client", type=Path, default=ROOT / "server/packages/api/src/cube-client.ts")
    args = parser.parse_args()
    problems = check(args.model_dir, args.metrics_doc, args.cube_js, args.cube_client)
    for problem in problems:
        print(f"FAIL: {problem}", file=sys.stderr)
    if not problems:
        print(f"ok: {len(list(args.model_dir.glob('*.yml')))} cubes checked")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
