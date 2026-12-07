"use client";

import { ApiError, apiGet } from "@/lib/api";
import type { Transcript } from "@/lib/types";
import { ErrorBanner } from "../ErrorBanner";
import { cx } from "./cx";
import { describeEvent, type Block } from "./transcript";
import { useLoad } from "./useDashboard";
import styles from "./dashboard.module.css";

const LIMIT = 2000;

function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case "user":
      return (
        <li className={cx(styles.event, styles.eventUser)} data-kind="user">
          <strong>User</strong>
          <pre>{block.text}</pre>
        </li>
      );
    case "assistant":
      return (
        <li className={cx(styles.event, styles.eventAssistant)} data-kind="assistant">
          <strong>Assistant</strong>
          <pre>{block.text}</pre>
        </li>
      );
    case "tool_call":
      return (
        <li className={cx(styles.event, styles.eventTool)} data-kind="tool_call">
          <details>
            <summary>
              Tool call: {block.tool}
              {block.target === "" ? "" : ` ${block.target}`}
            </summary>
          </details>
        </li>
      );
    case "tool_result":
      return (
        <li className={cx(styles.event, styles.eventTool)} data-kind="tool_result">
          <details>
            <summary>Tool result</summary>
            <pre>{block.text}</pre>
          </details>
        </li>
      );
    case "other":
      return (
        <li className={styles.event} data-kind="other">
          <span className={styles.note}>Event</span>
          {block.text === "" ? null : <pre>{block.text}</pre>}
        </li>
      );
  }
}

/**
 * `/o/{slug}/sessions/{key}`: the transcript in order (DSH-021). The api answers 403 for anyone but the owner and the admins;
 * an event whose repository is on the prompt-exclusion list has `raw_json: null` and its content is not shown.
 */
export function SessionPage({ sessionKey }: { sessionKey: string }) {
  const state = useLoad(
    () =>
      apiGet<Transcript>(`/v1/sessions/${encodeURIComponent(sessionKey)}/transcript?limit=${String(LIMIT)}`),
    sessionKey,
  );
  if (state.status === "loading") {
    return <p aria-busy="true">Loading…</p>;
  }
  if (state.status === "error") {
    const e = state.error;
    if (e instanceof ApiError && e.status === 403) {
      return <ErrorBanner>Only the session owner and administrators can read this transcript.</ErrorBanner>;
    }
    return (
      <ErrorBanner>
        {e instanceof ApiError && e.status === 404
          ? "Session not found."
          : "The transcript could not be loaded."}
      </ErrorBanner>
    );
  }
  const t = state.data;
  return (
    <div className={styles.page}>
      <h1>Session transcript</h1>
      <p className={styles.note}>
        {t.agent}
        {t.repo_url === null ? "" : `, ${t.repo_url}`}
      </p>
      {t.events.length === 0 ? <p className={styles.note}>This session has no events.</p> : null}
      <ol className={styles.events}>
        {t.events.map((ev) =>
          ev.raw_json === null ? (
            <li key={ev.external_event_id} className={styles.event} data-kind="excluded">
              <span className={styles.note}>Content not stored for this repository</span>
            </li>
          ) : (
            describeEvent(ev.raw_json).map((b, i) => (
              <BlockView key={`${ev.external_event_id}-${String(i)}`} block={b} />
            ))
          ),
        )}
      </ol>
      {t.events.length >= LIMIT ? (
        <p className={styles.note}>Only the first {LIMIT} events are shown.</p>
      ) : null}
    </div>
  );
}
