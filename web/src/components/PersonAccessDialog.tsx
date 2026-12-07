"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { ApiError, apiSend, setPersonAccessPrompt } from "@/lib/api";
import styles from "./PersonAccessDialog.module.css";

const MIN_REASON = 10;
const MAX_REASON = 500;
const DURATIONS = [15, 30, 60, 120, 240, 480];

const label = (minutes: number): string =>
  minutes < 60 ? `${String(minutes)} minutes` : `${String(minutes / 60)} hour${minutes === 60 ? "" : "s"}`;

/**
 * PRV2: an admin reading person-level data must state a reason first. `api.ts` calls the prompt registered here when a
 * request answers 403 `person_access_reason_required`; the dialog opens an access window for the caller
 * (`POST /v1/admin/person-access`) and resolves true, after which the request is retried. Cancel resolves false.
 */
export function PersonAccessDialog() {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // every request that hit the 403 while the dialog is open waits on the same answer
  const waiting = useRef<{ promise: Promise<boolean>; settle: (ok: boolean) => void } | null>(null);

  useEffect(() => {
    setPersonAccessPrompt(() => {
      if (waiting.current === null) {
        let settle: (ok: boolean) => void = () => undefined;
        const promise = new Promise<boolean>((resolve) => {
          settle = resolve;
        });
        waiting.current = { promise, settle };
        setOpen(true);
      }
      return waiting.current.promise;
    });
    return () => setPersonAccessPrompt(null);
  }, []);

  const finish = (ok: boolean) => {
    waiting.current?.settle(ok);
    waiting.current = null;
    setOpen(false);
    setReason("");
    setError(null);
    setBusy(false);
  };

  const submit = () => {
    setBusy(true);
    setError(null);
    apiSend("POST", "/v1/admin/person-access", { reason: reason.trim(), duration_minutes: minutes }).then(
      () => finish(true),
      (e: unknown) => {
        setBusy(false);
        setError(e instanceof ApiError ? e.message : "The access window could not be opened.");
      },
    );
  };

  if (!open) {
    return null;
  }
  return (
    <div className={styles.overlay}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Reason for reading person-level data"
        className={styles.dialog}
      >
        <strong>Why do you need person-level data?</strong>
        <p>
          Your reason and the access window are recorded in the audit log. The window covers everyone in the
          organisation and ends on its own.
        </p>
        {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
        <Field
          label="Reason"
          value={reason}
          maxLength={MAX_REASON}
          hint={`${String(MIN_REASON)} to ${String(MAX_REASON)} characters`}
          onChange={(e) => setReason(e.target.value)}
          autoComplete="off"
        />
        <div>
          <label htmlFor="person-access-minutes">Access window</label>{" "}
          <select
            id="person-access-minutes"
            value={minutes}
            onChange={(e) => setMinutes(Number(e.target.value))}
          >
            {DURATIONS.map((d) => (
              <option key={d} value={d}>
                {label(d)}
              </option>
            ))}
          </select>
        </div>
        <div className={styles.actions}>
          <Button disabled={busy || reason.trim().length < MIN_REASON} onClick={submit}>
            Open access window
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => finish(false)}>
            Cancel
          </Button>
        </div>
      </div>
    </div>
  );
}
