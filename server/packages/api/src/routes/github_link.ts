// Owned by T27 (09 section 4.2, GH-037): the user links their own GitHub account with a GitHub OAuth round trip.
// `GET /v1/github/link/start` (302 to GitHub) and `GET /v1/github/link/callback` (302 to `/me?github=linked`, or
// `/me?github=error&reason=<github|conflict>`, or 400 for a bad state). Keep `routes` and `onStartup` exported.
//
// The `state` is 32 random bytes, stored only as its SHA-256, bound to the session person, valid 10 minutes and
// deleted when presented (single use). A state that is unknown, used, expired or another person's is one and the same
// 400. The access token GitHub returns is used once to read the user's id and login and is never stored or logged.
import { createHash, randomBytes } from "node:crypto";
import { audit, AppError, db, jobs, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, type HttpReply, type RequestCtx, webPrincipal } from "../route.js";

const STATE_TTL_MS = 10 * 60_000;
/** Live link states one person may hold; a new start beyond it drops the oldest. */
const MAX_LIVE_STATES = 20;
const EMPTY = Buffer.alloc(0);
const USER_AGENT = "gitai-teams";

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

function redirect(location: string): HttpReply<never> {
  return { status: 302, body: EMPTY, headers: { location, "cache-control": "no-store" } };
}

const callbackQuery = z.object({
  code: z.string().min(1).max(2048).optional(),
  state: z.string().min(1).max(256).optional(),
});

const tokenReply = z.object({ access_token: z.string().min(1) });
const userReply = z.object({ id: z.number().int().positive(), login: z.string().min(1) });

/** The signed-in person; a pending person is refused by `webPrincipal` (403 `pending_approval`). */
async function sessionPerson(ctx: RequestCtx): Promise<{ person_id: Uuid; org_id: Uuid | null }> {
  const p = await webPrincipal(ctx);
  if (p.kind !== "user") {
    throw AppError.forbidden("a signed-in person is required");
  }
  return { person_id: p.person_id, org_id: p.org?.org_id ?? null };
}

function oauthConfig(ctx: RequestCtx): { client_id: string; client_secret: string; base: string } {
  const c = ctx.state.config;
  if (c.github_oauth_client_id === null || c.github_oauth_client_secret === null) {
    throw AppError.conflict("GitHub linking is not configured");
  }
  return {
    client_id: c.github_oauth_client_id,
    client_secret: c.github_oauth_client_secret.reveal(),
    base: c.github_oauth_base_url.replace(/\/+$/, ""),
  };
}

const redirectUri = (ctx: RequestCtx): string =>
  `${ctx.state.config.public_base_url.replace(/\/+$/, "")}/v1/github/link/callback`;

