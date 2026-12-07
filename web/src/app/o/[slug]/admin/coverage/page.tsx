import { AuthGate } from "@/components/AuthGate";
import { Coverage } from "@/components/admin/Coverage";

// ADM-013 (docs/tasks/T40-admin.md).
export default function CoveragePage() {
  return (
    <AuthGate requireAdmin>
      <Coverage />
    </AuthGate>
  );
}
