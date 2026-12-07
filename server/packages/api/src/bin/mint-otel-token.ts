#!/usr/bin/env node
// Owned by T19 (09 section 10 F2, G36 item 15). Prints one OTel JWT and nothing else on stdout:
//   node server/packages/api/dist/bin/mint-otel-token.js --shared --days 120
//   node server/packages/api/dist/bin/mint-otel-token.js --email alice@example.com --minutes 60 [--org <slug>]
// `--expires-in-seconds <int>` (may be negative) overrides the lifetime, so tests can mint an expired token.
// The shared token is a secret: ops store it in Key Vault (`otel-shared-token`); never commit it.
import {
  AppError,
  connectStores,
  db,
  loadConfig,
  SystemClock,
  type Config,
  type Stores,
  type Uuid,
} from "@gitai/core";
import { Command, InvalidArgumentError } from "commander";
import { buildClaims, loadOtelKey, otelKey, type OtelKey } from "../otel-jwt.js";

interface Options {
  shared?: true;
  email?: string;
  org?: string;
  days?: number;
  minutes?: number;
  expiresInSeconds?: number;
}

function integer(text: string): number {
  if (!/^-?\d+$/.test(text)) {
    throw new InvalidArgumentError("expected an integer");
  }
  return Number(text);
}

/** The lifetime in seconds: `--expires-in-seconds`, else `--days`, else `--minutes`, else (people only) the configured default. */
function lifetime(opts: Options, config: Config): number {
  if (opts.expiresInSeconds !== undefined) {
    return opts.expiresInSeconds;
  }
  if (opts.days !== undefined) {
    return opts.days * 86400;
  }
  if (opts.minutes !== undefined) {
    return opts.minutes * 60;
  }
  if (opts.shared === true) {
    throw AppError.invalidRequest("--shared needs --days (or --expires-in-seconds)");
  }
  return config.otel_token_ttl_seconds;
}

async function personClaims(stores: Stores, email: string, org: string | undefined) {
  // memberships are org-scoped rows: read them as the platform
  return db.withPlatform(stores, async (tx) => {
    const person = await tx
      .selectFrom("people")
      .select(["id", "primary_email"])
      .where((eb) => eb(eb.fn<string>("lower", ["primary_email"]), "=", email.toLowerCase()))
      .where("active", "=", true)
      .executeTakeFirst();
    if (person === undefined) {
      throw AppError.invalidRequest(`no active person with the address ${email}`);
    }
    const target =
      org === undefined
        ? await tx
            .selectFrom("org_memberships")
            .select("org_id")
            .where("person_id", "=", person.id)
            .where("is_home", "=", true)
            .executeTakeFirst()
        : await tx.selectFrom("orgs").select("id as org_id").where("slug", "=", org).executeTakeFirst();
    if (target === undefined) {
      throw AppError.invalidRequest(org === undefined ? "the person has no home org" : `unknown org ${org}`);
    }
    const org_id: Uuid = target.org_id;
    return { sub: person.id, email: person.primary_email, org_id };
  });
}

async function mint(opts: Options): Promise<string> {
  if ((opts.shared === true) === (opts.email !== undefined)) {
    throw AppError.invalidRequest("give exactly one of --shared and --email");
  }
  const config = loadConfig();
  const ttl = lifetime(opts, config);
  if (opts.shared === true) {
    if (config.otel_jwt_private_key_path === null) {
      throw AppError.invalidRequest("OTEL_JWT_PRIVATE_KEY_PATH is not set");
    }
    const key: OtelKey = await loadOtelKey(config.otel_jwt_private_key_path);
    return key.sign(buildClaims(config, { sub: "shared", email: "shared" }, new SystemClock().now(), ttl));
  }
  const stores = await connectStores(config);
  try {
    const subject = await personClaims(stores, opts.email ?? "", opts.org);
    // registers the key in `signing_keys` too (an upsert), so the token verifies even before the api has started
    const key = await otelKey(stores);
    return await key.sign(buildClaims(config, subject, stores.clock.now(), ttl));
  } finally {
    await stores.close();
  }
}

const program = new Command("mint-otel-token")
  .description("print an OTel JWT (shared pilot token, or one for a person)")
  .option("--shared", "a long-lived token whose sub and email are `shared`")
  .option("--email <address>", "a token for this person")
  .option("--org <slug>", "org_id claim of the person's token (default: the person's home org)")
  .option("--days <n>", "lifetime in days", integer)
  .option("--minutes <n>", "lifetime in minutes", integer)
  .option(
    "--expires-in-seconds <n>",
    "lifetime in seconds, may be negative (an expired token for tests)",
    integer,
  );

try {
  await program.parseAsync();
  process.stdout.write(`${await mint(program.opts<Options>())}\n`);
} catch (e) {
  process.stderr.write(`mint-otel-token: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
