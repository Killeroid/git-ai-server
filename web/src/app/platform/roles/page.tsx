import { AuthGate } from "@/components/AuthGate";
import { Roles } from "@/components/platform/Roles";

// ORG-009 (docs/tasks/T47-platform-admin.md): superusers only.
export default function PlatformRolesPage() {
  return (
    <AuthGate requirePlatform={["superuser"]}>
      <Roles />
    </AuthGate>
  );
}
