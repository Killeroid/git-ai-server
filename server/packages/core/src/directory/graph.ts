// Owned by T10. Microsoft Graph with an app-only token (client credentials). Exported so T39's seat_sync reuses it
// (09 section 10 B4). Never logs a token, a secret or a response body.
import { z } from "zod";
import type { Config } from "../config.js";
import { AppError } from "../error.js";

export interface DirectoryUser {
  oid: string;
  /** lowercase: `mail`, else `userPrincipalName` */
  email: string;
  display_name: string;
  account_enabled: boolean;
}

export interface Group {
  id: string;
  display_name: string;
}

export interface GraphOptions {
  /** Graph base URL, `GRAPH_API_URL` (default `https://graph.microsoft.com/v1.0`). */
  base_url: string;
  /** The issuer URL of the tenant (`ENTRA_AUTHORITY_URL`); its discovery document names the token endpoint. */
  authority: string;
  client_id: string;
  secret: string;
  /** Replaceable for unit tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_AUTHORITY = "https://login.microsoftonline.com";
const USER_FIELDS = "id,mail,userPrincipalName,displayName,accountEnabled";
const RETRIES = 3;
const DEFAULT_RETRY_AFTER_S = 10;
/** The app token is renewed when less than this is left (task step 5). */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
/** A runaway `@odata.nextLink` chain stops here. */
const MAX_PAGES = 1000;

const discoverySchema = z.object({ token_endpoint: z.string() });
const tokenSchema = z.object({ access_token: z.string(), expires_in: z.number().optional() });
const userSchema = z.object({
  id: z.string(),
  mail: z.string().nullish(),
  userPrincipalName: z.string(),
  displayName: z.string().nullish(),
  accountEnabled: z.boolean().nullish(),
});
const groupSchema = z.object({ id: z.string(), displayName: z.string().nullish() });
const idSchema = z.object({ id: z.string() });
const pageSchema = z.object({ value: z.array(z.unknown()), "@odata.nextLink": z.string().optional() });

function toUser(raw: unknown): DirectoryUser {
  const u = userSchema.parse(raw);
  const email = (u.mail ?? u.userPrincipalName).toLowerCase();
  return {
    oid: u.id,
    email,
    display_name: u.displayName ?? email,
    account_enabled: u.accountEnabled !== false,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class GraphClient {
  readonly #opts: GraphOptions;
  #token: { value: string; renew_at_ms: number } | null = null;
  #token_endpoint: string | null = null;

  constructor(opts: GraphOptions) {
    this.#opts = opts;
  }

  /** null when `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID` or `ENTRA_CLIENT_SECRET` is not set (09 section 10 G35 item 1). */
  static fromConfig(cfg: Config): GraphClient | null {
    const { entra_tenant_id: tenant, entra_client_id: client_id, entra_client_secret: secret } = cfg;
    if (tenant === null || client_id === null || secret === null) {
      return null;
    }
    return new GraphClient({
      base_url: cfg.graph_api_url.replace(/\/+$/, ""),
      authority: (cfg.entra_authority_url ?? `${DEFAULT_AUTHORITY}/${tenant}/v2.0`).replace(/\/+$/, ""),
      client_id,
      secret: secret.reveal(),
    });
  }

  #fetch(input: string, init?: RequestInit): Promise<Response> {
    return (this.#opts.fetch ?? fetch)(input, { ...init, signal: AbortSignal.timeout(30_000) });
  }

  async #tokenEndpoint(): Promise<string> {
    if (this.#token_endpoint === null) {
      const res = await this.#fetch(`${this.#opts.authority}/.well-known/openid-configuration`);
      if (!res.ok) {
        throw AppError.internal(`entra discovery returned ${String(res.status)}`);
      }
      this.#token_endpoint = discoverySchema.parse(await res.json()).token_endpoint;
    }
    return this.#token_endpoint;
  }

  /** Client credentials, scope `https://graph.microsoft.com/.default`; cached until 5 minutes before expiry. */
  async appToken(): Promise<string> {
    const now_ms = performance.now();
    if (this.#token !== null && now_ms < this.#token.renew_at_ms) {
      return this.#token.value;
    }
    const res = await this.#fetch(await this.#tokenEndpoint(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.#opts.client_id,
        client_secret: this.#opts.secret,
        scope: "https://graph.microsoft.com/.default",
      }),
    });
    if (!res.ok) {
      throw AppError.internal(`entra token endpoint returned ${String(res.status)}`);
    }
    const t = tokenSchema.parse(await res.json());
    this.#token = {
      value: t.access_token,
      renew_at_ms: now_ms + (t.expires_in ?? 3600) * 1000 - TOKEN_MARGIN_MS,
    };
    return t.access_token;
  }

  /** One GET with the retry rule: 429 and 503 wait `Retry-After` seconds (default 10), at most 3 retries. */
  async #get(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const sleep = this.#opts.sleep ?? sleepMs;
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.#fetch(url, {
        headers: { authorization: `Bearer ${await this.appToken()}`, accept: "application/json", ...headers },
      });
      if (res.ok) {
        return res.json();
      }
      if ((res.status === 429 || res.status === 503) && attempt < RETRIES) {
        const header = res.headers.get("retry-after");
        const given = header === null ? Number.NaN : Number(header);
        await sleep((Number.isFinite(given) && given >= 0 ? given : DEFAULT_RETRY_AFTER_S) * 1000);
        continue;
      }
      if (res.status === 404) {
        throw AppError.notFound("directory object not found");
      }
      throw AppError.internal(`graph returned ${String(res.status)}`);
    }
  }

  async #pages(path: string, headers: Record<string, string> = {}): Promise<unknown[]> {
    const origin = new URL(this.#opts.base_url).origin;
    const out: unknown[] = [];
    let url: string | undefined = `${this.#opts.base_url}${path}`;
    for (let n = 0; url !== undefined; n += 1) {
      if (n >= MAX_PAGES || new URL(url).origin !== origin) {
        throw AppError.internal("graph paging left the graph origin or never ended");
      }
      const page = pageSchema.parse(await this.#get(url, headers));
      out.push(...page.value);
      url = page["@odata.nextLink"];
    }
    return out;
  }

  /** Throws `AppError.notFound` when the user does not exist (404). */
  async user(oid: string): Promise<DirectoryUser> {
    return toUser(
      await this.#get(`${this.#opts.base_url}/users/${encodeURIComponent(oid)}?$select=${USER_FIELDS}`),
    );
  }

  async transitiveGroupIds(oid: string): Promise<string[]> {
    const items = await this.#pages(
      `/users/${encodeURIComponent(oid)}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`,
    );
    return items.map((i) => idSchema.parse(i).id);
  }

  async groupsWithPrefix(prefix: string): Promise<Group[]> {
    const filter = encodeURIComponent(`startswith(displayName,'${prefix.replaceAll("'", "''")}')`);
    const items = await this.#pages(`/groups?$filter=${filter}&$select=id,displayName&$top=999`, {
      ConsistencyLevel: "eventual",
    });
    return items
      .map((i) => groupSchema.parse(i))
      .filter((g) => (g.displayName ?? "").startsWith(prefix))
      .map((g) => ({ id: g.id, display_name: g.displayName ?? "" }));
  }

  async groupMemberUsers(group_id: string): Promise<DirectoryUser[]> {
    const items = await this.#pages(
      `/groups/${encodeURIComponent(group_id)}/transitiveMembers/microsoft.graph.user?$select=${USER_FIELDS}&$top=999`,
    );
    return items.map(toUser);
  }

  /** Direct member groups only. */
  async groupMemberGroups(group_id: string): Promise<string[]> {
    const items = await this.#pages(
      `/groups/${encodeURIComponent(group_id)}/members/microsoft.graph.group?$select=id&$top=999`,
    );
    return items.map((i) => idSchema.parse(i).id);
  }

  /** The users that own the group (09 section 10 G34 item 4: `team_managers`). */
  async groupOwnerUsers(group_id: string): Promise<DirectoryUser[]> {
    const items = await this.#pages(
      `/groups/${encodeURIComponent(group_id)}/owners/microsoft.graph.user?$select=${USER_FIELDS}&$top=999`,
    );
    return items.map(toUser);
  }
}
