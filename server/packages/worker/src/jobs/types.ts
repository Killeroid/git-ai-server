// Job handler types (09 section 6.1). `JobCtx` and `JobHandler` live here because `JobCtx` holds the worker-only
// `GithubClient` (09 section 10 A2); `JobOutcome` is defined in `@gitai/core` and re-exported.
import type { JobKind, JobOutcome, JsonValue, Stores, Uuid } from "@gitai/core";
import type { GithubClient } from "../github/index.js";

export type { JobOutcome } from "@gitai/core";

export interface JobCtx {
  stores: Stores;
  /** `org_id` is null for a deployment-level job; such a handler uses `db.withPlatform` (09 section 5.9). */
  job: { id: Uuid; org_id: Uuid | null; kind: JobKind };
  /** How many earlier runs of this job ended in retry or a lost worker: 0 on the first run. */
  attempt: number;
  deadline_passed: boolean;
  github: GithubClient;
  mirrors_root: string;
  /** A child of `stores.log` carrying `org_id`, `job_id`, `kind` and `attempt` (NFR-020). */
  log: Stores["log"];
  /**
   * Aborted at the handler timeout and at forced shutdown. Pass it to every long wait, `fetch` and child process:
   * a promise cannot be cancelled from outside, so a handler that ignores it is abandoned and the job retried.
   */
  signal: AbortSignal;
}

export interface JobHandler {
  kind: JobKind;
  /** Default 600_000. Keep it below the runtime's `stale_after_ms` (35 minutes). */
  timeout_ms?: number;
  run(ctx: JobCtx, payload: JsonValue): Promise<JobOutcome>;
}
