import { cx } from "./cx";
import styles from "./dashboard.module.css";

/** M03 beside every % AI figure; "Low coverage" below the org's threshold (MET-014, MET-015). The words, not the colour, carry it. */
export function CoverageBadge({ coverage, threshold }: { coverage: number | null; threshold: number }) {
  if (coverage === null) {
    return <span className={styles.badge}>Coverage unknown</span>;
  }
  return (
    <>
      <span className={styles.badge} data-testid="coverage">
        Coverage {String(Math.round(coverage * 100))}%
      </span>
      {coverage < threshold ? (
        <span className={cx(styles.badge, styles.low)} data-testid="low-coverage">
          Low coverage
        </span>
      ) : null}
    </>
  );
}
