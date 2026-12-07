"use client";

import { useState } from "react";
import { Button } from "./Button";

/** Copies `text` to the clipboard. The text is never stored or logged. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => {
        setState("copied");
      },
      () => {
        setState("failed");
      },
    );
  };
  return (
    <>
      <Button variant="secondary" onClick={copy}>
        {label}
      </Button>
      <span role="status" aria-live="polite">
        {state === "copied"
          ? " Copied"
          : state === "failed"
            ? " Copy failed: select the text and copy it"
            : ""}
      </span>
    </>
  );
}
