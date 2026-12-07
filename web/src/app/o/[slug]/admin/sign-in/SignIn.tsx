"use client";

import { useCallback, useEffect, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import styles from "@/components/admin/admin.module.css";
import { failure, useOnce } from "@/components/admin/common";
import { apiSend } from "@/lib/api";

// IDN-045, IDN-046, IDN-047: the org's email-code switches. There is no GET route in 09 section 4.2: an empty
// `PATCH /v1/admin/org` reads the state and changes nothing.
type State = { email_code_enabled: boolean; email_code_for_admins: boolean; email_configured: boolean };

export function SignIn() {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const once = useOnce();

  const load = useCallback(() => {
    apiSend<State>("PATCH", "/v1/admin/org", {}).then(setState, (err: unknown) => setError(failure(err)));
  }, []);
  useEffect(load, [load]);

  const change = (patch: Partial<Pick<State, "email_code_enabled" | "email_code_for_admins">>) => {
    once.run(async () => {
      try {
        setError(null);
        setState(await apiSend<State>("PATCH", "/v1/admin/org", patch));
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  return (
    <div>
      <h1>Sign-in methods</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {state === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <section>
          <h2>Emailed code</h2>
          <p className={styles.muted}>
            People type a six-digit code that is emailed to them. It works for 10 minutes and once. Use it for
            organisations that have no single sign-on.
          </p>
          {state.email_configured ? null : (
            <p className={styles.warn}>
              Email is not set up on this deployment, so emailed codes cannot be turned on. Ask a platform
              administrator to configure the mail relay.
            </p>
          )}
          <div className={styles.setting}>
            <label>
              <input
                type="checkbox"
                checked={state.email_code_enabled}
                disabled={once.busy || (!state.email_configured && !state.email_code_enabled)}
                onChange={(e) => change({ email_code_enabled: e.target.checked })}
              />{" "}
              Allow sign-in with an emailed code
            </label>
          </div>
          <div className={styles.setting}>
            <label>
              <input
                type="checkbox"
                checked={state.email_code_for_admins}
                disabled={once.busy || (!state.email_configured && !state.email_code_for_admins)}
                onChange={(e) => change({ email_code_for_admins: e.target.checked })}
              />{" "}
              Also allow administrators to sign in with an emailed code
            </label>
            <p className={styles.muted}>
              Off by default: an administrator who signs in with a code can be locked out of the organisation
              if their mailbox is taken over. People who hold a platform role may use codes only when every
              organisation they administer allows it.
            </p>
          </div>
        </section>
      )}
    </div>
  );
}
