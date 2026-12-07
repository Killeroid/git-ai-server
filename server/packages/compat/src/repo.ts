import { call } from "./errors.js";
import { native } from "./native.js";

/** Upstream `normalize_repo_url` (05 section 0 F5): `https://<host><path>`, case preserved; `null` when the CLI
 * could not normalize it either. */
export function normalizeRepoUrl(raw: string): string | null {
  return call(() => native.normalizeRepoUrl(raw));
}

/** The lowercase matching key of a normalized URL (ING-017). */
export function urlKey(normalized: string): string {
  return normalized.toLowerCase();
}
