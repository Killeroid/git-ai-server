import { Suspense } from "react";
import { AuthGate } from "@/components/AuthGate";
import { Overview } from "@/components/dashboard/Overview";

export default async function OrgOverviewPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <AuthGate>
      <h1>Overview</h1>
      <Suspense fallback={<p aria-busy="true">Loading…</p>}>
        <Overview slug={slug} mode="org" />
      </Suspense>
    </AuthGate>
  );
}
