// The only way the web app talks to the api (09 section 4.3, SPECS DSH-025). Every request carries the CSRF header,
// the session cookie goes along as `same-origin`, `/v1/*` calls carry the org of the current `/o/{slug}/` path
// (09 section 10 G34 item 5), and a 401 sends the person to `/login?return_to=<current path>`.

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * `org` overrides the org taken from the current path: a slug sends that org, `null` sends none (T12-R7: the session
 * call that must work for an org the person cannot see, and `/auth/*`, send no org header).
 */
export type RequestOptions = { org?: string | null };

const SLUG = /^\/o\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:\/|$)/;

/** The org slug of an `/o/{slug}/...` path, or null on any other path. */
export function orgSlugFromPath(pathname: string): string | null {
  return SLUG.exec(pathname)?.[1] ?? null;
}

function orgFor(path: string, options: RequestOptions | undefined): string | null {
  if (options?.org !== undefined) {
    return options.org;
  }
  // `/v1/platform/*` takes no org header (G34 item 5); `/auth/*` never gets one (T12-R7).
  if (!path.startsWith("/v1/") || path.startsWith("/v1/platform/")) {
    return null;
  }
  return orgSlugFromPath(globalThis.location.pathname);
}

/**
 * Reads a JSON body the api sent. The shapes are the wire contract of 09 section 4.4 and the api validates what it
 * sends, so the caller's `T` is trusted here and nowhere else; an empty body (204) is `undefined`.
 */
async function readBody<T>(res: Response): Promise<T> {
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- wire contract, see the comment above
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

async function toApiError(res: Response): Promise<ApiError> {
  let code = res.status === 401 ? "unauthenticated" : "internal";
  let message = `The request failed (${String(res.status)}).`;
  try {
    const body: unknown = JSON.parse(await res.text());
    const error = isRecord(body) ? body.error : undefined;
    if (isRecord(error)) {
      if (typeof error.code === "string") {
        code = error.code;
      }
      if (typeof error.message === "string") {
        message = error.message;
      }
    }
  } catch {
    // not JSON (a proxy error page, for example): keep the generic text
  }
  return new ApiError(res.status, code, message);
}

function toLogin(): void {
  const { pathname, search } = globalThis.location;
  if (pathname !== "/login") {
    globalThis.location.assign(`/login?return_to=${encodeURIComponent(pathname + search)}`);
  }
}

/**
 * The code of the 403 an admin gets for person-level data until they state a reason (PRV2). The org layout registers a
 * prompt that asks for the reason and duration and opens the access window; a request that hit the code is then retried
 * once. Without a prompt (or when the person cancels) the error reaches the page as for any other failure.
 */
export const PERSON_ACCESS_CODE = "person_access_reason_required";
type ReasonPrompt = () => Promise<boolean>;
let reasonPrompt: ReasonPrompt | null = null;

export function setPersonAccessPrompt(prompt: ReasonPrompt | null): void {
  reasonPrompt = prompt;
}

/** Opens the reason dialog on demand (the "access window" buttons); false when it is not mounted or is cancelled. */
export function requestPersonAccess(): Promise<boolean> {
  return reasonPrompt === null ? Promise.resolve(false) : reasonPrompt();
}

async function request<T>(
  method: Method,
  path: string,
  body: unknown,
  options: RequestOptions | undefined,
  retried = false,
): Promise<T> {
  const headers: Record<string, string> = { "X-Requested-With": "gitai-web", Accept: "application/json" };
  const org = orgFor(path, options);
  if (org !== null) {
    headers["X-Gitai-Org"] = org;
  }
  const init: RequestInit = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (res.status === 401) {
    toLogin();
  }
  if (!res.ok) {
    const failure = await toApiError(res);
    if (failure.code === PERSON_ACCESS_CODE && !retried && reasonPrompt !== null && (await reasonPrompt())) {
      return request<T>(method, path, body, options, true);
    }
    throw failure;
  }
  return readBody<T>(res);
}

export function apiGet<T>(path: string, options?: RequestOptions): Promise<T> {
  return request<T>("GET", path, undefined, options);
}

/** PATCH is for the T47 and T48 routes. */
export function apiSend<T>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
  return request<T>(method, path, body, options);
}
