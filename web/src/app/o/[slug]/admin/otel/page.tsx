import { AuthGate } from "@/components/AuthGate";
import { Otel } from "@/components/admin/Otel";

// ADM-009 (the page), OTL-014 (docs/tasks/T40-admin.md).
export default function OtelPage() {
  return (
    <AuthGate requireAdmin>
      <Otel />
    </AuthGate>
  );
}
