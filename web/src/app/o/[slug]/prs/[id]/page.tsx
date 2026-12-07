import { AuthGate } from "@/components/AuthGate";
import { PrPage } from "@/components/dashboard/PrPages";

export default async function PrDashboardPage({ params }: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = await params;
  return (
    <AuthGate>
      <PrPage slug={slug} id={id} />
    </AuthGate>
  );
}
