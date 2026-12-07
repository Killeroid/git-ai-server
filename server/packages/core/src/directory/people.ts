// Owned by T10. People and identities (09 section 10 G35 item 3, G36 items 3 and 7): finding or creating the person
// of a sign-in, memberships, the platform grant for PLATFORM_SUPERUSER_EMAILS and join requests.
import { sql } from "kysely";
import { z } from "zod";
import * as audit from "../audit.js";
import type { Role } from "../auth/principal.js";
import { withOrg, withPlatform, type Tx } from "../db/index.js";
import * as email from "../email.js";
import * as emailCode from "../email_code.js";
import { newId, type Uuid } from "../ids.js";
import * as settings from "../settings.js";
import type { Stores } from "../stores.js";
import type { DirectoryUser, GraphClient } from "./graph.js";
import { ENTRA_PROVIDER_ID, loginError, type OidcIdentity } from "./oidc.js";
import { syncUserGroups } from "./sync.js";

export interface IdentityInput {
  provider: string;
  subject: string;
  /** lowercase */
  email: string;
  display_name: string;
  /**
   * may the address link an existing person and belong to the person (provider trusts emails and `email_verified` is
   * not false). An untrusted sign-in creates a person that owns no address (T10-R2).
   */
  trusted: boolean;
  /**
   * does the address come from the directory (or a provider that vouches for it): only then may it overwrite the
   * person's stored address and name, so a sign-in claim and the sync cannot flip-flop (T10-R4)
   */
  authoritative: boolean;
}

/** The stored address of a person whose only tie to an address is an untrusted sign-in (never a real mailbox). */
const unverifiedAddress = (person: Uuid): string => `${person}@unverified.invalid`;

/**
 * Finds the person by `(provider, subject)`; else, when the address is trusted, by primary email; else creates one.
 * An address owned by another person that cannot be trusted is `id_token_invalid`. `active` null leaves the flag
 * alone (a sign-in never re-activates anyone); a boolean sets it, with `deactivated_at`. Writes only what differs, so
 * a repeat changes no row. Returns the person and whether any row changed.
 */
export async function upsertIdentity(
  tx: Tx,
  org: Uuid | null,
  input: IdentityInput,
  active: boolean | null,
  now: Date,
): Promise<{ person_id: Uuid; changed: boolean }> {
  let changed = false;
  const byEmail = await tx
    .selectFrom("people")
    .select("id")
    .where(sql<boolean>`lower(primary_email) = ${input.email}`)
    .executeTakeFirst();
  const identity = await tx
    .selectFrom("person_identities")
    .select("person_id")
    .where("provider", "=", input.provider)
    .where("subject", "=", input.subject)
    .executeTakeFirst();
  let person_id = identity?.person_id;
  if (person_id === undefined && byEmail !== undefined) {
    if (!input.trusted) {
      throw loginError("id_token_invalid");
    }
    person_id = byEmail.id;
  }
  if (person_id === undefined) {
    person_id = newId();
    await tx
      .insertInto("people")
      .values({
        id: person_id,
        display_name: input.display_name,
        primary_email: input.trusted ? input.email : unverifiedAddress(person_id),
        active: active ?? true,
        deactivated_at: active === false ? now : null,
      })
      .execute();
    changed = true;
  } else {
    const row = await tx
      .selectFrom("people")
      .select(["display_name", "primary_email", "active", "deactivated_at"])
      .where("id", "=", person_id)
      .executeTakeFirstOrThrow();
    const patch: {
      display_name?: string;
      primary_email?: string;
      active?: boolean;
      deactivated_at?: Date | null;
    } = {};
    if (row.display_name !== input.display_name && (input.authoritative || !input.trusted)) {
      patch.display_name = input.display_name;
    }
    if (
      input.trusted &&
      input.authoritative &&
      row.primary_email !== input.email &&
      (byEmail === undefined || byEmail.id === person_id)
    ) {
      patch.primary_email = input.email;
    }
    if (active !== null && (row.active !== active || (active && row.deactivated_at !== null))) {
      patch.active = active;
      patch.deactivated_at = active ? null : (row.deactivated_at ?? now);
    }
    if (Object.keys(patch).length > 0) {
      await tx.updateTable("people").set(patch).where("id", "=", person_id).execute();
      changed = true;
    }
  }
  const linked = await tx
    .insertInto("person_identities")
    .values({ provider: input.provider, subject: input.subject, person_id })
    .onConflict((oc) => oc.columns(["provider", "subject"]).doNothing())
    .executeTakeFirst();
  changed ||= (linked.numInsertedOrUpdatedRows ?? 0n) > 0n;
  if (!input.trusted) {
    return { person_id, changed };
  }
  // the address row: take an unowned one (D31, IDN-003), never one that belongs to someone else
  await tx
    .insertInto("person_emails")
    .values({ email: input.email, person_id, source: "idp" })
    .onConflict((oc) =>
      oc.column("email").doUpdateSet({ person_id }).where("person_emails.person_id", "is", null),
    )
    .execute();
  const owner = await tx
    .selectFrom("person_emails")
    .select("person_id")
    .where("email", "=", input.email)
    .executeTakeFirst();
  if (owner?.person_id !== null && owner?.person_id !== undefined && owner.person_id !== person_id) {
    const seen = await tx
      .selectFrom("audit_log")
      .select("id")
      .where("action", "=", "identity.email_conflict")
      .where("target", "=", person_id)
      .executeTakeFirst();
    if (seen === undefined) {
      await audit.record(tx, org, null, "identity.email_conflict", person_id, {
        other_person_id: owner.person_id,
      });
    }
  }
  return { person_id, changed };
}

