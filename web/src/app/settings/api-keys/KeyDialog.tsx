"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/Button";
import { CopyButton } from "@/components/CopyButton";
import styles from "./api-keys.module.css";

/** Shows a new key once. The key lives only in this component's props: never in storage, never logged. */
export function KeyDialog({ keyValue, onClose }: { keyValue: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  return (
    <dialog ref={ref} className={styles.dialog} aria-labelledby="key-dialog-title" onClose={onClose}>
      <h2 id="key-dialog-title">Your new key</h2>
      <p>This key is shown once. Copy it now: it cannot be shown again.</p>
      <p>
        <code className={styles.key}>{keyValue}</code>
      </p>
      <div className={styles.actions}>
        <CopyButton text={keyValue} label="Copy key" />
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </dialog>
  );
}
