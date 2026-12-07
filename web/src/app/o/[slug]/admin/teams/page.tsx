import { AuthGate } from "@/components/AuthGate";
import { Teams } from "@/components/admin/Teams";

// ADM-014, IDN-040, IDN-041 (docs/tasks/T40-admin.md).
export default function TeamsPage() {
  return (
    <AuthGate requireAdmin>
      <Teams />
    </AuthGate>
  );
}
