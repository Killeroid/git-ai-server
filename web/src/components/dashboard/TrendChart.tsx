import { formatValue } from "./MetricTile";
import styles from "./dashboard.module.css";

export type TrendPoint = { week: string; ai: number; share: number | null; coverage: number | null };

const W = 600;
const H = 180;
const PAD = 28;

/**
 * M02 by week as bars with the weekly % AI (M01) as a line, and the weekly coverage (M03) in the data table underneath. No
 * chart library: the figure is inline SVG, and the table carries every value (colour is never the only signal).
 */
export function TrendChart({ points }: { points: TrendPoint[] }) {
  if (points.length === 0) {
    return <p className={styles.note}>No data for this period</p>;
  }
  const max = Math.max(1, ...points.map((p) => p.ai));
  const slot = (W - 2 * PAD) / points.length;
  const x = (i: number): number => PAD + slot * i + slot / 2;
  const line = points
    .flatMap((p, i) =>
      p.share === null ? [] : [`${x(i).toFixed(1)},${(H - PAD - p.share * (H - 2 * PAD)).toFixed(1)}`],
    )
    .join(" ");
  return (
    <figure style={{ margin: 0 }}>
      <svg
        className={styles.chart}
        viewBox={`0 0 ${String(W)} ${String(H)}`}
        role="img"
        aria-label="Landed AI lines by week and % AI"
      >
        <line className={styles.axis} x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} />
        {points.map((p, i) => {
          const h = (p.ai / max) * (H - 2 * PAD);
          return (
            <rect
              key={p.week}
              className={styles.barAi}
              x={x(i) - slot * 0.35}
              y={H - PAD - h}
              width={slot * 0.7}
              height={h}
            >
              <title>{`${p.week}: ${String(p.ai)} AI lines`}</title>
            </rect>
          );
        })}
        {line === "" ? null : <polyline className={styles.shareLine} points={line} />}
      </svg>
      <div className={styles.legend}>
        <span>
          <span className={styles.swatchAi} />
          Landed AI lines (M02)
        </span>
        <span>Line: % AI (M01), 0 to 100%</span>
      </div>
      <details>
        <summary>Show the weekly values</summary>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className={styles.srOnly}>Weekly landed AI lines, % AI and coverage</caption>
            <thead>
              <tr>
                <th scope="col">Week</th>
                <th scope="col">AI lines (M02)</th>
                <th scope="col">% AI (M01)</th>
                <th scope="col">Coverage (M03)</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.week}>
                  <td>{p.week.slice(0, 10)}</td>
                  <td>{formatValue(p.ai, "number")}</td>
                  <td>{p.share === null ? "No data" : formatValue(p.share, "percent")}</td>
                  <td>{p.coverage === null ? "Unknown" : formatValue(p.coverage, "percent")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
