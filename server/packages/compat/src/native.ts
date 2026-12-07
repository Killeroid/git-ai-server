// The only import of @gitai/native in the server (09 section 5.4). A load failure (unsupported platform, addon
// not built) surfaces as CompatError("Native") when @gitai/compat is imported.
import type * as Native from "@gitai/native";
import { CompatError } from "./errors.js";

export const native: typeof Native = await import("@gitai/native").catch((err: unknown) => {
  const detail = err instanceof Error ? err.message : String(err);
  throw new CompatError("Native", `internal error: the @gitai/native addon failed to load: ${detail}`, {
    cause: err,
  });
});
