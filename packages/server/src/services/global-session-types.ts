import type {
  NativeSessionFamily,
  NonHumanUserTurn,
  ProviderChildSessionSummary,
  ProviderName,
  SessionClearloopBadge,
  SessionCreationProvenance,
  SessionInboxVisibility,
} from "@yep-anywhere/shared";
import type { ProjectBossRowRole } from "./sidebar-named-section.js";
import type {
  AgentActivity,
  PendingInputType,
  SessionOwnership,
  SessionSummary,
} from "../supervisor/types.js";

/** One session row in a cross-project collection. */
export interface GlobalSessionItem {
  // From cache (cheap)
  id: string;
  nativeSessionId?: string;
  nativeSessionFamily?: NativeSessionFamily;
  title?: string | null;
  fullTitle?: string | null;
  createdAt?: string;
  updatedAt: string;
  messageCount?: number;
  provider: ProviderName;
  /** Last active model for this session (from JSONL), for list/badge display. */
  model?: string;
  // Project context
  projectId: string;
  projectName: string;
  /** The linked worktree the session runs in, when not the project folder. */
  worktreePath?: string;
  // Enrichment (all in-memory, cheap)
  ownership: SessionOwnership;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  hasUnread?: boolean;
  customTitle?: string;
  isArchived?: boolean;
  isStarred?: boolean;
  /** User-named sidebar category; absent when the session has none. */
  sidebarCategory?: string;
  /** A project's boss session, or one the user put under it. */
  projectBossRole?: ProjectBossRowRole;
  /** Limited user who started the session; absent means the superuser. */
  createdByUser?: string;
  /** API program that created the session (topics/session-boot-instructions.md). */
  apiClient?: string;
  /** Iterations a running `/clearloop` still has to do; absent when none runs. */
  clearloop?: SessionClearloopBadge;
  /** True when an explicit manual termination disabled automatic resume. */
  autoResumeDisabled?: boolean;
  /** Interactive Mother session for a YA-owned `/btw` aside. */
  parentSessionId?: string;
  parentSessionKind?: "btw-aside";
  /** Source session whose provider transcript was cloned or forked. */
  forkedFromSessionId?: string;
  /** Unique local `created_session` creator; operator-only, see AppSessionSummary. */
  createdBySessionId?: string;
  creationProvenance?: SessionCreationProvenance;
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
  creation?: SessionSummary["creation"];
  /** Initial prompt text accepted by YA for new-session recovery/copy. */
  initialPrompt?: string;
  /** SSH host alias for remote execution (undefined = local) */
  executor?: string;
  /** Capped excerpt of the most recent visible agent turn or provider recap. */
  lastAgentText?: string;
  /** When someone last wrote into this session; agent work never advances it. */
  lastHumanTurnAt?: string;
  asyncQuestions?: SessionSummary["asyncQuestions"];
  nonHumanUserTurn?: NonHumanUserTurn | null;
  /** Provider-launched child work nested under this parent. Absent when none. */
  providerChildren?: ProviderChildSessionSummary[];
}

/** Stats about all sessions (computed during full scan) */
export interface GlobalSessionStats {
  totalCount: number;
  unreadCount: number;
  starredCount: number;
  archivedCount: number;
  /** Counts per provider (non-archived only) */
  providerCounts: Partial<Record<ProviderName, number>>;
  /** Counts per executor host (non-archived only, "local" key for sessions without executor) */
  executorCounts: Record<string, number>;
}
