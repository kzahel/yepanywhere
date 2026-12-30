import type {
  ClaudeAdditionalModelSelection,
  CodexCyberAccessProgram,
  CodexPlanToolMode,
  CodexReasoningSummary,
  EffortLevel,
  GatewayService,
  ImagePreparationProfile,
  PermissionMode,
  SteeringModeSettings,
  SubagentMaxDepth,
  ThinkingConfig,
} from "@yep-anywhere/shared";
import type { CliInstallationSelections } from "@yep-anywhere/shared/provider-cli-installations";
import type {
  ProviderActivitySnapshot,
  ProviderRetentionSnapshot,
  UserMessage,
} from "../types.js";
import type { BoundRuntimeIdentity } from "./bound-runtime-identity.mjs";
import type { CreationRuntimeEvidence } from "./creation-runtime-identity.js";
import type {
  ProviderName,
  ProviderSessionOptions,
  StartSessionOptions,
} from "./types.js";

/**
 * What the server and a provider host exchange: the hosted runtimes a host
 * lists, the turns it accepts, and the settings a launch hands its worker.
 */

interface WorkerCapabilities {
  retentionReadReconciles?: boolean;
  queueHold?: boolean;
  queueReplace?: boolean;
  consumerIdle?: boolean;
  steerConsumptionReported?: boolean;
  agentApi?: boolean;
  /** Absent from a worker that an older server started. */
  agentApiManagement?: boolean;
  peerAgentApi?: boolean;
  publishAgentSelfSelection?: boolean;
  publishAgentSessionViews?: boolean;
  probeLiveness: boolean;
  getProviderActivity: boolean;
  getProviderRetention: boolean;
  refreshPromptCache: boolean;
  publishAgentctlSessionId: boolean;
  steer: boolean;
  steerUsesMessageQueue?: boolean;
  appendConversationContext?: boolean;
  instructionRestoration?: boolean;
  setMaxThinkingTokens: boolean;
  setEffort: boolean;
  effortUpdatesActiveTurn?: boolean;
  setServiceTier?: boolean;
  setSessionOptions: boolean;
  interrupt: boolean;
  supportedModels: boolean;
  supportedCommands: boolean;
  /** Absent from hosts started before the context breakdown existed. */
  getContextBreakdown?: boolean;
  setModel: boolean;
  runProviderCommand: boolean;
}

interface WorkerMetadata {
  creation?: CreationRuntimeEvidence;
  binding?: BoundRuntimeIdentity;
  sessionId?: string;
  queueDepth: number;
  providerActivity?: ProviderActivitySnapshot;
  providerRetention?: ProviderRetentionSnapshot;
  capabilities: WorkerCapabilities;
}

export interface HostedProviderReattachSpec {
  /** Public binding identity only; credentials remain on the private launch channel. */
  routerBindingId?: string;
  permissionMode?: PermissionMode;
  model?: string;
  serviceTier?: string;
  thinking?: ThinkingConfig;
  effort?: EffortLevel;
  clientName?: string;
  sandboxLevel?: StartSessionOptions["sessionSandboxOptions"] extends infer T
    ? T extends { level: infer L }
      ? L
      : never
    : never;
  sandboxNetworkFirewall?: boolean;
  sandboxStateKey?: string;
  /**
   * Configured model endpoint the worker was launched against. Kept here so a
   * replacement server still knows it after a reload; a host that predates the
   * field returns no value, and usage falls back to resolving the model.
   */
  gatewayServiceId?: string;
}

export interface HostedProviderRuntimeInfo {
  hostId?: string;
  hostRole?: "active" | "draining";
  binding?: BoundRuntimeIdentity;
  creation?: CreationRuntimeEvidence;
  workerProtocolVersion?: number;
  hostProtocolVersion: number;
  runtimeId: string;
  sessionId?: string;
  harness: string;
  providerSessionId?: string;
  yaSessionId?: string;
  providerName: ProviderName;
  projectPath: string;
  socketPath: string;
  pid: number;
  processGroupId: number;
  providerProcessGroupIds: number[];
  state: "starting" | "attached" | "detached" | "closing";
  attachedServerGeneration?: string;
  startedAt: string;
  unviewedSince?: string;
  lifecycleCapabilities?: { viewerPresence?: boolean };
  detachedAt?: string;
  reattach: HostedProviderReattachSpec;
  worker: WorkerMetadata;
  /** Preparation profile for files delivered to this session; inventory only. */
  imagePreparationProfile?: ImagePreparationProfile;
  acceptsSessionTurns: boolean;
}

interface ProviderHostTurnTarget {
  harness: string;
  providerSessionId: string;
  yaSessionId?: string;
}

export interface ProviderHostSessionTurnRequest {
  submissionId: string;
  target: ProviderHostTurnTarget;
  message: Pick<UserMessage, "text" | "mode" | "metadata">;
  /** Omission is normalized to every provider-owned generation option off. */
  sessionOptions?: ProviderSessionOptions;
  timeoutMs?: number;
  /** Queue behind active work instead of refusing a busy runtime. */
  eventual?: boolean;
  /** Never revive an inactive target to accept the turn. */
  liveOnly?: boolean;
}

/** Cloneable process-scoped settings supplied to a provider worker. */
export interface ProviderRuntimeSnapshot {
  cliInstallationDataDir?: string;
  cliInstallations?: CliInstallationSelections;
  steeringModes?: SteeringModeSettings;
  codexCliPath?: string;
  codexPlanToolMode?: CodexPlanToolMode;
  codexCyberAccessProgram?: CodexCyberAccessProgram;
  codexReasoningSummary?: CodexReasoningSummary;
  /** Host MCP App views: declare the UI extension and serve view requests. */
  mcpAppViews?: boolean;
  claudeAdditionalModels?: readonly ClaudeAdditionalModelSelection[];
  claudeGatewayUrl?: string;
  claudeGatewayStartCommand?: string;
  claudeGatewayDisableAgent?: boolean;
  claudeGatewayDisablePlanMode?: boolean;
  /** Configured model-serving endpoints; the legacy keys mirror the default. */
  gatewayServices?: readonly GatewayService[];
  defaultGatewayServiceId?: string;
  /** Whether endpoints may be asked which thinking efforts they accept. */
  gatewayServiceEffortDetection?: boolean;
  subagentMaxDepth?: SubagentMaxDepth;
  ollamaUrl?: string;
  ollamaSystemPrompt?: string;
  ollamaUseFullSystemPrompt?: boolean;
  ambientXaiApiKey?: string;
  grokBuildUseXaiApiKey?: boolean;
  /** The operator's default advertisement of installed Machine Control. */
  machineControlEnabled?: boolean;
  /** Dedicated profile directory for AAR-routed Antigravity sessions. */
  antigravityRoutedHomeDir?: string;
}
