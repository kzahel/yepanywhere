/**
 * Pi 1.10.0 JSON/RPC output. RPC sends deltas without the SDK's cumulative
 * message and partial snapshots. Loose objects retain native extension fields.
 */
import { z } from "zod";
import {
  PiAssistantMessageSchema,
  PiMessageSchema,
  PiSessionEntrySchema,
  PiToolCallBlockSchema,
  PiUsageSchema,
} from "./session.js";

const contentIndex = z.number().int().nonnegative();
export const PiAssistantMessageEventSchema = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("start") }),
  z.looseObject({
    type: z.literal(["text_start", "thinking_start"]),
    contentIndex,
  }),
  z.looseObject({
    type: z.literal(["text_delta", "thinking_delta", "toolcall_delta"]),
    contentIndex,
    delta: z.string(),
  }),
  z.looseObject({
    type: z.literal(["text_end", "thinking_end"]),
    contentIndex,
    content: z.string(),
  }),
  z.looseObject({
    type: z.literal("toolcall_start"),
    contentIndex,
    id: z.string(),
    toolName: z.string(),
  }),
  z.looseObject({
    type: z.literal("toolcall_end"),
    contentIndex,
    toolCall: PiToolCallBlockSchema,
  }),
  z.looseObject({
    type: z.literal("done"),
    reason: z.enum(["stop", "length", "toolUse", "deferred"]),
    message: PiAssistantMessageSchema,
  }),
  z.looseObject({
    type: z.literal("error"),
    reason: z.enum(["aborted", "error"]),
    error: PiAssistantMessageSchema,
  }),
]);

const PiCompactionReasonSchema = z.enum(["manual", "threshold", "overflow"]);

export const PiCompactionResultSchema = z.looseObject({
  summary: z.string(),
  firstKeptEntryId: z.string(),
  tokensBefore: z.number(),
  estimatedTokensAfter: z.number().optional(),
  usage: PiUsageSchema.optional(),
  details: z.unknown().optional(),
});

const toolExecutionFields = {
  toolCallId: z.string(),
  toolName: z.string(),
  parentToolCallId: z.string().optional(),
};

const retryFields = {
  attempt: z.number(),
  maxAttempts: z.number(),
  delayMs: z.number(),
  errorMessage: z.string(),
};

export const PiAgentEventSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal([
      "agent_start",
      "turn_start",
      "summarization_retry_finished",
    ]),
  }),
  z.looseObject({
    type: z.literal("agent_end"),
    messages: z.array(PiMessageSchema),
    willRetry: z.boolean(),
  }),
  z.looseObject({ type: z.literal("agent_settled"), aborted: z.boolean() }),
  z.looseObject({
    type: z.literal("turn_end"),
    message: PiMessageSchema,
    toolResults: z.array(PiMessageSchema),
  }),
  z.looseObject({
    type: z.literal(["message_start", "message_end"]),
    message: PiMessageSchema,
  }),
  z.looseObject({
    type: z.literal("message_update"),
    usage: PiUsageSchema,
    assistantMessageEvent: PiAssistantMessageEventSchema,
  }),
  z.looseObject({
    type: z.literal("tool_execution_start"),
    ...toolExecutionFields,
    args: z.json(),
  }),
  z.looseObject({
    type: z.literal("tool_execution_update"),
    ...toolExecutionFields,
    args: z.json(),
    partialResult: z.json(),
  }),
  z.looseObject({
    type: z.literal("tool_execution_end"),
    ...toolExecutionFields,
    result: z.json(),
    isError: z.boolean(),
    durationMs: z.number().optional(),
  }),
  z.looseObject({
    type: z.literal("queue_update"),
    steering: z.array(z.string()),
    followUp: z.array(z.string()),
  }),
  z.looseObject({
    type: z.literal("compaction_start"),
    reason: PiCompactionReasonSchema,
  }),
  z.looseObject({
    type: z.literal("compaction_end"),
    reason: PiCompactionReasonSchema,
    result: PiCompactionResultSchema.optional(),
    aborted: z.boolean(),
    willRetry: z.boolean(),
    errorMessage: z.string().optional(),
  }),
  z.looseObject({
    type: z.literal(["auto_retry_start", "summarization_retry_scheduled"]),
    ...retryFields,
  }),
  z.looseObject({
    type: z.literal("auto_retry_end"),
    success: z.boolean(),
    attempt: z.number(),
    finalError: z.string().optional(),
  }),
  z.looseObject({
    type: z.literal("summarization_retry_attempt_start"),
    source: z.enum(["compaction", "branchSummary"]),
    reason: PiCompactionReasonSchema.optional(),
  }),
  z.looseObject({
    type: z.literal("thinking_level_changed"),
    level: z.string(),
  }),
  z.looseObject({
    type: z.literal("entry_appended"),
    entry: PiSessionEntrySchema,
  }),
  z.looseObject({
    type: z.literal("session_info_changed"),
    name: z.string().optional(),
  }),
  z.looseObject({
    type: z.literal("bash_execution_update"),
    id: z.string().optional(),
    delta: z.string(),
  }),
  z.looseObject({
    type: z.literal("extension_error"),
    extensionPath: z.string(),
    event: z.string(),
    error: z.string(),
  }),
]);

const PiRpcResponseBaseSchema = z.looseObject({
  type: z.literal("response"),
  id: z.string().optional(),
  command: z.string(),
});

export const PiRpcResponseSchema = z.discriminatedUnion("success", [
  PiRpcResponseBaseSchema.extend({
    success: z.literal(true),
    data: z.unknown().optional(),
  }),
  PiRpcResponseBaseSchema.extend({
    success: z.literal(false),
    error: z.string(),
  }),
]);

const PiExtensionUiRequestBaseSchema = z.looseObject({
  type: z.literal("extension_ui_request"),
  id: z.string(),
});

const choiceFields = { title: z.string(), timeout: z.number().optional() };

export const PiExtensionUiRequestSchema = z.discriminatedUnion("method", [
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("select"),
    ...choiceFields,
    options: z.array(z.string()),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("confirm"),
    ...choiceFields,
    message: z.string(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("input"),
    ...choiceFields,
    placeholder: z.string().optional(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("editor"),
    title: z.string(),
    prefill: z.string().optional(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("notify"),
    message: z.string(),
    notifyType: z.enum(["info", "warning", "error"]).optional(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("setStatus"),
    statusKey: z.string(),
    statusText: z.string().optional(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("setWidget"),
    widgetKey: z.string(),
    widgetLines: z.array(z.string()).optional(),
    widgetPlacement: z.enum(["aboveEditor", "belowEditor"]).optional(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("setTitle"),
    title: z.string(),
  }),
  PiExtensionUiRequestBaseSchema.extend({
    method: z.literal("set_editor_text"),
    text: z.string(),
  }),
]);

export type PiAssistantMessageEvent = z.infer<
  typeof PiAssistantMessageEventSchema
>;
export type PiAgentEvent = z.infer<typeof PiAgentEventSchema>;
export type PiRpcResponse = z.infer<typeof PiRpcResponseSchema>;
export type PiExtensionUiRequest = z.infer<typeof PiExtensionUiRequestSchema>;
