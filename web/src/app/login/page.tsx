import { LoginForm } from "./LoginForm";

type Props = { searchParams: Promise<{ error?: string; return_to?: string }> };

// IDN-001, IDN-042: the sign-in page. `return_to` is where to go afterwards; `error` is the code of a failed
// `/auth/callback` (T10).
export default async function LoginPage({ searchParams }: Props) {
  const { error, return_to } = await searchParams;
  return <LoginForm error={error ?? null} returnTo={return_to ?? null} />;
}
