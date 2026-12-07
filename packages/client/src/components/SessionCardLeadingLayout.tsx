import type { ReactNode } from "react";
import styles from "./SessionCardLeadingLayout.module.css";

/**
 * Session card content beside an optional leading slot, such as a host
 * marker. Without one the content renders unwrapped, so ordinary cards keep
 * their layout.
 */
export function SessionCardLeadingLayout({
  leading,
  children,
}: {
  leading: ReactNode;
  children: ReactNode;
}) {
  if (!leading) return <>{children}</>;
  return (
    <>
      <span className={styles.leading}>{leading}</span>
      <span className={styles.main}>{children}</span>
    </>
  );
}
