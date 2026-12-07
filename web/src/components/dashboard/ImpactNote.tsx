import { cx } from "./cx";
import styles from "./dashboard.module.css";

/** MET-045: the impact view states what it is not. */
export function ImpactNote() {
  return (
    <p className={cx(styles.note, styles.impact)} data-testid="impact-note">
      These figures show associations, not causes. AI-heavy work differs from other work in size and type;
      comparisons are matched where noted.
    </p>
  );
}
