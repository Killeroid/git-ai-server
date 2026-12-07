// The Claude Code OTel allow-list (T18). One source of truth: deploy/otel-collector/allowlist.json, which the collector config
// mirrors (tests/e2e/test_T18_allowlist.py keeps config.yaml and the file equal). The path is `config.otel_allowlist_path`
// (09 section 7 OTEL_ALLOWLIST_PATH); T02's image copies the file there.
import { readFile } from "node:fs/promises";
import { AppError } from "@gitai/core";
import { z } from "zod";

/** The `otel_sources.allow_list` shape (T18 "Interfaces you provide"). */
export const allowListSchema = z
  .object({
    resource: z.array(z.string()),
    metrics: z.array(z.string()),
    logs: z.array(z.string()),
    traces: z.array(z.string()),
    keep_log_body: z.boolean(),
  })
  .strict();

export type AllowList = z.infer<typeof allowListSchema>;

/** Reads and validates the allow-list file at `path`. */
export async function claudeCodeAllowList(path: string): Promise<AllowList> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw AppError.internal(e);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw AppError.internal(e);
  }
  const parsed = allowListSchema.safeParse(raw);
  if (!parsed.success) {
    throw AppError.internal(parsed.error);
  }
  return parsed.data;
}
