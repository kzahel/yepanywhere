import type {
  SessionClearloopBadge,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import { type ReactNode, memo, useCallback, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useOptionalToastContext } from "../contexts/ToastContext";
import type { AgentActivity } from "../hooks/useFileActivity";
import { useLongPress } from "../hooks/useLongPress";
import { useNonHumanUserTurn } from "../hooks/useNonHumanUserTurn";
import { useOptimisticRowTitle } from "../hooks/useOptimisticRowTitle";
import { useSessionNewTabOpener } from "../hooks/useSessionNewTabOpener";
import { useSessionRowActions } from "../hooks/useSessionRowActions";
import { useSessionRowHoverPreview } from "../hooks/useSessionRowHoverPreview";
import { useSessionRowIdentity } from "../hooks/useSessionRowIdentity";
import { useSessionRowRename } from "../hooks/useSessionRowRename";
import { useI18n } from "../i18n";
import { buildBtwAsideParentHref } from "../lib/btwAsideSessions";
import { writeClipboardText } from "../lib/clipboard";
import type { ProviderChildTurn } from "../lib/providerChildStatus";
import { relayRouteHostHref } from "../lib/relayRouteHost";
import { formatSessionHoverAge } from "../lib/sessionAge";
import { sessionReadShortcut } from "../lib/sessionReadActions";
import { describeSessionRowTitle } from "../lib/sessionRowTitle";
import type {
  ContextUsage,
  PendingInputType,
  ProviderChildSessionSummary,
  ProviderName,
  SessionStatus,
} from "../types";
import btwStyles from "./BtwSessionAppearance.module.css";
import { PublicShareManagerModal } from "./PublicShareManagerModal";
import { ProjectBossMenuItems } from "./ProjectBossMenuItems";
import { SessionAsyncQuestionsButton } from "./SessionAsyncQuestionsButton";
import { SessionCardActions } from "./SessionCardActions";
import { SessionCardLeadingLayout } from "./SessionCardLeadingLayout";
import {
  SessionChildrenCollapsedIndicator,
  SessionChildrenOutline,
  type SessionChildrenSummary,
  useSessionChildrenState,
} from "./SessionChildrenOutline";
import { SessionHoverCard } from "./SessionHoverCard";
import styles from "./SessionListItem.module.css";
import {
  SessionCardMetadata,
  SessionCardTitle,
  SessionCompactTitleRow,
} from "./SessionListItemContent";
import { SessionCompactActivityIndicator } from "./SessionListItemAccessories";
import { sessionListItemPropsEqual } from "./sessionListItemPropsEqual";
import type { SessionListItemSource } from "./sessionListItemSource";
import { SessionMenu, type SessionMenuHandle } from "./SessionMenu";
import attentionStyles from "./SessionNonHumanUserTurn.module.css";
import {
  SessionProviderChildrenCards,
  SessionProviderChildrenDisclosure,
} from "./SessionProviderChildrenList";
import { LegacySessionShareModal } from "./SessionShareModal";
import type { SidebarNestableSession } from "./sidebarCreatedSessionNesting";
import type { BadgeTone } from "./ui/Badge";
import { Checkbox } from "./ui/Checkbox";
import { TextInput } from "./ui/Field";

const NO_CHILDREN: readonly SidebarNestableSession[] = [];

export interface SessionNavigationIntent {
  event: React.MouseEvent<HTMLAnchorElement>;
  href: string;
  projectId: string;
  sessionId: string;
}

export interface SessionListItemProps {
  // Core (required)
  sessionId: string;
  nativeSessionId?: string;
  nativeSessionFamily?: string;
  projectId: string;
  title: string | null;
  titleContent?: ReactNode;
  /** A surface-owned metadata line, such as Inbox's stable model/activity row. */
  cardMetadata?: ReactNode;
  /** Card-mode visual slot left of the title and metadata, inside the link. */
  cardLeading?: ReactNode;
  /** Route state for every link and navigation this row starts. */
  linkState?: unknown;
  /** Rendered links also carry linkState's host as `?host=` (shared relay username). */
  hostInLinks?: boolean;
  /** Row data resolved from a specific source instead of the current one. */
  source?: SessionListItemSource;
  /**
   * Writes read state for the r/u shortcuts and menu. Without it a
   * source-isolated row ignores them rather than writing to the current host.
   */
  onSetUnread?: (unread: boolean) => Promise<void>;
  /**
   * Writes star/archive/rename metadata for a source-isolated row. Without it
   * a source-isolated row hides those writes instead of mutating the current host.
   */
  onUpdateMetadata?: (updates: {
    title?: string;
    archived?: boolean;
    starred?: boolean;
  }) => Promise<void>;
  /** Surface-owned `data-*` hooks on the row element. */
  rowAttributes?: Readonly<Record<`data-${string}`, string | undefined>>;

  // Optional display data
  fullTitle?: string | null;
  initialPrompt?: string | null;
  /** True when title is a user-provided override rather than the first turn. */
  hasCustomTitle?: boolean;
  /** Capped excerpt of the most recent regular agent turn, for the hover card. */
  lastAgentText?: string | null;
  projectName?: string;
  updatedAt?: string;
  hasUnread?: boolean;
  activity?: AgentActivity;
  /** Card rows refine the activity dot with what the provider is doing. */
  providerPhase?: SessionProviderPhase;
  pendingInputType?: PendingInputType;
  contextUsage?: ContextUsage;
  status?: SessionStatus;
  provider?: ProviderName;
  /** Last active model, shown as a provider+model badge (card mode / hover). */
  model?: string;
  /** SSH host for remote execution (undefined = local) */
  executor?: string;
  /** Parent session when this item is a YA-owned /btw aside. */
  parentSessionId?: string;
  parentSessionKind?: "btw-aside";
  /** Provider-native child work attached to this canonical YA session. */
  providerChildren?: ProviderChildSessionSummary[];
  /** The turn its children are judged against; else taken from `activity`. */
  childTurn?: ProviderChildTurn;
  /** Opt-in v0 created sessions nested one level beneath this creator. */
  createdChildren?: readonly SidebarNestableSession[];
  /** Shows `createdChildren` as rows of their own, listed after this one. */
  folder?: SessionListItemFolder;
  /** Currently open nested v0 child id (triggers auto-expand and highlight). */
  activeNestedSessionId?: string;
  /** Currently open native provider child id (triggers auto-expand and highlight). */
  activeProviderChildId?: string;

  // Feature toggles
  mode: "card" | "compact";
  searchPreviews?: ReactNode;
  openMessageId?: string;
  showProjectName?: boolean;
  showTimestamp?: boolean;
  /** Hide session management when the enclosing surface owns its actions. */
  showMenu?: boolean;
  showContextUsage?: boolean;
  showStatusBadge?: boolean;
  showActivityIndicator?: boolean;

  // Custom badge (for Inbox)
  customBadge?: { label: string; tone: BadgeTone } | null;
  /** Inbox rows open their pending delivery instead of the normal session tail. */
  openNonHumanUserTurn?: boolean;

  // Actions (menu hidden when all undefined)
  isStarred?: boolean;
  /** Remaining `/clearloop` iterations; shows a green count badge. */
  clearloop?: SessionClearloopBadge;
  isArchived?: boolean;
  /** Current sidebar category; the menu can change it when names are given. */
  sidebarCategory?: string;
  /** Categories to offer; omit where the server cannot store categories. */
  sidebarCategoryNames?: readonly string[];
  onToggleStar?: () => void;
  onToggleArchive?: () => void;
  onToggleRead?: () => void;
  onRename?: () => void;
  /**
   * Reports the inline rename field appearing and going away, including by
   * unmount. Must be a stable function.
   */
  onRenamingChange?: (sessionId: string, renaming: boolean) => void;
  /** Opens the surface's label editor; omit where `session-labels` is absent. */
  onEditLabels?: () => void;
  // Selection (for All Sessions and Inbox pages)
  isCurrent?: boolean;
  isSelected?: boolean;
  isSelectionMode?: boolean;
  onSelect?: (sessionId: string, selected: boolean, shiftKey?: boolean) => void;
  /** Enter selection mode with this session selected (Inbox cards). */
  onStartSelect?: (sessionId: string) => void;
  onNavigate?: () => void;
  onSessionNavigate?: (intent: SessionNavigationIntent) => void;

  // For sidebar compact mode
  hasDraft?: boolean;
  hasProjectQueue?: boolean;

  /** Base path prefix for relay mode (e.g., "/remote/my-server") */
  basePath?: string;

  /** Number of messages in session (0 indicates brand new session) */
  messageCount?: number;

  /** Creation time for age display in detailed lists (brief d/h/m) */
  createdAt?: string;

  /** Cached user vs system/assistant turn counts (for heavier list views) */
  userTurnCount?: number;
  systemTurnCount?: number;
  /** Whether legacy public-share creation is currently ready. */
  publicShareCreationReady?: boolean;
  /** Whether the permanent public-share management capability is available. */
  publicShareManagementAvailable?: boolean;
  /** @deprecated Use publicShareCreationReady. */
  publicShareControlsVisible?: boolean;
}

interface SessionListItemFolder {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  renderRows: () => ReactNode;
}

/**
 * Shared session list item component used by Sidebar (compact), SessionsPage (card),
 * RecentsPage, and InboxContent.
 *
 * Features:
 * - Star indicator, title, draft badge
 * - SessionMenu (star, archive, rename actions) - hidden when no action handlers
 * - Inline rename editing with optimistic updates
 * - Card mode: context usage indicator, full status badge, time display
 * - Compact mode: abbreviated badges (Appr/Q/Running)
 * - Optional checkbox for selection mode
 * - Custom badge support (for Inbox)
 */
export const SessionListItem = memo(function SessionListItem(
  props: SessionListItemProps,
) {
  return props.source ? (
    <SessionListItemRow
      {...props}
      nonHumanUserTurn={props.source.nonHumanUserTurn}
    />
  ) : (
    <CurrentSourceSessionListItem {...props} />
  );
}, sessionListItemPropsEqual);

function CurrentSourceSessionListItem(props: SessionListItemProps) {
  const nonHumanUserTurn = useNonHumanUserTurn(props.sessionId);
  return <SessionListItemRow {...props} nonHumanUserTurn={nonHumanUserTurn} />;
}

/** Where a row's link opens, and where its pending delivery is. */
function sessionRowHrefs({
  plainSessionHref,
  nonHumanUserTurn,
  openMessageId,
  openNonHumanUserTurn,
}: {
  plainSessionHref: string;
  nonHumanUserTurn: SessionListItemSource["nonHumanUserTurn"];
  openMessageId: string | undefined;
  openNonHumanUserTurn: boolean;
}) {
  const nonHumanTurnHref = nonHumanUserTurn
    ? `${plainSessionHref}?nonHumanTurn=${encodeURIComponent(nonHumanUserTurn.messageId)}`
    : plainSessionHref;
  if (openMessageId) {
    return {
      nonHumanTurnHref,
      sessionHref: `${plainSessionHref}?searchMatch=${encodeURIComponent(openMessageId)}`,
    };
  }
  return {
    nonHumanTurnHref,
    sessionHref: openNonHumanUserTurn ? nonHumanTurnHref : plainSessionHref,
  };
}

/** The click and key handlers of a row's links and badges. */
function useSessionRowNavigation({
  projectId,
  sessionId,
  linkState,
  sessionHref,
  nonHumanTurnHref,
  parentHref,
  isSelectionMode,
  isSelected,
  onSelect,
  onNavigate,
  onSessionNavigate,
  openInNewTab,
  rememberNativeViewer,
}: Pick<
  SessionListItemProps,
  | "projectId"
  | "sessionId"
  | "linkState"
  | "onSelect"
  | "onNavigate"
  | "onSessionNavigate"
> & {
  sessionHref: string;
  nonHumanTurnHref: string;
  parentHref: string | null;
  isSelectionMode: boolean;
  isSelected: boolean;
  openInNewTab: (href: string) => void;
  rememberNativeViewer: () => void;
}) {
  const navigate = useNavigate();

  const handleBtwBadgeClick = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>) => {
      if (isSelectionMode && onSelect) {
        e.preventDefault();
        e.stopPropagation();
        onSelect(sessionId, !isSelected, e.shiftKey);
        return;
      }
      if (!parentHref) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        openInNewTab(parentHref);
        return;
      }
      navigate(parentHref, { state: linkState });
      onNavigate?.();
    },
    [
      isSelected,
      isSelectionMode,
      linkState,
      navigate,
      onNavigate,
      onSelect,
      openInNewTab,
      parentHref,
      sessionId,
    ],
  );

  const handleBtwBadgeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLSpanElement>) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (isSelectionMode && onSelect) {
        e.preventDefault();
        e.stopPropagation();
        onSelect(sessionId, !isSelected, e.shiftKey);
        return;
      }
      if (!parentHref) return;
      e.preventDefault();
      e.stopPropagation();
      navigate(parentHref, { state: linkState });
      onNavigate?.();
    },
    [
      isSelected,
      isSelectionMode,
      linkState,
      navigate,
      onNavigate,
      onSelect,
      parentHref,
      sessionId,
    ],
  );

  const handleSessionClick = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>) => {
      if (isSelectionMode && onSelect) {
        e.preventDefault();
        onSelect(sessionId, !isSelected, e.shiftKey);
        return;
      }

      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        openInNewTab(sessionHref);
        return;
      }

      if (e.altKey) {
        return;
      }

      rememberNativeViewer();
      onSessionNavigate?.({
        event: e,
        href: sessionHref,
        projectId,
        sessionId,
      });
      onNavigate?.();
    },
    [
      isSelected,
      isSelectionMode,
      onNavigate,
      onSelect,
      onSessionNavigate,
      openInNewTab,
      projectId,
      rememberNativeViewer,
      sessionHref,
      sessionId,
    ],
  );

  const handleSessionMouseDown = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>) => {
      if (e.button === 1) e.preventDefault();
    },
    [],
  );

  const handleMailFlagClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (isSelectionMode && onSelect) {
      event.preventDefault();
      onSelect(sessionId, !isSelected, event.shiftKey);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey) {
      event.preventDefault();
      openInNewTab(nonHumanTurnHref);
      return;
    }
    onNavigate?.();
  };

  return {
    /** Set in selection mode, where a click selects instead of opening. */
    toggleSelection:
      isSelectionMode && onSelect
        ? (shiftKey: boolean) => onSelect(sessionId, !isSelected, shiftKey)
        : undefined,
    handleBtwBadgeClick,
    handleBtwBadgeKeyDown,
    handleSessionClick,
    handleSessionMouseDown,
    handleMailFlagClick,
  };
}

