"use client";

import { useParams } from "next/navigation";
import type { ReactNode } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { OrgSwitcher } from "@/components/OrgSwitcher";
import { PersonAccessDialog } from "@/components/PersonAccessDialog";
import { useSession } from "@/lib/session";

/**
 * Every page under `/o/{slug}/`. `api.ts` takes the org for its `X-Gitai-Org` header from this path (09 section 10
 * G34 item 5); this layout shows the org switcher and the notice for an org the person may not open.
 */
export default function OrgLayout({ children }: { children: ReactNode }) {
  const { slug } = useParams<{ slug: string }>();
  const { session, orgForbidden } = useSession();

  if (session !== null && !session.pending && orgForbidden) {
    return (
      <>
        <ErrorBanner>You do not have access to this organization.</ErrorBanner>
        {session.orgs.length > 0 ? (
          <OrgSwitcher orgs={session.orgs} current={session.home_org_slug ?? session.orgs[0]?.slug ?? ""} />
        ) : null}
      </>
    );
  }
  return (
    <>
      {session !== null && !session.pending && session.orgs.length > 0 ? (
        <OrgSwitcher orgs={session.orgs} current={slug} />
      ) : null}
      <PersonAccessDialog />
      {children}
    </>
  );
}
