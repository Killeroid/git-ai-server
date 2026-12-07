import { RestError } from "@azure/storage-blob";
import { NoResultError } from "kysely";

export type AppErrorKind =
  | "unauthenticated"
  | "forbidden"
  | "per_person_disabled"
  | "not_found"
  | "invalid_request"
  | "conflict"
  | "not_implemented"
  | "internal"
  | "coded";

/**
 * Application errors (09 section 5.1). Handlers and jobs throw these; nothing else is thrown for an expected
 * failure. `code` is the 09 section 4.1 error code; the api maps `status` and `code` to the response (T08).
 */
export class AppError extends Error {
  readonly kind: AppErrorKind;
  readonly status: number;
  readonly code: string;

  constructor(kind: AppErrorKind, status: number, code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AppError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }

  static unauthenticated(): AppError {
    return new AppError("unauthenticated", 401, "unauthenticated", "unauthenticated");
  }

  static forbidden(message: string): AppError {
    return new AppError("forbidden", 403, "forbidden", message);
  }

  static perPersonDisabled(): AppError {
    return new AppError("per_person_disabled", 403, "per_person_disabled", "per-person views are disabled");
  }

  static notFound(message: string): AppError {
    return new AppError("not_found", 404, "not_found", message);
  }

  static invalidRequest(message: string): AppError {
    return new AppError("invalid_request", 400, "invalid_request", message);
  }

  static conflict(message: string): AppError {
    return new AppError("conflict", 409, "conflict", message);
  }

  static notImplemented(): AppError {
    return new AppError("not_implemented", 501, "not_implemented", "not implemented");
  }

  /** The cause stays on `error.cause` for the log; it never reaches `publicMessage()`. */
  static internal(cause: unknown): AppError {
    return new AppError("internal", 500, "internal", "internal error", cause);
  }

  /** The codes 09 sections 10 G34 to G37 add to 4.1 (`org_forbidden`, `no_org`, `pending_approval`, ...). */
  static coded(status: number, code: string, message: string): AppError {
    return new AppError("coded", status, code, message);
  }

  publicMessage(): string {
    return this.kind === "internal" ? "internal error" : this.message;
  }

  /** The TypeScript form of the three Rust `From` impls: an AppError stays, a missing row or blob is not_found. */
  static from(e: unknown): AppError {
    if (e instanceof AppError) {
      return e;
    }
    if (e instanceof NoResultError) {
      return AppError.notFound("row");
    }
    if (e instanceof RestError && e.statusCode === 404) {
      return AppError.notFound("blob");
    }
    return AppError.internal(e);
  }
}