/**
 * Touch long press: on Inbox cards with multi-select, enters selection mode
 * with this card selected (since the ⋯ menu is visibly tappable). Elsewhere
 * (compact sidebar rows), opens the row's ⋯ menu. Mouse presses keep normal
 * click and native right-click behaviour.
 */
function useSessionRowPress({
  onLongPressSelect,
  menuAvailable,
  onClick,
  onContextMenu,
}: {
  /** Set where a long press selects the row rather than opening its menu. */
  onLongPressSelect: (() => void) | undefined;
  menuAvailable: boolean;
  onClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  onContextMenu: (event: React.MouseEvent<HTMLAnchorElement>) => void;
}) {
  const menuControlRef = useRef<SessionMenuHandle>(null);
  const lastPointerTypeRef = useRef("");
  const longPress = useLongPress(() => {
    if (onLongPressSelect) {
      onLongPressSelect();
    } else {
      menuControlRef.current?.open();
    }
  });
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    let longPressed = true;
    longPress.click(() => {
      longPressed = false;
    })();
    if (longPressed) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onClick(event);
  };
  if (!onLongPressSelect && !menuAvailable) {
    return {
      menuControlRef,
      pressHandlers: { onContextMenu, onClick: handleClick },
    };
  }
  return {
    menuControlRef,
    pressHandlers: {
      onClick: handleClick,
      onPointerDown: (event: React.PointerEvent<HTMLAnchorElement>) => {
        lastPointerTypeRef.current = event.pointerType;
        if (event.pointerType === "touch") {
          longPress.handlers.onPointerDown(event);
        }
      },
      onPointerMove: longPress.handlers.onPointerMove,
      onPointerUp: longPress.handlers.onPointerUp,
      onPointerLeave: longPress.handlers.onPointerLeave,
      onPointerCancel: longPress.handlers.onPointerCancel,
      onContextMenu: (event: React.MouseEvent<HTMLAnchorElement>) => {
        if (lastPointerTypeRef.current === "touch") {
          longPress.handlers.onContextMenu(event);
        } else {
          onContextMenu(event);
        }
      },
    },
  };
}

