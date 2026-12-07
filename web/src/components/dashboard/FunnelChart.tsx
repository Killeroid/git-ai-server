import type { ReactNode } from "react";
import type { FunnelResult } from "@/lib/metrics";
import { cx } from "./cx";
import { formatValue } from "./MetricTile";
import styles from "./dashboard.module.css";

function Stage({
  n,
  title,
  metricId,
  value,
  grey = false,
  fraction,
  children,
}: {
  n: number;
  title: string;
  metricId: string;
  value: string | null;
  grey?: boolean;
  fraction?: number | null;
  children?: ReactNode;
}) {
  return (
    <li className={cx(styles.stage, grey && styles.stageGrey)} data-testid={`funnel-stage-${String(n)}`}>
      <div className={styles.stageHead}>
        <strong>
          Stage {n}: {title}
        </strong>
        <span>
          {value ?? <span className={styles.nodata}>No data for this period</span>}{" "}
          <span className={styles.metricId}>{metricId}</span>
        </span>
      </div>
      {fraction === undefined || fraction === null ? null : (
        <div className={styles.bar} aria-hidden="true">
          <div
            className={styles.fill}
            style={{ width: `${String(Math.min(100, Math.max(0, fraction * 100)))}%` }}
          />
        </div>
      )}
      {children}
    </li>
  );
}

/**
 * The four funnel stages (DSH-016, FUN-010). Stage 1 is gross agent output: it counts the agent rewriting its own output,
 * so it is greyed and never called a rejection; the rejection stages are M10 (stage 0) and M14 (stage 3).
 */
export function FunnelChart({ funnel }: { funnel: FunnelResult }) {
  const pct = (v: number | null): string | null => (v === null ? null : formatValue(v, "percent"));
  return (
    <ol className={styles.funnel}>
      <Stage
        n={0}
        title="Edit acceptance"
        metricId="M10"
        value={pct(funnel.editAcceptance)}
        fraction={funnel.editAcceptance}
      >
        <p className={styles.note}>Accepted over accepted plus rejected edit decisions (Claude Code only).</p>
      </Stage>
      <Stage
        n={1}
        title="Gross agent output (churn), includes agent self-rewrites"
        metricId="M11"
        value={funnel.grossOutput === null ? null : `${formatValue(funnel.grossOutput, "number")} lines`}
        grey
      >
        <p className={styles.note}>
          Agent churn ratio (M12):{" "}
          {funnel.churnRatio === null
            ? "no data"
            : `${String(Number(funnel.churnRatio.toFixed(2)))} lines written per line committed`}
          . Not a measure of rejection.
        </p>
      </Stage>
      <Stage
        n={2}
        title="Committed unedited"
        metricId="M13"
        value={pct(funnel.committedUnedited)}
        fraction={funnel.committedUnedited}
      >
        <p className={styles.note} data-testid="m13-coverage">
          M13 coverage:{" "}
          {funnel.committedEventCoverage === null
            ? "unknown"
            : `${formatValue(funnel.committedEventCoverage, "percent")} of landed commits carry a Committed event`}
        </p>
      </Stage>
      <Stage
        n={3}
        title="Review rejection"
        metricId="M14"
        value={pct(funnel.reviewRejection)}
        fraction={funnel.reviewRejection}
      >
        <p className={styles.note}>
          AI lines that left a PR before landing, over the peak AI lines of the PR.
        </p>
      </Stage>
    </ol>
  );
}
