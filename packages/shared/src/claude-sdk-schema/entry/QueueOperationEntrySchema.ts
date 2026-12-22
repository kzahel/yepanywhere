import { z } from "zod";
import { DocumentContentSchema } from "../content/DocumentContentSchema.js";
import { ImageContentSchema } from "../content/ImageContentSchema.js";
import { TextContentSchema } from "../content/TextContentSchema.js";
import { ToolResultContentSchema } from "../content/ToolResultContentSchema.js";

const QueueOperationContentSchema = z.union([
  z.string(),
  z.array(
    z.union([
      z.string(),
      TextContentSchema,
      ToolResultContentSchema,
      ImageContentSchema,
      DocumentContentSchema,
    ]),
  ),
]);

export const QueueOperationEntrySchema = z.union([
  z.object({
    type: z.literal("queue-operation"),
    operation: z.literal("enqueue"),
    content: QueueOperationContentSchema.optional(),
    sessionId: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("queue-operation"),
    operation: z.literal("dequeue"),
    sessionId: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("queue-operation"),
    operation: z.literal("remove"),
    commandUuid: z.string().optional(),
    deliveryId: z.string().optional(),
    reason: z.string().optional(),
    content: QueueOperationContentSchema.optional(),
    sessionId: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("queue-operation"),
    operation: z.literal("popAll"),
    content: QueueOperationContentSchema.optional(),
    sessionId: z.string(),
    timestamp: z.string().datetime(),
  }),
]);

export type QueueOperationEntry = z.infer<typeof QueueOperationEntrySchema>;
