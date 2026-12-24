/**
 * The bounded condensed Conversation the server projects for v0 reads. It is an
 * in-process contract between the shared subscription owner and
 * `core-api/conversation.ts`, which publishes its own response schema.
 */
import { z } from "zod";

export const MAX_SNAPSHOT_BYTES = 262144;
export const MAX_ID_LENGTH = 256;
export const MAX_MESSAGE_CONTENT_ITEMS = 64;
export const MAX_TEXT_LENGTH = 16000;
export const MAX_FAILURE_MESSAGE_LENGTH = 2048;
export const MAX_TOOL_NAME_LENGTH = 128;
export const MAX_MEDIA_DESCRIPTION_LENGTH = 512;
export const MAX_UNKNOWN_KIND_LENGTH = 128;
export const MIN_FAILURE_EXIT_CODE = -2147483648;
export const MAX_FAILURE_EXIT_CODE = 2147483647;

/** Bounds count Unicode code points, not UTF-16 units. */
function boundedString(min: number, max: number) {
  return z.string().refine((value) => {
    const length = Array.from(value).length;
    return length >= min && length <= max;
  }, "String length out of bounds");
}

/** A discriminator this build does not know, kept whole and never interpreted. */
export type UnknownVariant = {
  kind: "unknown";
  originalKind: string;
  raw: Record<string, unknown>;
};
const tagSchema = z.looseObject({
  kind: boundedString(1, MAX_UNKNOWN_KIND_LENGTH),
});
/** A malformed known variant rejects; only an unknown kind becomes opaque. */
function openUnion<T>(
  variants: Record<string, z.ZodType<T>>,
): z.ZodType<T | UnknownVariant> {
  return z.unknown().transform((raw, ctx): T | UnknownVariant => {
    const tag = tagSchema.safeParse(raw);
    if (!tag.success) {
      ctx.addIssue({ code: "custom", message: "Expected an object with kind" });
      return z.NEVER;
    }
    const decoder = Object.hasOwn(variants, tag.data.kind)
      ? variants[tag.data.kind]
      : undefined;
    if (!decoder)
      return {
        kind: "unknown",
        originalKind: tag.data.kind,
        raw: structuredClone(tag.data),
      };
    const decoded = decoder.safeParse(raw);
    if (!decoded.success) {
      ctx.addIssue({
        code: "custom",
        message: `Malformed known variant: ${tag.data.kind}`,
      });
      return z.NEVER;
    }
    return decoded.data;
  });
}

export const IdSchema = boundedString(1, MAX_ID_LENGTH);
export const TimestampSchema = boundedString(24, 24).regex(
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
);
export const ActivityStateSchema = z.enum([
  "idle",
  "working",
  "waiting",
  "unknown",
]);
export type ActivityState = z.infer<typeof ActivityStateSchema>;

export const TextContentSchema = z.object({
  kind: z.literal("text"),
  format: z.enum(["plain", "markdown"]),
  text: boundedString(0, MAX_TEXT_LENGTH),
});
export const ActivityContentSchema = z.object({
  kind: z.literal("activity"),
  summary: boundedString(1, 512),
  toolCount: z.number().int().min(0).max(1000000),
  failedToolCount: z.number().int().min(0).max(1000000),
});
export const FailureContentSchema = z.object({
  kind: z.literal("failure"),
  toolName: boundedString(1, MAX_TOOL_NAME_LENGTH),
  message: boundedString(1, MAX_FAILURE_MESSAGE_LENGTH),
  exitCode: z
    .number()
    .int()
    .min(MIN_FAILURE_EXIT_CODE)
    .max(MAX_FAILURE_EXIT_CODE)
    .nullable(),
});
export const MediaContentSchema = z.object({
  kind: z.literal("media"),
  mediaId: IdSchema,
  description: boundedString(0, MAX_MEDIA_DESCRIPTION_LENGTH),
  availability: z.enum(["available", "unavailable"]),
});
type KnownContent =
  | z.infer<typeof TextContentSchema>
  | z.infer<typeof ActivityContentSchema>
  | z.infer<typeof FailureContentSchema>
  | z.infer<typeof MediaContentSchema>;
export type Content = KnownContent | UnknownVariant;
export const ContentSchema = openUnion<KnownContent>({
  text: TextContentSchema,
  activity: ActivityContentSchema,
  failure: FailureContentSchema,
  media: MediaContentSchema,
});

const ConversationMessageSchema = z.object({
  id: IdSchema,
  role: z.enum(["user", "agent"]),
  createdAt: TimestampSchema.nullable(),
  state: z.enum(["complete", "growing", "interrupted"]),
  truncated: z.boolean(),
  content: z.array(ContentSchema).min(1).max(MAX_MESSAGE_CONTENT_ITEMS),
});
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;

const QuestionRequestSchema = z.object({
  kind: z.literal("question"),
  id: IdSchema,
  prompt: boundedString(1, 2048),
  options: z.array(boundedString(1, 512)).max(20),
  canAnswer: z.literal(false),
});
type QuestionRequest = z.infer<typeof QuestionRequestSchema>;
export type PendingRequest = QuestionRequest | UnknownVariant;
export const PendingRequestSchema = openUnion<QuestionRequest>({
  question: QuestionRequestSchema,
});

export const KnowledgeSchema = z.enum(["yes", "no", "unknown"]);
export type Knowledge = z.infer<typeof KnowledgeSchema>;
const HistoryLimitSchema = z.enum([
  "maxMessages",
  "compactionScope",
  "bytes",
  "unavailable",
  "records",
]);
export type HistoryLimit = z.infer<typeof HistoryLimitSchema>;

const ConversationSchema = z.object({
  kind: z.literal("conversation"),
  sessionId: IdSchema,
  activity: ActivityStateSchema,
  messages: z.array(ConversationMessageSchema).max(100),
  pendingRequests: z.array(PendingRequestSchema).max(16),
  coverage: z.object({
    scope: z.literal("recentCompactions"),
    compactions: z.number().int().min(1).max(20),
    maxMessages: z.number().int().min(1).max(100),
    returnedMessages: z.number().int().min(0).max(100),
    earlierInScope: z.boolean(),
    earlierOutsideScope: KnowledgeSchema,
    completeForRequest: z.boolean(),
    limitedBy: z.array(HistoryLimitSchema).max(5),
    anchorMessageId: IdSchema.nullable(),
  }),
});
export type Conversation = z.infer<typeof ConversationSchema>;

const ApiErrorSchema = z.object({
  kind: z.literal("error"),
  code: z.enum([
    "unavailable",
    "notFound",
    "anchorUnavailable",
    "invalidRequest",
  ]),
  message: boundedString(1, 2048),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/** Envelope marker from the retired preview wire; it counts toward the byte limit. */
export const SNAPSHOT_REVISION = "simple-client-spike-1";
export const SnapshotEnvelopeSchema = z.object({
  apiRevision: z.literal(SNAPSHOT_REVISION),
  subscriptionId: IdSchema,
  sequence: z.number().int().min(0).max(2147483647),
  view: openUnion<Conversation | ApiError>({
    conversation: ConversationSchema,
    error: ApiErrorSchema,
  }),
});
export type SnapshotEnvelope = z.infer<typeof SnapshotEnvelopeSchema>;

export const ConversationQuerySchema = z.object({
  sessionId: IdSchema,
  maxMessages: z.number().int().min(1).max(100),
  anchorMessageId: IdSchema.nullable(),
});
export type ConversationQuery = z.infer<typeof ConversationQuerySchema>;
