import type { EventValues } from "@gitai/native";
import { call, fromNative } from "./errors.js";
import { native } from "./native.js";
import type { JsonValue } from "./types.js";

export type {
  AgentUsageValues,
  CheckpointValues,
  CommittedValues,
  DaemonIngestAnomalyValues,
  EventValues,
  InstallHooksValues,
  OtelTraceValues,
  RewriteCommittedValues,
  SessionEventValues,
  TokenUsageValues,
} from "@gitai/native";

/** Upstream `EventAttributes`, one property per upstream public field name (absent = not set). */
export type EventAttrs = Record<string, JsonValue | undefined>;

export interface DecodedEvent {
  index: number;
  event_id: number;
  ts: Date;
  attrs: EventAttrs;
  values: EventValues;
  /** The original event object; integers beyond 2^53 - 1 are decimal strings. */
  raw: JsonValue;
  event_hash: string;
}
export interface DecodedBatch {
  events: DecodedEvent[];
  errors: { index: number; error: string }[];
}

/** The metrics API version of the pinned upstream crate. */
export const METRICS_API_VERSION: number = call(() => native.metricsApiVersion());

/** A Buffer over the same memory (no copy, review note T06-R8): the addon reads it on the threadpool, so the
 * caller must not modify `body` until the returned promise settles. */
function view(body: Uint8Array): Buffer {
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

/** Decodes a metrics upload body (05 section 3) in the pinned upstream crate, on the libuv threadpool. Rejects
 * with `CompatError("InvalidBatch")` only for a broken envelope; broken events are listed in `errors`. Do not
 * modify `body` until the promise settles. */
export async function decodeMetricsBatch(body: Uint8Array): Promise<DecodedBatch> {
  try {
    const batch = await native.decodeMetricsBatch(view(body));
    return {
      events: batch.events.map(({ ts_unix_s, ...event }) => ({ ...event, ts: new Date(ts_unix_s * 1000) })),
      errors: batch.errors,
    };
  } catch (err) {
    throw fromNative(err);
  }
}

/** Sets position 0 (`raw_json`) of the listed SessionEvent and OtelTrace events to null and re-serialises the
 * envelope in Rust, keeping every other value (T16 prompt exclusion, 09 section 10 C1). The output is compact
 * JSON: key order and whitespace differ from the input, and an integer above u64::MAX (parsed as a float) is
 * not kept exactly. Indices that do not name such an event are left alone. Do not modify `body` until the
 * promise settles. */
export async function redactSessionEvents(body: Uint8Array, indices: number[]): Promise<Uint8Array> {
  try {
    return await native.redactSessionEvents(view(body), indices);
  } catch (err) {
    throw fromNative(err);
  }
}
