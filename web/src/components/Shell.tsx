"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { signOut, useSession } from "@/lib/session";
import { Button } from "./Button";
import { Nav } from "./Nav";
import styles from "./Shell.module.css";

function AccountMenu({ email, pending }: { email: string; pending: boolean }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <div className={styles.account}>
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-controls="account-menu"
        onClick={() => setOpen(!open)}
      >
        Account
      </Button>
      {open ? (
        <div id="account-menu" className={styles.menu}>
          <p className={styles.email}>{email}</p>
          {pending ? null : (
            <>
              <Link href="/settings/api-keys">API keys</Link>
              <Link href="/install">Install</Link>
            </>
          )}
          <Button
            variant="secondary"
            onClick={() => {
              void signOut();
            }}
          >
            Sign out
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** The page frame: the top bar (not on `/login`) and the content. */
export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { session, orgForbidden } = useSession();

  if (pathname === "/login") {
    return <main>{children}</main>;
  }
  const pending = session?.pending === true;
  return (
    <>
      <header className={styles.bar}>
        <Link href="/" className={styles.brand}>
          git-ai Teams
        </Link>
        {session !== null && !pending ? (
          <Nav session={session} pathname={pathname} orgForbidden={orgForbidden} />
        ) : null}
        {session !== null ? <AccountMenu email={session.email} pending={pending} /> : null}
      </header>
      <main>{children}</main>
    </>
  );
}
