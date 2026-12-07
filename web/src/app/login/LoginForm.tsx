"use client";

import { useState, type SyntheticEvent } from "react";
import { EmailCodeForm } from "@/components/auth/EmailCodeForm";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { apiSend } from "@/lib/api";
import { safeReturnTo } from "@/lib/return-to";
import type { DiscoverResult, OrgRole, SessionInfo } from "@/lib/types";
import styles from "./login.module.css";

const DEV_AUTH = process.env.NEXT_PUBLIC_DEV_AUTH === "1";

const ERROR_TEXT: Record<string, string> = {
  state_invalid: "Your sign-in link expired. Try again.",
  account_disabled: "Your account is disabled. Contact an administrator.",
  // T10-q3: no membership and no allowed domain
  no_org: "Your address is not part of any organization here. Ask an administrator to add you.",
};
const GENERIC_ERROR = "Sign-in failed. Try again.";

function isRole(v: string): v is OrgRole {
  return v === "member" || v === "manager" || v === "admin";
}

function EmailFirst({ returnTo }: { returnTo: string }) {
  const [email, setEmail] = useState("");
  const [found, setFound] = useState<{ email: string; result: DiscoverResult } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const discover = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setFailed(false);
    const address = email.trim();
    apiSend<DiscoverResult>("POST", "/auth/discover", { email: address }).then(
      (result) => {
        setFound({ email: address, result });
        setBusy(false);
      },
      () => {
        setFailed(true);
        setBusy(false);
      },
    );
  };

  const result = found?.result;
  const provider = result?.methods.includes("oidc") === true ? (result.provider_id ?? null) : null;
  return (
    <>
      <form onSubmit={discover}>
        <Field
          label="Work email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setFound(null);
          }}
        />
        <Button type="submit" disabled={busy}>
          Continue
        </Button>
      </form>
      {failed ? <ErrorBanner>We could not look up that address. Try again.</ErrorBanner> : null}
      {found !== null && result !== undefined ? (
        <div className={styles.methods}>
          {provider === null ? null : (
            <Button
              onClick={() => {
                globalThis.location.assign(
                  `/auth/oidc/${encodeURIComponent(provider)}/login?login_hint=${encodeURIComponent(found.email)}&return_to=${encodeURIComponent(returnTo)}`,
                );
              }}
            >
              Sign in with {result.provider_name ?? "your identity provider"}
            </Button>
          )}
          {result.methods.includes("email_code") ? (
            <EmailCodeForm email={found.email} returnTo={returnTo} />
          ) : null}
          {result.methods.length === 0 ? (
            <p role="status">
              Signing in by emailed code is turned off here. Ask an administrator how to sign in.
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** Only with NEXT_PUBLIC_DEV_AUTH=1 (dev and test compose): `POST /auth/dev-login`, then `return_to`. */
function DevLogin({ returnTo }: { returnTo: string }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [teams, setTeams] = useState("");
  const [failed, setFailed] = useState(false);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setFailed(false);
    const names = teams
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t !== "");
    apiSend<SessionInfo>("POST", "/auth/dev-login", {
      email: email.trim(),
      role,
      ...(names.length > 0 ? { teams: names } : {}),
    }).then(
      () => {
        globalThis.location.assign(returnTo);
      },
      () => {
        setFailed(true);
      },
    );
  };

  return (
    <form onSubmit={submit} className={styles.dev}>
      <h2>Development sign-in</h2>
      <Field
        label="Dev email"
        type="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
      />
      <div className={styles.select}>
        <label htmlFor="dev-role">Dev role</label>
        <select
          id="dev-role"
          value={role}
          onChange={(e) => {
            const v = e.target.value;
            if (isRole(v)) {
              setRole(v);
            }
          }}
        >
          <option value="member">member</option>
          <option value="manager">manager</option>
          <option value="admin">admin</option>
        </select>
      </div>
      <Field
        label="Dev teams"
        hint="Comma-separated team names"
        value={teams}
        onChange={(e) => setTeams(e.target.value)}
      />
      <Button type="submit">Sign in as dev user</Button>
      {failed ? (
        <ErrorBanner>The dev sign-in was refused. Check the address and the role.</ErrorBanner>
      ) : null}
    </form>
  );
}

export function LoginForm({ error, returnTo }: { error: string | null; returnTo: string | null }) {
  const target = safeReturnTo(returnTo);
  return (
    <section className={styles.login}>
      <h1>Sign in</h1>
      {error === null ? null : <ErrorBanner>{ERROR_TEXT[error] ?? GENERIC_ERROR}</ErrorBanner>}
      <EmailFirst returnTo={target} />
      {DEV_AUTH ? <DevLogin returnTo={target} /> : null}
    </section>
  );
}
