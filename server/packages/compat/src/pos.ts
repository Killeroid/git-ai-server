/** Flattens a positional field's "not set" and explicit `null` into `null`. */
export function pos<T>(f: T | null | undefined): T | null {
  return f ?? null;
}
