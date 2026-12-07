"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { CopyButton } from "@/components/CopyButton";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import { hasPlatformRole, useSession } from "@/lib/session";
import styles from "./admin.module.css";
import { failure, useOnce } from "./common";

// ADM-009 (partly), OTL-009, OTL-014: the sources table and the onboarding form. The routes are T47's platform routes
// (`GET /v1/platform/otel-sources`, `POST /v1/platform/otel-sources/{service_name}/onboard`, 09 section 10 G36 item 12).
type AllowList = {
  resource: string[];
  metrics: string[];
  logs: string[];
  traces: string[];
  keep_log_body: boolean;
};
type Source = {
  service_name: string;
  status: "pending" | "onboarded";
  first_seen_at: string;
  onboarded_at: string | null;
  replayed_at: string | null;
  allow_list: unknown;
  person_attribute: string | null;
  cost_source: string | null;
};
type Onboarded = Source & { collector_snippet: string };
type CostSource = "otel" | "gitai_token_usage";
const SIGNALS = ["resource", "metrics", "logs", "traces"] as const;
type Signal = (typeof SIGNALS)[number];

/** Claude Code's allow-list (`deploy/otel-collector/allowlist.json`), the starting point of the form. */
const CLAUDE_CODE: Omit<AllowList, "keep_log_body"> = {
  resource: ["service.name", "service.version", "gitai.org_id"],
  metrics: [
    "session.id",
    "user.email",
    "model",
    "type",
    "tool_name",
    "decision",
    "source",
    "language",
    "effort",
    "query_source",
    "start_type",
    "speed",
    "gitai.auth.subject",
  ],
  logs: [
    "event.name",
    "event.timestamp",
    "event.sequence",
    "session.id",
    "prompt.id",
    "request_id",
    "tool_use_id",
    "user.email",
    "model",
    "status_code",
    "error",
    "attempt",
    "duration_ms",
    "cost_usd",
    "cost_usd_micros",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "cache_creation_1h_tokens",
    "cache_creation_5m_tokens",
    "ttft_ms",
    "effort",
    "query_source",
    "speed",
    "tool_name",
    "success",
    "decision",
    "source",
    "decision_source",
    "decision_type",
    "tool_input_size_bytes",
    "tool_result_size_bytes",
    "gitai.auth.subject",
  ],
  traces: ["session.id", "span.type", "model", "tool_name", "success", "stop_reason", "gitai.auth.subject"],
};

/**
 * Attribute names that can carry content are never allowed (OTL-009, ADM-009). The opaque ids and size fields of the
 * shipped Claude Code allow-list are exempt (09 section 10.8 TS28 item 2); the server (T47) is authoritative.
 */
const CONTENT_WORDS = ["prompt", "response", "tool_input", "tool_output", "tool_content", "raw_body", "body"];
const OPAQUE_IDS = new Set([
  "prompt.id",
  "request_id",
  "tool_use_id",
  "event.sequence",
  "tool_input_size_bytes",
  "tool_result_size_bytes",
]);
const isContent = (name: string): boolean =>
  !OPAQUE_IDS.has(name) && CONTENT_WORDS.some((w) => name.toLowerCase().includes(w));
const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

const PREFILL: Record<Signal, string> = {
  resource: CLAUDE_CODE.resource.join("\n"),
  metrics: CLAUDE_CODE.metrics.join("\n"),
  logs: CLAUDE_CODE.logs.join("\n"),
  traces: CLAUDE_CODE.traces.join("\n"),
};

