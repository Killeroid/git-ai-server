import { Suspense } from "react";
import { AuthGate } from "@/components/AuthGate";
import { TeamPage } from "@/components/dashboard/TeamPage";

export default async function TeamDashboardPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  return (
    <AuthGate>
      <Suspense fallback={<p aria-busy="true">Loading…</p>}>
        <TeamPage slug={slug} id={id} />
      </Suspense>
    </AuthGate>
  );
}
