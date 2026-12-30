import type { ButtonBaseProps } from "./Button";
import { ButtonBase } from "./Button";
import { LinkableCard } from "./LinkableCard";
import styles from "./SelectableCard.module.css";

/** The same card for text that may hold links; see `LinkableCard`. */
export function LinkableSelectableCard({
  className,
  ...props
}: Parameters<typeof LinkableCard>[0]) {
  return (
    <LinkableCard
      {...props}
      className={[styles.card, props.disabled && styles.disabled, className]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

/** A rich, whole-card action. Content and layout belong to the caller. */
export function SelectableCard({
  selected,
  variant = "default",
  size = "default",
  className,
  ...props
}: ButtonBaseProps & {
  selected?: boolean;
  variant?: "default" | "quiet" | "accent";
  size?: "default" | "compact";
}) {
  return (
    <ButtonBase
      {...props}
      aria-pressed={selected ?? props["aria-pressed"]}
      className={[
        styles.card,
        variant === "quiet" && styles.quiet,
        variant === "accent" && styles.accent,
        size === "compact" && styles.compact,
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    />
  );
}