function sessionRowClassName({
  mode,
  hasSearchPreviews,
  isCurrent,
  hasUnread,
  isBtwAside,
  hasChildren,
}: Pick<SessionListItemProps, "mode" | "isCurrent" | "hasUnread"> & {
  hasSearchPreviews: boolean;
  isBtwAside: boolean;
  hasChildren: boolean;
}): string {
  return [
    styles.sessionListItem,
    hasSearchPreviews && styles.searchRow,
    mode === "card"
      ? styles.sessionListItemCard
      : styles.sessionListItemCompact,
    isCurrent && styles.current,
    hasUnread && styles.unread,
    isBtwAside && btwStyles.btwAsideSession,
    mode === "compact" && styles.compactRow,
    mode === "compact" && hasChildren && styles.compactWithProviderChildren,
  ]
    .filter(Boolean)
    .join(" ");
}

function sessionLinkClassName(
  mode: SessionListItemProps["mode"],
  cardLeading: ReactNode,
): string {
  if (mode === "compact") {
    return `${styles.sessionListItemLink} ${styles.compactLink}`;
  }
  return `${styles.sessionListItemLink} ${cardLeading ? styles.cardWithLeading : ""}`;
}

/** Room a card title leaves for the actions pinned over its corner. */
function cardTitleActionPad({
  actionCount,
  hasHoverSelectSlot,
}: {
  actionCount: number;
  hasHoverSelectSlot: boolean;
}): string | undefined {
  if (actionCount === 0) return "";
  if (actionCount === 1) {
    return hasHoverSelectSlot
      ? styles.cardTitleWithHoverAction
      : styles.cardTitleWithAction;
  }
  return hasHoverSelectSlot
    ? styles.cardTitleWithHoverTwoActions
    : styles.cardTitleWithTwoActions;
}