function Onboard({
  source,
  onDone,
  onError,
}: {
  source: Source;
  onDone: (result: Onboarded) => void;
  onError: (m: string) => void;
}) {
  const [text, setText] = useState<Record<Signal, string>>(PREFILL);
  const [personAttribute, setPersonAttribute] = useState(source.person_attribute ?? "user.email");
  const [costSource, setCostSource] = useState<CostSource>(
    source.cost_source === "gitai_token_usage" ? "gitai_token_usage" : "otel",
  );
  const once = useOnce();

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    const allow_list: AllowList = {
      resource: lines(text.resource),
      metrics: lines(text.metrics),
      logs: lines(text.logs),
      traces: lines(text.traces),
      keep_log_body: false,
    };
    const blocked = SIGNALS.flatMap((s) => allow_list[s].filter(isContent));
    if (blocked.length > 0) {
      onError(`These attributes can carry content and are never allowed: ${blocked.join(", ")}.`);
      return;
    }
    once.run(async () => {
      try {
        onDone(
          await apiSend<Onboarded>(
            "POST",
            `/v1/platform/otel-sources/${encodeURIComponent(source.service_name)}/onboard`,
            { allow_list, person_attribute: personAttribute.trim(), cost_source: costSource },
          ),
        );
      } catch (err) {
        onError(failure(err));
      }
    });
  };

  return (
    <form onSubmit={submit} className={styles.form} aria-label={`Onboard ${source.service_name}`}>
      <h2>Onboard {source.service_name}</h2>
      <p className={styles.muted}>
        One attribute per line. Only these attributes are kept; everything else is dropped by the collector.
        Prompts, responses, tool input and output, raw bodies and log bodies are never allowed.
      </p>
      {SIGNALS.map((s) => (
        <div key={s} className={styles.form}>
          <label htmlFor={`allow-${s}`}>Allowed {s} attributes</label>
          <textarea
            id={`allow-${s}`}
            className={styles.textarea}
            rows={s === "logs" ? 10 : 5}
            value={text[s]}
            onChange={(e) => setText({ ...text, [s]: e.target.value })}
          />
        </div>
      ))}
      <Field
        label="Person attribute"
        hint="The attribute that holds the person's email"
        value={personAttribute}
        onChange={(e) => setPersonAttribute(e.target.value)}
        autoComplete="off"
      />
      <label htmlFor="cost-source">Cost source</label>
      <select
        id="cost-source"
        className={styles.select}
        value={costSource}
        onChange={(e) => setCostSource(e.target.value === "gitai_token_usage" ? "gitai_token_usage" : "otel")}
      >
        <option value="otel">The OTel data of this tool</option>
        <option value="gitai_token_usage">git-ai token usage events</option>
      </select>
      <div className={styles.actions}>
        <Button type="submit" disabled={once.busy}>
          Onboard source
        </Button>
      </div>
    </form>
  );
}

export function Otel() {
  const { session } = useSession();
  const platform = session !== null && hasPlatformRole(session, ["superuser", "operator"]);
  const [items, setItems] = useState<Source[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<Source | null>(null);
  const [result, setResult] = useState<Onboarded | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: Source[] }>("/v1/platform/otel-sources")).items);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    if (platform) {
      void load();
    }
  }, [platform, load]);

  if (session !== null && !platform) {
    return (
      <div>
        <h1>OTel sources</h1>
        <p>
          OTel sources are managed by platform administrators. Ask one to onboard a tool for this deployment.
        </p>
      </div>
    );
  }

  return (
    <div>
      <h1>OTel sources</h1>
      <p>
        Tools that send OpenTelemetry are quarantined until a platform administrator onboards them with an
        allow-list. Onboarding also queues a replay of the quarantined data, and gives the routing snippet the
        operator adds to the collector configuration.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : items.length === 0 ? (
        <p>No sources yet.</p>
      ) : (
        <Table
          caption="OTel sources"
          head={["Service", "Status", "First seen", "Onboarded", "Person attribute", "Cost source", ""]}
        >
          {items.map((s) => (
            <tr key={s.service_name}>
              <td>{s.service_name}</td>
              <td>{s.status}</td>
              <td>{s.first_seen_at.slice(0, 10)}</td>
              <td>{s.onboarded_at === null ? "–" : s.onboarded_at.slice(0, 10)}</td>
              <td>{s.person_attribute ?? "–"}</td>
              <td>{s.cost_source ?? "–"}</td>
              <td>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setChoosing(s);
                    setResult(null);
                  }}
                >
                  {s.status === "onboarded" ? `Edit ${s.service_name}` : `Onboard ${s.service_name}`}
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {choosing === null || result !== null ? null : (
        <Onboard
          key={choosing.service_name}
          source={choosing}
          onError={setError}
          onDone={(r) => {
            setError(null);
            setResult(r);
            setChoosing(null);
            void load();
          }}
        />
      )}
      {result === null ? null : (
        <section>
          <h2>Collector snippet for {result.service_name}</h2>
          <p>
            {result.service_name} is onboarded and its quarantined data is queued for replay. Add this to the
            collector configuration (deployed config; it is not edited from here).
          </p>
          <pre className={styles.mono}>{result.collector_snippet}</pre>
          <CopyButton text={result.collector_snippet} label="Copy snippet" />
        </section>
      )}
    </div>
  );
}
