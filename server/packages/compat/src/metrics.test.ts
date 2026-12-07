import { ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson, eventHash } from "./canonical.js";
import { CompatError } from "./errors.js";
import { decodeMetricsBatch, redactSessionEvents, type DecodedBatch } from "./metrics.js";
import { pos } from "./pos.js";
import { at, fixturesDir } from "./test-support/fixtures.js";
import type { JsonValue } from "./types.js";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The golden form of a batch: `ts` as `toISOString()`, as in `<name>.decoded.json`. */
function goldenShape(batch: DecodedBatch): unknown {
  return {
    errors: batch.errors,
    events: batch.events.map((event) => ({ ...event, ts: event.ts.toISOString() })),
  };
}

/** Decodes `<name>.json` from `dir` and checks the result against `<name>.decoded.json` (CMP-011). */
async function decodeFixture(name: string, dir: string = fixturesDir()): Promise<DecodedBatch> {
  const batch = await decodeMetricsBatch(await readFile(join(dir, `${name}.json`)));
  const golden: unknown = JSON.parse(await readFile(join(dir, `${name}.decoded.json`), "utf8"));
  expect(goldenShape(batch)).toStrictEqual(golden);
  return batch;
}

async function expectInvalidBatch(body: Uint8Array): Promise<void> {
  const err: unknown = await decodeMetricsBatch(body).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CompatError);
  expect(err).toMatchObject({ code: "InvalidBatch" });
}

async function checkAllIds(dir: string): Promise<void> {
  const batch = await decodeFixture("all_event_ids", dir);
  expect(batch.errors).toStrictEqual([]);
  expect(batch.events.map((event) => event.values.kind)).toStrictEqual([
    "committed",
    "agent_usage",
    "install_hooks",
    "checkpoint",
    "session_event",
    "otel_trace",
    "rewrite_committed",
    "daemon_ingest_anomaly",
    "token_usage",
  ]);
}

