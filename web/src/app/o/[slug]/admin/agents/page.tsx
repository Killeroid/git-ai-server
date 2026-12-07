import { AuthGate } from "@/components/AuthGate";
import { Agents } from "@/components/admin/Agents";

// ADM-003 (docs/tasks/T40-admin.md).
export default function AgentsPage() {
  return (
    <AuthGate requireAdmin>
      <Agents />
    </AuthGate>
  );
}
