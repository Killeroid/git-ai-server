import { AuthGate } from "@/components/AuthGate";
import { PrList } from "@/components/dashboard/PrPages";

export default async function PrListPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <AuthGate>
      <PrList slug={slug} />
    </AuthGate>
  );
}
