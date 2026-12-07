import { call } from "./errors.js";
import { native } from "./native.js";

export interface NoteSession {
  session_key: string;
  agent: string | null;
  model: string | null;
  external_session_id: string | null;
  human_author: string | null;
}
export interface NoteRange {
  file_path: string;
  session_key: string;
  start_line: number;
  end_line: number;
}
export interface ParsedNote {
  schema_version: string;
  base_commit_sha: string;
  sessions: NoteSession[];
  ranges: NoteRange[];
  human_only: boolean;
}

/** Parses a note with upstream `AuthorshipLog::deserialize_from_string` (NOT-012); throws
 * `CompatError("InvalidNote")` when upstream rejects it. */
export function parseNote(content: string): ParsedNote {
  return call(() => native.parseNote(content));
}
