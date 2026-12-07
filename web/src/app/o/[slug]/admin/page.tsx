import { AuthGate } from "@/components/AuthGate";
import { AdminHome } from "@/components/admin/AdminHome";

// ADM-016: the admin home (docs/tasks/T40-admin.md).
export default function AdminHomePage() {
  return (
    <AuthGate requireAdmin>
      <AdminHome />
    </AuthGate>
  );
}
