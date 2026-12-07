import { AuthGate } from "@/components/AuthGate";
import { SignIn } from "./SignIn";

// IDN-045, IDN-046: how people sign in to this organisation (the emailed-code switches).
export default function SignInPage() {
  return (
    <AuthGate requireAdmin>
      <SignIn />
    </AuthGate>
  );
}
