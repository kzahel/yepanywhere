import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useI18n } from "../i18n";
import {
  providerChildActivityLevels,
  providerChildSessionHref,
  providerChildTitle,
} from "../lib/providerChildSessions";
import { formatBriefAge } from "../lib/sessionAge";
import type { ProviderChildSessionSummary } from "../types";
import { ProviderChildNavTarget } from "./ProviderChildNavTarget";
import styles from "./SessionListItem.module.css";
import { ButtonBase } from "./ui/Button";

export function SessionProviderChildrenDisclosure({
  label,
  tooltip,
  expanded,
  controlsId,
  onClearPreview,
  onToggle,
}: {
  label: string;
  tooltip: string;
  expanded: boolean;
  controlsId: string;
  onClearPreview: () => void;
  onToggle: () => void;
}) {
  return (
    <ButtonBase
      className={styles.providerChildrenDisclosure}
      aria-label={label}
      title={tooltip}
      aria-expanded={expanded}
      aria-controls={controlsId}
      onPointerEnter={(event) => {
        event.stopPropagation();
        onClearPreview();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClearPreview();
        onToggle();
      }}
    >
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path d="m4 2 4 4-4 4" />
      </svg>
    </ButtonBase>
  );
}

interface ProviderChildrenCardListProps {
  basePath: string;
  projectId: string;
  sessionId: string;
  providerChildren: readonly ProviderChildSessionSummary[];
  label: string;
  /** When selection mode is active, clicking a child chip toggles the parent card. */
  onSelectCard?: (shiftKey: boolean) => void;
}

export function SessionProviderChildrenCards({
  basePath,
  projectId,
  sessionId,
  providerChildren,
  label,
  onSelectCard,
}: ProviderChildrenCardListProps) {
  const { t } = useI18n();
  if (providerChildren.length === 0) return null;

  return (
    <span
      className={styles.sessionListItemProviderChildren}
      data-session-list-item__provider-children
      role="list"
      aria-label={label}
    >
      {providerChildren.map((child) => (
        <span key={child.id} role="listitem">
          {onSelectCard ? (
            <span
              className={styles.sessionListItemProviderChild}
              data-session-list-item__provider-child
            >
              <span aria-hidden>↳</span>
              <span
                className={styles.sessionListItemProviderChildTitle}
                data-session-list-item__provider-child-title
              >
                {providerChildTitle(child, t("providerChildFallback"))}
              </span>
              {child.agentType &&
                child.agentType !==
                  providerChildTitle(child, t("providerChildFallback")) && (
                  <span
                    className={styles.sessionListItemProviderChildType}
                    data-session-list-item__provider-child-type
                  >
                    {child.agentType}
                  </span>
                )}
            </span>
          ) : (
            <ProviderChildNavTarget
              className={`${styles.sessionListItemProviderChild} ${styles.providerChildLink}`}
              data-session-list-item__provider-child
              href={providerChildSessionHref(
                basePath,
                projectId,
                sessionId,
                child.id,
              )}
            >
              <span aria-hidden>↳</span>
              <span
                className={styles.sessionListItemProviderChildTitle}
                data-session-list-item__provider-child-title
              >
                {providerChildTitle(child, t("providerChildFallback"))}
              </span>
              {child.agentType &&
                child.agentType !==
                  providerChildTitle(child, t("providerChildFallback")) && (
                  <span
                    className={styles.sessionListItemProviderChildType}
                    data-session-list-item__provider-child-type
                  >
                    {child.agentType}
                  </span>
                )}
            </ProviderChildNavTarget>
          )}
        </span>
      ))}
    </span>
  );
}

interface ProviderChildrenOutlineProps {
  id: string;
  basePath: string;
  projectId: string;
  sessionId: string;
  providerChildren: readonly ProviderChildSessionSummary[];
  label: string;
  onClearPreview: () => void;
  onNavigate?: () => void;
}

export function SessionProviderChildrenOutline({
  id,
  basePath,
  projectId,
  sessionId,
  providerChildren,
  label,
  onClearPreview,
  onNavigate,
}: ProviderChildrenOutlineProps) {
  const { t } = useI18n();
  const providerChildActivity = useMemo(
    () => providerChildActivityLevels(providerChildren),
    [providerChildren],
  );

  return (
    <ul
      id={id}
      className={styles.providerChildrenOutline}
      aria-label={label}
      onPointerEnter={(event) => {
        event.stopPropagation();
        onClearPreview();
      }}
    >
      {providerChildren.map((child) => {
        const childTitle = providerChildTitle(
          child,
          t("providerChildFallback"),
        );
        const activityLevel = providerChildActivity.get(child.id) ?? "older";
        const activityAge = formatBriefAge(child.updatedAt);
        return (
          <li key={child.id} className={styles.providerChildrenOutlineItem}>
            <Link
              to={providerChildSessionHref(
                basePath,
                projectId,
                sessionId,
                child.id,
              )}
              className={styles.providerChildrenOutlineLink}
              title={
                activityAge
                  ? `${childTitle} — ${t("providerChildActivityAge", {
                      age: activityAge,
                    })}`
                  : childTitle
              }
              onClick={(event) => {
                event.stopPropagation();
                if (
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  onNavigate?.();
                }
              }}
              onAuxClick={(event) => event.stopPropagation()}
            >
              <span
                className={`${styles.providerChildrenActivity} ${
                  activityLevel === "latest"
                    ? styles.providerChildrenActivityLatest
                    : activityLevel === "recent"
                      ? styles.providerChildrenActivityRecent
                      : ""
                }`}
                data-activity={activityLevel}
                aria-hidden
              />
              <span className={styles.providerChildrenOutlineTitle}>
                {childTitle}
              </span>
              {child.agentType && child.agentType !== childTitle && (
                <span className={styles.providerChildrenOutlineType}>
                  {child.agentType}
                </span>
              )}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
