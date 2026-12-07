// Owned by T48 (09 section 4.2, 10 G35 items 5, 6 and 11, G36 items 12 and 13, G39 item 9; ORG-017 to ORG-019, ORG-022,
// ORG-023, ORG-024, IDN-047, CST-002). Onboarding without directory sync: invites, CSV import, membership removal, allowed
// domains, join requests, manual teams, the org's email-code switches and manual seats. Every route declares
// `requireOrgAdmin` (a member, a manager or a pending person never reaches the handler) and works only on the request org
// (`withOrg`, so row-level security hides every other org). Every change writes exactly one `audit_log` row in the transaction
// that makes it; a repeat that changes nothing writes none. Keep `routes` and `onStartup` exported.
import {
  AppError,
  audit,
  auditActor,
  db,
  directory,
  email,
  jobs,
  newId,
  settings,
  sql,
  type Stores,
  type Tx,
  type Uuid,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, requireOrgAdmin, type HttpReply, type RequestCtx } from "../route.js";
import { createOrgLeaver } from "./erasure.js";

const EMPTY = Buffer.alloc(0);
const MAX_CSV_ROWS = 5000;
const MAX_PENDING_CLAIMS = 20;

/**
 * Public mail providers: nobody may claim their domains as an org's allowed domain (anyone with such an address could ask to
 * join, and the first org to claim it would receive every other tenant's strangers). The proof that a company owns a domain is
 * an owner decision (docs/questions/T48-q4.md); until then this list is the only guard.
 */
export const PUBLIC_MAIL_DOMAINS: readonly string[] = [
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "mail.com",
  "yandex.com",
  "zoho.com",
  "outlook.de",
  "hotmail.co.uk",
  "yahoo.co.uk",
  "gmx.de",
  "gmx.net",
  "web.de",
  "mac.com",
  "pm.me",
  "yandex.ru",
  "qq.com",
  "hotmail.fr",
  "yahoo.fr",
  "outlook.fr",
  "live.co.uk",
  "t-online.de",
  "163.com",
  "126.com",
  "hey.com",
  "fastmail.com",
  "mail.ru",
  "yahoo.co.jp",
  "btinternet.com",
  "orange.fr",
  "free.fr",
];

/** The domain or a subdomain of a public provider. */
const isPublicMailDomain = (domain: string): boolean =>
  PUBLIC_MAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
const CSV_BODY_LIMIT = 5 * 1024 * 1024;
const REQUEST_LIMIT = 500;
const MAX_MEMBERS = 5000;

const role = z.enum(["member", "manager", "admin"]);
type RoleName = z.infer<typeof role>;
const teamNames = z.array(z.string().min(1).max(100)).max(100);
const guid = z.guid();
const hostname = z
  .string()
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);

interface Admin {
  org_id: Uuid;
  slug: string;
  actor: Uuid | null;
  now: Date;
}

