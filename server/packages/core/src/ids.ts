import { v7 } from "uuid";
import { AppError } from "./error.js";

/** Lowercase hyphenated UUID string. */
export type Uuid = string;

/** A new UUID v7 (time-ordered). */
export function newId(): Uuid {
  return v7();
}

/** Converts a decimal string (a bigint or UInt64 column) to a number; throws when it is not a safe integer (09 section 5.0). */
export function toSafeInt(s: string): number {
  if (!/^-?\d+$/.test(s)) {
    throw AppError.internal(`not an integer: ${s}`);
  }
  const big = BigInt(s);
  if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw AppError.internal(`integer out of the safe range: ${s}`);
  }
  return Number(big);
}
