import { DEFAULT_PROVIDER, type UrlProjectId } from "@yep-anywhere/shared";
import { contextSummaryTitle } from "../sessions/injected-context-title.js";
import type { SessionSummary } from "../supervisor/types.js";
import type {
  CachedSessionSummary,
  SessionIndexState,
} from "./session-index-types.js";
import type { SessionIndexListOptions } from "./types.js";

export function buildSummariesFromIndex(
  index: SessionIndexState,
  projectId: UrlProjectId,
  options?: SessionIndexListOptions,
): SessionSummary[] {
  const summaries: SessionSummary[] = [];
  const activeAfterMs = options?.activeAfterMs;

  for (const [sessionId, cached] of Object.entries(index.sessions)) {
    if (cached.isEmpty) continue;
    if (
      activeAfterMs !== undefined &&
      Date.parse(cached.updatedAt) < activeAfterMs
    ) {
      continue;
    }
    summaries.push(toSessionSummary(sessionId, cached, projectId));
  }

  summaries.sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );

  return summaries;
}

export function toSessionSummary(
  sessionId: string,
  cached: CachedSessionSummary,
  projectId: UrlProjectId,
): SessionSummary {
  return {
    id: sessionId,
    projectId,
    ...contextSummaryTitle(cached),
    createdAt: cached.createdAt,
    updatedAt: cached.updatedAt,
    messageCount: cached.messageCount,
    ownership: { owner: "none" },
    contextUsage: cached.contextUsage,
    provider: cached.provider ?? DEFAULT_PROVIDER,
    model: cached.model,
    parentSessionId: cached.parentSessionId,
    parentSessionKind: cached.parentSessionKind,
    forkedFromSessionId: cached.forkedFromSessionId,
    lastAgentText: cached.lastAgentText,
    asyncQuestions: cached.asyncQuestions,
  };
}

export function toCachedSummary(
  summary: SessionSummary,
  mtime: number,
  size: number,
): CachedSessionSummary {
  return {
    title: summary.title,
    fullTitle: summary.fullTitle,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messageCount: summary.messageCount,
    contextUsage: summary.contextUsage,
    indexedBytes: size,
    fileMtime: mtime,
    provider: summary.provider,
    model: summary.model,
    parentSessionId: summary.parentSessionId,
    parentSessionKind: summary.parentSessionKind,
    forkedFromSessionId: summary.forkedFromSessionId,
    lastAgentText: summary.lastAgentText,
    asyncQuestions: summary.asyncQuestions,
  };
}

export function toEmptyCachedSummary(
  mtime: number,
  size: number,
): CachedSessionSummary {
  const now = new Date().toISOString();
  return {
    title: null,
    fullTitle: null,
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    indexedBytes: size,
    fileMtime: mtime,
    isEmpty: true,
    provider: DEFAULT_PROVIDER,
  };
}