type SessionRowActions = ReturnType<typeof useSessionRowActions>;

/** Whether a card's menu has entries even without a known provider. */
function hasRowActions(
  actions: SessionRowActions,
  startSelect: (() => void) | undefined,
): boolean {
  return !!actions.setUnread || actions.canWriteMetadata || !!startSelect;
}

/** A row's ⋯ menu, offering only the actions the row may perform. */
function SessionRowMenu({
  mode,
  hasUnread,
  actions,
  sidebarCategoryNames,
  offersBoss,
  ...menuProps
}: Pick<
  SessionListItemProps,
  | "sessionId"
  | "nativeSessionId"
  | "nativeSessionFamily"
  | "projectId"
  | "mode"
  | "hasUnread"
  | "provider"
  | "sidebarCategory"
  | "sidebarCategoryNames"
  | "onEditLabels"
> &
  Pick<
    React.ComponentProps<typeof SessionMenu>,
    | "controlRef"
    | "onSelectSession"
    | "onRename"
    | "onCopyPrompt"
    | "onOpenNewTab"
    | "onShare"
    | "onOpenChange"
  > & {
    actions: SessionRowActions;
    /** The session can become a boss or join one. */
    offersBoss: boolean;
  }) {
  const { sessionId, projectId } = menuProps;
  return (
    <SessionMenu
      {...menuProps}
      isStarred={actions.isStarred ?? false}
      isArchived={actions.isArchived ?? false}
      hasUnread={hasUnread ?? false}
      onToggleStar={actions.toggleStar}
      sidebarCategoryNames={sidebarCategoryNames}
      onSetSidebarCategory={
        sidebarCategoryNames ? actions.setSidebarCategory : undefined
      }
      onToggleArchive={actions.toggleArchive}
      onToggleRead={actions.toggleRead}
      additionalItems={
        offersBoss
          ? () => (
              <ProjectBossMenuItems
                sessionId={sessionId}
                projectId={projectId}
              />
            )
          : undefined
      }
      useEllipsisIcon
      overlayTrigger={mode === "compact"}
      triggerSubdued={mode === "card"}
      className={mode === "compact" ? styles.sessionListItemMenu : undefined}
    />
  );
}

