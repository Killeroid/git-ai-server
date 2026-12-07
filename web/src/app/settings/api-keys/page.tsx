import { AuthGate } from "@/components/AuthGate";
import { ApiKeys } from "./ApiKeys";

// IDN-023 to IDN-026, IDN-039: personal keys for everyone, org keys for org admins.
export default function ApiKeysPage() {
  return (
    <AuthGate>
      <ApiKeys />
    </AuthGate>
  );
}
