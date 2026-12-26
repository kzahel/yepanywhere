// Import AgentStatus for local use in AgentSession interface
import type {
  AgentStatus as AgentStatusType,
  AppContentBlock,
  ProjectCaption,
  ProviderName,
} from "@yep-anywhere/shared";

// Re-export shared types
export type {
  PermissionMode,
  ProviderName,
  UrlProjectId,
  PendingInputType,
  ProviderRuntimeStatus,
  AgentActivity,
  ContextUsage,
  ProviderChildSessionSummary,
  UserQuestionAnswers,
  InputRequest,
} from "@yep-anywhere/shared";

/**
 * Content block for rendering - loosely typed to handle all possible fields.
 * Uses AppContentBlock from shared as the base.
 *
 * Note: The renderers have their own stricter ContentBlock type in
 * components/renderers/types.ts for type-safe rendering.
 */
export type ContentBlock = AppContentBlock;

export type Message = import("@yep-anywhere/shared/transcript/message").Message;

// Type aliases for session types
import type {
  AppSessionSummary,
  PromptSuggestionMode,
  SessionEffectiveModelSettings,
  EffectiveSessionLaunchSettings,
  SessionLivenessSnapshot,
  SessionOwnership as SessionOwnershipType,
} from "@yep-anywhere/shared";

export type { SessionLivenessSnapshot };
export type SessionStatus = SessionOwnershipType;
export type SessionSummary = AppSessionSummary;

export interface SessionMetadata extends SessionSummary {
  effectiveModelSettings?: SessionEffectiveModelSettings;
  effectiveLaunchSettings?: EffectiveSessionLaunchSettings;
  promptSuggestionMode?: PromptSuggestionMode;
  recapAfterSeconds?: number;
}

/**
 * Agent session content for Task subagents.
 * Uses Message type (AppMessage with required id).
 */
export interface AgentSession {
  messages: Message[];
  status: AgentStatusType;
  agentType?: string;
  description?: string;
  spawnDepth?: number;
  /** The linked worktree the parent runs in. Absent on older servers. */
  worktreePath?: string;
}

/**
 * Project - client-specific type for project listings.
 */
export interface Project {
  id: string;
  path: string;
  /** Resolved physical path (realpath) when `path` is a symlink; absent on older servers. */
  resolvedPath?: string;
  /** Originally entered path when the project was added through a symlink; absent on older servers. */
  displayPath?: string;
  name: string;
  /** Server-owned unique shorthand; absent on older servers. */
  codeName?: string;
  /** README/manifest-derived or user-overridden description; absent on older servers. */
  caption?: ProjectCaption;
  /**
   * Limited user who added this project; absent means the superuser did, or
   * an older server that does not record it. Shown as `owner/name`.
   * topics/limited-users.md § Delivery v1 — Project creation.
   */
  ownerUsername?: string;
  sessionCount: number;
  sessionCountsByProvider?: Partial<Record<ProviderName, number>>;
  activeOwnedCount: number;
  activeExternalCount: number;
  projectQueueBlockingCount?: number;
  projectQueueCount?: number;
  lastActivity: string | null;
}
