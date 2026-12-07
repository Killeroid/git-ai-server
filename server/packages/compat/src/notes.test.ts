import { describe, expect, it } from "vitest";
import { CompatError } from "./errors.js";
import { parseNote } from "./notes.js";
import { noteFixture } from "./test-support/fixtures.js";

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

// NOT-012: notes are parsed by the pinned upstream crate into sessions and ranges.
describe("parseNote", () => {
  it("note_human_only", async () => {
    const note = parseNote(await noteFixture("human_only.txt"));
    expect(note).toStrictEqual({
      schema_version: "authorship/3.0.0",
      base_commit_sha: "7734793b756b3921c88db5375a8c156e9532447b",
      sessions: [],
      ranges: [],
      human_only: true,
    });
  });

  // The pinned git-ai 1.7.7 writes h_<hash> attestation entries and a `humans` map for human-only commits
  // (captured from the real binary, docs/questions/T09-q1.md): they are human lines, never AI ranges or a parse failure.
  it("note_human_only_with_h_entries", async () => {
    const note = parseNote(await noteFixture("human_with_h_entries.txt"));
    expect(note).toStrictEqual({
      schema_version: "authorship/3.0.0",
      base_commit_sha: "b4de2989110defca02d94c45f27518531cd11468",
      sessions: [],
      ranges: [],
      human_only: true,
    });
  });

  it("note_ai_session", async () => {
    const note = parseNote(await noteFixture("ai_session.txt"));
    const key = "s_c9883b05a2487d";
    expect(note.ranges).toStrictEqual([
      { file_path: "src/main.rs", session_key: key, start_line: 1, end_line: 10 },
      { file_path: "src/main.rs", session_key: key, start_line: 15, end_line: 20 },
      { file_path: "src/main.rs", session_key: key, start_line: 25, end_line: 30 },
    ]);
    expect(note.sessions).toStrictEqual([
      {
        session_key: key,
        agent: "claude",
        model: "claude-sonnet-4-5",
        external_session_id: "cb947e5b-246e-4253-a953-631f7e464c6b",
        human_author: "dev1@acme.test",
      },
    ]);
    expect(note.human_only).toBe(false);
  });

  it("note_skips_known_human", async () => {
    const note = parseNote(await noteFixture("mixed_human.txt"));
    expect(note.ranges.some((range) => range.session_key.startsWith("h_"))).toBe(false);
    expect(note.ranges.map((r) => [r.file_path, r.session_key, r.start_line, r.end_line])).toStrictEqual([
      ["src/lib.rs", "s_e7f2a90b31cc48", 1, 50],
      ["src/main.rs", "s_c9883b05a2487d", 1, 10],
      ["src/main.rs", "s_c9883b05a2487d", 15, 20],
      ["src/main.rs", "s_c9883b05a2487d", 25, 25],
      ["src/main.rs", "s_c9883b05a2487d", 30, 35],
    ]);
    // An empty model becomes null.
    expect(note.sessions.map((s) => [s.session_key, s.agent, s.model])).toStrictEqual([
      ["s_c9883b05a2487d", "cursor", "claude-sonnet-4-5-20250514"],
      ["s_e7f2a90b31cc48", "claude", null],
    ]);
  });

  it("note_legacy_prompt", async () => {
    const note = parseNote(await noteFixture("legacy_prompts.txt"));
    expect(new Set(note.ranges.map((range) => range.session_key))).toStrictEqual(
      new Set(["d9978a8723e02b52"]),
    );
    expect(note.sessions).toStrictEqual([
      {
        session_key: "d9978a8723e02b52",
        agent: "cursor",
        model: "unknown",
        external_session_id: "6ef2299e-a67f-432b-aa80-3d2fb4d28999",
        human_author: "Developer <dev@example.com>",
      },
    ]);
  });

  it("note_invalid", async () => {
    const content = await noteFixture("invalid.txt");
    const err = thrown(() => parseNote(content));
    expect(err).toBeInstanceOf(CompatError);
    expect(err).toMatchObject({ code: "InvalidNote" });
  });

  it("note_unknown_metadata_fields", async () => {
    const content = (await noteFixture("ai_session.txt")).replace(
      '"prompts": {}',
      '"future": 1,\n  "prompts": {}',
    );
    expect(content).toContain('"future": 1');
    expect(parseNote(content).ranges).toHaveLength(3);
  });

  it("note_sessions_without_ranges_and_without_metadata", async () => {
    const human = await noteFixture("human_only.txt");
    const withSession = human.replace(
      '"prompts":{}',
      '"prompts":{},"sessions":{"s_0000000000aaaa":{"agent_id":{"tool":"codex","id":"x1","model":"gpt-5"},"human_author":null}}',
    );
    expect(parseNote(withSession).sessions).toStrictEqual([
      {
        session_key: "s_0000000000aaaa",
        agent: "codex",
        model: "gpt-5",
        external_session_id: "x1",
        human_author: null,
      },
    ]);
    const orphan = `src/a.rs\n  s_0000000000bbbb::t_00000000000000 3\n${human}`;
    const note = parseNote(orphan);
    expect(note.sessions).toStrictEqual([
      {
        session_key: "s_0000000000bbbb",
        agent: null,
        model: null,
        external_session_id: null,
        human_author: null,
      },
    ]);
    expect(note.ranges).toStrictEqual([
      { file_path: "src/a.rs", session_key: "s_0000000000bbbb", start_line: 3, end_line: 3 },
    ]);
  });

  it("note_hostile_input_is_a_compat_error", () => {
    // Upstream panics slicing a lone quote as a file path; the addon turns the panic into CompatError("Native").
    const hostile = '"\n  s_x 1\n---\n{}';
    const err = thrown(() => parseNote(hostile));
    expect(err).toMatchObject({ code: "Native" });
    // The panic message quotes the note, so it is not passed on.
    expect(err instanceof Error ? err.message : "").not.toContain('"');
    // ...but the panic's source location is (review note T06-R4).
    expect(err instanceof Error ? err.message : "").toMatch(/authorship_log_serialization\.rs:\d+$/);
    // The addon still works afterwards.
    const minimal = '---\n{"schema_version":"authorship/3.0.0","base_commit_sha":"x","prompts":{}}';
    expect(parseNote(minimal).human_only).toBe(true);
  });
});
