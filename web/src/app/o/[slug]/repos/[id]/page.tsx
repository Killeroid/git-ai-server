import { AuthGate } from "@/components/AuthGate";
import { RepoPage } from "@/components/dashboard/RepoPages";

export default async function RepoDashboardPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  return (
    <AuthGate>
      <RepoPage slug={slug} id={id} />
    </AuthGate>
  );
}
