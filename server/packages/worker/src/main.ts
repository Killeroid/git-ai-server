#!/usr/bin/env node
// The worker entry: `node server/packages/worker/dist/main.js`, no arguments (09 section 10.8 TS13).
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { AppError, ConfigError, connectStores, loadConfig, type Config, type Stores } from "@gitai/core";
import { createGithubClient } from "./github/index.js";
import { runWorker } from "./runtime.js";

/** 35 minutes: jobs a dead worker left `running` come back after this (handler timeouts stay below it). */
const STALE_AFTER_MS = 35 * 60_000;
const POLL_INTERVAL_MS = 1_000;

function fail(message: string): number {
  process.stderr.write(`gitai-worker: ${message}\n`);
  return 1;
}

/** Returns the exit status: 1 on a configuration or startup error (PLT-013), 0 after a graceful shutdown. */
export async function main(env: Record<string, string | undefined>, shutdown: AbortSignal): Promise<number> {
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) {
      return fail(e.message);
    }
    throw e;
  }
  let stores: Stores;
  try {
    stores = await connectStores(config);
  } catch (e) {
    return fail(e instanceof AppError ? e.message : "cannot connect to the stores");
  }
  try {
    await runWorker(stores, createGithubClient(config, stores.clock), {
      concurrency: config.worker_concurrency,
      worker_id: `${hostname()}-${String(process.pid)}`,
      poll_interval_ms: POLL_INTERVAL_MS,
      stale_after_ms: STALE_AFTER_MS,
      signal: shutdown,
    });
    return 0;
  } catch (e) {
    stores.log.error(
      { org_id: "platform", err: e instanceof Error ? e.message : String(e) },
      "worker stopped",
    );
    return 1;
  } finally {
    await stores.close();
  }
}

function startedAsEntry(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename;
  } catch {
    return false;
  }
}

// Run only when started as the entry file, not when a test imports `main`.
if (startedAsEntry()) {
  const shutdown = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      shutdown.abort();
    });
  }
  process.exitCode = await main(process.env, shutdown.signal);
}
