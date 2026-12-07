import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg, withPlatform } from "../src/db/index.js";
import { newId } from "../src/ids.js";
import { createTestSchema, newOrg, type TestSchema } from "./support.js";

// One connection for the runtime login, so "the same pooled connection" is the same connection.
let t: TestSchema;
const orgA = newOrg();
const orgB = newOrg();

beforeAll(async () => {
  t = await createTestSchema({ appPoolMax: 1 });
  for (const org of [orgA, orgB]) {
    await t.ownerDb
      .insertInto("settings")
      .values({ org_id: org, key: "min_team_size", value: "5" })
      .execute();
    await t.ownerDb
      .insertInto("raw_batches")
      .values({
        id: newId(),
        org_id: org,
        kind: "notes",
        blob_key: `raw/${org}/x`,
        size_bytes: 1,
        received_at: new Date("2026-01-01T00:00:00Z"),
      })
      .execute();
  }
});
afterAll(async () => {
  await t.drop();
});

const orgsOf = (rows: { org_id: string }[]): string[] => rows.map((r) => r.org_id).sort();

describe("withOrg and withPlatform", () => {
  // ORG-007
  it("with_org_hides_other_orgs", async () => {
    const settingsIn = (org: string) =>
      withOrg(t, org, (tx) => tx.selectFrom("settings").select("org_id").execute());
    const rawIn = (org: string) =>
      withOrg(t, org, (tx) => tx.selectFrom("raw_batches").select("org_id").execute());

    expect(orgsOf(await settingsIn(orgA))).toEqual([orgA]);
    expect(orgsOf(await rawIn(orgA))).toEqual([orgA]);
    expect(orgsOf(await settingsIn(orgB))).toEqual([orgB]);
    expect(orgsOf(await rawIn(orgB))).toEqual([orgB]);

    const all = await withPlatform(t, (tx) => tx.selectFrom("settings").select("org_id").execute());
    expect(orgsOf(all)).toEqual([orgA, orgB].sort());

    // The same pooled connection, outside any helper: the settings are '' (not unset) and the policy still holds.
    const outside = await t.appDb.selectFrom("settings").select("org_id").execute();
    expect(outside).toEqual([]);
    const outsideRaw = await t.appDb.selectFrom("raw_batches").select("org_id").execute();
    expect(outsideRaw).toEqual([]);
  });

  it("with_org_commits_on_success_and_rolls_back_on_error", async () => {
    const org = newOrg();
    await withOrg(t, org, (tx) =>
      tx.insertInto("settings").values({ org_id: org, key: "committed", value: "1" }).execute(),
    );
    const failure = await withOrg(t, org, async (tx) => {
      await tx.insertInto("settings").values({ org_id: org, key: "rolled_back", value: "1" }).execute();
      return Promise.reject(new RangeError("boom"));
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(RangeError);
    const keys = await withOrg(t, org, (tx) => tx.selectFrom("settings").select("key").execute());
    expect(keys.map((k) => k.key)).toEqual(["committed"]);
  });

  it("with_org_cannot_write_another_orgs_rows", async () => {
    const error = await withOrg(t, orgA, (tx) =>
      tx.insertInto("settings").values({ org_id: orgB, key: "intruder", value: "1" }).execute(),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).not.toBeNull();
  });

  it("with_org_supports_repeatable_read", async () => {
    const rows = await withOrg(t, orgA, (tx) => tx.selectFrom("settings").select("org_id").execute(), {
      isolation: "repeatable read",
    });
    expect(orgsOf(rows)).toEqual([orgA]);
  });
});
