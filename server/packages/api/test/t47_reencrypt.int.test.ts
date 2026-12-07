// T47: `reencrypt-secrets` (09 section 10 G39 item 13; T43's rotate-secrets-encryption-key runbook calls it).
import { crypto } from "@gitai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reencryptSecrets } from "../src/reencrypt.js";
import { createScratch, type Scratch } from "./support.js";

const OLD_KEY = Buffer.alloc(32, 3);
const NEW_KEY = Buffer.alloc(32, 9);
const ALIEN_KEY = Buffer.alloc(32, 5);

let scratch: Scratch;

beforeAll(async () => {
  scratch = await createScratch({
    SECRETS_ENCRYPTION_KEY: NEW_KEY.toString("base64"),
    SECRETS_ENCRYPTION_KEY_PREVIOUS: OLD_KEY.toString("base64"),
  });
});

afterAll(async () => {
  await scratch.drop();
});

async function provider(id: string, plain: string | null, key: Buffer): Promise<void> {
  const enc = plain === null ? null : Buffer.from(crypto.sealWith(key, new TextEncoder().encode(plain)));
  await scratch.owner.query(
    "INSERT INTO oidc_providers (id, name, issuer_url, client_id, client_secret_enc) VALUES ($1, $1, 'https://i.example', 'c', $2)",
    [id, enc],
  );
}

async function stored(id: string): Promise<Buffer | null> {
  const r = await scratch.owner.query<{ client_secret_enc: Buffer | null }>(
    "SELECT client_secret_enc FROM oidc_providers WHERE id = $1",
    [id],
  );
  return r.rows[0]?.client_secret_enc ?? null;
}

describe("reencrypt-secrets", () => {
  it("reencrypt_secrets_rotates_and_is_idempotent", async () => {
    await provider("idp-old", "secret-old", OLD_KEY);
    await provider("idp-new", "secret-new", NEW_KEY);
    await provider("idp-none", null, NEW_KEY);
    const newBefore = await stored("idp-new");

    expect(await reencryptSecrets(scratch.stores)).toEqual({ reencrypted: 1 });
    const oldRow = await stored("idp-old");
    // readable with the current key alone: the previous key is no longer needed
    expect(
      new TextDecoder().decode(crypto.openWith(NEW_KEY, new Uint8Array(oldRow ?? Buffer.alloc(0)))),
    ).toBe("secret-old");
    expect(await stored("idp-new")).toEqual(newBefore);
    expect(await stored("idp-none")).toBeNull();

    const audits = await scratch.owner.query<{ details: { count: number }; org_id: string | null }>(
      "SELECT details, org_id FROM audit_log WHERE action = 'secrets.reencrypt'",
    );
    expect(audits.rows).toEqual([{ details: { count: 1 }, org_id: null }]);

    // run twice: nothing changes and no second audit row
    expect(await reencryptSecrets(scratch.stores)).toEqual({ reencrypted: 0 });
    expect(await stored("idp-old")).toEqual(oldRow);
    expect(
      (await scratch.owner.query("SELECT 1 FROM audit_log WHERE action = 'secrets.reencrypt'")).rows,
    ).toHaveLength(1);
  });

  it("a value that neither key opens fails the whole run and changes nothing", async () => {
    await provider("idp-alien", "alien-secret", ALIEN_KEY);
    await provider("idp-ok", "ok-secret", OLD_KEY);
    const before = await stored("idp-ok");
    await expect(reencryptSecrets(scratch.stores)).rejects.toThrow();
    expect(await stored("idp-ok")).toEqual(before);
  });
});
