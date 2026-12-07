// Owned by T12. The auth entry: principal types and helpers, key handling, principal resolution (09 section 5.2) and
// the `policy` namespace.
export * from "./principal.js";
export * from "./keys.js";
export { resolveCli, resolveWeb } from "./resolve.js";
export * as policy from "./policy.js";
export * as personAccess from "./access_windows.js";
