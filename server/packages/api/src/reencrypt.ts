// Owned by T47. The `reencrypt-secrets` subcommand (09 section 10 G39 item 13; T43's rotate-secrets-encryption-key
// runbook calls it): in one `db.withPlatform` transaction every `oidc_providers.client_secret_enc` that the current
// `SECRETS_ENCRYPTION_KEY` cannot open on its own is opened with `SECRETS_ENCRYPTION_KEY_PREVIOUS` and sealed again with
// the current key. A value neither key opens fails the whole run (nothing is written). Idempotent: a value already sealed with
// the current key is left alone, so a second run changes nothing and writes no audit row; a run that changed rows writes
// one `secrets.reencrypt` row (org NULL) with the count.
import { audit, AppError, crypto, db, type Stores } from "@gitai/core";

export async function reencryptSecrets(stores: Stores): Promise<{ reencrypted: number }> {
  const { config } = stores;
  return db.withPlatform(stores, async (tx) => {
    const rows = await tx
      .selectFrom("oidc_providers")
      .select(["id", "client_secret_enc"])
      .where("client_secret_enc", "is not", null)
      .forUpdate()
      .execute();
    let reencrypted = 0;
    for (const row of rows) {
      if (row.client_secret_enc === null) {
        continue;
      }
      const sealed = new Uint8Array(row.client_secret_enc);
      try {
        crypto.openWith(config.secrets_encryption_key.reveal(), sealed);
        continue; // already sealed with the current key
      } catch {
        // not the current key: fall through to the previous one
      }
      const plain = crypto.open(config, sealed); // current key, then the previous one; throws AppError.internal otherwise
      await tx
        .updateTable("oidc_providers")
        .set({ client_secret_enc: Buffer.from(crypto.seal(config, plain)) })
        .where("id", "=", row.id)
        .execute();
      reencrypted += 1;
    }
    if (reencrypted > 0) {
      await audit.record(tx, null, null, "secrets.reencrypt", "oidc_providers", { count: reencrypted });
    }
    return { reencrypted };
  });
}

/** The `reencrypt-secrets` command: prints the count; a failure leaves every value as it was. */
export async function reencryptMain(stores: Stores): Promise<number> {
  try {
    const { reencrypted } = await reencryptSecrets(stores);
    process.stdout.write(`reencrypted ${String(reencrypted)} secret(s)\n`);
    return 0;
  } catch (e) {
    const message = e instanceof AppError ? e.message : "unexpected error";
    process.stderr.write(`gitai-api: reencrypt-secrets failed: ${message}\n`);
    return 1;
  } finally {
    await stores.close();
  }
}
