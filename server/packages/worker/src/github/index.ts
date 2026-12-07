// Owned by T22. The GitHub client of the worker (09 section 5.7). T25 adds `export * as normalize from "./normalize.js";`.
import type { Clock, Config } from "@gitai/core";
import { GithubClient } from "./client.js";

export * from "./client.js";
export * from "./error.js";
export * as normalize from "./normalize.js";

/** T05's `main.ts` calls this (09 section 10.8 TS17); token expiry follows `clock`. */
export function createGithubClient(config: Config, clock: Clock): GithubClient {
  return GithubClient.fromConfig(config, clock);
}