/** The directory (Entra) form of `upsertIdentity` (task interface): `entra-default` and the `oid`, sets `active`. */
export async function upsertPerson(stores: Stores, org: Uuid, u: DirectoryUser): Promise<Uuid> {
  const now = stores.clock.now();
  const r = await withPlatform(stores, (tx) =>
    upsertIdentity(
      tx,
      org,
      {
        provider: ENTRA_PROVIDER_ID,
        subject: u.oid,
        email: u.email,
        display_name: u.display_name,
        trusted: true,
        authoritative: true,
      },
      u.account_enabled,
      now,
    ),
  );
  return r.person_id;
}

/** Inserts a membership if missing; an `entra` row follows `role`; a `manual` role is never changed (IDN-040). Returns whether a row changed. */
export async function ensureMembership(
  tx: Tx,
  org_id: Uuid,
  person_id: Uuid,
  role: Role,
  source: "entra" | "manual",
): Promise<boolean> {
  const cur = await tx
    .selectFrom("org_memberships")
    .select(["role", "role_source"])
    .where("org_id", "=", org_id)
    .where("person_id", "=", person_id)
    .executeTakeFirst();
  if (cur === undefined) {
    await tx
      .insertInto("org_memberships")
      .values({ org_id, person_id, role, role_source: source, is_home: false, home_source: source })
      .execute();
    return true;
  }
  if (cur.role_source === "entra" && source === "entra" && cur.role !== role) {
    await tx
      .updateTable("org_memberships")
      .set({ role })
      .where("org_id", "=", org_id)
      .where("person_id", "=", person_id)
      .execute();
    return true;
  }
  return false;
}

/**
 * Makes `org_id` the person's home org unless a manual home is set. Returns whether a row changed. Without a target
 * membership nothing happens.
 */
export async function setHome(tx: Tx, person_id: Uuid, org_id: Uuid): Promise<boolean> {
  const rows = await tx
    .selectFrom("org_memberships")
    .select(["org_id", "is_home", "home_source"])
    .where("person_id", "=", person_id)
    .execute();
  const target = rows.find((r) => r.org_id === org_id);
  if (target === undefined || target.is_home || rows.some((r) => r.is_home && r.home_source === "manual")) {
    return false;
  }
  await tx
    .updateTable("org_memberships")
    .set({ is_home: false })
    .where("person_id", "=", person_id)
    .where("is_home", "=", true)
    .execute();
  await tx
    .updateTable("org_memberships")
    .set({ is_home: true })
    .where("person_id", "=", person_id)
    .where("org_id", "=", org_id)
    .execute();
  return true;
}

