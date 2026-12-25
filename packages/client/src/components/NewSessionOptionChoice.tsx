import type { ReactNode } from "react";
import dotStyles from "./ComposerOptionDot.module.css";
import { composerOptionDotStateClasses } from "./composerStateClasses";
import styles from "./NewSessionForm.module.css";

/** The colored dot of one option value, such as `mode-plan` or `recap-off`. */
export function ModeOptionDot({
  state,
  "aria-hidden": ariaHidden,
}: {
  state: string;
  "aria-hidden"?: "true";
}) {
  return (
    <span
      className={`${dotStyles["mode-option-dot"]} ${composerOptionDotStateClasses[state] ?? ""}`}
      data-mode-option-dot
      aria-hidden={ariaHidden}
    />
  );
}

/** A dropdown trigger showing the chosen value behind its icon. */
export function SelectedChoice({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <span className={styles.selectedChoice}>
      {icon}
      <span className={styles.selectedChoiceText}>{children}</span>
    </span>
  );
}
