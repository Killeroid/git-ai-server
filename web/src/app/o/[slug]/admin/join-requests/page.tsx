import { AuthGate } from "@/components/AuthGate";
import { JoinRequests } from "./JoinRequests";

// ORG-018, ORG-019: allowed email domains and the requests waiting for an administrator.
export default function JoinRequestsPage() {
  return (
    <AuthGate requireAdmin>
      <JoinRequests />
    </AuthGate>
  );
}
