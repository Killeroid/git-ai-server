import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { withOrg } from "../src/db/index.js";
import { AppError } from "../src/error.js";
import { newId } from "../src/ids.js";
import { get, set, value } from "../src/settings.js";
import { createTestSchema, newOrg, type TestSchema } from "./support.js";

let t: TestSchema;
const actor = newId();

beforeAll(async () => {
  t = await createTestSchema();
});
afterAll(async () => {
  await t.drop();
});

async function deploymentRow(key: string, v: unknown, locked = false): Promise<void> {
  await sql`INSERT INTO deployment_settings (key, value, locked) VALUES (${key}, ${JSON.stringify(v)}::jsonb, ${locked})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, locked = EXCLUDED.locked`.execute(
    t.ownerDb,
  );
}

async function clearDeployment(key: string): Promise<void> {
  await sql`DELETE FROM deployment_settings WHERE key = ${key}`.execute(t.ownerDb);
}

async function orgRow(org: string, key: string, v: unknown): Promise<void> {
  await sql`INSERT INTO settings (org_id, key, value) VALUES (${org}, ${key}, ${JSON.stringify(v)}::jsonb)
            ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value`.execute(t.ownerDb);
}

describe("settings", () => {
  // PLT-019 AC2, PRV-001
  it("settings_default_then_set", async () => {
    const org = newOrg();
    expect(await withOrg(t, org, (tx) => value(tx, org, "per_person_views", z.boolean()))).toBe(false);
    await withOrg(t, org, (tx) => set(tx, org, "per_person_views", true, actor));
    expect(await withOrg(t, org, (tx) => value(tx, org, "per_person_views", z.boolean()))).toBe(true);
    const audit = await t.ownerDb.selectFrom("audit_log").selectAll().where("org_id", "=", org).execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "settings.update",
      target: "per_person_views",
      actor_person_id: actor,
      details: { value: true },
    });
  });

  it("settings_set_is_idempotent", async () => {
    const org = newOrg();
    await withOrg(t, org, (tx) => set(tx, org, "min_team_size", 7, actor));
    await withOrg(t, org, (tx) => set(tx, org, "min_team_size", 7, actor));
    const rows = await t.ownerDb.selectFrom("settings").selectAll().where("org_id", "=", org).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe(7);
    const audit = await t.ownerDb.selectFrom("audit_log").select("id").where("org_id", "=", org).execute();
    expect(audit).toHaveLength(2);
  });

  it("settings_set_stores_null_and_arrays_as_json", async () => {
    const org = newOrg();
    await withOrg(t, org, (tx) => set(tx, org, "retention_days.transcripts", null, actor));
    await withOrg(t, org, (tx) => set(tx, org, "production_environments", ["live"], actor));
    expect(await withOrg(t, org, (tx) => get(tx, org, "retention_days.transcripts"))).toEqual({
      value: null,
      source: "org",
      locked: false,
    });
    expect((await withOrg(t, org, (tx) => get(tx, org, "production_environments"))).value).toEqual(["live"]);
  });

  it("settings_rejects_unknown_key", async () => {
    const org = newOrg();
    const error = await withOrg(t, org, (tx) => set(tx, org, "nope", 1, actor)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect(error instanceof AppError && error.kind).toBe("invalid_request");
    const read = await withOrg(t, org, (tx) => get(tx, org, "nope")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(read instanceof AppError && read.kind).toBe("invalid_request");
  });

  it("settings_get_rejects_unknown_key_before_querying", async () => {
    const org = newOrg();
    await orgRow(org, "legacy_unknown", 1); // a stored row does not make an unknown key readable
    const error = await withOrg(t, org, (tx) => get(tx, org, "legacy_unknown")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error instanceof AppError && error.kind).toBe("invalid_request");
  });

  it("settings_value_rejects_a_stored_value_the_schema_refuses", async () => {
    const org = newOrg();
    await orgRow(org, "min_team_size", "five");
    const error = await withOrg(t, org, (tx) => value(tx, org, "min_team_size", z.number())).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error instanceof AppError && error.kind).toBe("internal");
    expect(error instanceof AppError && error.message).not.toContain("min_team_size");
  });

  // ORG-011
  it("settings_layering_order", async () => {
    const org = newOrg();
    const key = "min_team_size";
    await deploymentRow(key, 9);
    await orgRow(org, key, 3);
    expect(await withOrg(t, org, (tx) => get(tx, org, key))).toEqual({
      value: 3,
      source: "org",
      locked: false,
    });
    await sql`DELETE FROM settings WHERE org_id = ${org} AND key = ${key}`.execute(t.ownerDb);
    expect(await withOrg(t, org, (tx) => get(tx, org, key))).toEqual({
      value: 9,
      source: "deployment",
      locked: false,
    });
    await clearDeployment(key);
    expect(await withOrg(t, org, (tx) => get(tx, org, key))).toEqual({
      value: 5,
      source: "builtin",
      locked: false,
    });
  });

  it("settings_locked_ignores_org_value", async () => {
    const org = newOrg();
    const key = "untracked_grace_hours";
    await deploymentRow(key, 48, true);
    await orgRow(org, key, 1);
    expect(await withOrg(t, org, (tx) => get(tx, org, key))).toEqual({
      value: 48,
      source: "deployment",
      locked: true,
    });
    await clearDeployment(key);
  });

  it("list_setting_merge", async () => {
    const org = newOrg();
    const key = "prompt_exclusion_patterns";
    await deploymentRow(key, ["github.com/a/*", "github.com/b/*"]);
    await orgRow(org, key, { add: ["github.com/c/*"], remove: ["github.com/a/*"] });
    expect(await withOrg(t, org, (tx) => get(tx, org, key))).toEqual({
      value: ["github.com/b/*", "github.com/c/*"],
      source: "org",
      locked: false,
    });
    await clearDeployment(key);
    // Without a deployment list the org adds to the built-in empty list.
    expect((await withOrg(t, org, (tx) => get(tx, org, key))).value).toEqual(["github.com/c/*"]);
    await sql`DELETE FROM settings WHERE org_id = ${org} AND key = ${key}`.execute(t.ownerDb);
  });
});
