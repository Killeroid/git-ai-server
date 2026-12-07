import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Config } from "./config.js";
import { AppError } from "./error.js";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** AES-256-GCM: `nonce(12) || ciphertext || tag(16)` with a random nonce. */
export function sealWith(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Uint8Array.from(Buffer.concat([nonce, body, cipher.getAuthTag()]));
}

/** Opens a value made by `sealWith`; throws `AppError.internal` when the key is wrong or the data was changed. */
export function openWith(key: Uint8Array, sealed: Uint8Array): Uint8Array {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) {
    throw AppError.internal("sealed value is too short");
  }
  try {
    const nonce = sealed.subarray(0, NONCE_BYTES);
    const tag = sealed.subarray(sealed.length - TAG_BYTES);
    const body = sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    return Uint8Array.from(Buffer.concat([decipher.update(body), decipher.final()]));
  } catch (e) {
    throw AppError.internal(e);
  }
}

/** Seals with the current `SECRETS_ENCRYPTION_KEY` (09 section 10 G35). */
export function seal(config: Config, plaintext: Uint8Array): Uint8Array {
  return sealWith(config.secrets_encryption_key.reveal(), plaintext);
}

/** Opens with the current key, then with `SECRETS_ENCRYPTION_KEY_PREVIOUS` during a rotation (09 section 10 G36 item 19). */
export function open(config: Config, sealed: Uint8Array): Uint8Array {
  try {
    return openWith(config.secrets_encryption_key.reveal(), sealed);
  } catch (e) {
    const previous = config.secrets_encryption_key_previous;
    if (previous === null) {
      throw e;
    }
    return openWith(previous.reveal(), sealed);
  }
}
