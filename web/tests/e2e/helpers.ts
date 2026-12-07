import type { Page, Route } from "@playwright/test";
import type { SessionInfo } from "../../src/lib/types";

export const ACME = { id: "0190d3f2-0000-7000-8000-0000000000a1", slug: "acme", name: "Acme" };
export const GLOBEX = { id: "0190d3f2-0000-7000-8000-0000000000a2", slug: "globex", name: "Globex" };

type Role = "member" | "manager" | "admin";

/** A `SessionInfo` (09 section 4.4) for a person of the Acme org; `over` replaces top-level fields. */
export function sessionOf(
  role: Role = "member",
  over: Partial<SessionInfo> = {},
  flags: { can_view_people?: boolean; per_person_views?: boolean } = {},
): SessionInfo {
  const can_view_people = flags.can_view_people ?? role === "admin";
  return {
    person_id: "0190d3f2-0000-7000-8000-000000000001",
    email: "erin@acme.test",
    display_name: "Erin",
    pending: false,
    home_org_slug: ACME.slug,
    orgs: [{ ...ACME, role, is_home: true }],
    platform_roles: [],
    platform_data_access: false,
    org: {
      id: ACME.id,
      slug: ACME.slug,
      role,
      teams: [],
      managed_teams: [],
      per_person_views: flags.per_person_views ?? false,
      can_view_people,
      can_read_transcripts: role === "admin",
    },
    ...over,
  };
}

/** A property of a parsed JSON value, without a cast: undefined when `value` is not an object or lacks the key. */
export function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

export function json(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: body === null ? "" : JSON.stringify(body),
  });
}

/** Answers `GET /v1/session` with `session`, or 401 when it is null. The org header of each call is recorded. */
export async function mockSession(
  page: Page,
  session: SessionInfo | null,
): Promise<{ orgHeaders: (string | null)[] }> {
  const orgHeaders: (string | null)[] = [];
  await page.route("**/v1/session", (route) => {
    orgHeaders.push(route.request().headers()["x-gitai-org"] ?? null);
    return session === null
      ? json(route, 401, { error: { code: "unauthenticated", message: "sign in" } })
      : json(route, 200, session);
  });
  return { orgHeaders };
}
