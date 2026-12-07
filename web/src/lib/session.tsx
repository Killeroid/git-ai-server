"use client";

import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, apiGet, apiSend, orgSlugFromPath } from "./api";
import type { PlatformRole, SessionInfo } from "./types";

type SessionState = {
  session: SessionInfo | null;
  loading: boolean;
  /** Set when `/v1/session` failed for a reason other than a missing session. */
  error: string | null;
  /** True when the path names an org the person may not see: `session.org` is then the home org or null. */
  orgForbidden: boolean;
};

const LOADING: SessionState = { session: null, loading: true, error: null, orgForbidden: false };
const SessionContext = createContext<SessionState>(LOADING);

/** The pages that must work without a session: the sign-in page itself. */
const PUBLIC_PATHS = new Set(["/login"]);

/**
 * Loads `GET /v1/session` once per org: it is asked for the org of the current `/o/{slug}/` path, and asked again
 * without an org when the api says that org is not allowed (T12-R7), so the person is still known and the org layout
 * can say "no access". A 401 is handled by `api.ts` (redirect to `/login`).
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isPublic = PUBLIC_PATHS.has(pathname);
  const slug = orgSlugFromPath(pathname);
  const [state, setState] = useState<SessionState>(LOADING);

  useEffect(() => {
    if (isPublic) {
      return;
    }
    let cancelled = false;
    const load = async (): Promise<SessionState> => {
      try {
        const session = await apiGet<SessionInfo>("/v1/session");
        return { session, loading: false, error: null, orgForbidden: false };
      } catch (e) {
        if (e instanceof ApiError && e.code === "org_forbidden") {
          const session = await apiGet<SessionInfo>("/v1/session", { org: null });
          return { session, loading: false, error: null, orgForbidden: true };
        }
        throw e;
      }
    };
    load().then(
      (next) => {
        if (!cancelled) {
          setState(next);
        }
      },
      (e: unknown) => {
        if (cancelled) {
          return;
        }
        const unauthenticated = e instanceof ApiError && e.status === 401; // api.ts is redirecting
        setState({
          session: null,
          loading: false,
          error: unauthenticated ? null : "Could not load your session. Reload the page to try again.",
          orgForbidden: false,
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isPublic, slug]);

  const value = useMemo<SessionState>(
    () => (isPublic ? { ...LOADING, loading: false } : state),
    [isPublic, state],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  return useContext(SessionContext);
}

/** `POST /auth/logout` (no org header, T12-R7), then the sign-in page, even if the session was already gone. */
export async function signOut(): Promise<void> {
  try {
    await apiSend("POST", "/auth/logout");
  } catch {
    // an expired session or a network error: the person leaves either way
  }
  globalThis.location.assign("/login");
}

/** Org admin of the current org, or a platform superuser with data access (they hold org-admin rights, 09 G34 item 7). */
export function isOrgAdmin(session: SessionInfo): boolean {
  return (
    session.org?.role === "admin" ||
    (session.platform_roles.includes("superuser") && session.platform_data_access)
  );
}

export function hasPlatformRole(session: SessionInfo, roles?: readonly PlatformRole[]): boolean {
  return session.platform_roles.some((r) => roles === undefined || roles.includes(r));
}

/** The org the shell links to: the path's org, else the session's current org, else the home org. */
export function currentOrgSlug(session: SessionInfo, pathname: string): string | null {
  return orgSlugFromPath(pathname) ?? session.org?.slug ?? session.home_org_slug;
}
