import { z } from "zod";
import { BaseEntrySchema } from "./BaseEntrySchema.js";

// Regular system entry (tool-related)
const RegularSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  content: z.string(),
  toolUseID: z.string(),
  level: z.enum(["info"]),
});

// Compact boundary system entry (conversation compaction)
const CompactBoundarySystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("compact_boundary"),
  content: z.string(),
  level: z.enum(["info"]),
  slug: z.string().optional(),
  logicalParentUuid: z.string().uuid().optional(),
  compactMetadata: z
    .object({
      trigger: z.string(),
      preTokens: z.number(),
    })
    .passthrough()
    .optional(),
});

// Init system entry (session initialization with available commands/agents)
const InitSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("init"),
  session_id: z.string(),
  cwd: z.string().optional(),
  tools: z.array(z.string()).optional(),
  mcp_servers: z.array(z.string()).optional(),
  model: z.string().optional(),
  permissionMode: z.string().optional(),
  slash_commands: z.array(z.string()).optional(),
  agents: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  plugins: z.array(z.string()).optional(),
  claude_code_version: z.string().optional(),
  apiKeySource: z.string().optional(),
  output_style: z.string().optional(),
});

// Status system entry (compacting indicator)
const StatusSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("status"),
  status: z.enum(["compacting"]).nullable(),
});

// Session state change system entry (turn/liveness state)
const SessionStateChangedSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("session_state_changed"),
  session_id: z.string(),
  state: z.enum(["idle", "running", "requires_action"]),
});

// Microcompact boundary system entry
const MicrocompactBoundarySystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("microcompact_boundary"),
  content: z.string(),
  level: z.string(),
  slug: z.string().optional(),
  microcompactMetadata: z
    .object({
      trigger: z.string(),
      preTokens: z.number(),
    })
    .passthrough()
    .optional(),
});

// API error system entry
const ApiErrorSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("api_error"),
  level: z.string(),
  error: z.unknown().optional(),
  cause: z.unknown().optional(),
  retryInMs: z.number().optional(),
  retryAttempt: z.number().optional(),
  maxRetries: z.number().optional(),
});

// User-visible provider status banner.
const InformationalSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("informational"),
  content: z.string(),
  level: z.enum(["info", "notice", "suggestion", "warning"]),
  toolUseID: z.string().optional(),
});

// Audit row emitted when a refusal is retried on a fallback model.
const ModelRefusalFallbackSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("model_refusal_fallback"),
  content: z.string(),
  level: z.enum(["info", "notice", "suggestion", "warning"]).optional(),
  trigger: z.literal("refusal"),
  direction: z.enum(["retry", "revert", "sticky"]),
  originalModel: z.string(),
  fallbackModel: z.string(),
  requestId: z.string().nullable(),
  apiRefusalCategory: z.string().nullable().optional(),
  apiRefusalExplanation: z.string().nullable().optional(),
  retractedMessageUuids: z.array(z.string()).optional(),
  refusedUserMessageUuid: z.string().nullable().optional(),
});

// Stop hook summary system entry
const StopHookSummarySystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("stop_hook_summary"),
  level: z.string(),
  hookCount: z.number(),
  hookInfos: z.array(z.unknown()),
  hookErrors: z.array(z.unknown()),
  preventedContinuation: z.boolean(),
  stopReason: z.string(),
  hasOutput: z.boolean(),
});

// Bridge status system entry (remote control connection info)
const BridgeStatusSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("bridge_status"),
  content: z.string(),
  url: z.string().optional(),
  isMeta: z.boolean().optional(),
});

const TurnDurationSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("turn_duration"),
  durationMs: z.number(),
  messageCount: z.number(),
});

const AwaySummarySystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("away_summary"),
  content: z.string(),
});

const ScheduledTaskFireSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("scheduled_task_fire"),
  content: z.string(),
});

const LocalCommandSystemEntrySchema = BaseEntrySchema.extend({
  type: z.literal("system"),
  subtype: z.literal("local_command"),
  content: z.string(),
  details: z.array(z.string()).optional(),
  level: z.string().optional(),
});

export const SystemEntrySchema = z.union([
  RegularSystemEntrySchema,
  CompactBoundarySystemEntrySchema,
  MicrocompactBoundarySystemEntrySchema,
  InitSystemEntrySchema,
  StatusSystemEntrySchema,
  SessionStateChangedSystemEntrySchema,
  ApiErrorSystemEntrySchema,
  InformationalSystemEntrySchema,
  ModelRefusalFallbackSystemEntrySchema,
  StopHookSummarySystemEntrySchema,
  BridgeStatusSystemEntrySchema,
  TurnDurationSystemEntrySchema,
  AwaySummarySystemEntrySchema,
  ScheduledTaskFireSystemEntrySchema,
  LocalCommandSystemEntrySchema,
]);

export type SystemEntry = z.infer<typeof SystemEntrySchema>;
