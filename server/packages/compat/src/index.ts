// @gitai/compat (T06): the git-ai compatibility layer every other package imports (09 section 5.4).
export { canonicalJson, eventHash } from "./canonical.js";
export { CompatError, type CompatErrorCode } from "./errors.js";
export { defaultIgnorePatterns, ignoreMatcher, isIgnored, type IgnoreMatcher } from "./ignore.js";
export {
  decodeMetricsBatch,
  METRICS_API_VERSION,
  redactSessionEvents,
  type AgentUsageValues,
  type CheckpointValues,
  type CommittedValues,
  type DaemonIngestAnomalyValues,
  type DecodedBatch,
  type DecodedEvent,
  type EventAttrs,
  type EventValues,
  type InstallHooksValues,
  type OtelTraceValues,
  type RewriteCommittedValues,
  type SessionEventValues,
  type TokenUsageValues,
} from "./metrics.js";
export { parseNote, type NoteRange, type NoteSession, type ParsedNote } from "./notes.js";
export { pos } from "./pos.js";
export { normalizeRepoUrl, urlKey } from "./repo.js";
export { GitAiRunner, type RunOutput, type RunSpec } from "./runner.js";
export { claudeSessionKey } from "./session.js";
export type { JsonValue } from "./types.js";
