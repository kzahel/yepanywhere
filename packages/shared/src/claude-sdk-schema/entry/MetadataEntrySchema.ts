import { z } from "zod";

const SessionIdSchema = z.string().uuid();

const CustomTitleEntrySchema = z.object({
  type: z.literal("custom-title"),
  sessionId: SessionIdSchema,
  customTitle: z.string(),
});

const AiTitleEntrySchema = z.object({
  type: z.literal("ai-title"),
  sessionId: SessionIdSchema,
  aiTitle: z.string(),
});

const LastPromptEntrySchema = z.union([
  z.object({
    type: z.literal("last-prompt"),
    sessionId: SessionIdSchema,
    lastPrompt: z.string(),
  }),
  z.object({
    type: z.literal("last-prompt"),
    sessionId: SessionIdSchema,
    leafUuid: z.string().uuid(),
  }),
]);

const PermissionModeEntrySchema = z.object({
  type: z.literal("permission-mode"),
  sessionId: SessionIdSchema,
  permissionMode: z.string(),
});

const TaskSummaryEntrySchema = z.object({
  type: z.literal("task-summary"),
  sessionId: SessionIdSchema,
  summary: z.string(),
  timestamp: z.string(),
});

const TagEntrySchema = z.object({
  type: z.literal("tag"),
  sessionId: SessionIdSchema,
  tag: z.string(),
});

const AgentNameEntrySchema = z.object({
  type: z.literal("agent-name"),
  sessionId: SessionIdSchema,
  agentName: z.string(),
});

const AgentColorEntrySchema = z.object({
  type: z.literal("agent-color"),
  sessionId: SessionIdSchema,
  agentColor: z.string(),
});

const AgentSettingEntrySchema = z.object({
  type: z.literal("agent-setting"),
  sessionId: SessionIdSchema,
  agentSetting: z.string(),
});

const PrLinkEntrySchema = z.object({
  type: z.literal("pr-link"),
  sessionId: SessionIdSchema,
  prNumber: z.number(),
  prUrl: z.string(),
  prRepository: z.string(),
  timestamp: z.string(),
});

const ModeEntrySchema = z.object({
  type: z.literal("mode"),
  sessionId: SessionIdSchema,
  mode: z.enum(["coordinator", "normal"]),
});

const PersistedWorktreeSessionSchema = z.object({
  originalCwd: z.string(),
  worktreePath: z.string(),
  worktreeName: z.string(),
  worktreeBranch: z.string().optional(),
  originalBranch: z.string().optional(),
  originalHeadCommit: z.string().optional(),
  sessionId: z.string(),
  tmuxSessionName: z.string().optional(),
  hookBased: z.boolean().optional(),
});

const WorktreeStateEntrySchema = z.object({
  type: z.literal("worktree-state"),
  sessionId: SessionIdSchema,
  worktreeSession: PersistedWorktreeSessionSchema.nullable(),
});

const ContentReplacementEntrySchema = z.object({
  type: z.literal("content-replacement"),
  sessionId: SessionIdSchema,
  agentId: z.string().optional(),
  replacements: z.array(z.unknown()),
});

const FileAttributionStateSchema = z.object({
  contentHash: z.string(),
  claudeContribution: z.number(),
  mtime: z.number(),
});

const AttributionSnapshotEntrySchema = z.object({
  type: z.literal("attribution-snapshot"),
  messageId: z.string(),
  surface: z.string(),
  fileStates: z.record(z.string(), FileAttributionStateSchema),
  promptCount: z.number().optional(),
  promptCountAtLastCommit: z.number().optional(),
  permissionPromptCount: z.number().optional(),
  permissionPromptCountAtLastCommit: z.number().optional(),
  escapeCount: z.number().optional(),
  escapeCountAtLastCommit: z.number().optional(),
});

const SpeculationAcceptEntrySchema = z.object({
  type: z.literal("speculation-accept"),
  timestamp: z.string(),
  timeSavedMs: z.number(),
});

const ContextCollapseCommitEntrySchema = z.object({
  type: z.literal("marble-origami-commit"),
  sessionId: SessionIdSchema,
  collapseId: z.string(),
  summaryUuid: z.string(),
  summaryContent: z.string(),
  summary: z.string(),
  firstArchivedUuid: z.string(),
  lastArchivedUuid: z.string(),
});

