// Owned by T10. The `directory` namespace of @gitai/core (09 section 10 A6): web login, sessions, people and teams
// sync from Entra. T12 calls `sessionPerson`; T39 reuses `GraphClient`; T47 calls `syncOrg`.
export { GraphClient, type DirectoryUser, type Group, type GraphOptions } from "./graph.js";
export {
  SESSION_COOKIE,
  SESSION_MAX_AGE_S,
  SESSION_TTL_MS,
  createSession,
  purgeExpiredSessions,
  revokeSession,
  sessionPerson,
} from "./sessions.js";
export {
  ENTRA_PROVIDER_ID,
  LOGIN_COOKIE,
  LOGIN_COOKIE_MAX_AGE_S,
  STATE_TTL_MS,
  allowedAlgorithms,
  beginLogin,
  classifyGrantError,
  defaultProviderId,
  finishLogin,
  hashState,
  loadProvider,
  loginError,
  sanitizeReturnTo,
  type LoginErrorCode,
  type OidcIdentity,
  type OidcProvider,
} from "./oidc.js";
export {
  completeSignIn,
  discover,
  ensureHome,
  ensureMembership,
  requestJoin,
  setHome,
  upsertIdentity,
  upsertPerson,
  type DiscoverResult,
  type IdentityInput,
} from "./people.js";
export {
  SYNC_INTERVAL_MS,
  computeParents,
  roleOf,
  startSyncLoop,
  withLock,
  syncAll,
  syncOrg,
  syncUserGroups,
  type ParentInput,
  type ParentResult,
  type SyncReport,
} from "./sync.js";
export { devLogin, devLoginBody, type DevLoginBody } from "./dev_login.js";
export { sessionInfo, type SessionInfo } from "./session_info.js";
