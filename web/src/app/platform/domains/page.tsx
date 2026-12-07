import { AuthGate } from "@/components/AuthGate";
import { Domains } from "@/components/platform-domains/Domains";

// ORG-018, TS31 item 1: superusers and operators approve or reject the domains orgs claim.
export default function PlatformDomainsPage() {
  return (
    <AuthGate requirePlatform={["superuser", "operator"]}>
      <Domains />
    </AuthGate>
  );
}
