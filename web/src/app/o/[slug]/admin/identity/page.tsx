import { AuthGate } from "@/components/AuthGate";
import { Identity } from "@/components/admin/Identity";

// ADM-005, ADM-006 (docs/tasks/T40-admin.md).
export default function IdentityPage() {
  return (
    <AuthGate requireAdmin>
      <Identity />
    </AuthGate>
  );
}
