// Owned by T21 (09 section 4.2). The wire types of the CAS and bundle endpoints, spelled as upstream git-ai's
// `src/api/types.rs` at the pinned commit (05 sections 6 and 7): optional fields are omitted, never null.
import { createHash } from "node:crypto";
import type { JsonValue } from "@gitai/core";
import { z } from "zod";

export const jsonValue: z.ZodType<JsonValue> = z.json();

/** SHA-256 as 64 lowercase hex characters. */
export const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** `CasObject`; `metadata` is omitted when empty (a missing one and an empty one are the same). */
export const casObject = z.object({
  hash: z.string(),
  content: jsonValue,
  metadata: z.record(z.string(), z.string()).optional(),
});
export type CasObject = z.infer<typeof casObject>;

/** `CasUploadRequest`. */
export const casUploadRequest = z.object({ objects: z.array(casObject) });

/** `CasUploadResult`: `status` is `ok` or `error`; `error` only on an error. */
const casUploadResult = z.strictObject({
  hash: z.string(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
});
export type CasUploadResult = z.infer<typeof casUploadResult>;

/** `CasUploadResponse`. */
export const casUploadResponse = z.strictObject({
  results: z.array(casUploadResult),
  success_count: z.number().int().min(0),
  failure_count: z.number().int().min(0),
});
export type CasUploadResponse = z.infer<typeof casUploadResponse>;

/** `CAPromptStoreReadResult`: `content` only on `ok`, `error` only on an error. */
const casReadResult = z.strictObject({
  hash: z.string(),
  status: z.enum(["ok", "error"]),
  content: jsonValue.optional(),
  error: z.string().optional(),
});
export type CasReadResult = z.infer<typeof casReadResult>;

/** `CAPromptStoreReadResponse`. */
export const casReadResponse = z.strictObject({
  results: z.array(casReadResult),
  success_count: z.number().int().min(0),
  failure_count: z.number().int().min(0),
});
export type CasReadResponse = z.infer<typeof casReadResponse>;

/** `PromptRecord` (upstream `authorship_log.rs`): the counters default to 0, the optional fields may be missing. */
const promptRecord = z.object({
  agent_id: z.object({ tool: z.string(), id: z.string(), model: z.string() }),
  human_author: z.string().nullish(),
  messages_url: z.string().optional(),
  total_additions: z.number().optional(),
  total_deletions: z.number().optional(),
  accepted_lines: z.number().optional(),
  overriden_lines: z.number().optional(),
  custom_attributes: z.record(z.string(), z.string()).nullish(),
});

/** `ApiFileRecord`: all three fields are required upstream; an annotation is a line (number) or a `[start, end]` pair. */
const apiFileRecord = z.object({
  annotations: z.record(z.string(), z.array(jsonValue)),
  diff: z.string(),
  base_content: z.string(),
});

/** `CreateBundleRequest`: `data.files` may be missing (upstream omits it when empty). */
export const createBundleRequest = z.object({
  title: z.string().min(1, "title must not be empty"),
  data: z.object({
    prompts: z.record(z.string(), promptRecord),
    files: z.record(z.string(), apiFileRecord).optional(),
  }),
});

/** `CreateBundleResponse`. */
export const createBundleResponse = z.strictObject({ success: z.boolean(), id: z.string(), url: z.string() });

/**
 * RFC 8785 (JCS) canonical JSON of `value`: members sorted by the UTF-16 code units of their names, no whitespace,
 * strings and numbers as ECMAScript serialises them (what RFC 8785 specifies). Written here because the
 * `canonicalize` package is not in the lockfile yet (docs/questions/T21-q1.md).
 */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const members = Object.keys(value)
    .sort()
    .map((k) => {
      const v = value[k];
      return v === undefined ? "" : `${JSON.stringify(k)}:${canonicalJson(v)}`;
    })
    .filter((m) => m !== "");
  return `{${members.join(",")}}`;
}

/** The CAS hash of `content` (05 section 6): SHA-256 hex of the UTF-8 bytes of its canonical JSON. */
export function casHash(content: JsonValue): { canonical: string; hash: string } {
  const canonical = canonicalJson(content);
  return { canonical, hash: createHash("sha256").update(canonical, "utf8").digest("hex") };
}
