import { AuthGate } from "@/components/AuthGate";
import { Audit } from "@/components/admin/Audit";

// ADM-012 (docs/tasks/T40-admin.md).
export default function AuditPage() {
  return (
    <AuthGate requireAdmin>
      <Audit />
    </AuthGate>
  );
}
