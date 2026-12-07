import { AuthGate } from "@/components/AuthGate";
import { PlatformHome } from "@/components/platform/PlatformHome";

// ORG-012 (docs/tasks/T47-platform-admin.md). Every platform role may open the landing page; the overview table inside
// needs superuser or analyst with data access.
export default function PlatformPage() {
  return (
    <AuthGate requirePlatform={["superuser", "operator", "analyst"]}>
      <PlatformHome />
    </AuthGate>
  );
}
