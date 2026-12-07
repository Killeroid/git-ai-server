"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import type { DeviceInfo } from "@/lib/types";
import styles from "./device.module.css";

type Lookup =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "found"; info: DeviceInfo }
  | { kind: "not_found" }
  | { kind: "rate_limited" }
  | { kind: "failed" };

const normalize = (code: string): string => code.trim().toUpperCase();

function messageFor(e: unknown): Lookup {
  if (e instanceof ApiError && e.status === 404) {
    return { kind: "not_found" };
  }
  if (e instanceof ApiError && e.code === "rate_limited") {
    return { kind: "rate_limited" };
  }
  return { kind: "failed" };
}

export function DeviceFlow({ initialCode }: { initialCode: string | null }) {
  const [code, setCode] = useState<string | null>(initialCode === null ? null : normalize(initialCode));
  const [typed, setTyped] = useState("");
  const [lookup, setLookup] = useState<Lookup>(initialCode === null ? { kind: "none" } : { kind: "loading" });
  const [busy, setBusy] = useState(false);

  const find = useCallback((userCode: string) => {
    setLookup({ kind: "loading" });
    apiGet<DeviceInfo>(`/v1/device/${encodeURIComponent(userCode)}`).then(
      (info) => {
        setLookup({ kind: "found", info });
      },
      (e: unknown) => {
        setLookup(messageFor(e));
      },
    );
  }, []);

  useEffect(() => {
    if (code !== null) {
      find(code);
    }
  }, [code, find]);

  const decide = (action: "approve" | "deny") => {
    if (lookup.kind !== "found") {
      return;
    }
    const { info } = lookup;
    setBusy(true);
    apiSend<undefined>("POST", `/v1/device/${encodeURIComponent(info.user_code)}/${action}`).then(
      () => {
        setLookup({ kind: "found", info: { ...info, status: action === "approve" ? "approved" : "denied" } });
        setBusy(false);
      },
      (e: unknown) => {
        // 409: the code was decided in the meantime; look it up again to show what happened
        if (e instanceof ApiError && e.status === 409) {
          find(info.user_code);
        } else {
          setLookup(messageFor(e));
        }
        setBusy(false);
      },
    );
  };

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setCode(normalize(typed));
  };

  return (
    <section>
      <h1>Approve sign-in</h1>
      {lookup.kind === "none" ? (
        <form onSubmit={submit}>
          <Field
            label="Code from your terminal"
            hint="Format XXXX-XXXX"
            required
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <Button type="submit">Continue</Button>
        </form>
      ) : null}
      {lookup.kind === "loading" ? <p aria-busy="true">Looking up the code…</p> : null}
      {lookup.kind === "found" ? (
        <>
          <p className={styles.code} data-testid="user-code">
            {lookup.info.user_code}
          </p>
          {lookup.info.status === "pending" ? (
            <>
              <p>Approve sign-in for git-ai on your machine?</p>
              <p>Approve only a sign-in you started yourself by running `git-ai login` in your terminal.</p>
              <div className={styles.actions}>
                <Button disabled={busy} onClick={() => decide("approve")}>
                  Approve
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => decide("deny")}>
                  Deny
                </Button>
              </div>
            </>
          ) : null}
          {lookup.info.status === "approved" ? (
            <p role="status">Approved. You can return to your terminal.</p>
          ) : null}
          {lookup.info.status === "denied" ? (
            <p role="status">This sign-in was denied. Run `git-ai login` again if that was a mistake.</p>
          ) : null}
        </>
      ) : null}
      {lookup.kind === "not_found" ? (
        <ErrorBanner>That code wasn&apos;t found or has expired. Run `git-ai login` again.</ErrorBanner>
      ) : null}
      {lookup.kind === "rate_limited" ? (
        <ErrorBanner>
          Too many wrong codes. Wait 15 minutes, then try again with the code shown in your terminal.
        </ErrorBanner>
      ) : null}
      {lookup.kind === "failed" ? (
        <ErrorBanner>Something went wrong. Reload the page to try again.</ErrorBanner>
      ) : null}
    </section>
  );
}
