/**
 * Milliseconds since the epoch from the browser's clock, for display only (is a key past its expiry date). The api
 * decides whether a key is valid; the page has no injected clock because no logic depends on it.
 */
export function browserNowMs(): number {
  return performance.timeOrigin + performance.now();
}
