"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useSession } from "@/lib/session";
import { ErrorBanner } from "./ErrorBanner";

/**
 * `/` and `/me` (ORG-015, IDN-036): send the person to their home org, `/o/{home}{suffix}{search}`; a pending person
 * goes to `/pending`, a person without an org but with a platform role to `/platform`. A missing session is sent to
 * `/login?return_to=<this path>` by `api.ts`. `search` (with its `?`) keeps the query, for example `?github=linked`.
 */
export function HomeRedirect({ suffix, search }: { suffix: string; search: string }) {
  const { session, loading, error } = useSession();
  const router = useRouter();

  const slug = session === null ? null : (session.home_org_slug ?? session.orgs[0]?.slug ?? null);
  const target =
    session === null
      ? null
      : session.pending
        ? "/pending"
        : slug !== null
          ? `/o/${slug}${suffix}${search}`
          : session.platform_roles.length > 0
            ? "/platform"
            : null;

  useEffect(() => {
    if (target !== null) {
      router.replace(target);
    }
  }, [target, router]);

  if (error !== null) {
    return <ErrorBanner>{error}</ErrorBanner>;
  }
  if (!loading && session !== null && target === null) {
    return <p>You are not a member of any organization yet. Ask an administrator to add you.</p>;
  }
  return <p aria-busy="true">Taking you to your organization…</p>;
}