/** The multi-select checkbox, inset where the row also lists search results. */
function SessionRowCheckbox({
  sessionId,
  displayTitle,
  isSelected,
  onSelect,
  inSearchRow,
}: {
  sessionId: string;
  displayTitle: string;
  isSelected: boolean;
  onSelect: NonNullable<SessionListItemProps["onSelect"]>;
  inSearchRow: boolean;
}) {
  const { t } = useI18n();
  const shiftClickRef = useRef(false);
  const handleCheckboxChange = (
    checked: boolean,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    e.stopPropagation();
    const shiftKey = shiftClickRef.current;
    shiftClickRef.current = false;
    onSelect(sessionId, checked, shiftKey);
  };
  if (inSearchRow) {
    return (
      <label className={styles.searchSelection}>
        <Checkbox
          className={styles.searchCheckbox}
          checked={isSelected}
          onCheckedChange={handleCheckboxChange}
          aria-label={t("sessionSearchSelect", { title: displayTitle })}
        />
      </label>
    );
  }
  return (
    <Checkbox
      checked={isSelected}
      onCheckedChange={handleCheckboxChange}
      onClick={(e) => {
        e.stopPropagation();
        shiftClickRef.current = e.shiftKey;
      }}
      aria-label={`Select ${displayTitle}`}
    />
  );
}

interface SessionCompactTrailingProps
  extends Pick<
    SessionListItemProps,
    "status" | "pendingInputType" | "activity"
  > {
  childrenSummary: SessionChildrenSummary;
  /** Undefined where the row does not name its project. */
  projectName: string | undefined;
}

function hasSessionCompactTrailing({
  childrenSummary,
  projectName,
  status,
  pendingInputType,
  activity,
}: SessionCompactTrailingProps): boolean {
  return (
    (childrenSummary.hasChildren && !childrenSummary.expanded) ||
    !!projectName ||
    status?.owner === "external" ||
    !!pendingInputType ||
    activity === "in-turn"
  );
}

/**
 * Project name and status letter close a compact row's title area. The
 * hover ... overlay pins to that area's right edge and covers them, so the
 * trigger sits at the same x on every row whatever the project name's width.
 */
function SessionCompactTrailing({
  childrenSummary,
  projectName,
  status,
  pendingInputType,
  activity,
}: SessionCompactTrailingProps) {
  return (
    <>
      <SessionChildrenCollapsedIndicator summary={childrenSummary} />
      {projectName && (
        <span
          className={styles.sessionListItemProjectCompact}
          data-session-list-item__project-compact
        >
          {projectName}
        </span>
      )}
      <SessionCompactActivityIndicator
        status={status}
        pendingInputType={pendingInputType}
        activity={activity}
      />
    </>
  );
}

/** A compact row's link to its pending cross-session delivery. */
function SessionMailFlag(
  props: Pick<
    React.ComponentProps<typeof Link>,
    "to" | "state" | "onClick" | "onAuxClick"
  >,
) {
  const { t } = useI18n();
  return (
    <Link
      {...props}
      className={attentionStyles.flag}
      title={t("nonHumanUserTurnFlag")}
      aria-label={t("nonHumanUserTurnFlag")}
    >
      <svg
        width="16"
        height="16"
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
  );
}

function SessionRowQuestions({
  sessionId,
  basePath,
  onNavigate,
  source,
  linkState,
}: Pick<
  SessionListItemProps,
  "sessionId" | "onNavigate" | "source" | "linkState"
> & { basePath: string }) {
  return (
    <SessionAsyncQuestionsButton
      sessionId={sessionId}
      basePath={basePath}
      onNavigate={onNavigate}
      source={
        source && {
          sourceKey: source.sourceKey,
          row: source.asyncQuestionsRow,
          linkState,
        }
      }
    />
  );
}

function SessionRowShareModal({
  projectId,
  sessionId,
  title,
  initialPrompt,
  managementAvailable,
  creationAvailable,
  onClose,
}: {
  projectId: string;
  sessionId: string;
  title: string;
  initialPrompt: string | null | undefined;
  managementAvailable: boolean;
  creationAvailable: boolean;
  onClose: () => void;
}) {
  return managementAvailable ? (
    <PublicShareManagerModal
      creationIdentity={{ projectId, sessionId, title, initialPrompt }}
      creationReady={creationAvailable}
      onClose={onClose}
    />
  ) : (
    <LegacySessionShareModal
      projectId={projectId}
      sessionId={sessionId}
      title={title}
      initialPrompt={initialPrompt}
      canCreateShares={creationAvailable}
      onClose={onClose}
    />
  );
}

