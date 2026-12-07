// Owned by T22. The one GitHub client (09 section 5.7 and the G3 additions): App JWT, cached installation tokens,
// REST with pagination, GraphQL and rate-limit handling. No other code in the repo calls GitHub's REST or GraphQL API
// (the user OAuth exchange of T27 is the one exception: it uses a user token, not the App).
import { readFileSync } from "node:fs";
import type { KeyObject } from "node:crypto";
import {
  AppError,
  db,
  getLogger,
  SystemClock,
  toJsonValue,
  toSafeInt,
  type Clock,
  type Config,
  type JsonValue,
  type Stores,
  type Uuid,
} from "@gitai/core";
import { GhError } from "./error.js";
import { appJwt, loadPrivateKey } from "./jwt.js";

const API_VERSION = "2022-11-28";
const USER_AGENT = "gitai-teams";
const REQUEST_TIMEOUT_MS = 30_000;
/** A cached installation token is replaced when it expires in less than this (GH-028). */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** Used when GitHub rate-limits without saying when it ends. */
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
/** A runaway `Link` chain stops here (100 items per page). */
const MAX_PAGES = 10_000;
const MAX_ERROR_BODY_CHARS = 200;

export interface GithubClientOptions {
  app_id: string;
  private_key_pem: string;
  api_base_url: string;
  graphql_url: string;
  git_url_template: string;
  fetch?: typeof fetch;
  /** Token expiry and the JWT follow this clock; defaults to the system clock (09 section 10 G3 `with_clock`). */
  clock?: Clock;
  /** Debug line per call: method, path without query, status, remaining rate limit. Never tokens. */
  log?: Stores["log"];
}

/** One page of a list endpoint (09 section 10 G3). */
export interface GhPage {
  body: JsonValue;
  /** The `rel="next"` URL of the `Link` header, null on the last page. */
  next: string | null;
  rate_remaining: number | null;
  rate_reset: Date | null;
}

interface Installation {
  token: string;
  expires_at: Date;
}

interface Reply {
  body: JsonValue;
  headers: Headers;
}

/** The `rel="next"` URL of a `Link` header, or null. */
export function nextLink(header: string | null): string | null {
  if (header === null) {
    return null;
  }
  // a URL in <...> may itself contain a comma, so match each <url> with the parameters up to the next "<"
  for (const m of header.matchAll(/<([^>]*)>([^<]*)/g)) {
    const rel = /;\s*rel="?([^";,]*)"?/.exec(m[2] ?? "")?.[1];
    if (m[1] !== undefined && rel?.split(" ").includes("next") === true) {
      return m[1];
    }
  }
  return null;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function intHeader(headers: Headers, name: string): number | null {
  const v = headers.get(name);
  if (v === null || !/^\d+$/.test(v.trim())) {
    return null;
  }
  return Number(v.trim());
}

function withPerPage(url: string): string {
  if (/[?&]per_page=/.test(url)) {
    return url;
  }
  return `${url}${url.includes("?") ? "&" : "?"}per_page=100`;
}

export class GithubClient {
  readonly #app_id: string;
  readonly #pem: string;
  readonly #api: string;
  readonly #graphql_url: string;
  readonly #git_url_template: string;
  readonly #fetch: typeof fetch;
  readonly #clock: Clock;
  readonly #log: Stores["log"] | null;
  #key: KeyObject | null = null;
  readonly #tokens = new Map<number, Installation>();
  readonly #inflight = new Map<number, Promise<string>>();

  /**
   * An empty `app_id` or `private_key_pem` makes a client without an App: every method that needs one throws
   * `GhError{ kind: "not_configured" }` (so a dev stack without an App still starts). Never throws itself.
   */
  constructor(opts: GithubClientOptions) {
    this.#app_id = opts.app_id;
    this.#pem = opts.private_key_pem;
    this.#api = opts.api_base_url.replace(/\/+$/, "");
    this.#graphql_url = opts.graphql_url;
    this.#git_url_template = opts.git_url_template;
    this.#fetch = opts.fetch ?? fetch;
    this.#clock = opts.clock ?? new SystemClock();
    this.#log = opts.log ?? null;
  }

  /** The worker's client (09 section 10 G3 `from_config` and `with_clock`); never throws for a missing App. */
  static fromConfig(config: Config, clock?: Clock): GithubClient {
    let private_key_pem = "";
    if (config.github_app_private_key_path !== null) {
      try {
        private_key_pem = readFileSync(config.github_app_private_key_path, "utf8");
      } catch {
        // an unreadable key file is reported by the first call that needs the App
      }
    }
    return new GithubClient({
      app_id: config.github_app_id === null ? "" : String(config.github_app_id),
      private_key_pem,
      api_base_url: config.github_api_url,
      graphql_url: config.github_graphql_url,
      git_url_template: config.github_git_url_template,
      ...(clock === undefined ? {} : { clock }),
      log: getLogger().child({ component: "github" }),
    });
  }