describe("decodeMetricsBatch", () => {
  // ING-001
  it("decode_committed_basic", async () => {
    const batch = await decodeFixture("committed_basic");
    expect(batch.events).toHaveLength(1);
    const event = at(batch.events, 0);
    expect(event.values.kind).toBe("committed");
    if (event.values.kind === "committed") {
      expect(pos(event.values.values.ai_additions)).toStrictEqual([12, 12]);
    }
    expect(pos(event.attrs.commit_sha)).toBe("7734793b756b3921c88db5375a8c156e9532447b");
    expect(event.ts.toISOString()).toBe("2024-10-27T03:33:20.000Z");
  });

  // ING-001, ING-008
  it("decode_all_ids", async () => {
    await checkAllIds(fixturesDir());
  });

  // ING-008: positions 15 and 16 of e=7 are operation_kind and original_commit_shas.
  it("decode_rewrite_committed_positions", async () => {
    const batch = await decodeFixture("rewrite_committed");
    const values = at(batch.events, 0).values;
    expect(values.kind).toBe("rewrite_committed");
    if (values.kind === "rewrite_committed") {
      expect(values.values.operation_kind).toBe("squash_merge");
      expect(values.values.original_commit_shas).toHaveLength(3);
    }
  });

  // ING-003: only structurally broken events are errors; an unknown id decodes as unknown.
  it("decode_bad_events", async () => {
    const batch = await decodeFixture("bad_events");
    expect(batch.events.map((event) => event.index)).toStrictEqual([0, 4]);
    expect(at(batch.events, 1).values).toMatchObject({ kind: "unknown", event_id: 99 });
    expect(batch.errors.map((error) => error.index)).toStrictEqual([1, 2, 3]);
  });

  // ING-001, review note T06-R8: a view into a larger buffer decodes only its own bytes (no copy is made).
  it("decode_reads_a_view_at_its_offset", async () => {
    const body = await readFile(join(fixturesDir(), "committed_basic.json"));
    const padded = new Uint8Array(body.length + 8);
    padded.fill(0x78);
    padded.set(body, 4);
    const batch = await decodeMetricsBatch(padded.subarray(4, 4 + body.length));
    expect(batch.errors).toStrictEqual([]);
    expect(batch.events.map((event) => event.values.kind)).toStrictEqual(["committed"]);
  });

  // ING-003
  it("decode_wrong_type_is_not_set", async () => {
    const batch = await decodeMetricsBatch(
      bytes('{"v":1,"events":[{"t":1,"e":1,"v":{"0":"not-a-number","99":1}}]}'),
    );
    expect(batch.errors).toStrictEqual([]);
    const values = at(batch.events, 0).values;
    expect(values.kind).toBe("committed");
    if (values.kind === "committed") {
      expect(pos(values.values.human_additions)).toBeNull();
    }
  });

  // ING-003: a broken envelope is a whole-batch error.
  it("decode_invalid_batch", async () => {
    await expectInvalidBatch(bytes("not json"));
    await expectInvalidBatch(bytes('{"v":2,"events":[]}'));
    await expectInvalidBatch(bytes('{"v":1}'));
  });

  // ING-001, ING-009 input: u64 values are decimal strings.
  it("decode_token_usage_reemit", async () => {
    const batch = await decodeFixture("token_usage_reemit");
    expect(batch.events.map((event) => event.values)).toMatchObject([
      { kind: "token_usage", values: { emitted_seq: "1", output_tokens: "900" } },
      { kind: "token_usage", values: { emitted_seq: "2", output_tokens: "850" } },
    ]);
  });

  // ING-001
  it("decode_checkpoint_and_session_events", async () => {
    const checkpoints = await decodeFixture("checkpoint_ai");
    expect(checkpoints.events.map((event) => event.values)).toMatchObject([
      { kind: "checkpoint", values: { kind: "ai_agent", file_path: "src/main.rs" } },
      { kind: "checkpoint", values: { kind: "ai_agent", file_path: "src/lib.rs" } },
    ]);
    const sessions = await decodeFixture("session_event_claude");
    expect(sessions.events).toHaveLength(3);
    for (const event of sessions.events) {
      expect(event.values.kind).toBe("session_event");
      if (event.values.kind === "session_event") {
        expect(event.values.values.external_event_id).toMatch(/^e1000000-/);
      }
    }
  });

  // ING-003: missing v and a decode as {}; a SessionEvent without position 0 has raw_json null.
  it("decode_missing_values_and_raw_json", async () => {
    const batch = await decodeMetricsBatch(
      bytes('{"v":1,"events":[{"t":1,"e":1},{"t":2,"e":5,"v":{"1":"x"}}]}'),
    );
    expect(batch.errors).toStrictEqual([]);
    expect(at(batch.events, 0).values).toStrictEqual({ kind: "committed", values: {} });
    expect(at(batch.events, 0).attrs).toStrictEqual({});
    expect(at(batch.events, 0).event_hash).toBe(sha256("1|1|{}|{}"));
    expect(at(batch.events, 1).values).toStrictEqual({
      kind: "session_event",
      values: { raw_json: null, external_event_id: "x" },
    });
  });

  // ING-003
  it("decode_out_of_range_ids_are_event_errors", async () => {
    const batch = await decodeMetricsBatch(
      bytes('{"v":1,"events":[{"t":1,"e":70000},{"t":4294967296,"e":1},{"t":-1,"e":1},{"t":1,"e":2}]}'),
    );
    expect(batch.errors.map((error) => error.index)).toStrictEqual([0, 1, 2]);
    expect(batch.events.map((event) => event.index)).toStrictEqual([3]);
  });

  // ING-001, ING-010: no rounding; the hash is computed from the original text.
  it("decode_u64_above_2_53_survives_as_string", async () => {
    const v = '{"1":18446744073709551615,"10":9007199254740993}';
    const batch = await decodeMetricsBatch(
      bytes(`{"v":1,"events":[{"t":1730000000,"e":9,"v":${v},"a":{}}]}`),
    );
    const event = at(batch.events, 0);
    expect(event.values.kind).toBe("token_usage");
    if (event.values.kind === "token_usage") {
      expect(event.values.values.input_tokens).toBe("18446744073709551615");
      expect(event.values.values.emitted_seq).toBe("9007199254740993");
    }
    expect(event.raw).toStrictEqual({
      t: 1730000000,
      e: 9,
      v: { "1": "18446744073709551615", "10": "9007199254740993" },
      a: {},
    });
    expect(event.event_hash).toBe(sha256(`9|1730000000|${v}|{}`));
  });

  // ING-003: hostile bodies never crash the process.
  it("decode_malformed_batches_never_crash", async () => {
    const hostile: Uint8Array[] = [
      new Uint8Array(),
      bytes("{"),
      bytes("[".repeat(10_000) + "]".repeat(10_000)),
      bytes(`{"v":1,"events":[{"t":1,"e":5,"v":{"0":"${"x".repeat(5 * 1024 * 1024)}"}}]}`),
      new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
      bytes('{"v":1,"events":[null,[],"x",{"t":1,"e":1,"v":{"0":{"0":[[]]}}}]}'),
    ];
    for (const body of hostile) {
      const outcome = await decodeMetricsBatch(body).then(
        (batch) => batch,
        (e: unknown) => e,
      );
      if (outcome instanceof CompatError) {
        expect(outcome.code).toBe("InvalidBatch");
      } else {
        expect(outcome).toHaveProperty("events");
      }
    }
    const mixed = await decodeMetricsBatch(at(hostile, 5));
    expect(mixed.errors.map((error) => error.index)).toStrictEqual([0, 1, 2]);
    expect(mixed.events.map((event) => event.index)).toStrictEqual([3]);
    // Still alive and working.
    await checkAllIds(fixturesDir());
  });

  // CMP-011: the decoder tests can be pointed at another fixtures directory.
  it("decode_fixtures_dir_override", async () => {
    const source = fixturesDir();
    const copy = await mkdtemp(join(tmpdir(), "gitai-fixtures-"));
    const previous = process.env.FIXTURES_DIR;
    try {
      await cp(source, copy, { recursive: true });
      process.env.FIXTURES_DIR = copy;
      expect(fixturesDir()).toBe(copy);
      await checkAllIds(fixturesDir());
    } finally {
      if (previous === undefined) {
        delete process.env.FIXTURES_DIR;
      } else {
        process.env.FIXTURES_DIR = previous;
      }
      await rm(copy, { recursive: true, force: true });
    }
  });
});