async function admin(ctx: RequestCtx): Promise<Admin> {
  const p = await requireOrgAdmin(ctx);
  const o = await org(ctx);
  return { org_id: o.org_id, slug: o.slug, actor: auditActor(p), now: ctx.stores.clock.now() };
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

// ---- teams by name -----------------------------------------------------------------------------------------------

/** The ids of the org's teams with these names; a name that matches none or several is an error naming it. */
async function teamIds(
  tx: Tx,
  org_id: Uuid,
  names: string[],
): Promise<{ ids: Uuid[]; error: string | null }> {
  if (names.length === 0) {
    return { ids: [], error: null };
  }
  const rows = await tx
    .selectFrom("teams")
    .select(["id", "name"])
    .where("org_id", "=", org_id)
    .where("name", "in", names)
    .execute();
  const ids: Uuid[] = [];
  for (const name of names) {
    const found = rows.filter((r) => r.name === name);
    if (found.length !== 1) {
      return {
        ids: [],
        error: found.length === 0 ? `unknown team "${name}"` : `team name "${name}" is not unique`,
      };
    }
    const [one] = found;
    if (one !== undefined) {
      ids.push(one.id);
    }
  }
  return { ids: unique(ids), error: null };
}

// ---- invites -----------------------------------------------------------------------------------------------------

interface Invite {
  email: string;
  name: string | null;
  role: RoleName;
  teams: string[];
  make_home: boolean;
}

interface Invited {
  person_id: Uuid;
  created: boolean;
  membership_added: boolean;
}

/** A person by primary address, else by an address row they own; null for none. */
async function findPerson(tx: Tx, address: string): Promise<{ id: Uuid; active: boolean } | null> {
  const primary = await tx
    .selectFrom("people")
    .select(["id", "active"])
    .where(sql<boolean>`lower(primary_email) = ${address}`)
    .executeTakeFirst();
  if (primary !== undefined) {
    return primary;
  }
  const owned = await tx
    .selectFrom("person_emails as e")
    .innerJoin("people as p", "p.id", "e.person_id")
    .select(["p.id", "p.active"])
    .where("e.email", "=", address)
    .executeTakeFirst();
  return owned ?? null;
}

/** Creates what an invite needs (person, membership, teams); a person who is a member already is left alone. */
async function applyInvite(tx: Tx, org_id: Uuid, invite: Invite, team_ids: Uuid[]): Promise<Invited> {
  const existing = await findPerson(tx, invite.email);
  let person_id = existing?.id;
  let created = false;
  if (person_id === undefined) {
    person_id = newId();
    created = true;
    await tx
      .insertInto("people")
      .values({
        id: person_id,
        display_name: invite.name ?? invite.email.split("@")[0] ?? invite.email,
        primary_email: invite.email,
        active: true,
      })
      .execute();
    await tx
      .insertInto("person_emails")
      .values({ email: invite.email, person_id, source: "manual" })
      .onConflict((oc) =>
        oc.column("email").doUpdateSet({ person_id }).where("person_emails.person_id", "is", null),
      )
      .execute();
  }
  const member = await tx
    .selectFrom("org_memberships")
    .select("person_id")
    .where("org_id", "=", org_id)
    .where("person_id", "=", person_id)
    .executeTakeFirst();
  if (member !== undefined) {
    return { person_id, created, membership_added: false };
  }
  await directory.ensureMembership(tx, org_id, person_id, invite.role, "manual");
  for (const team_id of team_ids) {
    await tx
      .insertInto("team_members")
      .values({ org_id, team_id, person_id })
      .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
      .execute();
  }
  return { person_id, created, membership_added: true };
}

/**
 * Gives each person a home org when they have none, or this one when asked. It runs after the org transaction, in a
 * platform one: a person's other memberships are other orgs' rows, which `withOrg` hides, and the one-home index spans
 * them.
 */
async function settleHome(
  stores: Stores,
  org_id: Uuid,
  people: { person_id: Uuid; make_home: boolean }[],
): Promise<void> {
  if (people.length === 0) {
    return;
  }
  await db.withPlatform(stores, async (tx) => {
    for (const p of people) {
      if (p.make_home) {
        await directory.setHome(tx, p.person_id, org_id);
      } else {
        await directory.ensureHome(tx, p.person_id, org_id);
      }
    }
  });
}

/** The mail an invited person gets (IDN-047); a refusal by the relay is logged, never the request's problem. */
async function mailInvite(stores: Stores, org_id: Uuid, org_name: string, address: string): Promise<void> {
  try {
    await email.send(
      address,
      `You have been invited to ${org_name}`,
      `You have been added to ${org_name}. Sign in at ${stores.config.public_base_url.replace(/\/+$/, "")}/login with this address.`,
    );
  } catch (e) {
    stores.log.warn({ org_id, reason: e instanceof AppError ? e.code : "unknown" }, "invite email failed");
  }
}

/** The mails of an import go out after the response, four at a time, so a slow relay cannot hold a 5,000-row request. */
function mailInvitesInBackground(stores: Stores, org_id: Uuid, org_name: string, addresses: string[]): void {
  const queue = [...addresses];
  const next = async (): Promise<void> => {
    for (let a = queue.shift(); a !== undefined; a = queue.shift()) {
      await mailInvite(stores, org_id, org_name, a);
    }
  };
  for (let i = 0; i < Math.min(4, queue.length); i += 1) {
    void next();
  }
}

async function orgName(tx: Tx, org_id: Uuid): Promise<string> {
  const row = await tx.selectFrom("orgs").select("name").where("id", "=", org_id).executeTakeFirstOrThrow();
  return row.name;
}

const inviteBody = z.object({
  email: z.email().max(320),
  name: z.string().min(1).max(200).optional(),
  role,
  teams: teamNames.optional(),
  make_home: z.boolean().optional(),
});

// ---- CSV (RFC 4180) ----------------------------------------------------------------------------------------------

/** Rows of fields. Quoted fields may hold commas, quotes (doubled) and line breaks; blank lines are skipped. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let touched = false;
  const endField = (): void => {
    row.push(field);
    field = "";
  };
  const endRow = (): void => {
    endField();
    if (touched || row.some((f) => f !== "")) {
      rows.push(row);
    }
    row = [];
    touched = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"' && field === "") {
      quoted = true;
      touched = true;
    } else if (c === ",") {
      endField();
      touched = true;
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      endRow();
    } else {
      field += c;
    }
  }
  if (quoted) {
    throw AppError.invalidRequest("the CSV has an unterminated quoted field");
  }
  if (touched || field !== "" || row.length > 0) {
    endRow();
  }
  return rows;
}

const csvJson = z.object({ csv: z.string() });

/** The CSV text of an import request: the raw body, or `{ "csv": "..." }` when the client sends JSON. */
function csvText(ctx: RequestCtx, body: Buffer): string {
  const type = ctx.req.headers["content-type"];
  if (typeof type === "string" && type.toLowerCase().startsWith("application/json")) {
    let json: unknown;
    try {
      json = JSON.parse(body.toString("utf8"));
    } catch {
      throw AppError.invalidRequest("the body is not valid JSON");
    }
    const parsed = csvJson.safeParse(json);
    if (!parsed.success) {
      throw AppError.invalidRequest('expected {"csv": "<text>"}');
    }
    return parsed.data.csv;
  }
  return body.toString("utf8");
}

interface RowResult {
  row: number;
  email: string;
  status: "ok" | "created" | "added" | "already_member" | "error";
  error?: string;
}

type Column = "email" | "name" | "role" | "teams";

/** Header names to column positions; `email` is required. */
function columns(header: string[]): Record<Column, number> {
  const names = header.map((h) => h.trim().toLowerCase());
  const at = (n: string): number => names.indexOf(n);
  if (at("email") === -1) {
    throw AppError.invalidRequest(
      "the CSV needs a header row with the column email (and optionally name, role, teams)",
    );
  }
  return { email: at("email"), name: at("name"), role: at("role"), teams: at("teams") };
}

// ---- routes ------------------------------------------------------------------------------------------------------

const memberParams = z.object({ person_id: guid });
const idParams = z.object({ id: guid });
const domainParams = z.object({ domain: z.string().max(253) });
const productParams = z.object({ product: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/) });
const statusQuery = z.object({ status: z.enum(["pending", "approved", "rejected", "expired"]).optional() });
const teamBody = z.object({ name: z.string().trim().min(1).max(100) });
const teamCreate = teamBody.extend({ parent_team_id: guid.optional() });
const membersBody = z.object({ person_ids: z.array(guid).max(MAX_MEMBERS) });
const approveBody = z.object({ role, teams: teamNames.optional(), make_home: z.boolean().optional() });
const rejectBody = z.object({ reason: z.string().trim().max(500).optional() });
const orgBody = z.object({
  email_code_enabled: z.boolean().optional(),
  email_code_for_admins: z.boolean().optional(),
});

