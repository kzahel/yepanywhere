import { sessionListItemPropsEqual } from "./sessionListItemPropsEqual";
import btwStyles from "./BtwSessionAppearance.module.css";
import type {
  SessionClearloopBadge,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import {
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { SessionAsyncQuestionsButton } from "./SessionAsyncQuestionsButton";
import { useNonHumanUserTurn } from "../hooks/useNonHumanUserTurn";
import attentionStyles from "./SessionNonHumanUserTurn.module.css";
import type { AgentActivity } from "../hooks/useFileActivity";
import { useHoverCardSettings } from "../hooks/useHoverCardAppearance";
import { useLongPress } from "../hooks/useLongPress";
import { useSessionHoverCardController } from "../hooks/useSessionHoverCardController";
import {
  useTooltipMode,
  useVisibilityAwareTextTooltip,
} from "../hooks/useTooltipAppearance";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { activityBus } from "../lib/activityBus";
import { writeClipboardText } from "../lib/clipboard";
import {
  sessionReadShortcut,
  setSessionUnread,
} from "../lib/sessionReadActions";
import {
  formatBriefAge,
  formatSessionHoverAge,
  formatSessionRelativeTime,
} from "../lib/sessionAge";
import {
  buildBtwAsideParentHref,
  getBtwAsideSessionDisplayTitle,
  isBtwAsideSession,
} from "../lib/btwAsideSessions";
import type {
  ContextUsage,
  PendingInputType,
  ProviderName,
  ProviderChildSessionSummary,
  SessionStatus,
} from "../types";
import { ContextUsageIndicator } from "./ContextUsageIndicator";
import { ProviderBadge } from "./ProviderBadge";
import { SessionHoverCard } from "./SessionHoverCard";
import { PublicShareManagerModal } from "./PublicShareManagerModal";
import { SessionMenu, type SessionMenuHandle } from "./SessionMenu";
import { LegacySessionShareModal } from "./SessionShareModal";
import { SessionStatusBadge } from "./StatusBadge";
import { ClearloopRemainingBadge } from "./ClearloopRemainingBadge";
import {
  SessionCompactActivityIndicator,
  SessionStarIcon,
} from "./SessionListItemAccessories";
import {
  SessionChildrenCollapsedIndicator,
  SessionChildrenOutline,
  useSessionChildrenState,
} from "./SessionChildrenOutline";
import {
  SessionProviderChildrenCards,
  SessionProviderChildrenDisclosure,
} from "./SessionProviderChildrenList";
import type { SidebarNestableSession } from "./sidebarCreatedSessionNesting";
import {
  SessionProviderPhaseMark,
  SessionProviderPhasePill,
} from "./SessionProviderPhase";
import { SessionCardActions } from "./SessionCardActions";
import { SessionCardLeadingLayout } from "./SessionCardLeadingLayout";
import type { SessionListItemSource } from "./sessionListItemSource";
import { ThinkingIndicator } from "./ThinkingIndicator";
import styles from "./SessionListItem.module.css";
import { Badge, type BadgeTone } from "./ui/Badge";
import { Checkbox } from "./ui/Checkbox";
import { TextInput } from "./ui/Field";
import { SessionAppBadge } from "./SessionAppBadge";
import { useOptimisticRowTitle } from "../hooks/useOptimisticRowTitle";
import { useSessionNewTabOpener } from "../hooks/useSessionNewTabOpener";
import { useSessionRowIdentity } from "../hooks/useSessionRowIdentity";
import type { ProviderChildTurn } from "../lib/providerChildStatus";
import { relayRouteHostHref } from "../lib/relayRouteHost";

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
  hasUnread: hasUnreadProp,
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
  const navigate = useNavigate();
  const { open: openInNewTab, onAuxClick: auxClickOpens } =
    useSessionNewTabOpener(linkState);
  const linkTo = (href: string) =>
    hostInLinks ? relayRouteHostHref(href, linkState) : href;

  // Local state for optimistic updates (only used when action handlers are provided)
  const [localIsStarred, setLocalIsStarred] = useState<boolean | undefined>(
    undefined,
  );
  const [localIsArchived, setLocalIsArchived] = useState<boolean | undefined>(
    undefined,
  );
  const [isEditing, setIsEditing] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [localTitle, setLocalTitle] = useOptimisticRowTitle(title);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const isSavingRef = useRef(false);

  // Hover card for every list surface (sidebar compact + all-sessions / search
  // cards): a rich hover panel (full first user turn, status line, and the most
  // recent agent turn). The panel (SessionHoverCard) self-positions from this
  // row geometry, preferring open space beyond the row before it falls back to
  // a cursor-relative viewport clamp.
  const {
    showDelayMs: hoverCardShowDelayMs,
    warmShowDelayMs: hoverCardWarmShowDelayMs,
    maxHeightPx: hoverCardMaxHeightPx,
  } = useHoverCardSettings();
  const tooltipMode = useTooltipMode();
  const liRef = useRef<HTMLLIElement>(null);
  // True while this row's ... menu is open; suppresses new card shows.
  const menuOpenRef = useRef(false);

  // Computed values with optimistic fallback
  const isStarred = localIsStarred ?? isStarredProp;
  const isArchived = localIsArchived ?? isArchivedProp;
  // Detect brand new sessions that haven't received a title yet
  // Use messageCount === 0, or if messageCount is unknown but session is actively running
  const isNewSession =
    !localTitle &&
    !title &&
    (messageCount === 0 || (messageCount == null && activity === "in-turn"));
  const showCardThinkingIndicator =
    isNewSession || (showActivityIndicator && activity === "in-turn");
  const displayTitle =
    localTitle ?? title ?? (isNewSession ? "New session" : "Untitled session");
  const hasEffectiveCustomTitle = !!localTitle || hasCustomTitle;
  const isBtwAside = isBtwAsideSession({
    parentSessionId,
    parentSessionKind,
    title: displayTitle,
    fullTitle,
  });
  const visibleTitle = isBtwAside
    ? getBtwAsideSessionDisplayTitle(displayTitle)
    : displayTitle;
  const copyPromptText = (initialPrompt ?? fullTitle ?? "").trim();
  const publicShareCreationAvailable =
    publicShareCreationReady ?? publicShareControlsVisible;
  const publicShareMenuVisible =
    publicShareManagementAvailable || publicShareCreationAvailable;

  // Take focus in the commit that creates the rename input rather than a
  // timer later: entering edit mode means the user is about to type, and a
  // key struck before focus arrives reaches the session list instead. The
  // select() keeps rename's replace-the-title behaviour.
  const attachRenameInput = useCallback((input: HTMLInputElement | null) => {
    renameInputRef.current = input;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  useLayoutEffect(() => {
    if (!isEditing || !onRenamingChange) return;
    onRenamingChange(sessionId, true);
    return () => onRenamingChange(sessionId, false);
  }, [isEditing, onRenamingChange, sessionId]);

  const hasUnread = hasUnreadProp;
  const canWriteMetadata = !!onUpdateMetadata || !source;
  const shiftClickRef = useRef(false);

  // Handlers for menu actions
  const handleToggleStar = async () => {
    if (!canWriteMetadata) return;
    const newStarred = !isStarred;
    setLocalIsStarred(newStarred);
    try {
      if (onUpdateMetadata) {
        await onUpdateMetadata({ starred: newStarred });
      } else {
        await api.updateSessionMetadata(sessionId, { starred: newStarred });
        activityBus.emitLocal("session-metadata-changed", {
          type: "session-metadata-changed",
          sessionId,
          starred: newStarred,
          timestamp: new Date().toISOString(),
        });
      }
      onToggleStar?.();
    } catch (err) {
      console.error("Failed to update star status:", err);
      setLocalIsStarred(undefined); // Revert on error
    }
  };

  // The row moves between sidebar sections through the store, so there is no
  // optimistic local copy to revert.
  const handleSetSidebarCategory = async (category: string | null) => {
    try {
      await api.updateSessionMetadata(sessionId, { sidebarCategory: category });
      activityBus.emitLocal("session-metadata-changed", {
        type: "session-metadata-changed",
        sessionId,
        sidebarCategory: category,
        timestamp: new Date().toISOString(),
      });
    } catch {
      showToast?.(t("sessionMenuCategoryFailed"), "error");
    }
  };

  const handleToggleArchive = async () => {
    if (!canWriteMetadata) return;
    const newArchived = !isArchived;
    setLocalIsArchived(newArchived);
    try {
      if (onUpdateMetadata) {
        await onUpdateMetadata({ archived: newArchived });
      } else {
        await api.updateSessionMetadata(sessionId, { archived: newArchived });
        activityBus.emitLocal("session-metadata-changed", {
          type: "session-metadata-changed",
          sessionId,
          archived: newArchived,
          timestamp: new Date().toISOString(),
        });
      }
      onToggleArchive?.();
    } catch (err) {
      console.error("Failed to update archive status:", err);
      setLocalIsArchived(undefined); // Revert on error
    }
  };

  const writeUnread =
    onSetUnread ??
    (source
      ? null
      : (unread: boolean) =>
          setSessionUnread(sessionId, unread).then(() => {}));
  const handleSetUnread = async (newHasUnread: boolean) => {
    if (!writeUnread) return;
    try {
      await writeUnread(newHasUnread);
      onToggleRead?.();
      showToast?.(
        newHasUnread ? t("sessionMarkedUnread") : t("sessionMarkedRead"),
        "success",
      );
    } catch (err) {
      console.error("Failed to update read status:", err);
      showToast?.(t("sessionReadFailed"), "error");
    }
  };
  const handleToggleRead = () => handleSetUnread(!hasUnread);

  const handleCopyPrompt = useCallback(() => {
    if (!copyPromptText) return;
    void writeClipboardText(copyPromptText).catch((err) => {
      console.error("Failed to copy initial prompt:", err);
    });
  }, [copyPromptText]);

  const handleCancelEditing = () => {
    if (isSavingRef.current) return;
    setIsEditing(false);
    setRenameValue("");
  };

  const handleSaveRename = async () => {
    const trimmedTitle = renameValue.trim();
    if (!trimmedTitle || isSaving) return;
    if (trimmedTitle === displayTitle) {
      handleCancelEditing();
      return;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      if (onUpdateMetadata) {
        await onUpdateMetadata({ title: trimmedTitle });
      } else {
        await api.updateSessionMetadata(sessionId, {
          title: trimmedTitle,
        });
        activityBus.emitLocal("session-metadata-changed", {
          type: "session-metadata-changed",
          sessionId,
          title: trimmedTitle,
          timestamp: new Date().toISOString(),
        });
      }
      setLocalTitle(trimmedTitle);
      setIsEditing(false);
      onRename?.();
    } catch (err) {
      console.error("Failed to rename session:", err);
    } finally {
      setIsSaving(false);
      isSavingRef.current = false;
    }
  };

  const handleRenameBlur = () => {
    if (isSavingRef.current) return;
    if (!renameValue.trim() || renameValue.trim() === displayTitle) {
      handleCancelEditing();
      return;
    }
    void handleSaveRename();
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void handleSaveRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleCancelEditing();
    }
  };

  const handleCheckboxChange = (
    checked: boolean,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    e.stopPropagation();
    const shiftKey = shiftClickRef.current;
    shiftClickRef.current = false;
    onSelect?.(sessionId, checked, shiftKey);
  };

  // Project name and status letter close a compact row's title area. The
  // hover ... overlay pins to that area's right edge and covers them, so the
  // trigger sits at the same x on every row whatever the project name's width.
  const childrenSummary = useSessionChildrenState({
    visibleTitle,
    parentActivity: activity,
    childTurn,
    providerChildren,
    createdChildren,
    activeNestedSessionId,
    activeProviderChildId,
  });
  const showCollapsedChildrenIndicator =
    mode === "compact" &&
    childrenSummary.hasChildren &&
    !childrenSummary.expanded;
  const compactActivityIndicator =
    mode === "compact" ? (
      <SessionCompactActivityIndicator
        status={status}
        pendingInputType={pendingInputType}
        activity={activity}
      />
    ) : null;
  const hasCompactActivity =
    mode === "compact" &&
    (status?.owner === "external" ||
      Boolean(pendingInputType) ||
      activity === "in-turn");
  const compactTrailing =
    mode === "compact" &&
    (showCollapsedChildrenIndicator ||
      (showProjectName && projectName) ||
      hasCompactActivity) ? (
      <>
        {showCollapsedChildrenIndicator && (
          <SessionChildrenCollapsedIndicator summary={childrenSummary} />
        )}
        {showProjectName && projectName && (
          <span
            className={styles.sessionListItemProjectCompact}
            data-session-list-item__project-compact
          >
            {projectName}
          </span>
        )}
        {compactActivityIndicator}
      </>
    ) : null;

  // Brief age since creation for detailed (card) lists and the compact hover
  // card. `formatBriefAge` returns null for unknown/default (epoch) timestamps,
  // so a missing creation time renders nothing rather than "Created 20625d ago".
  const briefAge = formatBriefAge(createdAt);

  // Hover tooltip age shows both: time since last activity (primary) with the
  // creation time as an "established" aside — "5m ago (est. 2d)". Either half
  // drops out when its timestamp is unknown/default.
  const hoverAgeLabel = formatSessionHoverAge(updatedAt, createdAt);

  // Themed mode may enrich every provider-backed list row with a rich preview.
  // Native mode stays browser-owned and falls back to the title only when the
  // rendered row actually clips it.
  const showHoverCard = !source && !!provider && tooltipMode === "themed";

  // The full first user turn (body) and the most recent agent turn (reply)
  // shown in the replacement tooltip.
  const titleTooltip = hasEffectiveCustomTitle
    ? displayTitle
    : fullTitle || displayTitle;
  const hoverPrompt = (
    hasEffectiveCustomTitle
      ? displayTitle
      : initialPrompt || fullTitle || displayTitle || ""
  ).trim();
  const hoverLastAgent = lastAgentText?.trim() || undefined;
  const knownOmittedTitle =
    !showHoverCard &&
    !hasEffectiveCustomTitle &&
    fullTitle &&
    fullTitle !== displayTitle
      ? titleTooltip
      : null;
  const titleTooltipAttributes = useVisibilityAwareTextTooltip<HTMLElement>(
    showHoverCard ? null : titleTooltip,
    knownOmittedTitle,
  );

  const {
    anchor: previewPos,
    hoverCardId,
    clear: clearPreview,
    onPointerEnter: enterPreview,
    onPointerMove: movePreview,
    onPointerLeave: leavePreview,
  } = useSessionHoverCardController({
    targetRef: liRef,
    showDelayMs: hoverCardShowDelayMs,
    warmShowDelayMs: hoverCardWarmShowDelayMs,
    enabled: showHoverCard,
    refreshPreview: {
      projectId,
      sessionId,
      lastAgentText: hoverLastAgent,
      owner: status?.owner,
    },
  });

  const handlePreviewPointer = (
    e: React.PointerEvent<HTMLLIElement>,
    handle: typeof enterPreview,
  ) => {
    if (
      menuOpenRef.current ||
      (searchPreviews !== undefined &&
        (!(e.target instanceof Element) ||
          !e.target.closest("[data-session-list-item__link]")))
    ) {
      clearPreview();
      return;
    }
    handle(e);
  };

  // A fixed card would drift if the sidebar scrolls under it; clear only when
  // the row's own scroll ancestors move. Transcript autoscroll elsewhere should
  // not dismiss a sidebar preview.
  useEffect(() => {
    if (!previewPos) return;
    const handleScroll = (event: Event) => {
      const row = liRef.current;
      const target = event.target;
      if (!row || target === window || !(target instanceof Node)) {
        clearPreview();
        return;
      }
      if (target.contains(row)) {
        clearPreview();
      }
    };
    const handleResize = () => clearPreview();
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [previewPos, clearPreview]);

  // The ... menu opening dismisses the card and, while open, suppresses new
  // shows so cursor moves over the row/menu do not pop cards. Hovering the
  // trigger itself no longer cancels — the card sits under the menu anyway.
  const handleMenuOpenChange = useCallback(
    (open: boolean) => {
      menuOpenRef.current = open;
      if (open) clearPreview();
    },
    [clearPreview],
  );

  // Build CSS classes
  const liClasses = [
    styles.sessionListItem,
    searchPreviews !== undefined && styles.searchRow,
    mode === "card"
      ? styles.sessionListItemCard
      : styles.sessionListItemCompact,
    isCurrent && styles.current,
    hasUnread && styles.unread,
    isBtwAside && btwStyles.btwAsideSession,
    mode === "compact" && styles.compactRow,
    mode === "compact" &&
      childrenSummary.hasChildren &&
      styles.compactWithProviderChildren,
  ]
    .filter(Boolean)
    .join(" ");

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
  const nonHumanTurnHref = nonHumanUserTurn
    ? `${plainSessionHref}?nonHumanTurn=${encodeURIComponent(nonHumanUserTurn.messageId)}`
    : plainSessionHref;
  const sessionHref = openMessageId
    ? `${plainSessionHref}?searchMatch=${encodeURIComponent(openMessageId)}`
    : openNonHumanUserTurn
      ? nonHumanTurnHref
      : plainSessionHref;
  const parentHref =
    parentSessionId && isBtwAside
      ? buildBtwAsideParentHref(basePath, projectId, parentSessionId, sessionId)
      : null;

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

  // Touch long press: on Inbox cards with multi-select, enters selection mode
  // with this card selected (since the ⋯ menu is visibly tappable). Elsewhere
  // (compact sidebar rows), opens the row's ⋯ menu. Mouse presses keep normal
  // click and native right-click behaviour.
  const menuControlRef = useRef<SessionMenuHandle>(null);
  const lastPointerTypeRef = useRef("");
  const menuAvailable =
    showMenu &&
    (mode === "card"
      ? !!provider || !!writeUnread || canWriteMetadata || !!onStartSelect
      : !!provider);
  const longPressSelects = mode === "card" && !!onStartSelect;
  const menuLongPress = useLongPress(() => {
    if (longPressSelects) {
      onStartSelect?.(sessionId);
    } else {
      menuControlRef.current?.open();
    }
  });
  const longPressActive = longPressSelects || menuAvailable;
  const rowPressHandlers = longPressActive
    ? {
        onPointerDown: (event: React.PointerEvent<HTMLAnchorElement>) => {
          lastPointerTypeRef.current = event.pointerType;
          if (event.pointerType === "touch") {
            menuLongPress.handlers.onPointerDown(event);
          }
        },
        onPointerMove: menuLongPress.handlers.onPointerMove,
        onPointerUp: menuLongPress.handlers.onPointerUp,
        onPointerLeave: menuLongPress.handlers.onPointerLeave,
        onPointerCancel: menuLongPress.handlers.onPointerCancel,
        onContextMenu: (event: React.MouseEvent<HTMLAnchorElement>) => {
          if (lastPointerTypeRef.current === "touch") {
            menuLongPress.handlers.onContextMenu(event);
          } else {
            handleSessionContextMenu(event);
          }
        },
      }
    : { onContextMenu: handleSessionContextMenu };
  const handleRowClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    let longPressed = true;
    menuLongPress.click(() => {
      longPressed = false;
    })();
    if (longPressed) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    handleSessionClick(event);
  };

  const handleSessionAuxClick = auxClickOpens(sessionHref);
  const handleOpenNewTab = () => {
    openInNewTab(sessionHref);
  };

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
  const cardMailFlag =
    mode === "card" && nonHumanUserTurn
      ? {
          to: linkTo(nonHumanTurnHref),
          state: linkState,
          onClick: handleMailFlagClick,
          onAuxClick: auxClickOpens(nonHumanTurnHref),
        }
      : null;
  const hasHoverSelectSlot =
    mode === "card" && !!onStartSelect && !isSelectionMode;
  const cardTitleActionPad =
    mode === "card"
      ? cardMailFlag && menuAvailable
        ? hasHoverSelectSlot
          ? styles.cardTitleWithHoverTwoActions
          : styles.cardTitleWithTwoActions
        : cardMailFlag || menuAvailable
          ? hasHoverSelectSlot
            ? styles.cardTitleWithHoverAction
            : styles.cardTitleWithAction
          : ""
      : "";
  const sessionMenuNode = menuAvailable ? (
    <SessionMenu
      controlRef={menuControlRef}
      sessionId={sessionId}
      nativeSessionId={nativeSessionId}
      nativeSessionFamily={nativeSessionFamily}
      projectId={projectId}
      isStarred={isStarred ?? false}
      isArchived={isArchived ?? false}
      hasUnread={hasUnread ?? false}
      provider={provider}
      onSelectSession={
        onStartSelect && !isSelectionMode
          ? () => onStartSelect(sessionId)
          : undefined
      }
      onToggleStar={canWriteMetadata ? handleToggleStar : undefined}
      sidebarCategory={sidebarCategory}
      sidebarCategoryNames={sidebarCategoryNames}
      onSetSidebarCategory={
        sidebarCategoryNames && !source ? handleSetSidebarCategory : undefined
      }
      onToggleArchive={canWriteMetadata ? handleToggleArchive : undefined}
      onToggleRead={writeUnread ? handleToggleRead : undefined}
      onRename={
        canWriteMetadata
          ? () => {
              setRenameValue(displayTitle);
              setIsEditing(true);
            }
          : undefined
      }
      onEditLabels={onEditLabels}
      onCopyPrompt={copyPromptText ? handleCopyPrompt : undefined}
      onOpenNewTab={handleOpenNewTab}
      onShare={
        publicShareMenuVisible && !source
          ? () => setShowShareModal(true)
          : undefined
      }
      useEllipsisIcon
      overlayTrigger={mode === "compact"}
      triggerSubdued={mode === "card"}
      onOpenChange={handleMenuOpenChange}
      className={mode === "compact" ? styles.sessionListItemMenu : undefined}
    />
  ) : null;

  return (
    <li
      {...rowAttributes}
      ref={liRef}
      className={liClasses}
      data-session-list-item
      data-selected={isSelected || undefined}
      data-archived={isArchived || undefined}
      data-session-list-item--compact={mode === "compact" || undefined}
      data-session-list-item--card={mode === "card" || undefined}
      data-btw-aside-session={isBtwAside || undefined}
      data-session-unread={hasUnread || undefined}
      onKeyDown={(event) => {
        const unread = sessionReadShortcut(event.nativeEvent);
        if (unread === null || !writeUnread) return;
        event.preventDefault();
        event.stopPropagation();
        void handleSetUnread(unread);
      }}
      onPointerEnter={
        showHoverCard ? (e) => handlePreviewPointer(e, enterPreview) : undefined
      }
      onPointerMove={
        showHoverCard ? (e) => handlePreviewPointer(e, movePreview) : undefined
      }
      onPointerLeave={showHoverCard ? leavePreview : undefined}
      onWheel={showHoverCard ? clearPreview : undefined}
    >
      {/* Checkbox for multi-select (only shown when onSelect is provided) */}
      {onSelect && searchPreviews !== undefined && (
        <label className={styles.searchSelection}>
          <Checkbox
            className={styles.searchCheckbox}
            checked={isSelected}
            onCheckedChange={handleCheckboxChange}
            aria-label={t("sessionSearchSelect", { title: displayTitle })}
          />
        </label>
      )}
      {onSelect && searchPreviews === undefined && (
        <Checkbox
          checked={isSelected}
          onCheckedChange={handleCheckboxChange}
          onClick={(e) => {
            e.stopPropagation();
            shiftClickRef.current = e.shiftKey;
          }}
          aria-label={`Select ${displayTitle}`}
        />
      )}

      {mode === "compact" && childrenSummary.hasChildren && (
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
            ref={attachRenameInput}
            size="small"
            aria-label={t("sessionRenameTitleLabel")}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onBlur={handleRenameBlur}
            onKeyDown={handleRenameKeyDown}
            disabled={isSaving}
          />
        ) : (
          <Link
            to={linkTo(sessionHref)}
            state={linkState}
            {...rowPressHandlers}
            onClick={handleRowClick}
            onMouseDown={handleSessionMouseDown}
            onAuxClick={handleSessionAuxClick}
            className={`${styles.sessionListItemLink} ${
              mode === "compact"
                ? styles.compactLink
                : cardLeading
                  ? styles.cardWithLeading
                  : ""
            }`}
            data-session-list-item__link
          >
            {mode === "card" ? (
              <SessionCardLeadingLayout leading={cardLeading}>
                <strong
                  className={`${styles.sessionListItemTitle} ${cardTitleActionPad}`}
                  data-session-list-item__title
                  {...titleTooltipAttributes}
                >
                  {isStarred && <SessionStarIcon filled size={12} />}
                  {showCardThinkingIndicator && (
                    <SessionProviderPhaseMark
                      phase={isNewSession ? undefined : providerPhase?.phase}
                    />
                  )}
                  {isBtwAside && (
                    // biome-ignore lint/a11y/noStaticElementInteractions: clickable variant has link role and keyboard handling; inert variant only shows the badge
                    <span
                      className={`${styles.sessionBadge} ${btwStyles.sessionBadgeBtw}`}
                      data-session-badge-btw
                      data-session-badge
                      title={
                        parentHref
                          ? "Open parent session with this /btw aside visible"
                          : "/btw aside session"
                      }
                      role={parentHref ? "link" : undefined}
                      tabIndex={parentHref ? 0 : undefined}
                      onClick={handleBtwBadgeClick}
                      onKeyDown={handleBtwBadgeKeyDown}
                    >
                      /btw
                    </span>
                  )}
                  {titleContent ?? (
                    <span className={styles.cardTitleText}>{visibleTitle}</span>
                  )}
                  {clearloop !== undefined && (
                    <ClearloopRemainingBadge badge={clearloop} />
                  )}
                  {hasDraft && (
                    <Badge tone="warning" size="small">
                      Draft
                    </Badge>
                  )}
                  {hasProjectQueue && (
                    <Badge
                      size="small"
                      role="img"
                      aria-label={t("projectQueueSidebarBadge")}
                      tooltip={t("projectQueueSidebarBadge")}
                    >
                      Q
                    </Badge>
                  )}
                  {isArchived && <Badge size="small">Archived</Badge>}
                </strong>
                {cardMetadata ?? (
                  <span
                    className={styles.sessionListItemMeta}
                    data-session-list-item__meta
                  >
                    {provider && (
                      <ProviderBadge
                        provider={provider}
                        model={model}
                        className={styles.sessionListItemProviderBadge}
                        data-session-list-item__provider-badge
                      />
                    )}
                    {showProjectName && projectName && (
                      <span
                        className={styles.sessionListItemProject}
                        data-session-list-item__project
                      >
                        {projectName}
                      </span>
                    )}
                    {showTimestamp &&
                      updatedAt &&
                      formatSessionRelativeTime(updatedAt)}
                    {briefAge && (
                      <span
                        data-session-list-item__age=""
                        title={t("sessionListAgeTitle")}
                      >
                        Created {briefAge} ago
                      </span>
                    )}
                    {(userTurnCount != null || systemTurnCount != null) && (
                      <span title="User / system (assistant) turns (cached)">
                        U:{userTurnCount ?? 0} S:{systemTurnCount ?? 0}
                      </span>
                    )}
                    {executor && (
                      <Badge
                        size="small"
                        mono
                        tooltip={`Running on ${executor}`}
                        className={styles.executor}
                      >
                        <span className={styles.executorText}>{executor}</span>
                      </Badge>
                    )}
                    {showContextUsage && (
                      <ContextUsageIndicator usage={contextUsage} size={14} />
                    )}
                    {customBadge && (
                      <Badge tone={customBadge.tone} size="small">
                        {customBadge.label}
                      </Badge>
                    )}
                    {showActivityIndicator &&
                      activity === "in-turn" &&
                      providerPhase && (
                        <SessionProviderPhasePill
                          providerPhase={providerPhase}
                        />
                      )}
                    {showStatusBadge && status && (
                      <SessionStatusBadge
                        status={status}
                        pendingInputType={pendingInputType}
                        hasUnread={hasUnread}
                        activity={activity}
                      />
                    )}
                  </span>
                )}
                <SessionProviderChildrenCards
                  basePath={basePath}
                  projectId={projectId}
                  sessionId={sessionId}
                  providerChildren={providerChildren}
                  childStatuses={childrenSummary.childStatuses}
                  label={childrenSummary.listLabel}
                  onSelectCard={
                    isSelectionMode && onSelect
                      ? (shiftKey) => onSelect(sessionId, !isSelected, shiftKey)
                      : undefined
                  }
                />
              </SessionCardLeadingLayout>
            ) : (
              // Compact mode: single line with badges
              <span
                className={styles.sessionListItemTitleRow}
                data-session-list-item__title-row
              >
                {isStarred && <SessionStarIcon filled />}
                <span
                  className={styles.sessionListItemTitleText}
                  data-session-list-item__title-text
                  {...titleTooltipAttributes}
                >
                  {isNewSession && <ThinkingIndicator />}
                  {isBtwAside && (
                    // biome-ignore lint/a11y/noStaticElementInteractions: clickable variant has link role and keyboard handling; inert variant only shows the badge
                    <span
                      className={`${styles.sessionBadge} ${btwStyles.sessionBadgeBtw}`}
                      data-session-badge-btw
                      data-session-badge
                      title={
                        parentHref
                          ? "Open parent session with this /btw aside visible"
                          : "/btw aside session"
                      }
                      role={parentHref ? "link" : undefined}
                      tabIndex={parentHref ? 0 : undefined}
                      onClick={handleBtwBadgeClick}
                      onKeyDown={handleBtwBadgeKeyDown}
                    >
                      /btw
                    </span>
                  )}
                  <span>{visibleTitle}</span>
                  {clearloop !== undefined && (
                    <ClearloopRemainingBadge badge={clearloop} />
                  )}
                </span>
                <SessionAppBadge
                  appKey={`${basePath}/${projectId}/${sessionId}`}
                />
                {hasDraft && (
                  <Badge tone="warning" size="small">
                    Draft
                  </Badge>
                )}
                {hasProjectQueue && (
                  <Badge
                    size="small"
                    role="img"
                    aria-label={t("projectQueueSidebarBadge")}
                    tooltip={t("projectQueueSidebarBadge")}
                  >
                    Q
                  </Badge>
                )}
              </span>
            )}
            {hasUnread && (
              <span className={styles.unreadLabel}>
                {t("sessionUnreadLabel")}
              </span>
            )}
          </Link>
        )}

        {compactTrailing && (
          <Link
            to={linkTo(sessionHref)}
            tabIndex={-1}
            className={styles.compactTrailing}
            {...rowPressHandlers}
            onClick={handleRowClick}
            onMouseDown={handleSessionMouseDown}
            onAuxClick={handleSessionAuxClick}
          >
            {compactTrailing}
          </Link>
        )}

        {mode === "card" ? (
          <SessionCardActions
            flush={searchPreviews !== undefined}
            displayTitle={displayTitle}
            onStartSelect={
              onStartSelect ? () => onStartSelect(sessionId) : undefined
            }
            isSelectionMode={isSelectionMode}
            mailFlag={cardMailFlag}
            menu={sessionMenuNode}
          />
        ) : (
          sessionMenuNode
        )}
      </div>
      {searchPreviews !== undefined && (
        <div className={styles.searchPreviews}>{searchPreviews}</div>
      )}
      <span className={styles.questions}>
        {mode === "compact" && nonHumanUserTurn && (
          <Link
            to={linkTo(nonHumanTurnHref)}
            state={linkState}
            className={attentionStyles.flag}
            title={t("nonHumanUserTurnFlag")}
            aria-label={t("nonHumanUserTurnFlag")}
            onClick={handleMailFlagClick}
            onAuxClick={auxClickOpens(nonHumanTurnHref)}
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
        )}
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
      </span>

      {mode === "compact" &&
        childrenSummary.hasChildren &&
        childrenSummary.expanded && (
          <SessionChildrenOutline
            id={childrenSummary.outlineId}
            basePath={basePath}
            projectId={projectId}
            sessionId={sessionId}
            providerChildren={providerChildren}
            childStatuses={childrenSummary.childStatuses}
            createdChildren={createdChildren}
            activeNestedSessionId={activeNestedSessionId}
            activeProviderChildId={activeProviderChildId}
            label={childrenSummary.listLabel}
            onClearPreview={clearPreview}
            onNavigate={onNavigate}
            onSessionNavigate={onSessionNavigate}
            onOpenNewTab={openInNewTab}
          />
        )}

      {showShareModal &&
        (publicShareManagementAvailable ? (
          <PublicShareManagerModal
            creationIdentity={{
              projectId,
              sessionId,
              title: displayTitle,
              initialPrompt,
            }}
            creationReady={publicShareCreationAvailable}
            onClose={() => setShowShareModal(false)}
          />
        ) : (
          <LegacySessionShareModal
            projectId={projectId}
            sessionId={sessionId}
            title={displayTitle}
            initialPrompt={initialPrompt}
            canCreateShares={publicShareCreationAvailable}
            onClose={() => setShowShareModal(false)}
          />
        ))}

      {showHoverCard && provider && previewPos && (
        <SessionHoverCard
          hoverCardId={hoverCardId}
          anchor={previewPos}
          prompt={hoverPrompt}
          lastAgentText={hoverLastAgent}
          provider={provider}
          model={model}
          projectName={projectName}
          ageLabel={hoverAgeLabel}
          status={status}
          pendingInputType={pendingInputType}
          hasUnread={hasUnread}
          activity={activity}
          maxHeightPx={hoverCardMaxHeightPx}
          onMouseLeave={clearPreview}
        />
      )}
    </li>
  );
}
