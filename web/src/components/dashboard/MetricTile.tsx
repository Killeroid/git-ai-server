import type { ReactNode } from "react";
import { DEFINITIONS } from "@/lib/metrics";
import { CoverageBadge } from "./CoverageBadge";
import styles from "./dashboard.module.css";

export type MetricFormat = "percent" | "number" | "hours" | "currency";

/** One decimal, trailing zero dropped: 0.4263 is "42.6%", 0.3 is "30%". */
export function formatValue(value: number, format: MetricFormat, currency = "USD"): string {
  switch (format) {
    case "percent":
      return `${String(Number((value * 100).toFixed(1)))}%`;
    case "hours":
      return `${String(Number(value.toFixed(1)))} h`;
    case "currency":
      return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(value);
    case "number":
      return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
  }
}

type Props = {
  label: ReactNode;
  value: number | null;
  format: MetricFormat;
  /** A metric id of docs/07-metrics.md: shown small, with its definition as the tooltip (MET-001). */
  metricId?: string;
  /** Overrides the test id (a tile without a metric id has none to name it by). */
  testId?: string;
  /** The coverage (M03) of the same scope and period; a % AI tile always passes it (MET-014). */
  coverage?: number | null;
  threshold?: number;
  currency?: string;
  help?: string;
  /** What a null value reads instead of "No data for this period" (CST-005: "Seat prices not configured"). */
  empty?: string;
  children?: ReactNode;
};

export function MetricTile({
  label,
  value,
  format,
  metricId,
  testId,
  coverage,
  threshold = 0.8,
  currency,
  help,
  empty = "No data for this period",
  children,
}: Props) {
  return (
    <div className={styles.tile} data-testid={testId ?? `tile-${metricId ?? "plain"}`}>
      <div className={styles.label}>{label}</div>
      <div className={styles.value}>
        {value === null ? (
          <span className={styles.nodata}>{empty}</span>
        ) : (
          formatValue(value, format, currency)
        )}
      </div>
      <div className={styles.meta}>
        {metricId === undefined ? null : (
          <abbr className={styles.metricId} title={DEFINITIONS[metricId] ?? metricId} tabIndex={0}>
            {metricId}
          </abbr>
        )}
        {coverage === undefined ? null : <CoverageBadge coverage={coverage} threshold={threshold} />}
      </div>
      {help === undefined ? null : <p className={styles.note}>{help}</p>}
      {children}
    </div>
  );
}
