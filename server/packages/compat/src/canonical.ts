import { call, CompatError } from "./errors.js";
import { native } from "./native.js";
import type { JsonValue } from "./types.js";

/** Keys sorted recursively by byte order, no whitespace (computed in Rust). */
export function canonicalJson(v: JsonValue): string {
  return call(() => native.canonicalJson(JSON.stringify(v)));
}

/** Lowercase hex SHA-256 of `"{e}|{t}|{canonical(v)}|{canonical(a)}"` (ING-010).
 *
 * Ingest uses `DecodedEvent.event_hash`, computed in Rust from the original bytes. This standalone function
 * takes JavaScript values, so it matches that hash only when `v` and `a` hold small integers: JavaScript
 * cannot represent integers beyond 2^53 - 1 exactly, nor tell `1.0` from `1`. `e` must be a u16 and `t` a u32,
 * else it throws `CompatError("InvalidBatch")` (the wire rules for an event's `e` and `t`, 05 section 3.1). */
export function eventHash(e: number, t: number, v: JsonValue, a: JsonValue): string {
  if (!isUint(e, 0xffff) || !isUint(t, 0xffff_ffff)) {
    throw new CompatError(
      "InvalidBatch",
      `eventHash needs e as a u16 and t as a u32, got e=${String(e)} t=${String(t)}`,
    );
  }
  return call(() => native.eventHash(e, t, JSON.stringify(v), JSON.stringify(a)));
}

function isUint(n: number, max: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= max;
}
