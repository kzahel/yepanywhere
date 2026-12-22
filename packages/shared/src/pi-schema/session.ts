/**
 * Pi v3 session JSONL. The header identifies the session; other entries
 * form a tree linked by parentId. Pi and its extensions can add fields.
 */

import { z } from "zod";

const PiTextBlockSchema = z.looseObject({
  type: z.literal("text"),
  text: z.string(),
  textSignature: z.string().optional(),
});

const PiImageBlockSchema = z.looseObject({
  type: z.literal("image"),
  data: z.string(),
  mimeType: z.string(),
});

const PiThinkingBlockSchema = z.looseObject({
  type: z.literal("thinking"),
  thinking: z.string(),
  thinkingSignature: z.string().optional(),
  redacted: z.boolean().optional(),
});

export const PiToolCallBlockSchema = z.looseObject({
  type: z.literal("toolCall"),
  id: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  thoughtSignature: z.string().optional(),
  namespace: z.string().optional(),
});

const PiTextOrImageBlockSchema = z.discriminatedUnion("type", [
  PiTextBlockSchema,
  PiImageBlockSchema,
]);

const PiAssistantBlockSchema = z.discriminatedUnion("type", [
  PiTextBlockSchema,
  PiThinkingBlockSchema,
  PiToolCallBlockSchema,
]);

export const PiContentBlockSchema = z.discriminatedUnion("type", [
  PiTextBlockSchema,
  PiImageBlockSchema,
  PiThinkingBlockSchema,
  PiToolCallBlockSchema,
]);

const PiUserContentSchema = z.union([
  z.string(),
  z.array(PiTextOrImageBlockSchema),
]);

const PiUsageComponents = {
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
};

export const PiUsageSchema = z.looseObject({
  ...PiUsageComponents,
  cacheWrite1h: z.number().optional(),
  reasoning: z.number().optional(),
  totalTokens: z.number(),
  cost: z.looseObject({ ...PiUsageComponents, total: z.number() }),
});

const PiMessageBaseSchema = z.looseObject({
  /** YA's UUID for the message, saved by YA's pi extension. */
  yaMessageId: z.string().optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
});

const PiSystemMessageSchema = PiMessageBaseSchema.extend({
  role: z.literal("system"),
  content: z.union([z.string(), z.array(PiTextBlockSchema)]),
  sections: z.record(z.string(), z.string().nullable()).optional(),
  toolsAdded: z.array(z.looseObject({ name: z.string() })).optional(),
  toolsRemoved: z
    .array(z.union([z.string(), z.looseObject({ name: z.string() })]))
    .optional(),
});

const PiCustomMessageFields = {
  customType: z.string(),
  content: PiUserContentSchema,
  display: z.boolean(),
  details: z.unknown().optional(),
};

export const PiAssistantMessageSchema = PiMessageBaseSchema.extend({
  role: z.literal("assistant"),
  content: z.array(PiAssistantBlockSchema),
  stopReason: z.string().optional(),
  errorMessage: z.string().optional(),
  usage: PiUsageSchema.optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  api: z.string().optional(),
  thinkingLevel: z.string().optional(),
});

export const PiMessageSchema = z.discriminatedUnion("role", [
  PiMessageBaseSchema.extend({
    role: z.literal("user"),
    content: PiUserContentSchema,
    /** Every YA input saved as this one message, when there are several. */
    yaInputMessageIds: z.array(z.string()).optional(),
  }),
  PiAssistantMessageSchema,
  PiMessageBaseSchema.extend({
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.array(PiTextOrImageBlockSchema),
    isError: z.boolean(),
    details: z.unknown().optional(),
    usage: PiUsageSchema.optional(),
  }),
  PiSystemMessageSchema,
  PiMessageBaseSchema.extend({
    role: z.literal("bashExecution"),
    command: z.string(),
    output: z.string(),
    exitCode: z.number().optional(),
    cancelled: z.boolean(),
    truncated: z.boolean(),
    fullOutputPath: z.string().optional(),
    fullOutputError: z.string().optional(),
    excludeFromContext: z.boolean().optional(),
  }),
  PiMessageBaseSchema.extend({
    role: z.literal("custom"),
    ...PiCustomMessageFields,
  }),
  PiMessageBaseSchema.extend({
    role: z.literal("branchSummary"),
    summary: z.string(),
    fromId: z.string().nullable(),
  }),
  PiMessageBaseSchema.extend({
    role: z.literal("compactionSummary"),
    summary: z.string(),
    tokensBefore: z.number(),
  }),
]);

export const PiSessionHeaderSchema = z.looseObject({
  type: z.literal("session"),
  version: z.number().int(),
  id: z.string(),
  timestamp: z.string(),
  cwd: z.string(),
  parentSession: z.string().optional(),
});

const PiEntryBaseSchema = z.looseObject({
  id: z.string(),
  parentId: z.string().nullable(),
  timestamp: z.string(),
});

const PiSummaryEntrySchema = PiEntryBaseSchema.extend({
  summary: z.string(),
  usage: PiUsageSchema.optional(),
  details: z.unknown().optional(),
  fromHook: z.boolean().optional(),
});

export const PiSessionEntrySchema = z.discriminatedUnion("type", [
  PiSessionHeaderSchema,
  PiEntryBaseSchema.extend({
    type: z.literal("message"),
    message: PiMessageSchema,
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("model_change"),
    provider: z.string(),
    modelId: z.string(),
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("thinking_level_change"),
    thinkingLevel: z.string(),
  }),
  PiSummaryEntrySchema.extend({
    type: z.literal("compaction"),
    firstKeptEntryId: z.string(),
    tokensBefore: z.number(),
    systemMessage: PiSystemMessageSchema.optional(),
  }),
  PiSummaryEntrySchema.extend({
    type: z.literal("branch_summary"),
    fromId: z.string(),
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("custom"),
    customType: z.string(),
    data: z.unknown().optional(),
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("custom_message"),
    ...PiCustomMessageFields,
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("label"),
    targetId: z.string(),
    label: z.string().optional(),
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("session_info"),
    name: z.string().optional(),
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("usage"),
    kind: z.string(),
    provider: z.string(),
    model: z.string(),
    usage: PiUsageSchema,
    note: z.string().optional(),
  }),
  PiEntryBaseSchema.extend({
    type: z.literal("context_edit"),
    targetId: z.string(),
    replacement: z
      .looseObject({
        content: z.union([z.string(), z.array(PiContentBlockSchema)]),
      })
      .nullable(),
  }),
]);

export type PiContentBlock = z.infer<typeof PiContentBlockSchema>;
export type PiMessage = z.infer<typeof PiMessageSchema>;
export type PiSessionHeader = z.infer<typeof PiSessionHeaderSchema>;
export type PiSessionEntry = z.infer<typeof PiSessionEntrySchema>;

const PiIsoTimestampSchema = z.iso.datetime({ offset: true });

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    PiIsoTimestampSchema.safeParse(value).success &&
    Number.isFinite(Date.parse(value))
  );
}

/** Prefer persistence time, which tracks completion for assistant messages. */
export function normalizePiTimestamp(
  entryTimestamp?: string,
  messageTimestamp?: number | string,
): string | undefined {
  if (isIsoTimestamp(entryTimestamp)) return entryTimestamp;
  if (
    typeof messageTimestamp === "number" &&
    Number.isFinite(messageTimestamp)
  ) {
    const date = new Date(messageTimestamp);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return isIsoTimestamp(messageTimestamp) ? messageTimestamp : undefined;
}
