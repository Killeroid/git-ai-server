import { AuthGate } from "@/components/AuthGate";
import { Settings } from "@/components/platform/Settings";

// ORG-011 (docs/tasks/T47-platform-admin.md).
export default function PlatformSettingsPage() {
  return (
    <AuthGate requirePlatform={["superuser", "operator"]}>
      <Settings />
    </AuthGate>
  );
}
