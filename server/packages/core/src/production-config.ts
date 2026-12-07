// Owned by T38 (09 section 10 G9, TS1). Validation of `repo_production_config` rows for T40's admin API (ADM-007).
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { AppError } from "./error.js";
import type { JsonValue } from "./json.js";

const PROVIDERS = ["github_deployments", "release_tag", "branch", "api"];
const TAG_PATTERN_MAX = 100;
const TAG_PATTERN_CHARS = /^[A-Za-z0-9._/*?-]+$/;
const GIT_TIMEOUT_MS = 10_000;

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The params object with exactly the allowed keys, else an `invalid_request` naming `params`. */
function paramsObject(provider: string, params: JsonValue, allowed: string[]): Record<string, JsonValue> {
  if (!isRecord(params)) {
    throw AppError.invalidRequest(`params for ${provider} must be an object`);
  }
  const extra = Object.keys(params).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw AppError.invalidRequest(`params for ${provider} has unknown fields: ${extra.join(", ")}`);
  }
  return params;
}

/** `git check-ref-format --branch`, run with an argument array (09 section 10.8 TS9) outside any repository. */
function isBranchName(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["check-ref-format", "--branch", name],
      { cwd: tmpdir(), timeout: GIT_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => {
        // `--branch` prints the name it checked; `@{-1}` style shorthands expand to something else
        resolve(error === null && stdout.trim() === name);
      },
    );
  });
}

/**
 * Rejects with `AppError.invalidRequest` naming the offending field when `provider` and `params` are not a valid
 * `repo_production_config` row. `release_tag` needs `tag_pattern` (glob of `*` and `?`, at most 100 characters of
 * `[A-Za-z0-9._/*?-]`), `branch` needs a `branch` that `git check-ref-format --branch` accepts, the others need `{}`.
 */
export async function validate(provider: string, params: JsonValue): Promise<void> {
  if (!PROVIDERS.includes(provider)) {
    throw AppError.invalidRequest(`provider must be one of ${PROVIDERS.join(", ")}`);
  }
  if (provider === "release_tag") {
    const { tag_pattern } = paramsObject(provider, params, ["tag_pattern"]);
    if (
      typeof tag_pattern !== "string" ||
      tag_pattern === "" ||
      tag_pattern.length > TAG_PATTERN_MAX ||
      !TAG_PATTERN_CHARS.test(tag_pattern)
    ) {
      throw AppError.invalidRequest(
        `tag_pattern must be 1 to ${String(TAG_PATTERN_MAX)} characters of A-Z a-z 0-9 . _ / * ? -`,
      );
    }
  } else if (provider === "branch") {
    const { branch } = paramsObject(provider, params, ["branch"]);
    if (
      typeof branch !== "string" ||
      branch === "" ||
      branch.startsWith("-") ||
      !(await isBranchName(branch))
    ) {
      throw AppError.invalidRequest("branch must be a valid git branch name");
    }
  } else if (Object.keys(paramsObject(provider, params, [])).length > 0) {
    throw AppError.invalidRequest(`params for ${provider} must be {}`);
  }
}
