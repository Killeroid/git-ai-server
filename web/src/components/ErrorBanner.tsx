import type { ReactNode } from "react";
import styles from "./ErrorBanner.module.css";

export function ErrorBanner({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className={styles.banner}>
      {children}
    </div>
  );
}
