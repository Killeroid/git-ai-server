export type CompatErrorCode = "InvalidNote" | "InvalidBatch" | "Io" | "Native";

/** The only error `@gitai/compat` throws. `Native` is a panic or load failure inside the addon (09 section 5.4). */
export class CompatError extends Error {
  readonly code: CompatErrorCode;

  constructor(code: CompatErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CompatError";
    this.code = code;
  }
}

const NATIVE_CODES: readonly string[] = ["InvalidNote", "InvalidBatch", "Native"];

function isNativeCode(code: unknown): code is CompatErrorCode {
  return typeof code === "string" && NATIVE_CODES.includes(code);
}

/** Maps an error thrown by the addon (an `Error` with a string `code`) to a `CompatError`; anything else, such as
 * a napi argument conversion failure, is `Native`. */
export function fromNative(err: unknown): CompatError {
  if (err instanceof CompatError) {
    return err;
  }
  if (err instanceof Error) {
    const code: unknown = "code" in err ? err.code : undefined;
    if (isNativeCode(code)) {
      return new CompatError(code, err.message, { cause: err });
    }
    return new CompatError("Native", `internal error: ${err.message}`, { cause: err });
  }
  return new CompatError("Native", `internal error: ${String(err)}`, { cause: err });
}

/** Runs a synchronous addon call, rethrowing its error as a `CompatError`. */
export function call<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw fromNative(err);
  }
}
