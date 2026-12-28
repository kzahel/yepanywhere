import type {
  SessionClearloopBadge,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import type { MouseEvent, ReactNode } from "react";
import type { AgentActivity } from "../hooks/useFileActivity";
import type { ProviderChildTurn } from "../lib/providerChildStatus";
import type {
  ContextUsage,
  PendingInputType,
  ProviderChildSessionSummary,
  ProviderName,
  SessionStatus,
} from "../types";
import type { SessionListItemSource } from "./sessionListItemSource";
import type { SidebarNestableSession } from "./sidebarCreatedSessionNesting";
import type { BadgeTone } from "./ui/Badge";

export interface SessionNavigationIntent {
  event: MouseEvent<HTMLAnchorElement>;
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
   * Clears this row's delivered-turn flag by message id. Without it a
   * source-isolated row leaves the flag alone instead of writing to the
   * current host.
   */
  onAcknowledgeTurn?: (messageId: string) => Promise<void>;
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
