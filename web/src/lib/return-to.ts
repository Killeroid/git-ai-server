/**
 * The page to open after sign-in. Only a path on this site is accepted: anything else (another origin, a
 * protocol-relative `//host`, a backslash trick) falls back to `/`, so `/login?return_to=` is never an open redirect.
 */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value?.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/";
  }
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) {
      return "/";
    }
  }
  return value;
}