/** A person with memberships but no home gets one: the default org if they belong to it, else the first by id. */
export async function ensureHome(tx: Tx, person_id: Uuid, default_org: Uuid): Promise<boolean> {
  const rows = await tx
    .selectFrom("org_memberships")
    .select(["org_id", "is_home"])
    .where("person_id", "=", person_id)
    .orderBy("org_id")
    .execute();
  if (rows.length === 0 || rows.some((r) => r.is_home)) {
    return false;
  }
  return setHome(
    tx,
    person_id,
    rows.some((r) => r.org_id === default_org) ? default_org : (rows[0]?.org_id ?? default_org),
  );
}

/** `PLATFORM_SUPERUSER_EMAILS` (09 section 10 G35 item 12): a `superuser` grant with `source = env`, once. */
export async function grantEnvSuperuser(stores: Stores, person_id: Uuid, address: string): Promise<void> {
  if (!stores.config.platform_superuser_emails.includes(address)) {
    return;
  }
  await withPlatform(stores, async (tx) => {
    // the person must hold the address as a person_emails row (T10-R1)
    const owned = await tx
      .selectFrom("person_emails")
      .select("person_id")
      .where("email", "=", address)
      .executeTakeFirst();
    if (owned?.person_id !== person_id) {
      return;
    }
    const has = await tx
      .selectFrom("platform_role_grants")
      .select("id")
      .where("person_id", "=", person_id)
      .where("role", "=", "superuser")
      .where("source", "=", "env")
      .executeTakeFirst();
    if (has === undefined) {
      await tx
        .insertInto("platform_role_grants")
        .values({ id: newId(), person_id, role: "superuser", org_ids: null, source: "env" })
        .execute();
      await audit.record(tx, null, null, "platform.grant", person_id, { role: "superuser", source: "env" });
    }
  });
}

const retryDays = z.number().int();

/**
 * ORG-018: a person with no membership whose address is in an org's `org_email_domains` gets a pending join request
 * (unless one is pending, or a rejection is younger than `join_request_retry_days`) and the org's admins get an email.
 * Returns whether the person now has a pending request.
 */
export async function requestJoin(
  stores: Stores,
  person_id: Uuid,
  address: string,
  now: Date,
): Promise<boolean> {
  const domain = address.split("@")[1] ?? "";
  const target = await withPlatform(stores, (tx) =>
    tx
      .selectFrom("org_email_domains")
      .select("org_id")
      .where("domain", "=", domain)
      .where("status", "=", "approved") // a pending claim does not take part (TS31 item 1)
      .executeTakeFirst(),
  );
  if (target === undefined) {
    return false;
  }
  return pendingRequestIn(stores, target.org_id, person_id, address, now);
}

/** Creates the pending request in `org_id` under the rules of `requestJoin`; used by dev login's `pending_org` too. */
export async function pendingRequestIn(
  stores: Stores,
  org_id: Uuid,
  person_id: Uuid,
  address: string,
  now: Date,
): Promise<boolean> {
  const created = await withOrg(stores, org_id, async (tx) => {
    const last = await tx
      .selectFrom("org_join_requests")
      .select(["status", "decided_at"])
      .where("org_id", "=", org_id)
      .where("person_id", "=", person_id)
      .orderBy("requested_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (last?.status === "pending") {
      return "existing" as const;
    }
    if (last?.status === "rejected" && last.decided_at !== null) {
      const days = await settings.value(tx, org_id, "join_request_retry_days", retryDays);
      if (last.decided_at.getTime() + days * 24 * 3600 * 1000 > now.getTime()) {
        return "blocked" as const;
      }
    }
    await tx
      .insertInto("org_join_requests")
      .values({ id: newId(), org_id, person_id, status: "pending", requested_at: now })
      .execute();
    return "created" as const;
  });
  if (created === "created") {
    await notifyAdmins(stores, org_id, address);
  }
  return created !== "blocked";
}

