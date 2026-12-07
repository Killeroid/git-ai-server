"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { ErrorBanner } from "./ErrorBanner";

function Notice() {
  const params = useSearchParams();
  const result = params.get("github");
  if (result === "linked") {
    return <p role="status">Your GitHub account is connected.</p>;
  }
  if (result === "error") {
    return (
      <ErrorBanner>
        {params.get("reason") === "conflict"
          ? "That GitHub account is already connected to another person. Ask an administrator to fix the link."
          : "GitHub did not confirm your account. Try again."}
      </ErrorBanner>
    );
  }
  return null;
}

/**
 * T27 follow-up: the result of the GitHub link callback (`/me?github=linked` or `?github=error&reason=github|conflict`)
 * and "Connect GitHub", a full navigation (the api answers with a redirect to GitHub), not a fetch. The `/me` page
 * of T37 renders this panel.
 */
export function GithubLinkPanel() {
  return (
    <section aria-label="GitHub">
      <Suspense fallback={null}>
        <Notice />
      </Suspense>
      <p>
        <a href="/v1/github/link/start">Connect GitHub</a>
      </p>
    </section>
  );
}
