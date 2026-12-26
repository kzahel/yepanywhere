/**
 * The saved session metadata record and the values its owner hands out.
 * SessionMetadataService owns reading and writing them.
 */
import type {
  AppSessionSummary,
  DurableLocalCommandMessage,
  DurableRecapMessage,
  DurableSyntheticDoneMessage,
  EffectiveSessionLaunchSettings,
  EffortLevel,
  NonHumanUserTurn,
  ProjectBossMembership,
  ProjectBossPending,
  PromptSuggestionMode,
  ProviderName,
  RecapMode,
  SessionClearloopJob,
  SessionCreationProvenance,
  SessionInboxVisibility,
  SessionPendingRewind,
  SessionRewindRecord,
  SessionSandboxLevel,
  SlashCommand,
  TranscriptDisplayObject,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { BootInstructions } from "../sessions/session-boot-instructions.js";

export type EffectiveSessionLaunchSettingsValue = Omit<
  EffectiveSessionLaunchSettings,
  "schemaVersion" | "revision"
>;

/** A fork number claimed from a lineage root's `forksCreated` count. */
export interface ForkOrdinalClaim {
  ordinal: number;
  lineageRootId: string;
}

export interface SessionMetadata {
  routerBinding?: AppSessionSummary["routerBinding"];
  /** Client-declared UI that first created this YA-owned session. */
  creationProvenance?: SessionCreationProvenance;
  /**
   * Limited user who started this session, when one did. Absent means the
   * superuser started it (or it predates limited users). A limited user can
   * always read their own sessions, even after a project grant is removed:
   * topics/limited-users.md § Delivery v1 — Authorization.
   */
  createdByUser?: string;
  /** API program that created the session; immutable once saved. */
  apiClient?: string;
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
  /** Replacement user-level instructions; immutable once saved. */
  bootInstructions?: BootInstructions;
  /** Retain the acknowledged receipt so replay cannot raise it again. */
  nonHumanUserTurn?: NonHumanUserTurn & { acknowledged?: boolean };
  /** Senders of recent cross-session turns, oldest first; bounded on write. */
  deliveredUserTurns?: NonHumanUserTurn[];
  /** Custom title that overrides auto-generated title */
  customTitle?: string;
  /** Whether the session is archived (hidden from default list) */
  isArchived?: boolean;
  /** Whether the session is starred/favorited */
  isStarred?: boolean;
  /** User-named sidebar category this session is filed under. */
  sidebarCategory?: string;
  /** This session's place in a boss's roster (topics/project-boss.md). */
  projectBoss?: ProjectBossMembership;
  /** Boss text owed to this session, sent ahead of its next message. */
  projectBossPending?: ProjectBossPending;
  /** Interactive Mother session for a YA-owned `/btw` aside. */
  parentSessionId?: string;
  /** Explicit meaning of parentSessionId; absent on legacy records. */
  parentSessionKind?: "btw-aside";
  /** Source session whose provider transcript was cloned or forked. */
  forkedFromSessionId?: string;
  /**
   * How many forks/clones have been created in this session's fork lineage, so
   * each new one can be titled with its own ordinal instead of repeating
   * "Fork: <source>". Only meaningful on a lineage root — a session whose own
   * `forkLineageRootId` is absent. Counts forks created, never forks that still
   * exist: deleting a fork does not release its number.
   */
  forksCreated?: number;
  /**
   * The lineage root whose `forksCreated` numbers this session's forks. Set on
   * every fork target so forking a fork continues the original session's
   * numbering instead of restarting at "Fork:".
   */
  forkLineageRootId?: string;
  /** Saved viewer-only objects placed in the transcript. */
  transcriptDisplayObjects?: TranscriptDisplayObject[];
  /** Durable YA-owned recap rows merged into the transcript view only. */
  recapMessages?: DurableRecapMessage[];
  localCommandMessages?: DurableLocalCommandMessage[];
  interruptSources?: Record<string, string>;
  /** Same-session rewinds; the reader groups the rows they dropped. */
  rewindRecords?: SessionRewindRecord[];
  /** A rewind the next provider resume must apply. */
  pendingRewind?: SessionPendingRewind;
  /** The latest `/clearloop` job, running or terminal. */
  clearloop?: SessionClearloopJob;
  /** Last observed goal, independent of historical command receipts. */
  goalCommand?: SlashCommand;
  /** Pre-Claude name for the same record; still read, no longer written. */
  codexGoalCommand?: SlashCommand;
  /** Durable YA-only `/done` rows merged into the transcript view only. */
  syntheticDoneMessages?: DurableSyntheticDoneMessage[];
  /** Requested boundary awaiting the live provider turn's idle edge. */
  pendingSyntheticDone?: {
    message: DurableSyntheticDoneMessage;
    userTurnVersion: number;
  };
  /** Provider usage evidence for warm/forked prefix cache hits and recomputes. */
  /**
   * YA model id (launch alias, e.g. "opus"/"default") chosen when YA started
   * this session. Persisted so per-model settings still key by the requested
   * YA id after a server restart, instead of falling back to the reported model.
   * Absent for sessions YA didn't start. See topics/provider-abstraction.md.
   */
  requestedModel?: string;
  requestedEffort?: EffortLevel;
  /** Last successfully applied per-session process launch settings. */
  effectiveLaunchSettings?: EffectiveSessionLaunchSettings;
  /** Provider used for this session (for backward compatibility with sessions that don't have provider in JSONL) */
  provider?: ProviderName;
  /**
   * SSH host a retired remote session ran on. Nothing writes a new value;
   * saved ones keep these sessions read-only (docs/project/remote-executors.md).
   */
  executor?: string;
  /** Initial prompt text accepted by YA for new-session recovery/copy. */
  initialPrompt?: string;
  /** Per-session session-wake override; absent inherits the server default. */
  wakeTurnsEnabled?: boolean;
  /** Explicit Kill blocks YA-owned automatic resume without hiding history. */
  autoResumeDisabled?: boolean;
  /** Per-session prompt-suggestion preference (off | native) */
  promptSuggestionMode?: PromptSuggestionMode;
  /** Browser-away duration before YA asks the live process for a recap. */
  recapAfterSeconds?: number;
  /** Explicit Stop/Terminate suppresses recaps until a fresh user turn. */
  recapPausedUntilUserTurn?: boolean;
  /** YA `/done` suppresses all automatic session turns until a real user turn. */
  automationPausedUntilUserTurn?: boolean;
  /** Archive also pauses automation, without marking a worker Done. */
  sessionDoneUntilUserTurn?: boolean;
  /** Settled YA host filesystem confinement for every launch of this session. */
  sandboxLevel?: SessionSandboxLevel;
  /** Private monotonic provenance; absent means earlier confinement is unknown. */
  sandboxEverConfined?: boolean;
  /** Public-only egress selection; absent means on for project-write. */
  sandboxNetworkFirewall?: boolean;
  /** Opaque key for the canonical project's private provider runtime state. */
  sandboxStateKey?: string;
  /** Effective host project path used to locate private provider transcripts. */
  sandboxProjectPath?: string;
  /**
   * Per-session recap strategy (off | native | side-session | fork). Durable
   * so a process-dead session still knows whether/how to recap — required to
   * revive a cold fork-mode session on the away trigger. See
   * topics/fork-recap.md.
   */
  recapMode?: RecapMode;
  /** YA's effective project/working directory for this session. */
  workingProjectId?: UrlProjectId;
  /** Provider transcript project when it differs from the effective project. */
  transcriptProjectId?: UrlProjectId;
  /**
   * Folder every process of this session runs in, saved at creation when it is
   * not the working project's own: a linked Git worktree of that project.
   * It outlives the folder; a resume without it is refused.
   */
  worktreePath?: string;
}
