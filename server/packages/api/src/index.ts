// Owned by T08. The package entry; later tasks add single registration lines (09 section 10 A4).
export { buildApp, createApp, serve } from "./app.js";
export { apiErrorBody, cliErrorBody, registerErrorHandling, type ErrorShape } from "./errors.js";
export {
  allowPending,
  cliPrincipal,
  defineRoute,
  notImplemented,
  org,
  requireOrgAdmin,
  requirePlatform,
  webPrincipal,
  type HttpReply,
  type RawRouteDef,
  type RequestCtx,
  type Resolver,
  type RouteDef,
} from "./route.js";
export { createAppState, type AppState } from "./state.js";
