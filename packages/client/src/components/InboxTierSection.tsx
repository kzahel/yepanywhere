import listStyles from "./SessionListLayout.module.css";
import { type ReactNode, useId, useRef, useState } from "react";
import type { InboxItem } from "../api/inbox";
import { useI18n } from "../i18n";
import type { InboxSection as InboxSectionKey } from "../lib/inboxSections";
import { getSessionDisplayTitle } from "../utils";
import { InboxSessionMetadata } from "./InboxSessionMetadata";
import styles from "./InboxTierSection.module.css";
import {
  SessionLabelsDialog,
  type SessionLabelsUpdate,
} from "./SessionLabelsDialog";
import { SessionListItem } from "./SessionListItem";
import type { SessionListItemSource } from "./sessionListItemSource";
import { Badge, type BadgeTone } from "./ui/Badge";
import { Button, IconButton } from "./ui/Button";
import { Popover } from "./ui/Popover";

/**
 * Inbox tier sections and session cards, shared by the single-host Inbox
 * and the merged multi-host Inbox so both show the same sections and rows.
 */

/** A section's header look: title, tier color and optional help. */
export interface InboxTierAppearance {
  titleKey: string;
  colorClass: string;
  /** A tier the user only needs while it has rows. */
  hideWhenEmpty?: boolean;
  /** A "?" beside the title that opens this explanation. */
  helpKey?: string;
}

export interface TierConfig extends InboxTierAppearance {
  key: InboxSectionKey;
  /** Rows come from the server's Active tier and show phase indicators. */
  activityTier?: boolean;
  getBadge?: (item: InboxItem) => { label: string; tone: BadgeTone } | null;
}

/** Session tiers in display order. */
export const TIER_CONFIGS: readonly TierConfig[] = [
  {
    key: "needsAttention",
    titleKey: "inboxTierNeedsAttention",
    colorClass: styles.tierAttention ?? "",
    getBadge: (item) => {
      if (item.pendingInputType === "tool-approval") {
        return { label: "inboxBadgeApproval", tone: "info" };
      }
      if (item.pendingInputType === "user-question") {
        return { label: "inboxBadgeQuestion", tone: "info" };
      }
      return null;
    },
  },
  {
    key: "active",
    titleKey: "inboxTierActive",
    colorClass: styles.tierActive ?? "",
    activityTier: true,
    // Active items show a pulsing dot instead of a text badge
  },
  {
    // Active sessions whose turn ended while background work holds them.
    key: "background",
    titleKey: "inboxTierBackground",
    colorClass: styles.tierBackground ?? "",
    activityTier: true,
    hideWhenEmpty: true,
    helpKey: "inboxTierBackgroundHelp",
  },
  {
    key: "recentActivity",
    titleKey: "inboxTierRecentActivity",
    colorClass: styles.tierRecent ?? "",
  },
  {
    key: "unread8h",
    titleKey: "inboxTierUnread8h",
    colorClass: styles.tierUnread8h ?? "",
  },
  {
    key: "unread24h",
    titleKey: "inboxTierUnread24h",
    colorClass: styles.tierUnread24h ?? "",
  },
];

export function getTierConfig(section: InboxSectionKey): TierConfig {
  return TIER_CONFIGS.find((config) => config.key === section)!;
}

/** The single-host Inbox's Review Outcomes section. */
export const REVIEW_OUTCOMES_TIER: InboxTierAppearance = {
  titleKey: "inboxTierReviewOutcomes",
  colorClass: styles.tierReviews ?? "",
};

export function getInboxRowActivity(
  item: InboxItem,
  config: TierConfig,
): InboxItem["activity"] {
  if (config.activityTier && item.activityInferredFromInboxTier) {
    return undefined;
  }
  return item.activity;
}