const ContextCollapseSnapshotEntrySchema = z.object({
  type: z.literal("marble-origami-snapshot"),
  sessionId: SessionIdSchema,
  staged: z.array(
    z.object({
      startUuid: z.string(),
      endUuid: z.string(),
      summary: z.string(),
      risk: z.number(),
      stagedAt: z.number(),
    }),
  ),
  armed: z.boolean(),
  lastSpawnTokens: z.number(),
});

const AtisLatchEntrySchema = z.object({
  type: z.literal("atis-latch"),
  sessionId: SessionIdSchema,
  atis: z.string(),
});

const CostStateModelUsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  cacheReadInputTokens: z.number(),
  cacheCreationInputTokens: z.number(),
  webSearchRequests: z.number(),
  costUSD: z.number(),
});

const CostStateEntrySchema = z.object({
  type: z.literal("cost-state"),
  sessionId: SessionIdSchema,
  totalCostUSD: z.number(),
  totalAPIDuration: z.number(),
  totalAPIDurationWithoutRetries: z.number(),
  totalToolDuration: z.number(),
  totalLinesAdded: z.number(),
  totalLinesRemoved: z.number(),
  totalDuration: z.number(),
  startTime: z.number(),
  modelUsage: z.record(z.string(), CostStateModelUsageSchema),
  hasUnknownModelCost: z.boolean(),
});

export const MetadataEntrySchema = z.union([
  z.object({
    type: z.literal("session-owner"),
    sessionId: SessionIdSchema,
    accountUuid: z.string(),
    organizationUuid: z.string(),
  }),
  z.object({
    type: z.literal("tools-used"),
    sessionId: SessionIdSchema,
    tools: z.array(z.string()),
  }),
  z.object({
    type: z.literal("api-request"),
    sessionId: SessionIdSchema,
    id: z.string(),
    timestamp: z.string(),
    shapeHash: z.string(),
  }),
  z.object({
    type: z.literal("api-request-shape"),
    sessionId: SessionIdSchema,
    shapeHash: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal("api-request-route"),
    sessionId: SessionIdSchema,
    provider: z.string(),
  }),
  z.object({
    type: z.literal("api-request-blob"),
    sessionId: SessionIdSchema,
    hash: z.string(),
  }),
  // Claude Code 2.1.341+: per-response data-flow bookkeeping. Records seen so
  // far carry only `response_id`; keep them opaque.
  z.object({
    type: z.literal("data-flow-records"),
    sessionId: SessionIdSchema,
    records: z.array(z.unknown()),
  }),
  // Claude Code 2.1.341+: incremental file-history backup, a sibling of
  // `file-history-snapshot`.
  z.object({
    type: z.literal("file-history-delta"),
    messageId: z.string(),
    snapshotMessageId: z.string(),
    trackingPath: z.string(),
    backup: z.unknown(),
    timestamp: z.string(),
  }),
  // First line of a forked subagent transcript: the parent context it
  // inherited, by reference.
  z.object({
    type: z.literal("fork-context-ref"),
    agentId: z.string(),
    parentSessionId: z.string(),
    parentLastUuid: z.string(),
    contextLength: z.number(),
  }),
  // Claude Code 2.1.341+: lineage to the sessions this one was derived from
  // (for example `via: "compact"`).
  z.object({
    type: z.literal("derived-from"),
    sessionId: SessionIdSchema,
    sessions: z.array(
      z.object({ type: z.string(), id: z.string(), via: z.string() }),
    ),
  }),
  CustomTitleEntrySchema,
  AiTitleEntrySchema,
  LastPromptEntrySchema,
  PermissionModeEntrySchema,
  TaskSummaryEntrySchema,
  TagEntrySchema,
  AgentNameEntrySchema,
  AgentColorEntrySchema,
  AgentSettingEntrySchema,
  PrLinkEntrySchema,
  ModeEntrySchema,
  WorktreeStateEntrySchema,
  ContentReplacementEntrySchema,
  AttributionSnapshotEntrySchema,
  SpeculationAcceptEntrySchema,
  ContextCollapseCommitEntrySchema,
  ContextCollapseSnapshotEntrySchema,
  AtisLatchEntrySchema,
  CostStateEntrySchema,
]);

export type MetadataEntry = z.infer<typeof MetadataEntrySchema>;