async function notifyAdmins(stores: Stores, org_id: Uuid, requester: string): Promise<void> {
  const admins = await withPlatform(stores, (tx) =>
    tx
      .selectFrom("org_memberships as m")
      .innerJoin("people as p", "p.id", "m.person_id")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .select(["p.primary_email", "o.slug"])
      .where("m.org_id", "=", org_id)
      .where("m.role", "=", "admin")
      .where("p.active", "=", true)
      .execute(),
  );
  for (const a of admins) {
    const link = `${stores.config.public_base_url.replace(/\/+$/, "")}/o/${a.slug}/admin/join-requests`;
    try {
      await email.send(
        a.primary_email,
        "New request to join",
        `${requester} asked to join. Review it at ${link}`,
      );
    } catch (e) {
      stores.log.warn(
        { org_id, reason: e instanceof Error ? e.name : "unknown" },
        "join request email failed",
      );
    }
  }
}

async function hasPendingRequest(stores: Stores, person_id: Uuid): Promise<boolean> {
  const row = await withPlatform(stores, (tx) =>
    tx
      .selectFrom("org_join_requests")
      .select("id")
      .where("person_id", "=", person_id)
      .where("status", "=", "pending")
      .limit(1)
      .executeTakeFirst(),
  );
  return row !== undefined;
}

async function hasMembership(stores: Stores, person_id: Uuid): Promise<boolean> {
  const row = await withPlatform(stores, (tx) =>
    tx
      .selectFrom("org_memberships")
      .select("org_id")
      .where("person_id", "=", person_id)
      .limit(1)
      .executeTakeFirst(),
  );
  return row !== undefined;
}

/**
 * The person behind a finished OIDC sign-in (09 section 10 G35 items 2 to 4, IDN-042 to IDN-044): checks the
 * account is enabled, finds or creates the person, grants `PLATFORM_SUPERUSER_EMAILS`, and for Entra people
 * gives the default org membership and syncs their groups. A person with no membership gets a join request when their
 * domain is allowed, else `no_org`. Throws `AppError.coded(400, <login error code>)`.
 */
export async function completeSignIn(
  stores: Stores,
  graph: GraphClient | null,
  id: OidcIdentity,
  now: Date,
): Promise<Uuid> {
  let enabled = true;
  let directory_user: DirectoryUser | null = null;
  if (id.provider_id === ENTRA_PROVIDER_ID && graph !== null) {
    try {
      directory_user = await graph.user(id.subject);
      enabled = directory_user.account_enabled;
    } catch {
      stores.log.warn(
        { org_id: "platform", provider_id: id.provider_id },
        "graph user check failed; continuing with stored state",
      );
    }
  }
  if (!enabled) {
    throw loginError("account_disabled");
  }
  // an Entra person's address and name are the directory's (what the sync writes), not the ID token's claims (T10-R4)
  const address = directory_user?.email ?? id.email;
  const trusted = id.trust_email && id.email_verified !== false;
  const authoritative = trusted && (id.provider_id !== ENTRA_PROVIDER_ID || directory_user !== null);
  const org = stores.config.default_org_id;
  const person = await withPlatform(stores, async (tx) => {
    const r = await upsertIdentity(
      tx,
      org,
      {
        provider: id.provider_id,
        subject: id.subject,
        email: address,
        display_name: directory_user?.display_name ?? id.display_name,
        trusted,
        authoritative,
      },
      null,
      now,
    );
    const p = await tx
      .selectFrom("people")
      .select("active")
      .where("id", "=", r.person_id)
      .executeTakeFirstOrThrow();
    return { id: r.person_id, active: p.active };
  });
  if (!person.active) {
    throw loginError("account_disabled");
  }
  if (authoritative) {
    await grantEnvSuperuser(stores, person.id, address);
  }
  if (id.provider_id === ENTRA_PROVIDER_ID) {
    if (graph !== null) {
      try {
        await syncUserGroups(stores, graph, person.id, id.subject);
      } catch (e) {
        stores.log.warn(
          { org_id: "platform", person_id: person.id, reason: e instanceof Error ? e.name : "unknown" },
          "group sync at login failed",
        );
      }
    }
    // without Graph (or when it failed) an Entra person with no org still belongs to the default org (G35 item 1)
    await withPlatform(stores, async (tx) => {
      const def = await tx
        .selectFrom("orgs")
        .select("directory_source")
        .where("id", "=", org)
        .executeTakeFirst();
      const any = await tx
        .selectFrom("org_memberships")
        .select("org_id")
        .where("person_id", "=", person.id)
        .limit(1)
        .executeTakeFirst();
      if (def?.directory_source === "entra" && any === undefined) {
        await ensureMembership(tx, org, person.id, "member", "entra");
        await ensureHome(tx, person.id, org);
      }
    });
  }
  if (!(await hasMembership(stores, person.id)) && !(await hasPendingRequest(stores, person.id))) {
    if (!trusted || !(await requestJoin(stores, person.id, address, now))) {
      throw loginError("no_org");
    }
  }
  return person.id;
}

