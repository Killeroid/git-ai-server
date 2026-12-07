import { AuthGate } from "@/components/AuthGate";
import { Providers } from "@/components/platform/Providers";

// IDN-042 (docs/tasks/T47-platform-admin.md).
export default function PlatformProvidersPage() {
  return (
    <AuthGate requirePlatform={["superuser", "operator"]}>
      <Providers />
    </AuthGate>
  );
}
