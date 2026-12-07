import { AuthGate } from "@/components/AuthGate";
import { Erasure } from "@/components/platform/Erasure";

// 09 section 10 G37 item 6 (docs/tasks/T47-platform-admin.md): superusers only.
export default function PlatformErasurePage() {
  return (
    <AuthGate requirePlatform={["superuser"]}>
      <Erasure />
    </AuthGate>
  );
}
