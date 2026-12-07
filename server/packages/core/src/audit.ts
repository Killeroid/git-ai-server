import { sql } from "kysely";
import type { Tx } from "./db/index.js";
import { newId, type Uuid } from "./ids.js";
import { jsonText, type JsonValue } from "./json.js";

/**
 * Appends one `audit_log` row (PLT-020) in the caller's transaction. An org row (`org` set) needs a `Tx` from
 * `withOrg` for that org; a platform action (`org` null, 09 section 10 G36 item 6) needs `withPlatform`, because
 * row-level security refuses both outside them. `at` is the Postgres transaction time: the signature has no
 * clock, so tests that move the test clock must not assert on it.
 */
export async function record(
  tx: Tx,
  org: Uuid | null,
  actor: Uuid | null,
  action: string,
  target: string,
  details: JsonValue,
): Promise<void> {
  await tx
    .insertInto("audit_log")
    .values({
      id: newId(),
      org_id: org,
      actor_person_id: actor,
      action,
      target,
      details: sql`${jsonText(details)}::jsonb`,
      at: sql`now()`,
    })
    .execute();
}
