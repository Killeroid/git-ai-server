import { AuthGate } from "@/components/AuthGate";
import { HealthPage } from "@/components/platform/Health";

// ORG-012 (docs/tasks/T47-platform-admin.md) for every platform role.
export default function PlatformHealthPage() {
  return (
    <AuthGate requirePlatform={["superuser", "operator", "analyst"]}>
      <HealthPage />
    </AuthGate>
  );
}
