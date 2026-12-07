import { AuthGate } from "@/components/AuthGate";
import { Budgets } from "./Budgets";

// CST-011, MET-052: monthly API-equivalent budgets for the org, a team or a person, and spend against them.
export default function BudgetsPage() {
  return (
    <AuthGate requireAdmin>
      <Budgets />
    </AuthGate>
  );
}