/** The user's GitHub id and login for an authorization code, or null when GitHub refuses or answers oddly. */
async function githubUser(ctx: RequestCtx, code: string): Promise<{ id: number; login: string } | null> {
  const { client_id, client_secret, base } = oauthConfig(ctx);
  try {
    const exchange = await ctx.state.fetch(`${base}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, client_secret, code, redirect_uri: redirectUri(ctx) }),
    });
    const token = tokenReply.safeParse(exchange.ok ? await exchange.json() : null);
    if (!token.success) {
      return null;
    }
    const me = await ctx.state.fetch(`${ctx.state.config.github_api_url.replace(/\/+$/, "")}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token.data.access_token}`,
        "user-agent": USER_AGENT,
      },
    });
    const user = userReply.safeParse(me.ok ? await me.json() : null);
    return user.success && !user.data.login.endsWith("[bot]") ? user.data : null;
  } catch {
    // a network failure or an unreadable body: the reason is not logged because the request carries a secret
    return null;
  }
}

const RANK: Record<string, number> = { commit_email: 1, user_oauth: 2, saml: 3, manual: 4 };
const rank = (source: string | null): number => (source === null ? 0 : (RANK[source] ?? 0));

/**
 * The ranking of the worker's `linkAccount` (09 task step 2: manual 4 > saml 3 > user_oauth 2 > commit_email 1)
 * for source `user_oauth`. The api cannot import the worker package, so T40 and T27 each carry their own copy, and the
 * tests of both assert the same behaviour. The row is read `FOR UPDATE`, so the decision and the write see the same
 * link. An equal or stronger link to someone else stays and is audited as `identity_conflict`; a weaker one is
 * replaced (audited as `identity_relink`). Returns false on a conflict.
 */
async function linkUserAccount(
  tx: Tx,
  github_user_id: number,
  login: string,
  person_id: Uuid,
  now: Date,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await tx
      .selectFrom("github_accounts")
      .select(["login", "person_id", "link_source"])
      .where("github_user_id", "=", String(github_user_id))
      .forUpdate()
      .executeTakeFirst();
    if (existing === undefined) {
      const inserted = await tx
        .insertInto("github_accounts")
        .values({
          github_user_id: String(github_user_id),
          login,
          person_id,
          link_source: "user_oauth",
          linked_at: now,
        })
        .onConflict((oc) => oc.column("github_user_id").doNothing())
        .executeTakeFirst();
      if ((inserted.numInsertedOrUpdatedRows ?? 0n) > 0n) {
        return true;
      }
      continue; // someone registered the account between the read and the insert: decide again
    }
    const held = existing.person_id;
    const stronger = held === null || rank("user_oauth") > rank(existing.link_source);
    if (held !== null && held !== person_id && !stronger) {
      await audit.record(tx, null, person_id, "identity_conflict", String(github_user_id), {
        existing: held,
        proposed: person_id,
        source: "user_oauth",
      });
      return false;
    }
    const patch: { login?: string; person_id?: Uuid; link_source?: string; linked_at?: Date } = {};
    if (existing.login !== login) {
      patch.login = login;
    }
    if (stronger) {
      patch.person_id = person_id;
      patch.link_source = "user_oauth";
      patch.linked_at = now;
    }
    if (Object.keys(patch).length > 0) {
      await tx
        .updateTable("github_accounts")
        .set(patch)
        .where("github_user_id", "=", String(github_user_id))
        .execute();
    }
    if (stronger && held !== null && held !== person_id) {
      await audit.record(tx, null, person_id, "identity_relink", String(github_user_id), {
        from: held,
        to: person_id,
        source: "user_oauth",
      });
    }
    return true;
  }
  throw AppError.internal("could not settle the GitHub account row");
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "GET",
    url: "/v1/github/link/start",
    errorShape: "api",
    handler: async (ctx) => {
      const { person_id } = await sessionPerson(ctx);
      const { client_id, base } = oauthConfig(ctx);
      const now = ctx.stores.clock.now();
      const state = randomBytes(32).toString("base64url");
      await db.withPlatform(ctx.stores, async (tx) => {
        // expired states have no use: drop them with the person's own on the way
        await tx.deleteFrom("oauth_link_states").where("expires_at", "<", now).execute();
        // at most MAX_LIVE_STATES per person: the oldest make room for the new one
        const stale = await tx
          .selectFrom("oauth_link_states")
          .select("state_hash")
          .where("person_id", "=", person_id)
          .orderBy("created_at", "desc")
          .orderBy("updated_at", "desc")
          .offset(MAX_LIVE_STATES - 1)
          .execute();
        if (stale.length > 0) {
          await tx
            .deleteFrom("oauth_link_states")
            .where(
              "state_hash",
              "in",
              stale.map((s) => s.state_hash),
            )
            .execute();
        }
        await tx
          .insertInto("oauth_link_states")
          .values({
            state_hash: sha256(state),
            person_id,
            provider: "github",
            created_at: now,
            expires_at: new Date(now.getTime() + STATE_TTL_MS),
          })
          .execute();
      });
      const to = new URL(`${base}/login/oauth/authorize`);
      to.searchParams.set("client_id", client_id);
      to.searchParams.set("redirect_uri", redirectUri(ctx));
      to.searchParams.set("state", state);
      ctx.log.info({ person_id }, "github link started");
      return redirect(to.toString());
    },
  });

  defineRoute(app, {
    method: "GET",
    url: "/v1/github/link/callback",
    errorShape: "api",
    schema: { query: callbackQuery },
    handler: async (ctx, { query }) => {
      const { person_id, org_id } = await sessionPerson(ctx);
      const now = ctx.stores.clock.now();
      if (query.state === undefined) {
        throw AppError.invalidRequest("the GitHub link request is invalid or has expired");
      }
      const state_hash = sha256(query.state);
      // consume the state first, so a replay or a second tab finds nothing (GH-037)
      const row = await db.withPlatform(ctx.stores, (tx) =>
        tx
          .deleteFrom("oauth_link_states")
          .where("state_hash", "=", state_hash)
          .returning(["person_id", "expires_at"])
          .executeTakeFirst(),
      );
      if (row?.person_id !== person_id || row.expires_at.getTime() <= now.getTime()) {
        throw AppError.invalidRequest("the GitHub link request is invalid or has expired");
      }
      const user = query.code === undefined ? null : await githubUser(ctx, query.code);
      if (user === null) {
        ctx.log.warn({ person_id }, "github link failed at GitHub");
        return redirect("/me?github=error&reason=github");
      }
      const linked = await db.withPlatform(ctx.stores, async (tx) => {
        const ok = await linkUserAccount(tx, user.id, user.login, person_id, now);
        if (ok) {
          await audit.record(tx, org_id, person_id, "github_link", String(user.id), { source: "user_oauth" });
          // the new link may identify the person's other accounts by commit email; a duplicate is deduplicated (09 6.2)
          if (org_id !== null) {
            await jobs.enqueue(tx, org_id, jobs.newJob.identitySync("commit_correlation"), now);
          }
        }
        return ok;
      });
      ctx.log.info({ person_id, linked }, "github link finished");
      return redirect(linked ? "/me?github=linked" : "/me?github=error&reason=conflict");
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
