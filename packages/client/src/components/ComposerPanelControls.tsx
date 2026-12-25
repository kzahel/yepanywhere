import { useI18n } from "../i18n";
import { FullPaneComposerToggle } from "./FullPaneComposerToggle";
import styles from "./MessageInput.module.css";

export function ComposerClearButton({
  disabled,
  onClear,
}: {
  disabled: boolean | undefined;
  onClear: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={styles.clearComposer}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onClear}
      disabled={disabled}
      aria-label={t("toolbarShortcutClearComposer")}
      title={t("toolbarShortcutClearComposer")}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        aria-hidden="true"
      >
        <path d="m6 6 12 12M18 6 6 18" />
      </svg>
    </button>
  );
}

/**
 * The message box's collapse and full-pane toggles. Only rendered when the
 * user can control collapse (not externally collapsed).
 */
export function ComposerSizeToggles({
  userCollapsed,
  onToggleCollapsed,
  fullPane,
  onToggleFullPane,
}: {
  userCollapsed: boolean;
  onToggleCollapsed: () => void;
  fullPane: boolean;
  onToggleFullPane: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <button
        type="button"
        className={styles.messageInputToggle}
        onClick={onToggleCollapsed}
        aria-label={
          userCollapsed ? t("messageInputExpand") : t("messageInputCollapse")
        }
        aria-expanded={!userCollapsed}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={userCollapsed ? styles.chevronUp : ""}
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      <FullPaneComposerToggle
        expanded={fullPane}
        onToggle={onToggleFullPane}
        className={styles.fullPaneToggle}
      />
    </>
  );
}
