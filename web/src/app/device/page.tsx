import { AuthGate } from "@/components/AuthGate";
import { DeviceFlow } from "./DeviceFlow";

type Props = { searchParams: Promise<{ user_code?: string }> };

// IDN-014: approve or deny a `git-ai login` started in a terminal. A pending person may use this page (09 section 10
// G35 item 7: the CLI must still be able to log in), so the gate allows pending people.
export default async function DevicePage({ searchParams }: Props) {
  const { user_code } = await searchParams;
  return (
    <AuthGate allowPending>
      <DeviceFlow initialCode={user_code ?? null} />
    </AuthGate>
  );
}
