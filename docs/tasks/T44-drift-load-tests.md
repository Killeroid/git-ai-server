# T44 — Upstream drift CI job and load tests

> Incorporates 09 §10 amendments: A6, F4, G32, G33, G36, G38, G39, G41, G45, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 |
| Wave | 7 |
| Size | M |
| Depends on | T09, T16 |
| Blocks | – (I6 needs a load-test report and a drift run) |
| Implements | CMP-011, NFR-003, OPS-010 (partly: harness and report template; the staging run is I6), NFR-001 (partly: load evidence) |
| Branch | `task/T44-drift-load-tests` |

**Goal:** A weekly GitHub Actions job that tests upstream git-ai HEAD against our wire contract and opens one issue on drift, and a repeatable k6 load test for 3M git-ai events/day plus 5M OTel records/day.

**Done when:** every box in "Definition of done" is ticked; in short: `actionlint .github/workflows/upstream-drift.yml` exits 0, `DRY_RUN=1 scripts/drift/open_issue.sh …` prints all four sections, `uv run --group e2e pytest tests/load -q` exits 0, and the compose smoke load run passes its k6 thresholds and `check_results.py`.

## Goal
Two safety nets before the pilot. **(a) Upstream drift:** a weekly GitHub Actions job builds the latest upstream git-ai, runs our wire-contract tests against it, and opens (or updates) one GitHub issue when something changes, so a format change is caught before anyone bumps the pinned version (D50). **(b) Load test:** a repeatable k6 test proves the ingest path handles 3M git-ai events/day plus 5M OTel records/day (about 3× the expected peak for 1,000 engineers, D35) without errors or data loss.

## Read first
- SPECS.md §9 (CMP-011), §22 (NFR-001, NFR-003, NFR-009), §23 (OPS-010).
- 09 §1, §2, §7, §8, §9, §10 A6, F4.
- 06 "Test strategy" (load line) and "Known risks" (upstream rows).
- 02 D35, D50, D52; 03 §6 (scale table).
- 05 §0 (all findings), §3 (metrics envelope), §11 (endpoint checklist).
- T06, T09, T16, T18, T19, T20 task files ("Interfaces you provide" and "Hand-off notes").

## Context
- The server pins upstream commit `cb36be43183841dfb378921eeb167469732667ce`; clients run the pinned release tag in `deploy/client-config/releases/PINNED_VERSION` (T20; the same value as `GITAI_PINNED_VERSION`). Upstream is `https://github.com/git-ai-project/git-ai`, default branch `main`.
- Contract-relevant upstream paths (a change here may break us): `src/metrics/` (positional encoding, event ids, attribute positions), `src/api/` (client, types, notes, cas, bundle, metrics), `src/auth/` (OAuth), `src/commands/upgrade.rs`, `src/commands/analyze/`, `src/authorship/authorship_log*.rs` (note format), `src/ci/`, `install.sh`, `install.ps1`, the upstream notes backend spec under `docs/`.
- The e2e suite (T09) runs the full compose stack with a git-ai binary. For drift we change only the client binary the tests drive; the server keeps its pinned git-ai crate, which it uses through the napi addon `@gitai/native` (09 §5.4). Per 09 §10 F4, T09 reads the client binary from env `E2E_CLIENT_GITAI_BIN` (default: the pinned binary) and registers a `contract` pytest marker on wire-compatibility tests; T06 provides the Rust `gen-metrics-fixtures --out <dir>` binary in `server/packages/native` and the `@gitai/compat` decoder tests (`pnpm --filter @gitai/compat test -- -t decode`) that read fixtures from `FIXTURES_DIR`. The e2e tests run inside the `e2e-runner` container, which mounts the repo at `/work` (T02), so the HEAD binary must be built somewhere under the repo checkout and passed as a `/work/...` path.
- The e2e-runner and server images are Debian bookworm (T02). A binary built directly on the `ubuntu-24.04` runner links against a newer glibc and may not run inside them, so build upstream HEAD inside `rust:1.90-bookworm`, with `OSS_BUILD=1` as T02 does for the pinned binary.
- Load numbers: 3M events/day ≈ 35 events/s average; 5M OTel records/day ≈ 58 records/s average. The client sends metrics in batches of up to 50 events; Claude Code exports OTel every few seconds per user.
- Load tool: **k6 1.0.0** (`grafana/k6:1.0.0` image): exact constant-arrival-rate scheduling, built-in thresholds that fail the run, runs as a container in compose and in AKS. The k6 script `k6/ingest.js` is plain JavaScript run by k6's own runtime (Go), not by Node, and the payload generator and checker are Python; the load tests therefore have no Rust or Node dependency and are unchanged by the TypeScript port (k6 is not in 09 §1's npm list because it is a container image, as in the Rust-era design).
- Latency targets (NFR-003 AC3, 09 §10 G32 item 7): p95 < 1,000 ms for metrics upload, p95 < 1,000 ms for notes upload, p95 < 500 ms for OTLP. Notes load: 100,000 notes per day (about 10× the expected peak) in batches of 10.