  /** An installation token, cached until 5 minutes before it expires; concurrent callers share one request. */
  installationToken(installation_id: number): Promise<string> {
    const cached = this.#tokens.get(installation_id);
    if (
      cached !== undefined &&
      cached.expires_at.getTime() - this.#clock.now().getTime() > TOKEN_REFRESH_MARGIN_MS
    ) {
      return Promise.resolve(cached.token);
    }
    const running = this.#inflight.get(installation_id);
    if (running !== undefined) {
      return running;
    }
    const started = this.#requestToken(installation_id).finally(() => {
      this.#inflight.delete(installation_id);
    });
    this.#inflight.set(installation_id, started);
    return started;
  }

  /** The parsed JSON body of a 2xx reply. `path` starts with `/` and is appended to `GITHUB_API_URL`. */
  async get(installation_id: number, path: string): Promise<JsonValue> {
    return (await this.#rest(installation_id, this.#url(path))).body;
  }

  /**
   * One page plus its `next` link and rate-limit headers (`per_page=100` is added). Endpoints that answer
   * `{ "total_count", "<items>": [] }` (check runs) are paged by the caller with this method.
   */
  async getPage(installation_id: number, path_or_url: string): Promise<GhPage> {
    const reply = await this.#rest(installation_id, withPerPage(this.#url(path_or_url)));
    const reset = intHeader(reply.headers, "x-ratelimit-reset");
    return {
      body: reply.body,
      next: nextLink(reply.headers.get("link")),
      rate_remaining: intHeader(reply.headers, "x-ratelimit-remaining"),
      rate_reset: reset === null ? null : new Date(reset * 1000),
    };
  }

  /** Concatenates the array bodies of every page, following `Link` headers. */
  async paginate(installation_id: number, path: string): Promise<JsonValue[]> {
    const items: JsonValue[] = [];
    let url: string | null = path;
    for (let pages = 0; url !== null; pages++) {
      if (pages >= MAX_PAGES) {
        throw new GhError("other", "GitHub pagination did not end", { status: null });
      }
      const page: GhPage = await this.getPage(installation_id, url);
      if (!Array.isArray(page.body)) {
        throw new GhError("other", "GitHub returned a page that is not a JSON array", { status: 200 });
      }
      items.push(...page.body);
      url = page.next;
    }
    return items;
  }

  /**
   * POSTs a query to `GITHUB_GRAPHQL_URL` and returns the reply's `data` (null when absent). A non-empty `errors`
   * array is `GhError{ kind: "other", status: 200 }` (09 section 10 G3, docs/questions/T22-q1.md).
   */
  async graphql(token: string, query: string, vars: JsonValue): Promise<JsonValue> {
    const reply = await this.#send("POST", this.#graphql_url, `bearer ${token}`, { query, variables: vars });
    if (isRecord(reply.body)) {
      const errors = reply.body.errors;
      if (Array.isArray(errors) && errors.length > 0) {
        throw new GhError("other", `GitHub GraphQL errors: ${truncate(JSON.stringify(errors))}`, {
          status: 200,
        });
      }
      return reply.body.data ?? null;
    }
    throw new GhError("other", "GitHub's GraphQL reply is not a JSON object", { status: 200 });
  }

  /** `GITHUB_GIT_URL_TEMPLATE` with `{token}` and `{full_name}` filled in. The result carries a token: never log it. */
  cloneUrl(full_name: string, token: string): string {
    return this.#git_url_template
      .replaceAll("{token}", () => token)
      .replaceAll("{full_name}", () => full_name);
  }

  // ---- internals ----------------------------------------------------------------------------------------

  /** A relative path (starts with `/`) or an absolute URL on the API host; credentials never go to another host. */
  #url(path_or_url: string): string {
    if (path_or_url.startsWith("/")) {
      return `${this.#api}${path_or_url}`;
    }
    try {
      if (new URL(path_or_url).origin === new URL(this.#api).origin) {
        return path_or_url;
      }
    } catch (cause) {
      throw new GhError("other", "not a valid GitHub path or URL", { cause });
    }
    throw new GhError("other", "refusing to send GitHub credentials to a URL outside GITHUB_API_URL");
  }

  async #rest(installation_id: number, url: string): Promise<Reply> {
    const token = await this.installationToken(installation_id);
    try {
      return await this.#send("GET", url, `token ${token}`, undefined);
    } catch (e) {
      if (e instanceof GhError && e.kind === "unauthorized") {
        this.#tokens.delete(installation_id); // revoked early: the next call asks for a new one
      }
      throw e;
    }
  }

  #privateKey(): KeyObject {
    if (this.#app_id === "" || this.#pem === "") {
      throw new GhError(
        "not_configured",
        "the GitHub App is not configured (GITHUB_APP_ID and a readable GITHUB_APP_PRIVATE_KEY_PATH)",
      );
    }
    this.#key ??= loadPrivateKey(this.#pem);
    return this.#key;
  }

  async #requestToken(installation_id: number): Promise<string> {
    const key = this.#privateKey();
    const jwt = await appJwt(key, this.#app_id, this.#clock.now());
    const reply = await this.#send(
      "POST",
      `${this.#api}/app/installations/${String(installation_id)}/access_tokens`,
      `Bearer ${jwt}`,
      undefined,
    );
    const body = reply.body;
    if (!isRecord(body) || typeof body.token !== "string" || typeof body.expires_at !== "string") {
      throw new GhError("other", "GitHub's access token reply has no token and expires_at", { status: 200 });
    }
    const expires_at = new Date(body.expires_at);
    if (Number.isNaN(expires_at.getTime())) {
      throw new GhError("other", "GitHub's access token reply has an invalid expires_at", { status: 200 });
    }
    this.#tokens.set(installation_id, { token: body.token, expires_at });
    return body.token;
  }

  /** One HTTP call: headers, timeout, debug line, status mapping (09 section 5.7). */
  async #send(
    method: "GET" | "POST",
    url: string,
    authorization: string,
    json: JsonValue | undefined,
  ): Promise<Reply> {
    const path = pathOf(url);
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": API_VERSION,
          "user-agent": USER_AGENT,
          authorization,
          ...(json === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      this.#log?.debug({ method, path }, "github request failed to connect");
      throw new GhError("other", `GitHub ${method} ${path} could not be completed`, { cause });
    }
    this.#log?.debug(
      { method, path, status: res.status, rate_remaining: res.headers.get("x-ratelimit-remaining") },
      "github request",
    );
    const text = await res.text().catch((cause: unknown) => {
      throw new GhError("other", `GitHub ${method} ${path}: the reply could not be read`, {
        status: res.status,
        cause,
      });
    });
    if (!res.ok) {
      throw this.#statusError(method, path, res, text);
    }
    return { body: parseJson(method, path, text), headers: res.headers };
  }

  #statusError(method: string, path: string, res: Response, text: string): GhError {
    const status = res.status;
    const message = `GitHub ${method} ${path} failed with status ${String(status)}: ${truncate(text)}`;
    if (status === 401) {
      return new GhError("unauthorized", message, { status });
    }
    if (status === 404) {
      return new GhError("not_found", message, { status });
    }
    if (status === 403 || status === 429) {
      const retry_at = this.#retryAt(res.headers);
      if (retry_at !== null) {
        return new GhError("rate_limited", message, { status, retry_at });
      }
      if (status === 403) {
        return new GhError("forbidden", message, { status });
      }
    }
    if (status >= 500) {
      return new GhError("server", message, { status });
    }
    return new GhError("other", message, { status });
  }

  /** When a rate-limited call may be repeated, or null if the headers do not say it was rate limited. */
  #retryAt(headers: Headers): Date | null {
    const now = this.#clock.now().getTime();
    const times: number[] = [];
    if (headers.get("x-ratelimit-remaining")?.trim() === "0") {
      const reset = intHeader(headers, "x-ratelimit-reset");
      times.push(reset === null ? now + DEFAULT_RATE_LIMIT_WAIT_MS : reset * 1000);
    }
    const after = intHeader(headers, "retry-after");
    if (after !== null) {
      times.push(now + after * 1000);
    }
    return times.length === 0 ? null : new Date(Math.max(...times));
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch (cause) {
    throw new GhError("other", "not a valid GitHub URL", { cause });
  }
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_BODY_CHARS ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}...` : text;
}

function parseJson(method: string, path: string, text: string): JsonValue {
  if (text === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return toJsonValue(parsed);
  } catch (cause) {
    throw new GhError("other", `GitHub ${method} ${path}: the reply is not JSON`, { status: null, cause });
  }
}

/**
 * The installation (`git_installations.external_id` as a number) and `repos.full_name` of a repo, for the API calls
 * of a job. Throws `AppError.notFound` when the repo has no installation.
 */
export async function installationForRepo(
  stores: Pick<Stores, "pg">,
  org: Uuid,
  repo_id: Uuid,
): Promise<[number, string]> {
  const row = await db.withOrg(stores, org, (tx) =>
    tx
      .selectFrom("repos")
      .innerJoin("git_installations", "git_installations.id", "repos.installation_id")
      .select(["repos.full_name", "git_installations.external_id"])
      .where("repos.id", "=", repo_id)
      .executeTakeFirst(),
  );
  if (row === undefined) {
    throw AppError.notFound("repo has no GitHub installation");
  }
  return [toSafeInt(row.external_id), row.full_name];
}
