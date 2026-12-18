import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import styles from "./SessionParentBar.module.css";

export function SessionParentBar({
  href,
  label,
  title,
  children,
}: {
  href: string;
  label: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.parentBar}>
      <Link to={href} className={styles.parentLink}>
        <span aria-hidden="true">←</span>
        <span className={styles.parentLabel}>{label}</span>
        <span className={styles.parentTitle} title={title}>
          {title}
        </span>
      </Link>
      <div className={styles.parentBarStatus}>{children}</div>
    </div>
  );
}
