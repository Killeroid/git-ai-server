// Owned by ADM1. The switches that stop email-code sign-in without touching an org's `email_code_enabled` column:
// the org setting `auth.email_code_enabled` (an org admin turns codes off for the org) and the platform kill switch
// (env `PLATFORM_EMAIL_CODE_DISABLED`, or the deployment row `auth.email_code_platform` written by
// `PUT /v1/platform/auth/email-code`). Either one off means no code is issued or accepted for that org (all orgs for the
// kill switch).
import type { Tx } from "./db/index.js";
import type { Uuid } from "./ids.js";
import * as settings from "./settings.js";
import { getLogger } from "./telemetry.js";
import type { Stores } from "./stores.js";

/** The `deployment_settings` key of the platform switch (not a registry key: org admins never see it). */
export const PLATFORM_KEY = "auth.email_code_platform";

export interface PlatformSwitch {
  /** the stored value; true when no row exists */
  enabled: boolean;
  /** `PLATFORM_EMAIL_CODE_DISABLED` */
  env_disabled: boolean;
  /** true when codes may be used at all: enabled by the row and not disabled by the environment */
  effective: boolean;
}

let warned = false;

/** `tx` comes from `withPlatform`. */
export async function platformSwitch(stores: Stores, tx: Tx): Promise<PlatformSwitch> {
  const row = await tx
    .selectFrom("deployment_settings")
    .select("value")
    .where("key", "=", PLATFORM_KEY)
    .executeTakeFirst();
  // strict: only a stored `true` or `false` counts; anything else is a malformed row and fails closed (codes off), logged once
  let enabled = true;
  if (row !== undefined) {
    enabled = row.value === true;
    if (typeof row.value !== "boolean" && !warned) {
      warned = true;
      getLogger().error({ key: PLATFORM_KEY }, "the platform email-code switch is malformed: codes are off");
    }
  }
  const env_disabled = stores.config.platform_email_code_disabled;
  return { enabled, env_disabled, effective: enabled && !env_disabled };
}

/** Orgs whose admins turned `auth.email_code_enabled` off. `tx` comes from `withPlatform`. */
export function orgsWithCodesOff(tx: Tx): Promise<Set<Uuid>> {
  return settings.orgsWhere(tx, "auth.email_code_enabled", false);
}