**Local and Azure-free testing (09 §10 G38, D66).** Add `PROFILE=local` (one tenth of the target rates, 10 minutes) for the compose stack; thresholds are reported, not enforced, in that profile.

## You own
- `.github/workflows/upstream-drift.yml`
- `tests/load/` (09 §10 A6): `README.md`, `k6/ingest.js`, `gen_batches.py`, `check_results.py`, `test_gen_batches.py`, `data/.gitignore`, `REPORT-TEMPLATE.md`
- `scripts/drift/` (09 §10 A6): `contract_paths.txt`, `build_upstream.sh`, `open_issue.sh`

## Interfaces you provide
- Workflow `upstream-drift` (cron `0 6 * * 1`, plus `workflow_dispatch`), which ends in one of: green (no drift), or an open GitHub issue labelled `upstream-drift` whose body has four sections: "Upstream HEAD" (sha), "Release tags" (latest upstream tag vs `PINNED_VERSION`), "Contract path changes" (`git diff --stat` of contract paths since the pinned commit), "Failing tests" (names).
- Load commands documented in `tests/load/README.md`:
  - `uv run tests/load/gen_batches.py --count 2000 --out tests/load/data` (prepares unique payloads)
  - `docker run --rm --network <net> -v "$PWD/tests/load:/load" grafana/k6:1.0.0 run -e BASE_URL=… -e API_KEY=… -e OTEL_TOKEN=… -e PROFILE=smoke /load/k6/ingest.js` (`PROFILE` is `smoke`, `full` or `local`; 09 §10 G38 item 9)
  - `uv run tests/load/check_results.py --since <rfc3339> --run-id <id> --expect-events N --expect-otel M` (exit 0 or 1)
- `tests/load/REPORT-TEMPLATE.md`; I6 fills a copy as `tests/load/REPORT-<yyyy-mm-dd>.md`.

## Interfaces you consume
- T09: compose test stack (`task test:e2e`), the `contract` marker, `E2E_CLIENT_GITAI_BIN` (09 §10 F4).
- T06: `gen-metrics-fixtures --out <dir>` (a Rust `[[bin]]` in `server/packages/native`, 09 §5.4) and the `@gitai/compat` decoder tests honouring `FIXTURES_DIR` (`FIXTURES_DIR=<dir> pnpm --filter @gitai/compat test -- -t decode`, 09 §10 F4); metrics fixtures in `tests/fixtures/metrics/*.json` (with their `.decoded.json`); `task native:build`.
- T18: OTel fixture `tests/fixtures/otel/claude-code-session.jsonl` (one OTLP-JSON request per line); collector self-metrics on `:8888`; tables `gitai.otel_metrics_sum` and `gitai.otel_logs`.
- T16: `POST /worker/metrics/upload` with `X-API-Key` (a key with scopes `metrics:write` and `notes:write`, also used for `POST /worker/notes/upload` (T14); create it with `POST /v1/api-keys` as an admin, or SQL in the test env).
- T19: `node server/packages/api/dist/main.js mint-otel-token --email loadtest@example.com --minutes 120` (the `main.ts` subcommand, 09 §5.0; in dev `pnpm --filter @gitai/api exec tsx src/main.ts mint-otel-token ...`) prints a per-user OTel JWT, so the default `proxy` path with `X-Gitai-Subject` is exercised (`--shared` also works while the stack has one org). The plain `OTEL_SHARED_TOKEN` value works only in `shared` mode (09 §10 G36 item 15). OTLP now passes through the api pods (the proxy, 09 §10 G33), so the OTLP p95 target and the api CPU peaks include proxy overhead; record api CPU and memory during the otel scenario in the report.
- T20: `deploy/client-config/releases/PINNED_VERSION`.

