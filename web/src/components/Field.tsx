import { useId, type InputHTMLAttributes } from "react";
import styles from "./Field.module.css";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "id"> & { label: string; hint?: string };

/** A labelled input: every input in the app has a visible label. */
export function Field({ label, hint, className, ...rest }: Props) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className={[styles.input, className].filter(Boolean).join(" ")}
        aria-describedby={hint === undefined ? undefined : hintId}
        {...rest}
      />
      {hint === undefined ? null : (
        <span id={hintId} className={styles.hint}>
          {hint}
        </span>
      )}
    </div>
  );
}
