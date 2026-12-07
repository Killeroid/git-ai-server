import { AuthGate } from "@/components/AuthGate";
import { Members } from "./Members";

// ORG-017: invites, CSV import and membership removal for org admins.
export default function MembersPage() {
  return (
    <AuthGate requireAdmin>
      <Members />
    </AuthGate>
  );
}
