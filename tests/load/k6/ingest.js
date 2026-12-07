// k6 ingest load test (T44: NFR-003, NFR-001 load evidence). Runs in k6's own runtime (Go), not Node.
//
//   docker run --rm --network <net> -v "$PWD/tests/load:/load" grafana/k6:1.0.0 run \
//     -e BASE_URL=... -e API_KEY=... -e OTEL_TOKEN=... -e RUN_ID=... -e PROFILE=smoke /load/k6/ingest.js
//
// PROFILE: smoke (10 percent of the full rates, 5 minutes, no spike), full (3M git-ai events/day,
// 5M OTel records/day, 100,000 notes/day: 30 min sustained, 5 min at 10x, 25 min sustained) or local
// (one tenth of the full rates for 10 minutes; thresholds are reported, not enforced, G38 item 9).
// Payloads come from tests/load/gen_batches.py (tests/load/data), mounted at /load.
import http from "k6/http";
import { SharedArray } from "k6/data";
import { Counter } from "k6/metrics";
import exec from "k6/execution";

const DAY_SECONDS = 86400;
const EVENTS_PER_DAY = 3000000;
const OTEL_RECORDS_PER_DAY = 5000000;
const NOTES_PER_DAY = 100000;
const NOTES_PER_REQUEST = 10;
const SPIKE_FACTOR = 10;

const PROFILE = __ENV.PROFILE || "smoke";
const BASE_URL = (__ENV.BASE_URL || "").replace(/\/+$/, "");
const API_KEY = __ENV.API_KEY || "";
const OTEL_TOKEN = __ENV.OTEL_TOKEN || "";
const RUN_ID = __ENV.RUN_ID || "";

if (!["smoke", "full", "local"].includes(PROFILE)) {
  throw new Error("PROFILE must be smoke, full or local");
}
if (!BASE_URL || !API_KEY || !OTEL_TOKEN || !RUN_ID) {
  throw new Error("BASE_URL, API_KEY, OTEL_TOKEN and RUN_ID are required (-e NAME=value)");
}

const manifest = JSON.parse(open("../data/manifest.json"));
const load = (kind) =>
  new SharedArray(kind, () =>
    Array.from({ length: manifest.count }, (_, i) => open(`../data/${kind}/${String(i).padStart(4, "0")}.json`)),
  );
const metricsBodies = load("metrics");
const otelBodies = load("otel");
const notesBodies = load("notes");

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const eventsPerBatch = sum(manifest.metrics_events) / manifest.count;
const recordsPerBatch = sum(manifest.otel.map((o) => o.records)) / manifest.count;

// Full-profile rates; requests per second (notes: per minute).
const FULL = {
  metrics: Math.ceil(EVENTS_PER_DAY / DAY_SECONDS / eventsPerBatch),
  otel: Math.ceil(OTEL_RECORDS_PER_DAY / DAY_SECONDS / recordsPerBatch),
  notes: Math.ceil(NOTES_PER_DAY / 1440 / NOTES_PER_REQUEST),
};
const scale = PROFILE === "full" ? 1 : 0.1;
const rate = (name) => Math.max(1, Math.ceil(FULL[name] * scale));

// Constant-rate segments joined by 1 second transitions: ramping-arrival-rate with flat stages keeps the exact
// arrival-rate scheduling and lets one scenario carry the spike, so the per-scenario thresholds stay simple.
function stages(base) {
  if (PROFILE !== "full") {
    return [{ target: base, duration: PROFILE === "smoke" ? "5m" : "10m" }];
  }
  const spike = base * SPIKE_FACTOR;
  return [
    { target: base, duration: "30m" },
    { target: spike, duration: "1s" },
    { target: spike, duration: "5m" },
    { target: base, duration: "1s" },
    { target: base, duration: "25m" },
  ];
}

function scenario(name, timeUnit) {
  const base = rate(name);
  return {
    executor: "ramping-arrival-rate",
    exec: name,
    startRate: base,
    timeUnit,
    stages: stages(base),
    preAllocatedVUs: Math.max(10, base * 4),
    maxVUs: Math.max(50, base * SPIKE_FACTOR * 8),
  };
}

