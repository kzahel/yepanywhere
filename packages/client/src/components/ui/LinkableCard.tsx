import type { ReactNode } from "react";
import { ButtonBase, type ButtonBaseProps } from "./Button";
import styles from "./LinkableCard.module.css";

/**
 * A whole-card action whose text may hold links. HTML allows no link inside a
 * button, so the button is an empty sibling stretched over the content, and
 * links and `data-card-raised` content sit above it. The button comes first,
 * so Tab reaches the card and then its links. `className` styles the frame.
 */
export function LinkableCard({
  className,
  children,
  ...button
}: Omit<ButtonBaseProps, "children" | "className"> & {
  "aria-label": string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={[styles.frame, className].filter(Boolean).join(" ")}>
      <ButtonBase {...button} className={styles.action} />
      {children}
    </div>
  );
}
