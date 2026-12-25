import type {
  AgentAuthRouterSessionSize,
  EffortLevel,
  PermissionRules,
  PromptSuggestionMode,
  ProviderName,
  RecapMode,
  SessionSandboxLevel,
  SessionInboxVisibility,
  ThinkingConfig,
} from "@yep-anywhere/shared";
import type { AdmissionTier } from "../sdk/providers/provider-memory-budget.mjs";
import type { BootInstructions } from "../sessions/session-boot-instructions.js";

/** Launch and live configuration settings for a session. */
export interface ModelSettings {
  /** Trusted tier of this one launch; never submitted, saved or inherited. */
  admissionTier?: AdmissionTier;
  routerId?: string;
  routerAccountId?: string;
  routerPoolId?: string;
  routerPolicy?: string;
  /** Keep claude.ai connectors in a routed Claude session. */
  routerClaudeAiConnectors?: boolean;
  /**
   * Let pool admission choose a Codex account whose included usage is used up
   * by spending its paid credits. Explicit per creation, never inherited.
   */
  routerAllowCredits?: boolean;
  /**
   * Capacity hint for a fresh pool admission. Explicit per creation, never
   * inherited.
   */
  routerSessionSize?: AgentAuthRouterSessionSize;
  /** Explicit installed CLI advertisement for this provider launch. */
  machineControl?: boolean;
  /** Explicit launch opt-in, never inherited by forks or automatic resumes. */
  computerControl?: boolean;
  /** Model to use (e.g., "sonnet", "opus", "haiku"). undefined = use CLI default */
  model?: string;
  /** Exact YA request token, including "default", used for durable restore. */
  requestedModel?: string;
  /** Provider-visible service tier. undefined means provider/default behavior. */
  serviceTier?: string;
  /** Thinking configuration. undefined = thinking disabled for new sessions. */
  thinking?: ThinkingConfig;
  /** Effort level for response quality. undefined = SDK default */
  effort?: EffortLevel;
  /** Optional provider-visible client identity. */
  clientName?: string;
  /** Provider to use for this session. undefined = use default (Claude) */
  providerName?: ProviderName;
  /**
   * Retired SSH host from a saved session or queued item. Supervisor refuses
   * a launch that names one, so it never reaches a process or provider.
   */
  executor?: string;
  /** Environment variables to set on remote. */
  remoteEnv?: Record<string, string>;
  /** Global instructions to append to system prompt. */
  globalInstructions?: string;
  /** Trusted acting user for new launches; resumed sessions retain their owner. */
  instructionUsername?: string;
  /** Permission rules for tool filtering (deny/allow patterns). */
  permissions?: PermissionRules;
  /** How this session should answer away-recap requests. */
  recapMode?: RecapMode;
  /** Browser-away duration before YA asks this process for a recap. */
  recapAfterSeconds?: number;
  /** How this session should request native prompt suggestions. */
  promptSuggestionMode?: PromptSuggestionMode;
  /** Session-level helper side model for simulated helper features. */
  helperSideModel?: string;
  /** Resume strategy. undefined and "full" preserve existing behavior. */
  resumeMode?: "full" | "compact-first";
  /** Resume only through this transcript message UUID. */
  resumeSessionAt?: string;
  /**
   * With `resumeSessionAt`: the prompt UUID of the single turn being
   * dropped, so the provider refuses a truncation that would discard
   * anything else. See topics/session-rewind.md.
   */
  resumeDropsTurn?: string;
  /** Per-model preemptive compaction threshold percentage. */
  compactAtContextPercent?: number;
  /** Effective context window used by the compaction threshold. */
  compactAtContextWindow?: number;
  /** Ignore a provider-native threshold and retain YA orchestration. */
  forceYaOrchestratedCompaction?: boolean;
  /** Claude Code's launch-time auto-compaction percentage override. */
  claudeAutoCompactPercentOverride?: number;
  /** Settled YA host filesystem confinement for this session. */
  sandboxLevel?: SessionSandboxLevel;
  /** Public-only egress boundary; absent means on for project-write. */
  sandboxNetworkFirewall?: boolean;
  /** Opaque project-private provider-state key restored from metadata. */
  sandboxStateKey?: string;
  /** API program creating a new session; a saved value wins at later launches. */
  apiClient?: string;
  /** A new session's custom title; later edits go through session metadata. */
  title?: string;
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
  /** A new session's replacement user-level instructions; saved ones win later. */
  bootInstructions?: BootInstructions;
}
