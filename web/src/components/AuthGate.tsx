"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { hasPlatformRole, isOrgAdmin, useSession } from "@/lib/session";
import type { PlatformRole } from "@/lib/types";
import { ErrorBanner } from "./ErrorBanner";

type Props = {
  children: ReactNode;
  /** Org admin of the current org, or a platform superuser with data access. */
  requireAdmin?: boolean;
  /** Holds one of these platform roles. */
  requirePlatform?: readonly PlatformRole[];
  /** For the pages a pending person may use (`/pending`, `/device`; 09 section 10 G35 item 7). */
  allowPending?: boolean;
};

/**
 * Renders the children only when there is a session (a missing one is sent to `/login` by `api.ts`). A pending person
 * is sent to `/pending` unless the page allows pending people (ORG-020).
 */
export function AuthGate({ children, requireAdmin = false, requirePlatform, allowPending = false }: Props) {
  const { session, loading, error } = useSession();
  const router = useRouter();
  const sendToPending = session?.pending === true && !allowPending;

  useEffect(() => {
    if (sendToPending) {
      router.replace("/pending");
    }
  }, [sendToPending, router]);

  if (loading) {
    return <p aria-busy="true">Loading…</p>;
  }
  if (error !== null) {
    return <ErrorBanner>{error}</ErrorBanner>;
  }
  if (session === null || sendToPending) {
    return <p aria-busy="true">Taking you to the right page…</p>;
  }
  if (requireAdmin && !isOrgAdmin(session)) {
    return <ErrorBanner>You need administrator access to open this page.</ErrorBanner>;
  }
  if (requirePlatform !== undefined && !hasPlatformRole(session, requirePlatform)) {
    return <ErrorBanner>You need platform access to open this page.</ErrorBanner>;
  }
  return <>{children}</>;
}
