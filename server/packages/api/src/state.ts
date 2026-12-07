// Owned by T08.
import type { Config, Stores } from "@gitai/core";

/** What every route module receives (09 section 5.9). */
export interface AppState {
  stores: Stores;
  config: Config;
  /** Built-in `fetch` with a 30 s timeout unless the caller passes its own signal. */
  fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

const FETCH_TIMEOUT_MS = 30_000;

export function createAppState(stores: Stores): AppState {
  return {
    stores,
    config: stores.config,
    fetch: (input, init) =>
      fetch(input, init?.signal ? init : { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
  };
}
