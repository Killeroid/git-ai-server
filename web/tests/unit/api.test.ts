import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiGet, apiSend } from "../../src/lib/api";

type Seen = { url: string; init: RequestInit | undefined };

function stubBrowser(pathname: string, search = ""): { assign: ReturnType<typeof vi.fn>; seen: Seen[] } {
  const assign = vi.fn();
  vi.stubGlobal("location", { pathname, search, origin: "https://gitai.test", assign });
  return { assign, seen: [] };
}

function stubFetch(seen: Seen[], status: number, body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return Promise.resolve(
        new Response(status === 204 ? null : JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
}

function headersOf(s: Seen | undefined): Headers {
  return new Headers(s?.init?.headers);
}

describe("api client", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // DSH-025
  it("apiGet sends X-Requested-With: gitai-web and the session cookie", async () => {
    const { seen } = stubBrowser("/settings/api-keys");
    stubFetch(seen, 200, { ok: true });
    await apiGet<{ ok: boolean }>("/v1/api-keys");
    expect(headersOf(seen[0]).get("x-requested-with")).toBe("gitai-web");
    expect(seen[0]?.init?.credentials).toBe("same-origin");
  });

  // DSH-025, IDN-036 (09 section 10 G34 item 14: return_to is the path the person was on)
  it("on 401 apiGet redirects to /login with return_to and then throws", async () => {
    const { assign, seen } = stubBrowser("/o/acme/repos");
    stubFetch(seen, 401, { error: { code: "unauthenticated", message: "sign in" } });
    await expect(apiGet("/v1/repos")).rejects.toMatchObject({ status: 401, code: "unauthenticated" });
    expect(assign).toHaveBeenCalledWith("/login?return_to=%2Fo%2Facme%2Frepos");
  });

  // DSH-025
  it("return_to keeps the query string", async () => {
    const { assign, seen } = stubBrowser("/device", "?user_code=BCDF-GHJK");
    stubFetch(seen, 401, { error: { code: "unauthenticated", message: "sign in" } });
    await expect(apiGet("/v1/device/BCDF-GHJK")).rejects.toBeInstanceOf(ApiError);
    expect(assign).toHaveBeenCalledWith("/login?return_to=%2Fdevice%3Fuser_code%3DBCDF-GHJK");
  });

  // DSH-025
  it("a 403 error body becomes ApiError with status and code", async () => {
    const { assign, seen } = stubBrowser("/o/acme/");
    stubFetch(seen, 403, { error: { code: "forbidden", message: "x" } });
    const err: unknown = await apiGet("/v1/repos").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 403, code: "forbidden", message: "x" });
    expect(assign).not.toHaveBeenCalled();
  });

  // IDN-023 (SEC1): the key-quota error keeps its message for the API keys page, whatever the code
  it("a 403 quota_exceeded body becomes ApiError with its message", async () => {
    const { seen } = stubBrowser("/o/acme/");
    stubFetch(seen, 403, {
      error: { code: "quota_exceeded", message: "too many active keys; revoke one first" },
    });
    const err: unknown = await apiGet("/v1/api-keys").catch((e: unknown) => e);
    expect(err).toMatchObject({
      status: 403,
      code: "quota_exceeded",
      message: "too many active keys; revoke one first",
    });
  });

  // DSH-025
  it("a non-JSON error body still becomes an ApiError", async () => {
    const { seen } = stubBrowser("/o/acme/");
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        seen.push({ url, init });
        return Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 }));
      }),
    );
    await expect(apiGet("/v1/repos")).rejects.toMatchObject({ status: 502, code: "internal" });
  });

  // DSH-025
  it("204 resolves undefined and a mutation sends the CSRF header and a JSON body", async () => {
    const { seen } = stubBrowser("/settings/api-keys");
    stubFetch(seen, 204, null);
    const out = await apiSend<unknown>("DELETE", "/v1/api-keys/abc");
    expect(out).toBeUndefined();
    expect(seen[0]?.init?.method).toBe("DELETE");
    expect(headersOf(seen[0]).get("x-requested-with")).toBe("gitai-web");

    stubFetch(seen, 201, { id: "k" });
    await apiSend("POST", "/v1/api-keys", { name: "n" });
    expect(seen[1]?.init?.body).toBe('{"name":"n"}');
    expect(headersOf(seen[1]).get("content-type")).toBe("application/json");
  });

  // ORG-015 (09 section 10 G34 item 5: X-Gitai-Org from the /o/{slug}/ path on /v1 calls)
  it("sends X-Gitai-Org from the /o/{slug}/ path on /v1 calls only", async () => {
    const { seen } = stubBrowser("/o/acme/repos");
    stubFetch(seen, 200, {});
    await apiGet("/v1/repos");
    await apiGet("/v1/platform/orgs");
    await apiSend("POST", "/auth/logout");
    await apiGet("/v1/session", { org: null });
    await apiGet("/v1/session", { org: "globex" });
    expect(headersOf(seen[0]).get("x-gitai-org")).toBe("acme");
    expect(headersOf(seen[1]).get("x-gitai-org")).toBeNull(); // /v1/platform/* takes no org header
    expect(headersOf(seen[2]).get("x-gitai-org")).toBeNull(); // T12-R7: never on /auth/logout
    expect(headersOf(seen[3]).get("x-gitai-org")).toBeNull();
    expect(headersOf(seen[4]).get("x-gitai-org")).toBe("globex");
  });

  // ORG-015
  it("sends no X-Gitai-Org outside /o/{slug}/ pages", async () => {
    const { seen } = stubBrowser("/settings/api-keys");
    stubFetch(seen, 200, []);
    await apiGet("/v1/api-keys");
    expect(headersOf(seen[0]).get("x-gitai-org")).toBeNull();
  });
});
