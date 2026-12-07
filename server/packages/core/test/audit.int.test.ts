import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { record } from "../src/audit.js";
import { withOrg, withPlatform } from "../src/db/index.js";
import { newId } from "../src/ids.js";
import { createTestSchema, newOrg, type TestSchema } from "./support.js";

let t: TestSchema;

beforeAll(async () => {
  t = await createTestSchema();
});
afterAll(async () => {
  await t.drop();
});

const failure = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe("audit.record", () => {
  // PLT-020, run as the runtime login so row-level security applies
  it("audit_record_in_transaction", async () => {
    const org = newOrg();
    const actor = newId();
    const rolledBack = await failure(
      withOrg(t, org, async (tx) => {
        await record(tx, org, actor, "x.rolled_back", "t1", { a: 1 });
        return Promise.reject(new RangeError("rollback"));
      }),
    );
    expect(rolledBack).toBeInstanceOf(RangeError);
    expect(
      await t.ownerDb.selectFrom("audit_log").select("id").where("org_id", "=", org).execute(),
    ).toHaveLength(0);

    await withOrg(t, org, (tx) =>
      record(tx, org, actor, "x.kept", "t2", { list: [1, 2], nested: { ok: true }, none: null }),
    );
    const rows = await t.ownerDb.selectFrom("audit_log").selectAll().where("org_id", "=", org).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      org_id: org,
      actor_person_id: actor,
      action: "x.kept",
      target: "t2",
      details: { list: [1, 2], nested: { ok: true }, none: null },
    });
    expect(rows[0]?.at).toBeInstanceOf(Date);
  });

  it("audit_record_is_refused_by_rls_outside_the_right_helper", async () => {
    const org = newOrg();
    const other = newOrg();
    // An org row for another org, and a platform (null org) row, are both refused inside withOrg.
    expect(
      await failure(withOrg(t, org, (tx) => record(tx, other, null, "x.cross", "t", {}))),
    ).not.toBeNull();
    expect(
      await failure(withOrg(t, org, (tx) => record(tx, null, null, "x.platform", "t", {}))),
    ).not.toBeNull();
    expect(
      await t.ownerDb
        .selectFrom("audit_log")
        .select("id")
        .where("action", "in", ["x.cross", "x.platform"])
        .execute(),
    ).toHaveLength(0);
  });

  it("audit_record_platform_action_has_no_org", async () => {
    const target = `platform-${newId()}`;
    await withPlatform(t, (tx) => record(tx, null, null, "platform.test", target, {}));
    const rows = await t.ownerDb.selectFrom("audit_log").selectAll().where("target", "=", target).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.org_id).toBeNull();
    expect(rows[0]?.actor_person_id).toBeNull();
  });
});
