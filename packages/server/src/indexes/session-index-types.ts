import type { ProviderName } from "@yep-anywhere/shared";
import type { SessionSummary } from "../supervisor/types.js";

export interface CachedSessionSummary {
  title: string | null;
  fullTitle: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  contextUsage?: { inputTokens: number; percentage: number };
  /** File size in bytes at time of indexing */
  indexedBytes: number;
  /** File mtime in milliseconds since epoch at time of indexing */
  fileMtime: number;
  /** True if session has no user/assistant messages (metadata-only file) */
  isEmpty?: boolean;
  /** AI provider for this session */
  provider: ProviderName;
  /** Model used for this session (e.g. "gpt-6-sol") */
  model?: string;
  /** Interactive Mother session for a YA-owned `/btw` aside. */
  parentSessionId?: string;
  parentSessionKind?: "btw-aside";
  /** Source session whose provider transcript was cloned or forked. */
  forkedFromSessionId?: string;
  /** Capped excerpt of the most recent visible agent turn or provider recap. */
  lastAgentText?: string;
  asyncQuestions?: SessionSummary["asyncQuestions"];
}

export interface SessionIndexState {
  version: 5;
  projectId: string;
  sessions: Record<string, CachedSessionSummary>;
}