## Steps
### Drift job
1. Write `tests/load/test_gen_batches.py` first (see "Tests to write").
2. `scripts/drift/contract_paths.txt`: one path per line, exactly the list in "Context".
3. `scripts/drift/build_upstream.sh <upstream_dir>`: runs `docker run --rm -v "$PWD:/work" -w /work/<upstream_dir> -e OSS_BUILD=1 rust:1.90-bookworm cargo build --release --locked` (upstream's own `rust-toolchain.toml`, if any, is honoured by rustup in the container) and prints the binary path relative to the repo root (`<upstream_dir>/target/release/git-ai`). Exits non-zero on build errors (a build break is itself drift).
4. `.github/workflows/upstream-drift.yml`:
   ```yaml
   name: upstream-drift
   on:
     schedule: [{ cron: "0 6 * * 1" }]
     workflow_dispatch: {}
   permissions: { contents: read, issues: write }
   jobs:
     drift:
       runs-on: ubuntu-24.04
       timeout-minutes: 90
       steps:
         - uses: actions/checkout@v7
         - uses: actions/checkout@v7
           with: { repository: git-ai-project/git-ai, path: upstream, fetch-depth: 0 }
         - uses: dtolnay/rust-toolchain@1.90.0   # builds upstream HEAD and the native addon (the only Rust in the repo)
         - uses: pnpm/action-setup@v6              # reads packageManager from the root package.json
         - uses: actions/setup-node@v7
           with: { node-version-file: .nvmrc, cache: pnpm }
         - uses: arduino/setup-task@v3.0.0
         - uses: astral-sh/setup-uv@v10.3.3
           with:
             version: "0.13.5"   # 09 §10 G45
         - name: Record versions
           id: v
           run: |
             echo "head=$(git -C upstream rev-parse HEAD)" >> "$GITHUB_OUTPUT"
             echo "latest_tag=$(git -C upstream describe --tags --abbrev=0 origin/main)" >> "$GITHUB_OUTPUT"
             echo "pinned_tag=$(cat deploy/client-config/releases/PINNED_VERSION)" >> "$GITHUB_OUTPUT"
         - name: Contract path diff
           id: diff
           run: |
             git -C upstream diff --stat cb36be43183841dfb378921eeb167469732667ce..HEAD -- $(cat scripts/drift/contract_paths.txt) > drift-diff.txt || true
             if [ -s drift-diff.txt ]; then echo "changed=true" >> "$GITHUB_OUTPUT"; else echo "changed=false" >> "$GITHUB_OUTPUT"; fi
         - name: Build upstream HEAD
           id: build
           run: echo "bin=$(scripts/drift/build_upstream.sh upstream)" >> "$GITHUB_OUTPUT"
         - name: Decoder against HEAD
           id: decoder
           if: steps.build.outcome == 'success'
           continue-on-error: true
           run: |
             cp server/packages/native/Cargo.toml "$RUNNER_TEMP/Cargo.toml.bak"
             cp server/packages/native/Cargo.lock "$RUNNER_TEMP/Cargo.lock.bak"
             printf '\n[patch."https://github.com/git-ai-project/git-ai"]\ngit-ai = { path = "../../../upstream" }\n' >> server/packages/native/Cargo.toml
             pnpm install --frozen-lockfile
             task native:build
             cargo run --manifest-path server/packages/native/Cargo.toml --release --no-default-features --bin gen-metrics-fixtures -- --out "$RUNNER_TEMP/fixtures-head"
             FIXTURES_DIR="$RUNNER_TEMP/fixtures-head" pnpm --filter @gitai/compat test -- -t decode
         - name: Restore Cargo.toml and Cargo.lock
           if: always()
           run: |
             test -f "$RUNNER_TEMP/Cargo.toml.bak" && cp "$RUNNER_TEMP/Cargo.toml.bak" server/packages/native/Cargo.toml || true
             test -f "$RUNNER_TEMP/Cargo.lock.bak" && cp "$RUNNER_TEMP/Cargo.lock.bak" server/packages/native/Cargo.lock || true
         - name: E2E contract tests with HEAD client
           id: e2e
           if: steps.build.outcome == 'success'
           continue-on-error: true
           env: { E2E_CLIENT_GITAI_BIN: "/work/${{ steps.build.outputs.bin }}" }
           run: task certs && task test:e2e -- -m contract --junitxml=contract.xml
         - name: Open or update drift issue
           if: >-
             always() && (
               steps.build.outcome != 'success' ||
               steps.decoder.outcome == 'failure' ||
               steps.e2e.outcome == 'failure' ||
               steps.diff.outputs.changed == 'true' ||
               steps.v.outputs.latest_tag != steps.v.outputs.pinned_tag )
           env: { GH_TOKEN: "${{ github.token }}" }
           run: scripts/drift/open_issue.sh "${{ steps.v.outputs.head }}" "${{ steps.v.outputs.latest_tag }}" "${{ steps.v.outputs.pinned_tag }}" drift-diff.txt contract.xml
         - name: Fail the run on test failures
           if: steps.build.outcome != 'success' || steps.decoder.outcome == 'failure' || steps.e2e.outcome == 'failure'
           run: exit 1
   ```
   T02's compose `e2e-runner` service passes `E2E_CLIENT_GITAI_BIN` through to the container (09 §10 G21); the value must be a path under `/work`.
5. `scripts/drift/open_issue.sh <head> <latest_tag> <pinned_tag> <diff_file> <junit_file>`: build the body with the four sections; parse failing test names from the JUnit XML with `uv run python -c …` (write "no test results" if the file is missing). Find an open issue with label `upstream-drift` (`gh issue list --label upstream-drift --state open --json number -q '.[0].number'`). If one exists, `gh issue comment`; else `gh label create upstream-drift --force` and `gh issue create --label upstream-drift --title "Upstream git-ai drift detected"`. With `DRY_RUN=1`, print the body and exit 0 without calling `gh`.

### Load test
6. `tests/load/gen_batches.py` (stdlib only): read every JSON fixture in `tests/fixtures/metrics/` every line of the OTel fixture, and every note fixture in `tests/fixtures/notes/`; write `--count` variants to `<out>/metrics/NNNN.json`, `<out>/otel/NNNN.json` and `<out>/notes/NNNN.json` (each a notes upload body of 10 notes in the shape of `reference/notes-backend-spec.md`, each note on a fresh commit SHA). In each variant, replace every 40-hex string (commit SHAs) and every 64-hex string consistently with fresh random hex, replace session ids (`s_` + 14 hex) and UUIDs with fresh ones, and set OTel `timeUnixNano` and `startTimeUnixNano` values to the literal `__NOW__` (k6 fills them). Add resource attribute `loadtest.run_id = __RUN_ID__` to OTel payloads. Write `<out>/manifest.json` with the number of events per metrics file and records per OTel file (k6 reads it).
7. `tests/load/k6/ingest.js`: three scenarios using the `constant-arrival-rate` executor:
   - `metrics`: each iteration POSTs one batch (round-robin over `data/metrics`, loaded with `SharedArray`) to `${BASE_URL}/worker/metrics/upload` with headers `X-API-Key`, `Content-Type: application/json`, `User-Agent: git-ai/loadtest`. Rate for `full` = `ceil(3_000_000 / 86_400 / events_per_batch)` per second (≈ 1 req/s at 50 events), ×10 during a 5-minute spike stage; `smoke` = 10 % of `full` for 5 minutes, no spike.
   - `otel`: POSTs one OTel batch to `${BASE_URL}/v1/otlp/v1/metrics` (log payloads to `${BASE_URL}/v1/otlp/v1/logs`) with `Authorization: Bearer ${OTEL_TOKEN}`; rate = `ceil(5_000_000 / 86_400 / records_per_batch)`, same spike.
   - `notes`: POSTs one notes batch to `${BASE_URL}/worker/notes/upload` with header `X-API-Key`; rate `ceil(100_000 / 1_440 / 10)` = 7 with `timeUnit: '1m'` (7 requests per minute), same spike.
   - Durations (`full`): 30 min sustained, 5 min spike, 25 min sustained (60 minutes total, the I6 duration).
   - Thresholds (fail the run): `http_req_failed{scenario:metrics} < 0.001`, `http_req_failed{scenario:otel} < 0.001`, `http_req_failed{scenario:notes} < 0.001`, `http_req_duration{scenario:metrics} p(95) < 1000`, `http_req_duration{scenario:notes} p(95) < 1000`, `http_req_duration{scenario:otel} p(95) < 500`.
   - Count events and records sent in k6 `Counter`s; `handleSummary` writes totals and the run id to `/load/out/summary.json`.
8. `tests/load/check_results.py`: wait up to 5 minutes for async inserts, then assert:
   - `SELECT count() FROM gitai.gitai_events_raw FINAL WHERE received_at >= {since}` ≥ events sent (report both numbers; equality expected when the environment is otherwise idle).
   - `SELECT count() FROM gitai.otel_metrics_sum WHERE ResourceAttributes['loadtest.run_id'] = {run_id}` plus the matching count in `gitai.otel_logs` ≥ OTel records sent.
   - Collector `:8888/metrics`: `otelcol_exporter_send_failed_metric_points` and `otelcol_exporter_send_failed_log_records` are 0.
   - ClickHouse parts health: max active parts per partition < 300 (`system.parts`).
   - Postgres: `SELECT count(*) FROM raw_batches WHERE kind = 'metrics' AND received_at >= {since}` equals metrics requests sent, and the same for `kind = 'notes'` and notes requests (D52: every batch archived); `note_versions` rows created since `{since}` ≥ notes sent.
   - Refuses to run (exit 2) if `BASE_URL` contains the host in env `PROD_HOST`.
   Exit 1 on any failure; print a table.
9. `tests/load/README.md`: prerequisites, smoke run on compose, full run on staging (I6), how to read results, clean-up SQL (`ALTER TABLE … DELETE WHERE …` by `received_at` range or `loadtest.run_id`). `REPORT-TEMPLATE.md` sections: environment (node sizes from D35), rates, k6 summary, `check_results.py` output, resource peaks (api, collector and ClickHouse CPU and memory from `kubectl top` or Azure Monitor), ClickHouse disk growth extrapolated to 12 months, verdict.
10. Run the smoke profile on compose and every command in "Definition of done".

## Rules and edge cases
- The drift job never pushes code or changes the pin; it only reports. A failure against upstream HEAD is information; a failure against the pinned commit is a blocker (CMP-011).
- One open drift issue at a time; later runs comment on it.
- The load test never runs against production (`PROD_HOST` guard).
- Load payloads contain no real personal data (fixtures are already scrubbed; generated ids are random).

## Tests to write
1. `tests/load/test_gen_batches.py::test_unique_shas`: `gen_batches.py --count 5` into a temp dir → 5 metrics and 5 OTel files and a `manifest.json`; no two metrics files share a 40-hex string. Run with `uv run --group e2e pytest tests/load -q`.
2. `tests/load/test_gen_batches.py::test_placeholders`: every OTel file contains `__NOW__` and `__RUN_ID__`; no file contains the fixture's original session ids.
3. `open_issue.sh` dry run: `DRY_RUN=1 scripts/drift/open_issue.sh abc v1.8.0 v1.7.7 <diff> <junit>` with sample files → prints a body containing all four section headings; exit 0.
4. Workflow lint: `actionlint .github/workflows/upstream-drift.yml` exits 0.
5. Smoke load on compose: `PROFILE=smoke` passes all k6 thresholds and `check_results.py` exits 0.
6. Durability check: stop ClickHouse for 30 s during a smoke run (`docker compose -f deploy/compose/compose.yaml stop clickhouse`, then `start`) → `check_results.py` finds every git-ai event after recovery (the client-retry and durable-ingest path, NFR-009) or fails clearly; record which in the report template's example.
7. Manual `workflow_dispatch` run of `upstream-drift` → completes (green or a correctly formatted issue); record the run URL in the hand-off.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `uv run --group e2e pytest tests/load -q` exits 0; `actionlint .github/workflows/upstream-drift.yml` exits 0; the dry run prints all four sections.
- [ ] Smoke run on compose: k6 exits 0 (thresholds met) and `uv run tests/load/check_results.py …` exits 0; the Evidence block holds both outputs.
- [ ] One manual `upstream-drift` run completed; run URL in the hand-off.
- [ ] The full staging run is listed as an I6 step in the hand-off (I6 fills `REPORT-<date>.md`).
- [ ] 09 §9 checks pass (`task fmt`, `task lint` cover `ruff` on `tests/`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Bumping the pinned version (a human decision after reading the drift issue). Load-testing the dashboard or Cube queries. Load-testing GitHub webhooks (low volume).

## Hand-off notes
- For I6: run the `full` profile on staging with D35 sizing for 60 minutes; fill `tests/load/REPORT-<date>.md`; the drift job must have one green run or a triaged issue.
- Targets decided by the owner (D61): metrics and notes upload p95 < 1,000 ms, OTLP p95 < 500 ms.
- If `E2E_CLIENT_GITAI_BIN` is not passed into the `e2e-runner` container by T02's compose file, or T09 lacks the `contract` marker, or T06's decoder tests ignore `FIXTURES_DIR`, the drift job fails at that step; report the defect to the owner.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Drift job, what changed.** The original ran `cargo run -p gitai-compat --bin gen-metrics-fixtures` and `cargo test -p gitai-compat decode` against a `[patch]`ed workspace `Cargo.toml`. Now the `[patch]` goes into `server/packages/native/Cargo.toml` (it is its own Cargo workspace root, T01), the addon is rebuilt against upstream HEAD (`task native:build`, so the decoder under test is HEAD's, as before), the Rust binary writes fixtures from HEAD's encoder, and the TypeScript decoder tests run with `FIXTURES_DIR` (09 §5.4, §10 F4). Both `Cargo.toml` and `Cargo.lock` are restored afterwards. The `[patch]` path is `../../../upstream` (relative to `server/packages/native`, with upstream checked out at the repo root as `upstream`).
- **Action versions: RESOLVED.** 09 §10 G41 already pins `pnpm/action-setup@v6` and `actions/setup-node@v7` (latest majors at 2026-10-30); this workflow uses those, and the same pins as T01's CI. If a pin is later bumped, T01's CI and this workflow change together.
- **`pnpm install --frozen-lockfile`** needs the repo's lockfile (T01); the install runs inside the decoder step only, so a failure there is reported as decoder drift. If that is too noisy, move it to its own step (suggested default: keep as is, the failure shows in the log).
- **Contract path list.** `scripts/drift/contract_paths.txt` keeps the upstream Rust paths (for example `src/metrics/`, `src/authorship/authorship_log*.rs`): upstream really is Rust, so these are correct as written.
- **Load tests.** k6 stays the tool (language-neutral, see Context); no open tooling question. If the owner prefers a Node-based load tool such as autocannon, that needs a dependency outside 09 §1 (TS7) and is not proposed.
- **Node memory tuning (decided 2026-12-02).** The load test also records peak RSS and heap of the api and worker pods (or compose containers) under the ingest scenarios, and the hand-off proposes the final memory requests, limits and `--max-old-space-size` for T42's `values.yaml` (T42 ships conservative placeholders). The proposal is a recommendation for the owner; do not edit T42's files, except through the registration-line exception for the compose env entry.
