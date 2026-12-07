import { AuthGate } from "@/components/AuthGate";
import { Install } from "./Install";

// IDN-021: the one-line install with a fresh single-use nonce, so the new machine is signed in without a browser round trip.
export default function InstallPage() {
  return (
    <AuthGate>
      <Install />
    </AuthGate>
  );
}
