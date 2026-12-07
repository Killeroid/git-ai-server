#!/usr/bin/env node
// Owned by T08. The `gitai-api` command (09 section 5.0): `serve` (default), `migrate` (T04's runner),
// `reencrypt-secrets` (T47). Later tasks add their subcommand registration lines here (09 section 10 A4).
import { connectStores, loadConfig, migrate } from "@gitai/core";
import { Command } from "commander";
import { serve } from "./app.js";
import { reencryptMain } from "./reencrypt.js";
import { cliMain } from "./replay.js";

const program = new Command("gitai-api").description("git-ai Teams server");

program
  .command("serve", { isDefault: true })
  .description("serve the HTTP api on port 8080 (default)")
  .action(async () => {
    await serve(loadConfig());
  });

program
  .command("migrate")
  .description("apply the Postgres and ClickHouse migrations and seed the default org")
  .action(async () => {
    await migrate.run(loadConfig());
  });

program
  .command("reencrypt-secrets")
  .description("re-encrypt stored secrets with the current key (owner: T47)")
  .action(async () => {
    process.exitCode = await reencryptMain(await connectStores(loadConfig()));
  });

program
  .command("replay-raw")
  .description("re-ingest archived raw/ batches: --kind --from --to [--org] (owner: T15)")
  .argument("[args...]")
  .allowUnknownOption()
  .helpOption(false)
  .action(async (args: string[]) => {
    process.exitCode = await cliMain(args);
  });

try {
  await program.parseAsync();
} catch (e) {
  // the message names every missing or invalid variable (ConfigError) and never holds a secret (`Config` redacts them)
  process.stderr.write(`gitai-api: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
