"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ApiError } from "@/lib/api";
import { browserNowMs } from "@/lib/clock";
import { defaultRange, lowCoverageThreshold, parseRange, type Range } from "@/lib/metrics";
import { ErrorBanner } from "../ErrorBanner";
import styles from "./dashboard.module.css";

export type Loaded<T> =
  { status: "loading" } | { status: "ok"; data: T } | { status: "error"; error: unknown };

/** Runs `load` again whenever `key` changes; a stale answer is dropped. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    load().then(
      (data) => {
        if (!cancelled) {
          setState({ status: "ok", data });
        }
      },
      (error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", error });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
  return state;
}

/** What replaces a widget that could not load: the api's per-person refusal is a notice, not an error (never a crash). */
export function Failure({ error }: { error: unknown }) {
  if (error instanceof ApiError && error.code === "per_person_disabled") {
    return <p className={styles.note}>Per-person data is turned off for this organisation</p>;
  }
  return (
    <ErrorBanner>
      {error instanceof ApiError ? error.message : "This section could not be loaded."}
    </ErrorBanner>
  );
}

/** The loaded value in `render`, "Loading…" meanwhile, and the failure notice instead of the widget on an error. */
export function Show<T>({ state, children }: { state: Loaded<T>; children: (data: T) => ReactNode }) {
  if (state.status === "loading") {
    return <p aria-busy="true">Loading…</p>;
  }
  if (state.status === "error") {
    return <Failure error={state.error} />;
  }
  return <>{children(state.data)}</>;
}

/** `low_coverage_threshold` from `/v1/me`, read once; 0.8 while loading or when `/v1/me` fails (MET-015). */
export function useThreshold(): number {
  const [threshold, setThreshold] = useState(0.8);
  useEffect(() => {
    let cancelled = false;
    lowCoverageThreshold().then(
      (t) => {
        if (!cancelled) {
          setThreshold(t);
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return threshold;
}

const STORAGE_KEY = "gitai.dashboard.range";

/** The chosen date range: the only thing kept in localStorage (a missing or blocked store gives the default). */
export function useRange(): [Range, (r: Range) => void] {
  const [range, setRange] = useState<Range>(() => defaultRange(browserNowMs()));
  useEffect(() => {
    try {
      const stored = parseRange(globalThis.localStorage.getItem(STORAGE_KEY));
      if (stored !== null) {
        setRange(stored);
      }
    } catch {
      // storage is blocked: keep the default
    }
  }, []);
  const choose = (next: Range): void => {
    setRange(next);
    try {
      globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // not saved: the range still applies to this page
    }
  };
  return [range, choose];
}

export function RangePicker({ range, onChange }: { range: Range; onChange: (r: Range) => void }) {
  return (
    <div className={styles.controls}>
      <label>
        From
        <input
          type="date"
          value={range.from}
          max={range.to}
          onChange={(e) => {
            if (e.target.value !== "") {
              onChange({ from: e.target.value, to: range.to });
            }
          }}
        />
      </label>
      <label>
        To
        <input
          type="date"
          value={range.to}
          min={range.from}
          onChange={(e) => {
            if (e.target.value !== "") {
              onChange({ from: range.from, to: e.target.value });
            }
          }}
        />
      </label>
    </div>
  );
}
