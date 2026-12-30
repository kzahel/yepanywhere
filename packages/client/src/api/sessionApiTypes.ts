import type {
  PromptSuggestionMode,
  ProviderName,
  RecapMode,
  SessionCreationProvenance,
  SessionQueuedMessageSummary,
  SessionSandboxLevel,
  ShowThinking,
  ThinkingOption,
} from "@yep-anywhere/shared";
import type { PermissionMode } from "../types";

/** Pagination metadata for compact-boundary-based session loading */
export interface PaginationInfo {
  hasOlderMessages: boolean;
  /** Full-session count unless the provider omitted a known-hidden prefix. */
  totalMessageCount: number;
  returnedMessageCount: number;
  truncatedBeforeMessageId?: string;
  /** Full-session count unless the provider omitted a known-hidden prefix. */
  totalCompactions: number;
  totalUserTurns?: number;
  truncatedBy?: "compact_boundary" | "user_turn";
}

export type DeferredQueueMessage = SessionQueuedMessageSummary;

export interface SessionOptions {
  /** The project whose boss the session starts under. */
  bossProjectId?: string;
  /** The router for a routed launch; omitted to use the server default. */
  routerId?: string;
  routerAccountId?: string;
  routerPoolId?: string;
  routerPolicy?: string;
  /** Sent only when router discovery reports claude.ai connector support. */
  routerClaudeAiConnectors?: boolean;
  creationProvenance?: SessionCreationProvenance;
  /** @deprecated Old selection is rejected; use machineControl. */
  computerControl?: boolean;
  machineControl?: boolean;
  mode?: PermissionMode;
  /** Model ID (e.g., "sonnet", "opus", "qwen2.5-coder:0.5b") */
  model?: string;
  /** Provider-visible service tier. Omit for provider/default behavior. */
  serviceTier?: string;
  thinking?: ThinkingOption;
  /** Display preference for thinking rows (default/on/off). */
  showThinking?: ShowThinking;
  provider?: ProviderName;
  /** SSH host alias for remote execution (undefined = local) */
  executor?: string;
  /** Default-off YA host filesystem confinement for a newly created session. */
  sandboxLevel?: SessionSandboxLevel;
  /** Public-only egress boundary for project-write sessions. */
  sandboxNetworkFirewall?: boolean;
  /** Recap behavior for future away-return triggers in this session. */
  recapMode?: RecapMode;
  /** Browser-away duration before YA asks this session for a recap. */
  recapAfterSeconds?: number;
  /** Prompt suggestion behavior for this session. */
  promptSuggestionMode?: PromptSuggestionMode;
  /** Session-level helper side model for simulated helper features. */
  helperSideModel?: string;
  /** Existing-session resume strategy. */
  resumeMode?: "full" | "compact-first";
}