const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null && "code" in e && e.code === "23505";

/** The org's members among `ids` (set-based; unknown ids are simply absent). */
async function membersAmong(tx: Tx, org_id: Uuid, ids: Uuid[]): Promise<Set<Uuid>> {
  if (ids.length === 0) {
    return new Set();
  }
  const rows = await tx
    .selectFrom("org_memberships")
    .select("person_id")
    .where("org_id", "=", org_id)
    .where("person_id", "in", ids)
    .execute();
  return new Set(rows.map((r) => r.person_id));
}

async function manualTeam(
  tx: Tx,
  org_id: Uuid,
  id: Uuid,
): Promise<{ id: Uuid; name: string; parent_team_id: Uuid | null }> {
  const team = await tx
    .selectFrom("teams")
    .select(["id", "name", "source", "parent_team_id"])
    .where("id", "=", id)
    .where("org_id", "=", org_id)
    .executeTakeFirst();
  if (team === undefined) {
    throw AppError.notFound("team not found");
  }
  if (team.source !== "manual") {
    throw AppError.conflict("this team comes from the directory and cannot be edited here");
  }
  return team;
}

async function nameTaken(tx: Tx, org_id: Uuid, name: string, except: Uuid | null): Promise<boolean> {
  let q = tx
    .selectFrom("teams")
    .select("id")
    .where("org_id", "=", org_id)
    .where(sql<boolean>`lower(name) = ${name.toLowerCase()}`);
  if (except !== null) {
    q = q.where("id", "<>", except);
  }
  return (await q.executeTakeFirst()) !== undefined;
}

interface Held {
  batches: number;
  bytes: number;
  until: string | null;
}

async function heldBy(tx: Tx, org_id: Uuid, people: Uuid[]): Promise<Map<Uuid, Held>> {
  const out = new Map<Uuid, Held>();
  if (people.length === 0) {
    return out;
  }
  const rows = await tx
    .selectFrom("raw_batches")
    .select([
      "held_for_person_id",
      sql<string>`count(*)`.as("batches"),
      sql<string>`coalesce(sum(size_bytes), 0)`.as("bytes"),
      sql<Date | null>`min(held_until)`.as("until"),
    ])
    .where("org_id", "=", org_id)
    .where("held_for_person_id", "in", people)
    .groupBy("held_for_person_id")
    .execute();
  for (const r of rows) {
    if (r.held_for_person_id !== null) {
      out.set(r.held_for_person_id, {
        batches: Number(r.batches),
        bytes: Number(r.bytes),
        until: r.until === null ? null : r.until.toISOString(),
      });
    }
  }
  return out;
}

/** The decision mails (IDN-047) go out after the commit; a relay failure never undoes a decision. */
async function mailDecision(
  stores: Stores,
  org_id: Uuid,
  to: string,
  subject: string,
  text: string,
): Promise<void> {
  try {
    await email.send(to, subject, text);
  } catch (e) {
    stores.log.warn({ org_id, reason: e instanceof AppError ? e.code : "unknown" }, "decision email failed");
  }
}