describe("redactSessionEvents", () => {
  // ING-011 input (T16, 09 section 10 C1): position 0 of the listed session events becomes null, the rest stays.
  it("redact_nulls_raw_json_of_listed_session_events_only", async () => {
    const body = bytes(
      '{"v":1,"events":[{"t":1,"e":5,"v":{"0":{"text":"secret"},"1":"a"}},{"t":2,"e":6,"v":{"0":{"s":1}}},' +
        '{"t":3,"e":9,"v":{"0":18446744073709551615}}]}',
    );
    const redacted = await redactSessionEvents(body, [0, 2]);
    const batch = await decodeMetricsBatch(redacted);
    expect(batch.events.map((event) => event.values)).toStrictEqual([
      { kind: "session_event", values: { raw_json: null, external_event_id: "a" } },
      { kind: "otel_trace", values: { raw_json: { s: 1 } } },
      { kind: "token_usage", values: { bucket_ts: "18446744073709551615" } },
    ]);
    expect(new TextDecoder().decode(redacted)).not.toContain("secret");
    await expect(redactSessionEvents(bytes('{"v":2,"events":[]}'), [0])).rejects.toMatchObject({
      code: "InvalidBatch",
    });
  });
});

describe("eventHash and canonicalJson", () => {
  // ING-010
  it("event_hash_stable", () => {
    const a: JsonValue = { "0": "1.7.6", "1": "https://github.com/acme/alpha" };
    const reordered: JsonValue = { "1": "https://github.com/acme/alpha", "0": "1.7.6" };
    expect(eventHash(1, 5, { "0": 1, "2": [1, 2] }, a)).toBe(
      eventHash(1, 5, { "2": [1, 2], "0": 1 }, reordered),
    );
    expect(eventHash(1, 5, { "0": 1 }, a)).not.toBe(eventHash(1, 5, { "0": 2 }, a));
  });

  // ING-010
  it("event_hash_known_vector", () => {
    const expected = sha256(["1", "1730000000", '{"0":5}', '{"0":"1.7.6"}'].join("|"));
    expect(eventHash(1, 1730000000, { "0": 5 }, { "0": "1.7.6" })).toBe(expected);
  });

  // ING-010, review note T06-R5: e must be a u16 and t a u32.
  it("event_hash_rejects_out_of_range_ids", () => {
    for (const [e, t] of [
      [70000, 1],
      [-1, 1],
      [1.5, 1],
      [1, 4294967296],
      [1, -1],
      [1, Number.NaN],
    ] as const) {
      expect(() => eventHash(e, t, {}, {})).toThrow(CompatError);
      expect(() => eventHash(e, t, {}, {})).toThrow(/u16/);
    }
    expect(eventHash(65535, 4294967295, {}, {})).toBe(sha256("65535|4294967295|{}|{}"));
  });

  // ING-010
  it("event_hash_matches_decoded", async () => {
    const batch = await decodeFixture("all_event_ids");
    for (const event of batch.events) {
      const raw = event.raw;
      ok(raw !== null && typeof raw === "object" && !Array.isArray(raw), "fixture event is an object");
      expect(eventHash(event.event_id, event.ts.getTime() / 1000, raw.v ?? {}, raw.a ?? {})).toBe(
        event.event_hash,
      );
    }
  });

  // ING-010
  it("canonical_json_sorts_recursively_without_whitespace", () => {
    expect(canonicalJson({ b: [{ z: 1, a: [3, { y: null, x: true }] }], a: "s", "10": 1, "2": 2 })).toBe(
      '{"10":1,"2":2,"a":"s","b":[{"a":[3,{"x":true,"y":null}],"z":1}]}',
    );
  });
});

describe("pos", () => {
  // ING-003
  it("pos_flattens_not_set_and_null", () => {
    expect(pos(undefined)).toBeNull();
    expect(pos(null)).toBeNull();
    expect(pos(0)).toBe(0);
    expect(pos("")).toBe("");
    expect(pos([])).toStrictEqual([]);
  });
});
