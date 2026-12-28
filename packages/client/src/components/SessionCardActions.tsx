import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useI18n } from "../i18n";
import styles from "./SessionCardActions.module.css";
import { IconButton } from "./ui/Button";

export interface SessionCardActionsProps {
  /** Align flush with the top-right edge (for padding-less search rows). */
  flush?: boolean;
  /** Session title for accessible button labels. */
  displayTitle: string;
  /** Desktop hover-revealed shortcut to enter multi-select with this card. */
  onStartSelect?: () => void;
  /** Hide hover-select when already in selection mode. */
  isSelectionMode?: boolean;
  /** Optional cross-session delivery ("mail") link tucked beside the menu. */
  mailFlag?: {
    to: string;
    state?: unknown;
    onClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
    onAuxClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
    onContextMenu: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  } | null;
  /** Rendered SessionMenu control, if enabled for this row. */
  menu?: ReactNode;
}

export function SessionCardActions({
  flush = false,
  displayTitle,
  onStartSelect,
  isSelectionMode = false,
  mailFlag,
  menu,
}: SessionCardActionsProps) {
  const { t } = useI18n();
  const showHoverSelect = !!onStartSelect && !isSelectionMode;
  if (!showHoverSelect && !mailFlag && !menu) return null;

  return (
    <div
      className={`${styles.cluster} ${flush ? styles.flush : ""}`}
      data-session-card-actions
    >
      {showHoverSelect && (
        <span className={styles.hoverSelect}>
          <IconButton
            size="small"
            variant="ghost"
            label={t("sessionCardSelectAction", { title: displayTitle })}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onStartSelect();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="3" />
              <polyline points="8 12 11 15 16 9" />
            </svg>
          </IconButton>
        </span>
      )}
      {mailFlag && (
        <Link
          to={mailFlag.to}
          state={mailFlag.state}
          className={styles.mailFlag}
          title={t("nonHumanUserTurnFlagTooltip")}
          aria-label={t("nonHumanUserTurnFlag")}
          onClick={mailFlag.onClick}
          onAuxClick={mailFlag.onAuxClick}
          onContextMenu={mailFlag.onContextMenu}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <rect x="2" y="4" width="20" height="16" rx="2" />
            <path d="m3 6 9 7 9-7" />
          </svg>
        </Link>
      )}
      {menu}
    </div>
  );
}
