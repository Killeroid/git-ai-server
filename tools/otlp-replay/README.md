# otlp-replay (T09)

Replays recorded Claude Code (or other) OTLP-JSON requests through the stack's OTLP proxy `/v1/otlp/v1/{metrics,logs,traces}`,
with every timestamp shifted so the newest one is "now" (09 section 10 G38 item 3).

```sh
uv run --group e2e python tools/otlp-replay/replay.py --token "$TOKEN"                  # tests/fixtures/otel/*.jsonl
uv run --group e2e python tools/otlp-replay/replay.py --token "$TOKEN" --speed 10 f.jsonl
```

- Input: one OTLP-JSON request per line (`resourceMetrics`, `resourceLogs` or `resourceSpans` at the top level), from the files
  named on the command line or `tests/fixtures/otel/*.jsonl` (T18 owns those fixtures).
- `--base-url` (default `https://gitai.localtest.me`), `--token` (required, sent as `Authorization: Bearer`; the shared JWT or a
  user token, T19), `--speed N` (replay at N times real time between requests, default 0 = all at once).
- Shifting: `timeUnixNano`, `startTimeUnixNano`, `observedTimeUnixNano` and `endTimeUnixNano` all move by the same offset across all
  input, so spacing is kept.
- Exit 0 when every request got a 2xx, else 1 (failures go to stderr). Dependencies: standard library and `httpx`.
- Clock: `replay.py` stamps events with the host wall clock (`time.time_ns()`), not the e2e `clock` fixture or the stack's test clock.
