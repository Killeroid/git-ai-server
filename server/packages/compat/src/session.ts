import { call } from "./errors.js";
import { native } from "./native.js";

/** The git-ai session key of a Claude Code session: upstream `generate_session_id(uuid, "claude")`, which is
 * `"s_" + sha256("claude:" + uuid)[0..14]` (OTL-017). */
export function claudeSessionKey(external_uuid: string): string {
  return call(() => native.claudeSessionKey(external_uuid));
}