export function routes(app: FastifyInstance): void {
  // ---- invites -------------------------------------------------------------------------------------------------

  // ORG-017
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/invites",
    errorShape: "api",
    schema: { body: inviteBody },
    handler: async (ctx, { body }) => {
      const a = await admin(ctx);
      const address = body.email.toLowerCase();
      const result = await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const teams = await teamIds(tx, a.org_id, body.teams ?? []);
        if (teams.error !== null) {
          throw AppError.invalidRequest(teams.error);
        }
        const found = await findPerson(tx, address);
        if (found?.active === false) {
          // not disclosed: the same shape as every other invite, nothing added, nothing sent, and an id that is nobody's
          return { person_id: newId(), created: false, membership_added: false, org_name: "" };
        }
        const r = await applyInvite(
          tx,
          a.org_id,
          {
            email: address,
            name: body.name ?? null,
            role: body.role,
            teams: body.teams ?? [],
            make_home: body.make_home ?? false,
          },
          teams.ids,
        );
        if (r.membership_added) {
          await audit.record(tx, a.org_id, a.actor, "invite.create", r.person_id, {
            role: body.role,
            teams: teams.ids.length,
            created: r.created,
          });
        }
        return { ...r, org_name: await orgName(tx, a.org_id) };
      });
      if (result.membership_added) {
        await settleHome(ctx.stores, a.org_id, [
          // only a person this call created may have their home set by it; anyone else keeps the home they have
          { person_id: result.person_id, make_home: (body.make_home ?? false) && result.created },
        ]);
        await mailInvite(ctx.stores, a.org_id, result.org_name, address);
      }
      ctx.log.info(
        { org_id: a.org_id, person_id: result.person_id, added: result.membership_added },
        "invite",
      );
      return {
        status: result.membership_added ? 201 : 200,
        body: {
          person_id: result.person_id,
          membership_added: result.membership_added,
        },
      };
    },
  });

  // ORG-017: all or nothing
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/invites/import",
    errorShape: "api",
    rawBody: true,
    bodyLimit: CSV_BODY_LIMIT,
    handler: async (ctx, { body }) => {
      const a = await admin(ctx);
      const rows = parseCsv(csvText(ctx, body));
      const [header, ...data] = rows;
      if (header === undefined) {
        throw AppError.invalidRequest("the CSV is empty");
      }
      if (data.length > MAX_CSV_ROWS) {
        throw AppError.invalidRequest(`the CSV has more than ${String(MAX_CSV_ROWS)} rows`);
      }
      const col = columns(header);
      const cell = (r: string[], i: number): string => (i === -1 ? "" : (r[i] ?? "").trim());
      const outcome = await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const results: RowResult[] = [];
        const invites: { n: number; invite: Invite; team_ids: Uuid[] }[] = [];
        const seen = new Set<string>();
        for (const [i, r] of data.entries()) {
          const n = i + 2; // the header is row 1
          const address = cell(r, col.email).toLowerCase();
          const fail = (error: string): void => {
            results.push({ row: n, email: address, status: "error", error });
          };
          const parsedEmail = z.email().max(320).safeParse(address);
          if (!parsedEmail.success) {
            fail("not an email address");
            continue;
          }
          if (seen.has(address)) {
            fail("the address appears twice in the file");
            continue;
          }
          seen.add(address);
          const parsedRole = role.safeParse(
            cell(r, col.role) === "" ? "member" : cell(r, col.role).toLowerCase(),
          );
          if (!parsedRole.success) {
            fail("role must be member, manager or admin");
            continue;
          }
          const name = cell(r, col.name);
          if (name.length > 200) {
            fail("name is too long");
            continue;
          }
          const names =
            cell(r, col.teams) === ""
              ? []
              : cell(r, col.teams)
                  .split(";")
                  .map((t) => t.trim())
                  .filter((t) => t !== "");
          const teams = await teamIds(tx, a.org_id, names);
          if (teams.error !== null) {
            fail(teams.error);
            continue;
          }
          const found = await findPerson(tx, address);
          if (found?.active === false) {
            // not disclosed: the row reads like a person who is in already, and nothing is added or sent for it
            results.push({ row: n, email: address, status: "already_member" });
            continue;
          }
          results.push({ row: n, email: address, status: "ok" });
          invites.push({
            n,
            invite: {
              email: address,
              name: name === "" ? null : name,
              role: parsedRole.data,
              teams: names,
              make_home: false,
            },
            team_ids: teams.ids,
          });
        }
        if (results.some((r) => r.status === "error")) {
          return {
            committed: false,
            results,
            added: [] as string[],
            homes: [] as { person_id: Uuid; make_home: boolean }[],
          };
        }
        const added: string[] = [];
        const homes: { person_id: Uuid; make_home: boolean }[] = [];
        for (const { n, invite, team_ids } of invites) {
          const r = await applyInvite(tx, a.org_id, invite, team_ids);
          const slot = results.find((x) => x.row === n);
          if (slot !== undefined) {
            slot.status = r.membership_added ? "added" : "already_member";
          }
          if (r.membership_added) {
            added.push(invite.email);
            homes.push({ person_id: r.person_id, make_home: false });
          }
        }
        if (added.length > 0) {
          await audit.record(tx, a.org_id, a.actor, "invite.import", a.org_id, {
            rows: results.length,
            added: added.length,
          });
        }
        return { committed: true, results, added, homes, org_name: await orgName(tx, a.org_id) };
      });
      await settleHome(ctx.stores, a.org_id, outcome.homes);
      if (outcome.committed && "org_name" in outcome) {
        mailInvitesInBackground(ctx.stores, a.org_id, outcome.org_name, outcome.added);
      }
      ctx.log.info(
        { org_id: a.org_id, rows: outcome.results.length, committed: outcome.committed },
        "invite import",
      );
      return { committed: outcome.committed, results: outcome.results };
    },
  });

  // ---- membership removal ----------------------------------------------------------------------------------------

  // G39 item 9: the leaver request does the removal (membership, team and manager rows of this org; credentials only when none is left)
  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/memberships/:person_id",
    errorShape: "api",
    schema: { params: memberParams },
    handler: async (ctx, { params }) => {
      const a = await admin(ctx);
      const id = await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const member = await tx
          .selectFrom("org_memberships")
          .select("role")
          .where("org_id", "=", a.org_id)
          .where("person_id", "=", params.person_id)
          .executeTakeFirst();
        if (member === undefined) {
          throw AppError.notFound("that person is not a member of this org");
        }
        const queued = await tx
          .selectFrom("erasure_requests")
          .select("id")
          .where("org_id", "=", a.org_id)
          .where("person_id", "=", params.person_id)
          .where("mode", "=", "leaver")
          .where("status", "in", ["queued", "running"])
          .where(sql<boolean>`report->>'variant' = 'membership_removal'`)
          .executeTakeFirst();
        if (queued !== undefined) {
          return queued.id;
        }
        if (member.role === "admin") {
          // the admin rows are locked, so two requests that would together remove the last admins take turns; admins whose
          // own removal is queued already do not count as staying
          const admins = await tx
            .selectFrom("org_memberships")
            .select("person_id")
            .where("org_id", "=", a.org_id)
            .where("role", "=", "admin")
            .forUpdate()
            .execute();
          const leaving = await tx
            .selectFrom("erasure_requests")
            .select("person_id")
            .where("org_id", "=", a.org_id)
            .where("mode", "=", "leaver")
            .where("status", "in", ["queued", "running"])
            .where(sql<boolean>`report->>'variant' = 'membership_removal'`)
            .execute();
          const going = new Set(leaving.map((l) => l.person_id));
          if (!admins.some((m) => m.person_id !== params.person_id && !going.has(m.person_id))) {
            throw AppError.conflict("the org would be left without an admin");
          }
        }
        return createOrgLeaver(tx, a.org_id, params.person_id, a.actor, a.now);
      });
      return { status: 202, body: { erasure_request_id: id } };
    },
  });

  // ---- allowed email domains -------------------------------------------------------------------------------------

  // ORG-018, TS31 item 1: the org's claims with their status
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/email-domains",
    errorShape: "api",
    handler: async (ctx) => {
      const a = await admin(ctx);
      const rows = await db.withOrg(ctx.stores, a.org_id, (tx) =>
        tx
          .selectFrom("org_email_domains")
          .select(["domain", "status"])
          .where("org_id", "=", a.org_id)
          .orderBy("domain")
          .execute(),
      );
      return { items: rows.map((r) => ({ domain: r.domain, status: r.status })) };
    },
  });

  // TS31 item 1: a claim, pending until a platform superuser or operator approves it; a pending claim holds the domain
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/email-domains",
    errorShape: "api",
    schema: { body: z.object({ domain: z.string().trim().toLowerCase().pipe(hostname) }) },
    handler: async (ctx, { body }): Promise<HttpReply<unknown>> => {
      const a = await admin(ctx);
      if (isPublicMailDomain(body.domain)) {
        throw AppError.invalidRequest("that is a public mail provider: anyone could claim an address there");
      }
      try {
        // a domain belongs to at most one org, so the check looks across orgs
        const result = await db.withPlatform(ctx.stores, async (tx) => {
          const have = await tx
            .selectFrom("org_email_domains")
            .select(["org_id", "status"])
            .where("domain", "=", body.domain)
            .executeTakeFirst();
          if (have !== undefined) {
            if (have.org_id === a.org_id) {
              return { created: false, status: have.status };
            }
            throw AppError.conflict("that domain belongs to another org");
          }
          const pending = await tx
            .selectFrom("org_email_domains")
            .select(sql<string>`count(*)`.as("n"))
            .where("org_id", "=", a.org_id)
            .where("status", "=", "pending")
            .executeTakeFirstOrThrow();
          if (Number(pending.n) >= MAX_PENDING_CLAIMS) {
            throw AppError.conflict(
              `at most ${String(MAX_PENDING_CLAIMS)} claims can wait for approval at once; ask a platform administrator to decide the others`,
            );
          }
          await tx
            .insertInto("org_email_domains")
            .values({ domain: body.domain, org_id: a.org_id, status: "pending", requested_by: a.actor })
            .execute();
          await audit.record(tx, a.org_id, a.actor, "email_domain.claim", body.domain, {});
          return { created: true, status: "pending" };
        });
        return {
          status: result.created ? 202 : 200,
          body: { domain: body.domain, status: result.status, created: result.created },
        };
      } catch (e) {
        if (isUniqueViolation(e)) {
          throw AppError.conflict("that domain belongs to another org");
        }
        throw e;
      }
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/email-domains/:domain",
    errorShape: "api",
    schema: { params: domainParams },
    handler: async (ctx, { params }) => {
      const a = await admin(ctx);
      const domain = params.domain.toLowerCase();
      await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const gone = await tx
          .deleteFrom("org_email_domains")
          .where("org_id", "=", a.org_id)
          .where("domain", "=", domain)
          .executeTakeFirst();
        if (gone.numDeletedRows === 0n) {
          throw AppError.notFound("domain not found");
        }
        await audit.record(tx, a.org_id, a.actor, "email_domain.remove", domain, {});
      });
      return { status: 204, body: EMPTY };
    },
  });

  // ---- join requests ---------------------------------------------------------------------------------------------

  // ORG-018
  defineRoute(app, {
    method: "GET",
    url: "/v1/admin/join-requests",
    errorShape: "api",
    schema: { query: statusQuery },
    handler: async (ctx, { query }) => {
      const a = await admin(ctx);
      const items = await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        let q = tx
          .selectFrom("org_join_requests as r")
          .innerJoin("people as p", "p.id", "r.person_id")
          .select([
            "r.id",
            "r.person_id",
            "p.display_name",
            "p.primary_email",
            "r.status",
            "r.requested_at",
            "r.decided_at",
            "r.decided_by",
            "r.reason",
          ])
          .where("r.org_id", "=", a.org_id)
          .orderBy("r.requested_at", "desc")
          .orderBy("r.id")
          .limit(REQUEST_LIMIT);
        if (query.status !== undefined) {
          q = q.where("r.status", "=", query.status);
        }
        const rows = await q.execute();
        const held = await heldBy(tx, a.org_id, unique(rows.map((r) => r.person_id)));
        return rows.map((r) => ({
          id: r.id,
          person_id: r.person_id,
          display_name: r.display_name,
          email: r.primary_email,
          status: r.status,
          requested_at: r.requested_at.toISOString(),
          decided_at: r.decided_at?.toISOString() ?? null,
          decided_by: r.decided_by,
          reason: r.reason,
          held_batches: held.get(r.person_id)?.batches ?? 0,
          held_bytes: held.get(r.person_id)?.bytes ?? 0,
          held_until: held.get(r.person_id)?.until ?? null,
        }));
      });
      return { items };
    },
  });

  // ORG-019, ORG-022
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/join-requests/:id/approve",
    errorShape: "api",
    schema: { params: idParams, body: approveBody },
    handler: async (ctx, { params, body }) => {
      const a = await admin(ctx);
      const { stores } = ctx;
      const result = await db.withOrg(stores, a.org_id, async (tx) => {
        const r = await tx
          .selectFrom("org_join_requests")
          .select(["id", "person_id", "status"])
          .where("id", "=", params.id)
          .where("org_id", "=", a.org_id)
          .forUpdate()
          .executeTakeFirst();
        if (r === undefined) {
          throw AppError.notFound("join request not found");
        }
        if (r.status === "rejected") {
          throw AppError.conflict("that request was rejected");
        }
        const held = (await heldBy(tx, a.org_id, [r.person_id])).get(r.person_id)?.batches ?? 0;
        const person = await tx
          .selectFrom("people")
          .select(["primary_email", "active"])
          .where("id", "=", r.person_id)
          .executeTakeFirstOrThrow();
        if (r.status === "approved") {
          return {
            changed: false,
            person_id: r.person_id,
            status: "approved" as const,
            was_expired: false,
            held,
            person,
            org_name: "",
            days: 0,
          };
        }
        if (!person.active) {
          throw AppError.conflict("that person is deactivated");
        }
        const teams = await teamIds(tx, a.org_id, body.teams ?? []);
        if (teams.error !== null) {
          throw AppError.invalidRequest(teams.error);
        }
        const was_expired = r.status === "expired";
        await tx
          .updateTable("org_join_requests")
          .set({ status: "approved", decided_by: a.actor, decided_at: a.now })
          .where("id", "=", r.id)
          .execute();
        const had = await tx
          .selectFrom("org_memberships")
          .select("person_id")
          .where("org_id", "=", a.org_id)
          .where("person_id", "=", r.person_id)
          .executeTakeFirst();
        await directory.ensureMembership(tx, a.org_id, r.person_id, body.role, "manual");
        if (had === undefined) {
          for (const team_id of teams.ids) {
            await tx
              .insertInto("team_members")
              .values({ org_id: a.org_id, team_id, person_id: r.person_id })
              .onConflict((oc) => oc.columns(["team_id", "person_id"]).doNothing())
              .execute();
          }
        }
        const replayable = await tx
          .selectFrom("raw_batches")
          .select("id")
          .where("org_id", "=", a.org_id)
          .where("held_for_person_id", "=", r.person_id)
          .where(sql<boolean>`kind NOT IN ('cas', 'bundle')`)
          .limit(1)
          .executeTakeFirst();
        if (!was_expired && replayable !== undefined) {
          await jobs.enqueue(tx, a.org_id, jobs.newJob.pendingRelease(r.id), a.now);
        }
        await audit.record(tx, a.org_id, a.actor, "join_request.approve", r.id, {
          person_id: r.person_id,
          role: body.role,
          teams: teams.ids.length,
          was_expired,
          held_batches: held,
        });
        const days = await settings.value(tx, a.org_id, "pending_upload_hold_days", z.number().int());
        return {
          changed: true,
          person_id: r.person_id,
          status: "approved" as const,
          was_expired,
          held,
          person,
          org_name: await orgName(tx, a.org_id),
          days,
          release: !was_expired && replayable !== undefined,
        };
      });
      if (result.changed) {
        await settleHome(stores, a.org_id, [
          { person_id: result.person_id, make_home: body.make_home === true },
        ]);
        const base = stores.config.public_base_url.replace(/\/+$/, "");
        const uploads =
          result.days > 0
            ? `Anything your tools uploaded while you waited (kept for up to ${String(result.days)} days) is being imported.`
            : "Uploads made while you waited were not kept.";
        await mailDecision(
          stores,
          a.org_id,
          result.person.primary_email,
          `Your request to join ${result.org_name} was approved`,
          `You can now use ${result.org_name}. Sign in at ${base}/login.\n\n${uploads}`,
        );
      }
      const queued = "release" in result ? result.release : false;
      ctx.log.info(
        { org_id: a.org_id, join_request_id: params.id, changed: result.changed },
        "join request approved",
      );
      return {
        status: result.status,
        release: queued ? "queued" : "none",
        held_batches: result.held,
        message: result.was_expired
          ? "The request had expired, so the uploads it held were already deleted: nothing was released."
          : queued
            ? "The held uploads are being released."
            : "There was nothing held to release.",
      };
    },
  });

  // ORG-019, ORG-023
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/join-requests/:id/reject",
    errorShape: "api",
    schema: { params: idParams, body: rejectBody },
    handler: async (ctx, { params, body }) => {
      const a = await admin(ctx);
      const { stores } = ctx;
      const result = await db.withOrg(stores, a.org_id, async (tx) => {
        const r = await tx
          .selectFrom("org_join_requests")
          .select(["id", "person_id", "status"])
          .where("id", "=", params.id)
          .where("org_id", "=", a.org_id)
          .forUpdate()
          .executeTakeFirst();
        if (r === undefined) {
          throw AppError.notFound("join request not found");
        }
        if (r.status === "approved") {
          throw AppError.conflict("that request was approved");
        }
        if (r.status === "rejected") {
          return { changed: false as const };
        }
        const person = await tx
          .selectFrom("people")
          .select("primary_email")
          .where("id", "=", r.person_id)
          .executeTakeFirstOrThrow();
        await tx
          .updateTable("org_join_requests")
          .set({ status: "rejected", decided_by: a.actor, decided_at: a.now, reason: body.reason ?? null })
          .where("id", "=", r.id)
          .execute();
        await jobs.enqueue(tx, a.org_id, jobs.newJob.pendingPurge(r.id), a.now);
        await audit.record(tx, a.org_id, a.actor, "join_request.reject", r.id, {
          person_id: r.person_id,
          reason: body.reason ?? null,
        });
        const days = await settings.value(tx, a.org_id, "pending_upload_hold_days", z.number().int());
        return {
          changed: true as const,
          to: person.primary_email,
          org_name: await orgName(tx, a.org_id),
          days,
        };
      });
      if (result.changed) {
        await mailDecision(
          stores,
          a.org_id,
          result.to,
          `Your request to join ${result.org_name} was not approved`,
          `Your request to join ${result.org_name} was not approved.${body.reason === undefined || body.reason === "" ? "" : `\n\nReason: ${body.reason}`}\n\nAnything your tools uploaded while you waited (held for at most ${String(result.days)} days) is deleted.`,
        );
      }
      ctx.log.info(
        { org_id: a.org_id, join_request_id: params.id, changed: result.changed },
        "join request rejected",
      );
      return { status: "rejected" };
    },
  });

  // ---- manual teams ----------------------------------------------------------------------------------------------

  // ORG-024
  defineRoute(app, {
    method: "POST",
    url: "/v1/admin/teams",
    errorShape: "api",
    schema: { body: teamCreate },
    handler: async (ctx, { body }) => {
      const a = await admin(ctx);
      const team = await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        if (body.parent_team_id !== undefined) {
          const parent = await tx
            .selectFrom("teams")
            .select("id")
            .where("id", "=", body.parent_team_id)
            .where("org_id", "=", a.org_id)
            .executeTakeFirst();
          if (parent === undefined) {
            throw AppError.notFound("parent team not found");
          }
        }
        if (await nameTaken(tx, a.org_id, body.name, null)) {
          throw AppError.conflict("a team with that name exists");
        }
        const id = newId();
        await tx
          .insertInto("teams")
          .values({
            id,
            org_id: a.org_id,
            name: body.name,
            idp_group_id: null,
            parent_team_id: body.parent_team_id ?? null,
            source: "manual",
            parent_source: "admin",
          })
          .execute();
        await audit.record(tx, a.org_id, a.actor, "team.create", id, {
          name: body.name,
          parent_team_id: body.parent_team_id ?? null,
        });
        return { id, name: body.name, source: "manual", parent_team_id: body.parent_team_id ?? null };
      });
      return { status: 201, body: team };
    },
  });

  defineRoute(app, {
    method: "PATCH",
    url: "/v1/admin/teams/:id",
    errorShape: "api",
    schema: { params: idParams, body: teamBody },
    handler: async (ctx, { params, body }) => {
      const a = await admin(ctx);
      return db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const team = await manualTeam(tx, a.org_id, params.id);
        if (team.name !== body.name) {
          if (await nameTaken(tx, a.org_id, body.name, team.id)) {
            throw AppError.conflict("a team with that name exists");
          }
          await tx.updateTable("teams").set({ name: body.name }).where("id", "=", team.id).execute();
          await audit.record(tx, a.org_id, a.actor, "team.rename", team.id, {
            from: team.name,
            to: body.name,
          });
        }
        return { id: team.id, name: body.name, source: "manual", parent_team_id: team.parent_team_id };
      });
    },
  });

  defineRoute(app, {
    method: "DELETE",
    url: "/v1/admin/teams/:id",
    errorShape: "api",
    schema: { params: idParams },
    handler: async (ctx, { params }) => {
      const a = await admin(ctx);
      await db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const team = await manualTeam(tx, a.org_id, params.id);
        const child = await tx
          .selectFrom("teams")
          .select("id")
          .where("parent_team_id", "=", team.id)
          .where("org_id", "=", a.org_id)
          .limit(1)
          .executeTakeFirst();
        if (child !== undefined) {
          throw AppError.conflict("the team has sub-teams; delete or move them first");
        }
        await tx.deleteFrom("teams").where("id", "=", team.id).where("org_id", "=", a.org_id).execute();
        await audit.record(tx, a.org_id, a.actor, "team.delete", team.id, { name: team.name });
      });
      return { status: 204, body: EMPTY };
    },
  });

  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/teams/:id/members",
    errorShape: "api",
    schema: { params: idParams, body: membersBody },
    handler: async (ctx, { params, body }) => {
      const a = await admin(ctx);
      return db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const team = await manualTeam(tx, a.org_id, params.id);
        const wanted = unique(body.person_ids);
        const members = await membersAmong(tx, a.org_id, wanted);
        if (members.size !== wanted.length) {
          throw AppError.invalidRequest("every person must be a member of this org");
        }
        const rows = await tx
          .selectFrom("team_members")
          .select("person_id")
          .where("team_id", "=", team.id)
          .where("org_id", "=", a.org_id)
          .execute();
        const have = new Set(rows.map((r) => r.person_id));
        const add = wanted.filter((p) => !have.has(p));
        const remove = [...have].filter((p) => !members.has(p));
        for (const person_id of add) {
          await tx
            .insertInto("team_members")
            .values({ org_id: a.org_id, team_id: team.id, person_id })
            .execute();
        }
        if (remove.length > 0) {
          await tx
            .deleteFrom("team_members")
            .where("team_id", "=", team.id)
            .where("person_id", "in", remove)
            .execute();
        }
        if (add.length + remove.length > 0) {
          await audit.record(tx, a.org_id, a.actor, "team.members", team.id, {
            added: add.length,
            removed: remove.length,
          });
        }
        return { member_count: wanted.length };
      });
    },
  });

  // ---- org sign-in switches --------------------------------------------------------------------------------------

  // IDN-045, IDN-046, IDN-047. An empty body changes nothing and reports the state (there is no GET route in 09 section 4.2).
  defineRoute(app, {
    method: "PATCH",
    url: "/v1/admin/org",
    errorShape: "api",
    schema: { body: orgBody },
    handler: async (ctx, { body }) => {
      const a = await admin(ctx);
      return db.withOrg(ctx.stores, a.org_id, async (tx) => {
        // ADM1: `email_code_enabled` is the org setting `auth.email_code_enabled` (default on), the only switch for members;
        // the `orgs.email_code_enabled` column no longer gates anything. `email_code_for_admins` stays on the org (IDN-046).
        const codes = await settings.value(tx, a.org_id, "auth.email_code_enabled", z.boolean());
        const cur = await tx
          .selectFrom("orgs")
          .select("email_code_for_admins")
          .where("id", "=", a.org_id)
          .executeTakeFirstOrThrow();
        const next = {
          email_code_enabled: body.email_code_enabled ?? codes,
          email_code_for_admins: body.email_code_for_admins ?? cur.email_code_for_admins,
        };
        if (next.email_code_for_admins && !cur.email_code_for_admins && !email.configured()) {
          throw AppError.coded(
            409,
            "email_not_configured",
            "email is not configured on this deployment (SMTP_URL)",
          );
        }
        if (next.email_code_enabled !== codes) {
          if ((await settings.get(tx, a.org_id, "auth.email_code_enabled")).locked) {
            throw AppError.coded(
              409,
              "setting_locked",
              "auth.email_code_enabled is set for the whole deployment",
            );
          }
          await settings.set(tx, a.org_id, "auth.email_code_enabled", next.email_code_enabled, a.actor);
        }
        if (next.email_code_for_admins !== cur.email_code_for_admins) {
          await tx
            .updateTable("orgs")
            .set({ email_code_for_admins: next.email_code_for_admins })
            .where("id", "=", a.org_id)
            .execute();
          await audit.record(tx, a.org_id, a.actor, "org.update", a.org_id, {
            from: { email_code_for_admins: cur.email_code_for_admins },
            to: { email_code_for_admins: next.email_code_for_admins },
          });
        }
        return { ...next, email_configured: email.configured() };
      });
    },
  });

  // ---- manual seats ----------------------------------------------------------------------------------------------

  // CST-002: `manual` rows become exactly `person_ids` (a person already seated by the licence group keeps that row)
  defineRoute(app, {
    method: "PUT",
    url: "/v1/admin/seats/:product",
    errorShape: "api",
    schema: { params: productParams, body: membersBody },
    handler: async (ctx, { params, body }) => {
      const a = await admin(ctx);
      return db.withOrg(ctx.stores, a.org_id, async (tx) => {
        const wanted = unique(body.person_ids);
        const members = await membersAmong(tx, a.org_id, wanted);
        if (members.size !== wanted.length) {
          throw AppError.invalidRequest("every person must be a member of this org");
        }
        const rows = await tx
          .selectFrom("seat_assignments")
          .select(["person_id", "source"])
          .where("org_id", "=", a.org_id)
          .where("product", "=", params.product)
          .execute();
        const seated = new Set(rows.map((r) => r.person_id));
        const manual = new Set(rows.filter((r) => r.source === "manual").map((r) => r.person_id));
        const add = wanted.filter((p) => !seated.has(p));
        const remove = [...manual].filter((p) => !members.has(p));
        for (const person_id of add) {
          await tx
            .insertInto("seat_assignments")
            .values({ org_id: a.org_id, product: params.product, person_id, source: "manual" })
            .execute();
        }
        if (remove.length > 0) {
          await tx
            .deleteFrom("seat_assignments")
            .where("org_id", "=", a.org_id)
            .where("product", "=", params.product)
            .where("source", "=", "manual")
            .where("person_id", "in", remove)
            .execute();
        }
        if (add.length + remove.length > 0) {
          await audit.record(tx, a.org_id, a.actor, "seats.set", params.product, {
            added: add.length,
            removed: remove.length,
          });
        }
        const final = new Set([...manual].filter((p) => !remove.includes(p)));
        for (const p of add) {
          final.add(p);
        }
        return { product: params.product, person_ids: [...final].sort() };
      });
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
