import Link from "next/link";
import { currentOrgSlug, hasPlatformRole, isOrgAdmin } from "@/lib/session";
import type { SessionInfo } from "@/lib/types";
import styles from "./Nav.module.css";
import { PersonPicker } from "./PersonPicker";

type Props = { session: SessionInfo; pathname: string; orgForbidden: boolean };

/** The top bar links (09 section 10 G34 item 14). Admin and Platform follow the session; people views follow can_view_people. */
export function Nav({ session, pathname, orgForbidden }: Props) {
  const slug = orgForbidden ? session.home_org_slug : currentOrgSlug(session, pathname);
  return (
    <nav aria-label="Main" className={styles.nav}>
      {slug === null ? null : (
        <>
          <Link href={`/o/${slug}`}>Overview</Link>
          <Link href={`/o/${slug}/repos`}>Repos</Link>
          <Link href={`/o/${slug}/me`}>My data</Link>
          {isOrgAdmin(session) ? <Link href={`/o/${slug}/admin`}>Admin</Link> : null}
        </>
      )}
      {hasPlatformRole(session) ? <Link href="/platform">Platform</Link> : null}
      {session.org?.can_view_people === true ? <PersonPicker /> : null}
    </nav>
  );
}
