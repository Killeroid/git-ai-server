// Owned by T22. The GitHub App JWT (09 section 5.7): RS256, `iat` = now - 60 s (clock drift), `exp` = now + 540 s,
// `iss` = the App id.
import { createPrivateKey, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import { GhError } from "./error.js";

const IAT_SKEW_S = 60;
const EXP_S = 540;

/**
 * `createPrivateKey` accepts both PKCS#1 (`BEGIN RSA PRIVATE KEY`, what GitHub downloads) and PKCS#8; jose's
 * `importPKCS8` rejects the first form.
 */
export function loadPrivateKey(pem: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch (cause) {
    // the PEM is a secret: neither it nor the parser's message goes into ours
    throw new GhError("not_configured", "the GitHub App private key is not a valid PEM private key", {
      cause,
    });
  }
}

export function appJwt(key: KeyObject, app_id: string, now: Date): Promise<string> {
  const seconds = Math.floor(now.getTime() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(app_id)
    .setIssuedAt(seconds - IAT_SKEW_S)
    .setExpirationTime(seconds + EXP_S)
    .sign(key);
}
