// Owned by T22. The error every GitHub client call throws (09 section 5.7 and the G3 additions).
import { jobs, type JobOutcome } from "@gitai/core";

export type GhErrorKind =
  "rate_limited" | "not_found" | "forbidden" | "unauthorized" | "server" | "other" | "not_configured";

/** The shortest a rate-limited job waits, whatever the headers say (09 section 10 G3). */
const MIN_RATE_LIMIT_WAIT_MS = 5000;

export class GhError extends Error {
  readonly kind: GhErrorKind;
  /** The HTTP status, null for connection, decode and configuration errors. */
  readonly status: number | null;
  /** Only for `rate_limited`: when GitHub allows the next call. */
  readonly retry_at: Date | null;

  constructor(
    kind: GhErrorKind,
    message: string,
    opts: { status?: number | null; retry_at?: Date | null; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "GhError";
    this.kind = kind;
    this.status = opts.status ?? null;
    this.retry_at = opts.retry_at ?? null;
  }

  /**
   * What a job handler returns for this error (09 section 10 G3): rate limited retries at the reset time (at least
   * 5 s away), not found and not configured fail the job, everything else retries with the default backoff.
   */
  intoOutcome(now: Date, attempt: number): JobOutcome {
    switch (this.kind) {
      case "rate_limited": {
        const wait = this.retry_at === null ? 0 : this.retry_at.getTime() - now.getTime();
        return {
          kind: "retry",
          after_ms: Math.max(wait, MIN_RATE_LIMIT_WAIT_MS),
          reason: "github rate limit",
        };
      }
      case "not_found":
      case "not_configured":
        return { kind: "fail", reason: this.message };
      default:
        return { kind: "retry", after_ms: jobs.defaultBackoffMs(attempt), reason: this.message };
    }
  }
}
