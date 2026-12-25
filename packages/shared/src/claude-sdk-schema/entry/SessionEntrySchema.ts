import { z } from "zod";
import { AttachmentEntrySchema } from "./AttachmentEntrySchema.js";
import {
  type AssistantEntry,
  AssistantEntrySchema,
} from "./AssistantEntrySchema.js";
import { FileHistorySnapshotEntrySchema } from "./FileHistorySnapshotEntrySchema.js";
import { MetadataEntrySchema } from "./MetadataEntrySchema.js";
import { ProgressEntrySchema } from "./ProgressEntrySchema.js";
import { QueueOperationEntrySchema } from "./QueueOperationEntrySchema.js";
import { SummaryEntrySchema } from "./SummaryEntrySchema.js";
import { type SystemEntry, SystemEntrySchema } from "./SystemEntrySchema.js";
import { type UserEntry, UserEntrySchema } from "./UserEntrySchema.js";

export const SessionEntrySchema = z.union([
  UserEntrySchema,
  AssistantEntrySchema,
  AttachmentEntrySchema,
  ProgressEntrySchema,
  SummaryEntrySchema,
  SystemEntrySchema,
  FileHistorySnapshotEntrySchema,
  QueueOperationEntrySchema,
  MetadataEntrySchema,
]);

export type SessionEntry = z.infer<typeof SessionEntrySchema>;
export type SidechainEntry = UserEntry | AssistantEntry | SystemEntry;

// Aliases for clarity when working with Claude-specific session data
export type ClaudeSessionEntry = SessionEntry;
export type ClaudeSidechainEntry = SidechainEntry;
