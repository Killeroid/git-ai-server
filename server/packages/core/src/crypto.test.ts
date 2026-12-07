import { describe, expect, it } from "vitest";
import { TEST_KEY_A, TEST_KEY_B, testConfig } from "../test/fixtures.js";
import { open, seal } from "./crypto.js";
import { AppError } from "./error.js";

describe("crypto", () => {
  // 09 section 10 G35 and G36 item 19 (SECRETS_ENCRYPTION_KEY, rotation)
  it("crypto_seal_open_roundtrip_and_rotation", () => {
    const plain = new TextEncoder().encode("client secret");
    const a = testConfig({ SECRETS_ENCRYPTION_KEY: TEST_KEY_A });
    const sealed = seal(a, plain);
    expect(sealed.length).toBe(12 + plain.length + 16);
    expect(seal(a, plain)).not.toEqual(sealed);
    expect(open(a, sealed)).toEqual(plain);

    const rotated = testConfig({
      SECRETS_ENCRYPTION_KEY: TEST_KEY_B,
      SECRETS_ENCRYPTION_KEY_PREVIOUS: TEST_KEY_A,
    });
    expect(open(rotated, sealed)).toEqual(plain);

    const neither = testConfig({ SECRETS_ENCRYPTION_KEY: TEST_KEY_B });
    expect(() => open(neither, sealed)).toThrow(AppError);
    try {
      open(neither, sealed);
    } catch (e) {
      expect(e instanceof AppError && e.kind).toBe("internal");
    }
  });

  it("open_rejects_tampered_and_short_input", () => {
    const a = testConfig();
    const sealed = seal(a, new Uint8Array([1, 2, 3]));
    const tampered = Uint8Array.from(sealed);
    tampered[13] = (tampered[13] ?? 0) ^ 1;
    expect(() => open(a, tampered)).toThrow(AppError);
    expect(() => open(a, new Uint8Array(10))).toThrow(AppError);
  });
});
