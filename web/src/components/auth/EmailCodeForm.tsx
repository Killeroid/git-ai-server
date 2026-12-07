"use client";

import { useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { ApiError, apiSend } from "@/lib/api";

// IDN-045: sign in with a code sent by email. `POST /auth/email-code/request` always answers 202 (the page never says
// whether the address is known); `POST /auth/email-code/verify` sets the session cookie, or answers 400 `code_invalid` for
// every failure. `/login` renders this when `POST /auth/discover` offers `email_code` (09 section 10 G35 item 4, G36 item 18).

type Step = "ask" | "code";

function messageOf(e: unknown): string {
  if (e instanceof ApiError && e.status === 429) {
    return "Too many attempts. Try again in an hour.";
  }
  if (e instanceof ApiError && e.code === "code_invalid") {
    return "That code did not work. Check it, or ask for a new one.";
  }
  return "Something went wrong. Try again.";
}

export function EmailCodeForm({ email, returnTo }: { email: string; returnTo: string }) {
  const [step, setStep] = useState<Step>("ask");
  const [code, setCode] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const ask = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setFailure(null);
    apiSend("POST", "/auth/email-code/request", { email }).then(
      () => {
        setStep("code");
        setBusy(false);
      },
      (err: unknown) => {
        setFailure(messageOf(err));
        setBusy(false);
      },
    );
  };

  const verify = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setFailure(null);
    apiSend("POST", "/auth/email-code/verify", { email, code: code.trim() }).then(
      () => {
        globalThis.location.assign(returnTo);
      },
      (err: unknown) => {
        setFailure(messageOf(err));
        setBusy(false);
      },
    );
  };

  return (
    <div data-testid="email-code-form" data-return-to={returnTo}>
      {step === "ask" ? (
        <form onSubmit={ask}>
          <p>We will email a sign-in code to {email}.</p>
          <Button type="submit" disabled={busy}>
            Email me a code
          </Button>
        </form>
      ) : (
        <form onSubmit={verify}>
          <p>If {email} can sign in with a code, one is on its way. It works for 10 minutes.</p>
          <Field
            label="Sign-in code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <Button type="submit" disabled={busy || code.trim().length !== 6}>
            Sign in
          </Button>{" "}
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setStep("ask");
              setCode("");
              setFailure(null);
            }}
          >
            Ask for a new code
          </Button>
        </form>
      )}
      {failure === null ? null : <ErrorBanner>{failure}</ErrorBanner>}
    </div>
  );
}