/** A tap-to-open explanation of a section, so it works without hover. */
function InboxSectionHelp({ title, text }: { title: string; text: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const label = t("inboxSectionHelpLabel", { section: title });
  return (
    <>
      <IconButton
        ref={triggerRef}
        size="dense"
        className={styles.sectionHelp}
        label={label}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((shown) => !shown)}
      >
        <span aria-hidden="true" className={styles.sectionHelpMark}>
          ?
        </span>
      </IconButton>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        id={popoverId}
        surface="card"
        role="tooltip"
        className={styles.sectionHelpContent}
      >
        {text}
      </Popover>
    </>
  );
}

/** The column of tier sections. */
export function InboxTiers({ children }: { children: ReactNode }) {
  return <div className={styles.tiers}>{children}</div>;
}

export function InboxTierSelectButton({
  tierKeys,
  selectedKeys,
  onToggleTier,
  disabled = false,
}: {
  tierKeys: readonly string[];
  selectedKeys: ReadonlySet<string>;
  onToggleTier: (keys: readonly string[]) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  if (tierKeys.length === 0) return null;
  const allSelected = tierKeys.every((key) => selectedKeys.has(key));
  const someSelected = tierKeys.some((key) => selectedKeys.has(key));
  return (
    <Button
      size="small"
      variant="ghost"
      disabled={disabled}
      onClick={() => onToggleTier(tierKeys)}
    >
      {allSelected
        ? t("inboxDeselectTier")
        : someSelected
          ? t("inboxSelectTierRest")
          : t("inboxSelectTier")}
    </Button>
  );
}

/**
 * One tier: colored header with its count and optional help, then its rows
 * (list items) or an empty-section note.
 */
export function InboxTierSection({
  config,
  count,
  listClassName = listStyles.list,
  sectionAttributes,
  headerAction,
  children,
}: {
  config: InboxTierAppearance;
  count: number;
  listClassName?: string;
  /** Surface-owned `data-*` hooks on the section element. */
  sectionAttributes?: Readonly<Record<`data-${string}`, string | undefined>>;
  /** Optional right-aligned header control (e.g. tier select-all). */
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const isEmpty = count === 0;
  if (isEmpty && config.hideWhenEmpty) return null;
  const title = t(config.titleKey as never);
  return (
    <section
      {...sectionAttributes}
      className={`${styles.section} ${config.colorClass} ${isEmpty ? styles.sectionEmpty : ""}`}
    >
      <h2 className={styles.sectionHeader}>
        {title}
        <Badge shape="count" size="small" palette={{ color: "currentColor" }}>
          {count}
        </Badge>
        {config.helpKey && (
          <InboxSectionHelp title={title} text={t(config.helpKey as never)} />
        )}
        {headerAction && (
          <span className={styles.sectionHeaderAction}>{headerAction}</span>
        )}
      </h2>
      {isEmpty ? (
        <p className={styles.sectionEmptyMessage}>{t("inboxNoSessions")}</p>
      ) : (
        <ul className={listClassName}>{children}</ul>
      )}
    </section>
  );
}

/**
 * Label and Inbox visibility editing for a surface whose row host advertises
 * `session-labels`. `save` writes to the row's own host.
 */
export interface InboxLabelEditor {
  knownLabels: readonly string[];
  save: (sessionId: string, update: SessionLabelsUpdate) => Promise<void>;
}

export interface InboxSessionRowProps {
  item: InboxItem;
  config: TierConfig;
  showProjectName: boolean;
  /** Route prefix for the row's host, e.g. "/-/relay/my-server". */
  basePath: string;
  hasDraft: boolean;
  hasProjectQueue?: boolean;
  publicShareCreationReady?: boolean;
  publicShareManagementAvailable?: boolean;
  /** Visual slot left of the title, such as a multi-host host marker. */
  cardLeading?: ReactNode;
  /** Replaces the title text and the activity mark before it. */
  titleContent?: ReactNode;
  linkState?: unknown;
  /** Rendered links carry the host as `?host=`; see SessionListItem. */
  hostInLinks?: boolean;
  /** Row data from the row's own source; see SessionListItemSource. */
  source?: SessionListItemSource;
  onSetUnread?: (unread: boolean) => Promise<void>;
  onAcknowledgeTurn?: (messageId: string) => Promise<void>;
  onUpdateMetadata?: (updates: {
    title?: string;
    archived?: boolean;
    starred?: boolean;
  }) => Promise<void>;
  isSelected?: boolean;
  isSelectionMode?: boolean;
  onSelect?: (sessionId: string, selected: boolean, shiftKey?: boolean) => void;
  onStartSelect?: (sessionId: string) => void;
  onNavigate?: () => void;
  /** Reports an inline rename starting and ending. Must be a stable function. */
  onRenamingChange?: (sessionId: string, renaming: boolean) => void;
  rowAttributes?: Readonly<Record<`data-${string}`, string | undefined>>;
  /** Omit where the row's host lacks `session-labels`. */
  labelEditor?: InboxLabelEditor;
}

/** One Inbox session card. */
export function InboxSessionRow({
  item,
  config,
  showProjectName,
  basePath,
  hasDraft,
  hasProjectQueue = false,
  publicShareCreationReady,
  publicShareManagementAvailable,
  cardLeading,
  titleContent,
  linkState,
  hostInLinks,
  source,
  onSetUnread,
  onAcknowledgeTurn,
  onUpdateMetadata,
  isSelected = false,
  isSelectionMode = false,
  onSelect,
  onStartSelect,
  onNavigate,
  onRenamingChange,
  rowAttributes,
  labelEditor,
}: InboxSessionRowProps) {
  const { t } = useI18n();
  const [editingLabels, setEditingLabels] = useState(false);
  const badge = config.getBadge?.(item);
  return (
    <>
      <SessionListItem
        sessionId={item.sessionId}
        projectId={item.projectId}
        title={getSessionDisplayTitle({
          customTitle: item.customTitle,
          title: item.sessionTitle,
        })}
        titleContent={titleContent}
        hasCustomTitle={!!item.customTitle}
        projectName={item.projectName}
        updatedAt={item.updatedAt}
        hasUnread={item.hasUnread}
        isStarred={item.isStarred}
        activity={getInboxRowActivity(item, config)}
        providerPhase={item.providerPhase}
        pendingInputType={item.pendingInputType}
        mode="card"
        cardLeading={cardLeading}
        cardMetadata={
          <InboxSessionMetadata
            item={item}
            showProjectName={showProjectName}
            showActivity={config.activityTier === true}
            badge={badge}
          />
        }
        openNonHumanUserTurn
        showProjectName={showProjectName}
        showTimestamp
        showContextUsage={false}
        showStatusBadge={false}
        showActivityIndicator={config.activityTier === true && !titleContent}
        customBadge={
          badge ? { ...badge, label: t(badge.label as never) } : null
        }
        basePath={basePath}
        linkState={linkState}
        hostInLinks={hostInLinks}
        source={source}
        onSetUnread={onSetUnread}
        onAcknowledgeTurn={onAcknowledgeTurn}
        onUpdateMetadata={onUpdateMetadata}
        isSelected={isSelected}
        isSelectionMode={isSelectionMode}
        onSelect={isSelectionMode ? onSelect : undefined}
        onStartSelect={onStartSelect}
        onNavigate={onNavigate}
        onRenamingChange={onRenamingChange}
        rowAttributes={rowAttributes}
        hasDraft={hasDraft}
        hasProjectQueue={hasProjectQueue}
        publicShareCreationReady={publicShareCreationReady}
        publicShareManagementAvailable={publicShareManagementAvailable}
        onEditLabels={labelEditor ? () => setEditingLabels(true) : undefined}
      />
      {editingLabels && labelEditor && (
        <SessionLabelsDialog
          labels={item.labels}
          inboxVisibility={item.inboxVisibility}
          knownLabels={labelEditor.knownLabels}
          onSave={(update) => labelEditor.save(item.sessionId, update)}
          onClose={() => setEditingLabels(false)}
        />
      )}
    </>
  );
}
