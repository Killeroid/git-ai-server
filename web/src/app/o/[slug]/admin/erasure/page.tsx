import { AuthGate } from "@/components/AuthGate";
import { Erasure } from "./Erasure";

// ADM-016, RET-005, RET-006, RET-012: leaver processing and person erasure for org admins.
export default function ErasurePage() {
  return (
    <AuthGate requireAdmin>
      <Erasure />
    </AuthGate>
  );
}
