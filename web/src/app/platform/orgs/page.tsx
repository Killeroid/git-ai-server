import { AuthGate } from "@/components/AuthGate";
import { Orgs } from "@/components/platform/Orgs";

// ORG-001, ORG-013 (docs/tasks/T47-platform-admin.md).
export default function PlatformOrgsPage() {
  return (
    <AuthGate requirePlatform={["superuser", "operator"]}>
      <Orgs />
    </AuthGate>
  );
}
