"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { AuthGate } from "@/components/AuthGate";
import { Button } from "@/components/Button";
import { signOut, useSession } from "@/lib/session";

function Waiting() {
  const { session } = useSession();
  const router = useRouter();
  const approved = session !== null && !session.pending;
  const home = session?.home_org_slug ?? session?.orgs[0]?.slug ?? null;

  useEffect(() => {
    if (approved) {
      router.replace(home === null ? "/" : `/o/${home}`);
    }
  }, [approved, home, router]);

  return (
    <section>
      <h1>Waiting for approval</h1>
      <p>Your request to join your organization is waiting for an administrator. You can close this page.</p>
      <p>Your uploads from git-ai are kept safely until the request is decided.</p>
      <Button
        variant="secondary"
        onClick={() => {
          void signOut();
        }}
      >
        Sign out
      </Button>
    </section>
  );
}

// ORG-020: the only page a pending person sees. Every other page sends them here (AuthGate).
export default function PendingPage() {
  return (
    <AuthGate allowPending>
      <Waiting />
    </AuthGate>
  );
}