export interface DiscoverResult {
  methods: ("oidc" | "email_code")[];
  provider_id?: string;
  provider_name?: string;
}

/**
 * `POST /auth/discover` (09 section 10 G35 item 4, G39 item 4): the sign-in methods of the org the address belongs to
 * (the person's home org, else the org whose allowed domains hold it). An address that belongs to no org, or an org
 * with no method, gets the generic `{ methods: ["email_code"] }` (no account enumeration; no email is sent for it).
 */
export async function discover(stores: Stores, address: string): Promise<DiscoverResult> {
  const found = await withPlatform(stores, async (tx) => {
    const platform = await emailCode.platformSwitch(stores, tx);
    const person = await tx
      .selectFrom("people")
      .select("id")
      .where(sql<boolean>`lower(primary_email) = ${address}`)
      .executeTakeFirst();
    const home =
      person === undefined
        ? undefined
        : await tx
            .selectFrom("org_memberships")
            .select(["org_id", "role"])
            .where("person_id", "=", person.id)
            .orderBy("is_home", "desc")
            .orderBy("org_id")
            .limit(1)
            .executeTakeFirst();
    const domain = address.split("@")[1] ?? "";
    const by_domain =
      home === undefined
        ? await tx
            .selectFrom("org_email_domains")
            .select("org_id")
            .where("domain", "=", domain)
            .where("status", "=", "approved")
            .executeTakeFirst()
        : undefined;
    const org_id = home?.org_id ?? by_domain?.org_id;
    if (org_id === undefined) {
      return { platform, org: undefined, admin: false, codes_off: false };
    }
    const codes_off = (await emailCode.orgsWithCodesOff(tx)).has(org_id);
    const org = await tx
      .selectFrom("orgs as o")
      .leftJoin("oidc_providers as p", "p.id", "o.oidc_provider_id")
      .select(["o.email_code_for_admins", "p.id as provider_id", "p.name as provider_name"])
      .where("o.id", "=", org_id)
      .executeTakeFirst();
    return { platform, org, admin: home?.role === "admin", codes_off };
  });
  // ADM1: with the platform kill switch on, the generic answer offers no code either
  const generic: DiscoverResult = { methods: found.platform.effective ? ["email_code"] : [] };
  const { org, admin } = found;
  if (org === undefined) {
    return generic;
  }
  const methods: DiscoverResult["methods"] = [];
  if (org.provider_id !== null) {
    methods.push("oidc");
  }
  const codes = found.platform.effective && !found.codes_off;
  // the org setting `auth.email_code_enabled` is the only switch for members (ADM1); the admin rule (IDN-046) stays
  if (codes && (!admin || org.email_code_for_admins)) {
    methods.push("email_code");
  }
  // an org that turned codes off (or the kill switch) with no other method says so, so the login page hides the option
  if (methods.length === 0) {
    return codes ? generic : { methods: [] };
  }
  return org.provider_id === null || org.provider_name === null
    ? { methods }
    : { methods, provider_id: org.provider_id, provider_name: org.provider_name };
}
