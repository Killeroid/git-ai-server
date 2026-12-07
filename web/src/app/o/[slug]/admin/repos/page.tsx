import { AuthGate } from "@/components/AuthGate";
import { Repos } from "@/components/admin/Repos";

// ADM-004, ADM-007 (docs/tasks/T40-admin.md).
export default function ReposPage() {
  return (
    <AuthGate requireAdmin>
      <Repos />
    </AuthGate>
  );
}
