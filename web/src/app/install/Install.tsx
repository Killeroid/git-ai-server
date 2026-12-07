"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { CopyButton } from "@/components/CopyButton";
import { ErrorBanner } from "@/components/ErrorBanner";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import { installCommand, isInsecureOrigin, releaseVersion, type InstallOs } from "@/lib/install";
import type { InstallNonce } from "@/lib/types";
import styles from "./install.module.css";

const OSES: readonly InstallOs[] = ["unix", "windows"];
const OS_LABEL: Record<InstallOs, string> = { unix: "macOS or Linux", windows: "Windows" };

export function Install() {
  const [os, setOs] = useState<InstallOs>("unix");
  const [version, setVersion] = useState<string | null>(null);
  const [nonce, setNonce] = useState<InstallNonce | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // GET /worker/releases (T20): the pinned version. When it cannot be read the command has no GIT_AI_RELEASE_TAG.
  useEffect(() => {
    apiGet<unknown>("/worker/releases").then(
      (body) => {
        setVersion(releaseVersion(body));
      },
      () => {
        setVersion(null);
      },
    );
  }, []);

  const generate = () => {
    setBusy(true);
    setError(null);
    apiSend<InstallNonce>("POST", "/v1/install-nonce").then(
      (n) => {
        setNonce(n);
        setBusy(false);
      },
      (e: unknown) => {
        setError(e instanceof ApiError ? e.message : "Could not create an install command. Try again.");
        setBusy(false);
      },
    );
  };

  const origin = globalThis.location.origin;
  const command = nonce === null ? null : installCommand(os, { origin, nonce: nonce.nonce, version });
  return (
    <section>
      <h1>Install git-ai</h1>
      <p>
        Run one command on your machine to install git-ai and sign it in to this server. The command contains
        a one-time key, so do not share it.
      </p>
      <Button disabled={busy} onClick={generate}>
        Generate install command
      </Button>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {nonce === null ? null : command === null ? (
        <ErrorBanner>
          The install command could not be built: the server address or the key has an unexpected format.
        </ErrorBanner>
      ) : (
        <>
          <fieldset className={styles.os}>
            <legend>Your system</legend>
            {OSES.map((o) => (
              <label key={o}>
                <input type="radio" name="os" checked={os === o} onChange={() => setOs(o)} />
                {OS_LABEL[o]}
              </label>
            ))}
          </fieldset>
          {isInsecureOrigin(origin) ? (
            <ErrorBanner>
              This page is served over http. git-ai only signs in over HTTPS, so the command will not work
              until the server is reached through an https address.
            </ErrorBanner>
          ) : null}
          <pre className={styles.command} data-testid="install-command">
            {command}
          </pre>
          <p>
            <CopyButton text={command} />
          </p>
          <p>This command is valid for 1 hour, single use.</p>
        </>
      )}
      <p>Or run `git-ai login` after installing.</p>
    </section>
  );
}
