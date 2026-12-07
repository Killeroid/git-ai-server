// Shared library. Owned by T03.
// The package entry (09 section 5.1): the one place `export *` is allowed. Namespaces: settings, audit, ch, db,
// crypto, policy, notes, jobs, migrate, email, pending.
export * from "./config.js";
export * from "./error.js";
export * from "./clock.js";
export * from "./ids.js";
export * from "./json.js";
export * from "./blob.js";
export * from "./stores.js";
export * from "./raw.js";
export * from "./telemetry.js";
export * from "./auth/index.js";
export type { Db, Tx } from "./db/index.js";
export { sql } from "kysely"; // T40: the api has no kysely dependency of its own (a registration line, AGENTS.md section 5)
export type { DB as Database } from "./db/schema.generated.js";

export * as db from "./db/index.js";
export * as settings from "./settings.js";
export * as audit from "./audit.js";
export * as ch from "./ch.js";
export * as crypto from "./crypto.js";
export * as notes from "./notes.js";
export * as jobs from "./jobs.js";
export type { ClaimedJob, JobKind, JobOutcome, NewJob } from "./jobs.js";
export * as migrate from "./migrate.js";
export * as email from "./email.js";
export * as pending from "./pending.js";
export * as directory from "./directory/index.js";
export * as oauth from "./oauth.js";
export * as exclusion from "./exclusion.js";
export * as productionConfig from "./production-config.js";
export * as seatCosts from "./seat-costs.js";
export * as emailCode from "./email_code.js";
export * as retention from "./retention.js";
