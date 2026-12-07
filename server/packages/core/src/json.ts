import { AppError } from "./error.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

function isJsonValue(x: unknown): x is JsonValue {
  if (x === null || typeof x === "boolean" || typeof x === "string") {
    return true;
  }
  if (typeof x === "number") {
    return Number.isFinite(x);
  }
  if (Array.isArray(x)) {
    return x.every(isJsonValue);
  }
  if (typeof x === "object") {
    return Object.values(x).every(isJsonValue);
  }
  return false;
}

/** Narrows a value read from a `jsonb` column (typed by the generated schema) to `JsonValue`. */
export function toJsonValue(x: unknown): JsonValue {
  if (isJsonValue(x)) {
    return x;
  }
  throw AppError.internal("value is not JSON");
}

/**
 * The text to bind for a `jsonb` parameter. `pg` turns a JavaScript array into a Postgres array literal, so
 * every jsonb parameter is passed as JSON text and cast in SQL.
 */
export function jsonText(x: JsonValue): string {
  return JSON.stringify(x);
}
