import { AuthGate } from "@/components/AuthGate";
import { SessionPage } from "@/components/dashboard/SessionPage";

export default async function SessionTranscriptPage({
  params,
}: {
  params: Promise<{ slug: string; key: string }>;
}) {
  const { key } = await params;
  return (
    <AuthGate>
      <SessionPage sessionKey={decodeURIComponent(key)} />
    </AuthGate>
  );
}