function SessionListItemRow({
  // Core
  sessionId,
  nativeSessionId,
  nativeSessionFamily,
  projectId,
  title,
  titleContent,
  cardMetadata,
  cardLeading,
  linkState,
  hostInLinks = false,
  source,
  onSetUnread,
  onUpdateMetadata,
  rowAttributes,
  nonHumanUserTurn,
  // Optional display data
  fullTitle,
  initialPrompt,
  hasCustomTitle = false,
  lastAgentText,
  projectName,
  updatedAt,
  hasUnread,
  activity,
  providerPhase,
  pendingInputType,
  contextUsage,
  status,
  provider,
  model,
  executor,
  parentSessionId,
  parentSessionKind,
  providerChildren = [],
  childTurn,
  createdChildren = [],
  folder,
  activeNestedSessionId,
  activeProviderChildId,
  // Feature toggles
  mode,
  searchPreviews,
  openMessageId,
  showProjectName = false,
  showTimestamp = true,
  showMenu = true,
  showContextUsage = true,
  showStatusBadge = true,
  showActivityIndicator = false,
  // Custom badge
  customBadge,
  openNonHumanUserTurn = false,
  // Actions
  isStarred: isStarredProp,
  sidebarCategory,
  sidebarCategoryNames,
  clearloop,
  isArchived: isArchivedProp,
  onToggleStar,
  onToggleArchive,
  onToggleRead,
  onRename,
  onRenamingChange,
  onEditLabels,
  // Selection
  isCurrent = false,
  isSelected = false,
  isSelectionMode = false,
  onSelect,
  onStartSelect,
  onNavigate,
  onSessionNavigate,
  // Sidebar
  hasDraft = false,
  hasProjectQueue = false,
  // Relay mode
  basePath = "",
  // New session detection
  messageCount,
  createdAt,
  userTurnCount,
  systemTurnCount,
  publicShareCreationReady,
  publicShareManagementAvailable = false,
  publicShareControlsVisible = false,
}: SessionListItemProps & {
  nonHumanUserTurn: SessionListItemSource["nonHumanUserTurn"];
}) {
  const { t } = useI18n();
  const showToast = useOptionalToastContext()?.showToast;
  const { open: openInNewTab, onAuxClick: auxClickOpens } =
    useSessionNewTabOpener(linkState);
  const linkTo = (href: string) =>
    hostInLinks ? relayRouteHostHref(href, linkState) : href;
  const isCompact = mode === "compact";
  const isCard = mode === "card";
  const hasSearchPreviews = searchPreviews !== undefined;
  const shownProjectName = showProjectName ? projectName : undefined;

  const actions = useSessionRowActions({
    sessionId,
    hasOwnSource: !!source,
    isStarred: isStarredProp,
    isArchived: isArchivedProp,
    hasUnread,
    onUpdateMetadata,
    onSetUnread,
    onToggleStar,
    onToggleArchive,
    onToggleRead,
  });
  const { isStarred, isArchived } = actions;
  const [showShareModal, setShowShareModal] = useState(false);
  const [localTitle, setLocalTitle] = useOptimisticRowTitle(title);
  const {
    isNewSession,
    displayTitle,
    isBtwAside,
    visibleTitle,
    titleTooltip,
    omittedTitle,
    hoverPrompt,
  } = describeSessionRowTitle({
    localTitle,
    title,
    fullTitle,
    initialPrompt,
    hasCustomTitle,
    messageCount,
    activity,
    parentSessionId,
    parentSessionKind,
  });
  const { isEditing, startRename, renameInputProps } = useSessionRowRename({
    sessionId,
    displayTitle,
    canRename: actions.canWriteMetadata,
    writeMetadata: actions.writeMetadata,
    onSaved: setLocalTitle,
    onRename,
    onRenamingChange,
  });

  const copyPromptText = (initialPrompt ?? fullTitle ?? "").trim();
  const handleCopyPrompt = useCallback(() => {
    if (!copyPromptText) return;
    void writeClipboardText(copyPromptText).catch((err) => {
      console.error("Failed to copy initial prompt:", err);
    });
  }, [copyPromptText]);
  const publicShareCreationAvailable =
    publicShareCreationReady ?? publicShareControlsVisible;
  const canShare =
    !source && (publicShareManagementAvailable || publicShareCreationAvailable);

  const childrenSummary = useSessionChildrenState({
    visibleTitle,
    parentActivity: activity,
    childTurn,
    providerChildren,
    createdChildren,
    activeNestedSessionId,
    activeProviderChildId,
    folder,
  });
  const showChildren = isCompact && childrenSummary.hasChildren;
  const outlinedChildren = folder ? NO_CHILDREN : createdChildren;
  const showOutline =
    isCompact &&
    childrenSummary.expanded &&
    outlinedChildren.length + providerChildren.length > 0;
  const compactTrailingProps = {
    childrenSummary,
    projectName: shownProjectName,
    status,
    pendingInputType,
    activity,
  };

  const hoverLastAgent = lastAgentText?.trim() || undefined;
  const {
    rowRef,
    hoverCard,
    clearPreview,
    handleMenuOpenChange,
    titleTooltipAttributes,
    rowPointerHandlers,
  } = useSessionRowHoverPreview({
    supportsHoverCard: !source && !!provider,
    requiresLinkTarget: hasSearchPreviews,
    titleTooltip,
    omittedTitle,
    projectId,
    sessionId,
    lastAgentText: hoverLastAgent,
    owner: status?.owner,
  });

  const { plainSessionHref, rememberNativeViewer, handleSessionContextMenu } =
    useSessionRowIdentity({
      basePath,
      projectId,
      sessionId,
      nativeSessionId,
      nativeSessionFamily,
      showToast,
      t,
    });
  const { sessionHref, nonHumanTurnHref } = sessionRowHrefs({
    plainSessionHref,
    nonHumanUserTurn,
    openMessageId,
    openNonHumanUserTurn,
  });
  const parentHref =
    parentSessionId && isBtwAside
      ? buildBtwAsideParentHref(basePath, projectId, parentSessionId, sessionId)
      : null;

  const {
    toggleSelection,
    handleBtwBadgeClick,
    handleBtwBadgeKeyDown,
    handleSessionClick,
    handleSessionMouseDown,
    handleMailFlagClick,
  } = useSessionRowNavigation({
    projectId,
    sessionId,
    linkState,
    sessionHref,
    nonHumanTurnHref,
    parentHref,
    isSelectionMode,
    isSelected,
    onSelect,
    onNavigate,
    onSessionNavigate,
    openInNewTab,
    rememberNativeViewer,
  });

  const startSelect = onStartSelect && (() => onStartSelect(sessionId));
  const menuAvailable =
    showMenu && (!!provider || (isCard && hasRowActions(actions, startSelect)));
  const { menuControlRef, pressHandlers } = useSessionRowPress({
    onLongPressSelect: isCard ? startSelect : undefined,
    menuAvailable,
    onClick: handleSessionClick,
    onContextMenu: handleSessionContextMenu,
  });
  const rowLinkHandlers = {
    ...pressHandlers,
    onMouseDown: handleSessionMouseDown,
    onAuxClick: auxClickOpens(sessionHref),
  };

  const mailFlag = nonHumanUserTurn
    ? {
        to: linkTo(nonHumanTurnHref),
        state: linkState,
        onClick: handleMailFlagClick,
        onAuxClick: auxClickOpens(nonHumanTurnHref),
      }
    : null;
  const titleProps = {
    visibleTitle,
    tooltipAttributes: titleTooltipAttributes,
    isStarred,
    isNewSession,
    btwBadge: isBtwAside
      ? {
          parentHref,
          onClick: handleBtwBadgeClick,
          onKeyDown: handleBtwBadgeKeyDown,
        }
      : null,
    clearloop,
    hasDraft,
    hasProjectQueue,
  };
  const inTurnShown = showActivityIndicator && activity === "in-turn";
  const sessionMenuNode = menuAvailable ? (
    <SessionRowMenu
      controlRef={menuControlRef}
      sessionId={sessionId}
      nativeSessionId={nativeSessionId}
      nativeSessionFamily={nativeSessionFamily}
      projectId={projectId}
      mode={mode}
      hasUnread={hasUnread}
      provider={provider}
      actions={actions}
      onSelectSession={isSelectionMode ? undefined : startSelect}
      sidebarCategory={sidebarCategory}
      sidebarCategoryNames={sidebarCategoryNames}
      onRename={startRename}
      onEditLabels={onEditLabels}
      onCopyPrompt={copyPromptText ? handleCopyPrompt : undefined}
      onOpenNewTab={() => {
        openInNewTab(sessionHref);
      }}
      onShare={canShare ? () => setShowShareModal(true) : undefined}
      offersBoss={!source && !isArchived && !isBtwAside}
      onOpenChange={handleMenuOpenChange}
    />
  ) : null;

  const row = (
    <li
      {...rowAttributes}
      ref={rowRef}
      className={sessionRowClassName({
        mode,
        hasSearchPreviews,
        isCurrent,
        hasUnread,
        isBtwAside,
        hasChildren: childrenSummary.hasChildren,
      })}
      data-session-list-item
      data-selected={isSelected || undefined}
      data-archived={isArchived || undefined}
      data-session-list-item--compact={isCompact || undefined}
      data-session-list-item--card={isCard || undefined}
      data-btw-aside-session={isBtwAside || undefined}
      data-session-unread={hasUnread || undefined}
      onKeyDown={(event) => {
        const unread = sessionReadShortcut(event.nativeEvent);
        if (unread === null || !actions.setUnread) return;
        event.preventDefault();
        event.stopPropagation();
        void actions.setUnread(unread);
      }}
      {...rowPointerHandlers}
    >
      {onSelect && (
        <SessionRowCheckbox
          sessionId={sessionId}
          displayTitle={displayTitle}
          isSelected={isSelected}
          onSelect={onSelect}
          inSearchRow={hasSearchPreviews}
        />
      )}

      {showChildren && (
        <SessionProviderChildrenDisclosure
          label={childrenSummary.disclosureLabel}
          tooltip={childrenSummary.tooltip}
          expanded={childrenSummary.expanded}
          controlsId={childrenSummary.outlineId}
          onClearPreview={clearPreview}
          onToggle={childrenSummary.toggleExpanded}
        />
      )}

      <div className={styles.body}>
        {isEditing ? (
          <TextInput
            size="small"
            aria-label={t("sessionRenameTitleLabel")}
            {...renameInputProps}
          />
        ) : (
          <Link
            to={linkTo(sessionHref)}
            state={linkState}
            {...rowLinkHandlers}
            className={sessionLinkClassName(mode, cardLeading)}
            data-session-list-item__link
          >
            {isCard ? (
              <SessionCardLeadingLayout leading={cardLeading}>
                <SessionCardTitle
                  {...titleProps}
                  titleContent={titleContent}
                  actionPadClassName={cardTitleActionPad({
                    actionCount: Number(!!mailFlag) + Number(menuAvailable),
                    hasHoverSelectSlot: !!startSelect && !isSelectionMode,
                  })}
                  showThinking={isNewSession || inTurnShown}
                  providerPhase={providerPhase}
                  isArchived={isArchived}
                />
                {cardMetadata ?? (
                  <SessionCardMetadata
                    provider={provider}
                    model={model}
                    projectName={shownProjectName}
                    showTimestamp={showTimestamp}
                    updatedAt={updatedAt}
                    createdAt={createdAt}
                    userTurnCount={userTurnCount}
                    systemTurnCount={systemTurnCount}
                    executor={executor}
                    showContextUsage={showContextUsage}
                    contextUsage={contextUsage}
                    customBadge={customBadge}
                    showProviderPhase={inTurnShown}
                    providerPhase={providerPhase}
                    showStatusBadge={showStatusBadge}
                    status={status}
                    pendingInputType={pendingInputType}
                    activity={activity}
                    hasUnread={hasUnread}
                  />
                )}
                <SessionProviderChildrenCards
                  basePath={basePath}
                  projectId={projectId}
                  sessionId={sessionId}
                  providerChildren={providerChildren}
                  childStatuses={childrenSummary.childStatuses}
                  label={childrenSummary.listLabel}
                  onSelectCard={toggleSelection}
                />
              </SessionCardLeadingLayout>
            ) : (
              <SessionCompactTitleRow
                {...titleProps}
                appKey={`${basePath}/${projectId}/${sessionId}`}
              />
            )}
            {hasUnread && (
              <span className={styles.unreadLabel}>
                {t("sessionUnreadLabel")}
              </span>
            )}
          </Link>
        )}

        {isCompact && hasSessionCompactTrailing(compactTrailingProps) && (
          <Link
            to={linkTo(sessionHref)}
            tabIndex={-1}
            className={styles.compactTrailing}
            {...rowLinkHandlers}
          >
            <SessionCompactTrailing {...compactTrailingProps} />
          </Link>
        )}

        {isCard ? (
          <SessionCardActions
            flush={hasSearchPreviews}
            displayTitle={displayTitle}
            onStartSelect={startSelect}
            isSelectionMode={isSelectionMode}
            mailFlag={mailFlag}
            menu={sessionMenuNode}
          />
        ) : (
          sessionMenuNode
        )}
      </div>
      {hasSearchPreviews && (
        <div className={styles.searchPreviews}>{searchPreviews}</div>
      )}
      <span className={styles.questions}>
        {isCompact && mailFlag && <SessionMailFlag {...mailFlag} />}
        <SessionRowQuestions
          sessionId={sessionId}
          basePath={basePath}
          onNavigate={onNavigate}
          source={source}
          linkState={linkState}
        />
      </span>

      {showOutline && (
        <SessionChildrenOutline
          id={folder ? undefined : childrenSummary.outlineId}
          basePath={basePath}
          projectId={projectId}
          sessionId={sessionId}
          providerChildren={providerChildren}
          childStatuses={childrenSummary.childStatuses}
          createdChildren={outlinedChildren}
          activeNestedSessionId={activeNestedSessionId}
          activeProviderChildId={activeProviderChildId}
          label={
            folder ? childrenSummary.nativeLabel : childrenSummary.listLabel
          }
          onClearPreview={clearPreview}
          onNavigate={onNavigate}
          onSessionNavigate={onSessionNavigate}
          onOpenNewTab={openInNewTab}
        />
      )}

      {showShareModal && (
        <SessionRowShareModal
          projectId={projectId}
          sessionId={sessionId}
          title={displayTitle}
          initialPrompt={initialPrompt}
          managementAvailable={publicShareManagementAvailable}
          creationAvailable={publicShareCreationAvailable}
          onClose={() => setShowShareModal(false)}
        />
      )}

      {hoverCard && provider && (
        <SessionHoverCard
          {...hoverCard}
          prompt={hoverPrompt}
          lastAgentText={hoverLastAgent}
          provider={provider}
          model={model}
          projectName={projectName}
          ageLabel={formatSessionHoverAge(updatedAt, createdAt)}
          status={status}
          pendingInputType={pendingInputType}
          hasUnread={hasUnread}
          activity={activity}
          onMouseLeave={clearPreview}
        />
      )}
    </li>
  );
  // A sibling, so this row's hover and current states stay its own.
  return folder ? (
    <>
      {row}
      {childrenSummary.hasChildren && childrenSummary.expanded && (
        <li id={childrenSummary.outlineId}>
          <ul className={styles.folder} aria-label={childrenSummary.listLabel}>
            {folder.renderRows()}
          </ul>
        </li>
      )}
    </>
  ) : (
    row
  );
}
