import { AuthGate } from "@/components/AuthGate";
import { Settings } from "@/components/admin/Settings";

// ADM-002, PRV-002, PRV-009, RET-012, ADM-010 (docs/tasks/T40-admin.md).
export default function SettingsPage() {
  return (
    <AuthGate requireAdmin>
      <Settings />
    </AuthGate>
  );
}
