import { AuthGate } from "@/components/AuthGate";
import { ReposList } from "@/components/dashboard/RepoPages";

export default async function ReposPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <AuthGate>
      <h1>Repositories</h1>
      <ReposList slug={slug} />
    </AuthGate>
  );
}