const LIMITS = {
  "http_req_failed{scenario:metrics}": "rate<0.001",
  "http_req_failed{scenario:otel}": "rate<0.001",
  "http_req_failed{scenario:notes}": "rate<0.001",
  "http_req_duration{scenario:metrics}": "p(95)<1000",
  "http_req_duration{scenario:notes}": "p(95)<1000",
  "http_req_duration{scenario:otel}": "p(95)<500",
};
// local: the sub-metrics must exist for the summary but may not fail the run, so each gets a limit nothing exceeds.
const REPORT_ONLY = (key) => (key.startsWith("http_req_failed") ? "rate<=1" : "p(95)<3600000");
const thresholds = {};
for (const key of Object.keys(LIMITS)) {
  thresholds[key] = [PROFILE === "local" ? REPORT_ONLY(key) : LIMITS[key]];
}

export const options = {
  scenarios: {
    metrics: scenario("metrics", "1s"),
    otel: scenario("otel", "1s"),
    notes: scenario("notes", "1m"),
  },
  thresholds,
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
};

const eventsSent = new Counter("events_sent");
const otelRecordsSent = new Counter("otel_records_sent");
const notesSent = new Counter("notes_sent");
const metricsRequests = new Counter("metrics_requests");
const otelRequests = new Counter("otel_requests");
const notesRequests = new Counter("notes_requests");

// k6 fills the placeholders gen_batches.py leaves: __NOW__ (quoted, a nanosecond string) and __RUN_ID__.
function fill(body) {
  const nowNs = `${Date.now()}000000`;
  return body.split('"__NOW__"').join(`"${nowNs}"`).split("__RUN_ID__").join(RUN_ID);
}

function post(path, body, headers) {
  return http.post(`${BASE_URL}${path}`, body, { headers: Object.assign({ "Content-Type": "application/json" }, headers) });
}

export function metrics() {
  const i = exec.scenario.iterationInTest % manifest.count;
  const res = post("/worker/metrics/upload", metricsBodies[i], { "X-API-Key": API_KEY, "User-Agent": "git-ai/loadtest" });
  if (res.status === 200) {
    metricsRequests.add(1);
    eventsSent.add(manifest.metrics_events[i]);
  }
}

export function otel() {
  const i = exec.scenario.iterationInTest % manifest.count;
  const { kind, records } = manifest.otel[i];
  const res = post(`/v1/otlp/v1/${kind}`, fill(otelBodies[i]), { Authorization: `Bearer ${OTEL_TOKEN}` });
  if (res.status === 200) {
    otelRequests.add(1);
    otelRecordsSent.add(records);
  }
}

export function notes() {
  const i = exec.scenario.iterationInTest % manifest.count;
  const res = post("/worker/notes/upload", notesBodies[i], { "X-API-Key": API_KEY, "User-Agent": "git-ai/loadtest" });
  if (res.status === 200) {
    notesRequests.add(1);
    notesSent.add(manifest.notes_per_file);
  }
}

const count = (data, name) => (data.metrics[name] ? data.metrics[name].values.count : 0);

export function handleSummary(data) {
  const finished = new Date();
  const started = new Date(finished.getTime() - data.state.testRunDurationMs);
  const checks = Object.entries(LIMITS).map(([key, limit]) => {
    const m = data.metrics[key];
    const stat = key.startsWith("http_req_failed") ? "rate" : "p(95)";
    const value = m ? m.values[stat] : undefined;
    const bound = Number(limit.split("<")[1]);
    return { metric: key, limit, value, ok: value !== undefined && value < bound };
  });
  const summary = {
    run_id: RUN_ID,
    profile: PROFILE,
    started_at: started.toISOString(),
    finished_at: finished.toISOString(),
    events: count(data, "events_sent"),
    otel_records: count(data, "otel_records_sent"),
    notes: count(data, "notes_sent"),
    metrics_requests: count(data, "metrics_requests"),
    otel_requests: count(data, "otel_requests"),
    notes_requests: count(data, "notes_requests"),
    thresholds_enforced: PROFILE !== "local",
    checks,
  };
  const lines = checks.map((c) => `${c.ok ? "ok  " : "OVER"} ${c.metric} ${c.limit}: ${c.value}`);
  const text =
    `run ${RUN_ID} (${PROFILE}) ${summary.started_at} to ${summary.finished_at}\n` +
    `sent: ${summary.events} events in ${summary.metrics_requests} requests, ${summary.otel_records} OTel records in ` +
    `${summary.otel_requests} requests, ${summary.notes} notes in ${summary.notes_requests} requests\n` +
    `${lines.join("\n")}\n`;
  return { "/load/out/summary.json": JSON.stringify(summary, null, 2), stdout: text };
}
