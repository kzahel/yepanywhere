import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import styles from "./SessionParentBar.module.css";

/**
 * Names the session this one comes from. `href` is an in-app route, or with
 * `external` an absolute URL that opens in a new tab. Without `href` the bar
 * states the origin and links nowhere.
 */
export function SessionParentBar({
  href,
  external = false,
  label,
  icon,
  title,
  tooltip,
  children,
}: {
  href?: string;
  external?: boolean;
  label: string;
  /** Shown before the title, such as the launching server's emoji. */
  icon?: ReactNode;
  title: string;
  /** Replaces the title as the hover text of the whole origin. */
  tooltip?: string;
  children: ReactNode;
}) {
  const origin = (
    <>
      <span className={styles.parentLabel}>{label}</span>
      {icon}
      <span className={styles.parentTitle} title={tooltip ? undefined : title}>
        {title}
      </span>
    </>
  );
  let link: ReactNode;
  if (!href) {
    link = (
      <span className={styles.parentOrigin} title={tooltip}>
        {origin}
      </span>
    );
  } else if (external) {
    link = (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={styles.parentLink}
        title={tooltip}
      >
        {origin}
        <span aria-hidden="true">↗</span>
      </a>
    );
  } else {
    link = (
      <Link to={href} className={styles.parentLink} title={tooltip}>
        <span aria-hidden="true">←</span>
        {origin}
      </Link>
    );
  }
  return (
    <div className={styles.parentBar}>
      {link}
      <div className={styles.parentBarStatus}>{children}</div>
    </div>
  );
}
