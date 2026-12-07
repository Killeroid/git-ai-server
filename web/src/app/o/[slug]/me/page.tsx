import { AuthGate } from "@/components/AuthGate";
import { MePage } from "@/components/dashboard/MePage";
import { GithubLinkPanel } from "@/components/GithubLinkPanel";

export default async function MyDataPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <AuthGate>
      <MePage slug={slug} />
      <GithubLinkPanel />
    </AuthGate>
  );
}
