import type { stat } from "node:fs/promises";
import {
  type CodexSessionEntry,
  type CodexSessionMetaEntry,
  type CodexTurnContextEntry,
  parseCodexSessionEntry,
  truncateSessionTitle,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionSummary } from "../supervisor/types.js";
import { getCodexRolloutActivityTimeMs } from "../utils/codexRolloutFiles.js";
import { iterateJsonlLines } from "../utils/jsonl.js";
import { getCodexAsyncAgentMessageItem } from "./codex-agent-message-item.js";
import {
  type CodexSummaryContextCandidate,
  codexContextUsageFromCandidate,
  extractCodexContextUsage,
} from "./codex-context-usage.js";
import type { CodexSummaryStreamMetrics } from "./codex-read-metrics.js";
import {
  type CodexLineageReadMetrics,
  type CodexRolloutLineage,
  iterateCodexRolloutLineageEntries,
} from "./codex-rollout-lineage.js";
import type { CodexCompactWindowSnapshot } from "./codex-rollout-window.js";
import {
  buildCodexUserTurnProvenance,
  type CodexUserResponseEntry,
  codexUserMessageEventText,
  codexUserResponseText,
  countCodexUserTurns,
  findFirstCodexUserTurn,
  isCodexContextualUserResponse,
  isCodexUserMessageEventEntry,
  isCodexUserResponseEntry,
} from "./codex-user-turn-provenance.js";
import type { SessionSummaryReadMode } from "./types.js";

const CODEX_HEAD_SUMMARY_MAX_LINES = 200;
const CODEX_HEAD_SUMMARY_MAX_BYTES = 1024 * 1024;
const CODEX_FULL_SUMMARY_CACHE_MAX_ENTRIES = 256;

interface CodexFullSummaryCacheEntry {
  promise: Promise<SessionSummary | null>;
  lastAccessedAt: number;
}

const codexFullSummaryCache = new Map<string, CodexFullSummaryCacheEntry>();

function getCodexFullSummaryCacheKey(
  filePath: string,
  stats: Awaited<ReturnType<typeof stat>>,
): string {
  return `${filePath}\0${Number(stats.mtimeMs)}\0${Number(stats.size)}`;
}

export function cloneSessionSummary(
  summary: SessionSummary | null,
): SessionSummary | null {
  if (!summary) return null;
  return {
    ...summary,
    ownership: { ...summary.ownership },
    ...(summary.contextUsage
      ? { contextUsage: { ...summary.contextUsage } }
      : {}),
  };
}

function trimCodexFullSummaryCache(): void {
  if (codexFullSummaryCache.size <= CODEX_FULL_SUMMARY_CACHE_MAX_ENTRIES) {
    return;
  }

  const entriesToDelete = Array.from(codexFullSummaryCache.entries())
    .sort((left, right) => left[1].lastAccessedAt - right[1].lastAccessedAt)
    .slice(
      0,
      codexFullSummaryCache.size - CODEX_FULL_SUMMARY_CACHE_MAX_ENTRIES,
    );
  for (const [cacheKey] of entriesToDelete) {
    codexFullSummaryCache.delete(cacheKey);
  }
}

export async function getCoalescedFullSessionSummary(
  filePath: string,
  stats: Awaited<ReturnType<typeof stat>>,
  parse: () => Promise<SessionSummary | null>,
): Promise<SessionSummary | null> {
  const cacheKey = getCodexFullSummaryCacheKey(filePath, stats);
  const cached = codexFullSummaryCache.get(cacheKey);
  if (cached) {
    cached.lastAccessedAt = Date.now();
    return cloneSessionSummary(await cached.promise);
  }

  const promise = parse();
  codexFullSummaryCache.set(cacheKey, {
    promise,
    lastAccessedAt: Date.now(),
  });
  trimCodexFullSummaryCache();

  try {
    return cloneSessionSummary(await promise);
  } catch (error) {
    if (codexFullSummaryCache.get(cacheKey)?.promise === promise) {
      codexFullSummaryCache.delete(cacheKey);
    }
    throw error;
  }
}

interface CodexSummaryTitleCandidate {
  title: string | null;
  fullTitle: string | null;
}

interface CodexSummaryState {
  metaEntry?: CodexSessionMetaEntry;
  firstTurnContext?: CodexTurnContextEntry;
  latestTurnContext?: CodexTurnContextEntry;
  firstEventUserTitle?: CodexSummaryTitleCandidate;
  firstLegacyResponseUserTitle?: CodexSummaryTitleCandidate;
  pendingResponseUser?: CodexUserResponseEntry;
  eventUserMessageCount: number;
  legacyResponseUserCount: number;
  assistantMessageCount: number;
  model?: string;
  contextCandidate?: CodexSummaryContextCandidate;
}

export interface CodexSummaryStreamRead {
  state: CodexSummaryState;
  lineCount: number;
  parsedEntries: number;
  dedupedEntries: number;
  skippedDuplicateEntries: number;
  maxLineLength: number;
  parseMs: number;
  readMode: SessionSummaryReadMode;
  stoppedEarly: boolean;
  stopReason: CodexSummaryStreamMetrics["stopReason"];
}

/** Fold a rollout into summary state; a `head` read stops early or at a budget. */
export async function readCodexSummaryStream(
  filePath: string,
  readMode: SessionSummaryReadMode,
  resolveLineage: () => Promise<CodexRolloutLineage>,
): Promise<CodexSummaryStreamRead> {
  const state: CodexSummaryState = {
    eventUserMessageCount: 0,
    legacyResponseUserCount: 0,
    assistantMessageCount: 0,
  };
  let lineCount = 0;
  let parsedEntries = 0;
  let dedupedEntries = 0;
  const skippedDuplicateEntries = 0;
  let maxLineLength = 0;
  let bytesRead = 0;
  let stoppedEarly = false;
  let stopReason: CodexSummaryStreamMetrics["stopReason"] = "eof";

  const parseStartedAt = Date.now();
  const headBudgetStopReason = (): Exclude<
    CodexSummaryStreamMetrics["stopReason"],
    "eof"
  > | null => {
    if (readMode !== "head") return null;
    if (lineCount >= CODEX_HEAD_SUMMARY_MAX_LINES) {
      return "line_budget";
    }
    if (bytesRead >= CODEX_HEAD_SUMMARY_MAX_BYTES) {
      return "byte_budget";
    }
    return null;
  };
  const stopEarly = (
    reason: Exclude<CodexSummaryStreamMetrics["stopReason"], "eof">,
  ) => {
    stoppedEarly = true;
    stopReason = reason;
  };

  const applyParsedEntry = (entry: CodexSessionEntry): boolean => {
    parsedEntries += 1;
    dedupedEntries += 1;
    applySummaryEntry(state, entry);
    if (readMode === "head" && hasHeadSummary(state)) {
      stopEarly("head_complete");
      return true;
    }
    const budgetReason = headBudgetStopReason();
    if (budgetReason) {
      stopEarly(budgetReason);
      return true;
    }
    return false;
  };

  const lineage = await resolveLineage();
  if (lineage.referenceBacked) {
    const lineageMetrics: CodexLineageReadMetrics = {
      lineCount: 0,
      parsedEntries: 0,
      maxLineLength: 0,
      parseMs: 0,
      bytesRead: 0,
    };
    for await (const entry of iterateCodexRolloutLineageEntries(
      lineage,
      lineageMetrics,
    )) {
      lineCount = lineageMetrics.lineCount;
      maxLineLength = lineageMetrics.maxLineLength;
      bytesRead = lineageMetrics.bytesRead;
      if (applyParsedEntry(entry)) break;
    }
    lineCount = lineageMetrics.lineCount;
    maxLineLength = lineageMetrics.maxLineLength;
    bytesRead = lineageMetrics.bytesRead;
  } else {
    for await (const line of iterateJsonlLines(filePath)) {
      lineCount += 1;
      maxLineLength = Math.max(maxLineLength, line.length);
      bytesRead += Buffer.byteLength(line) + 1;
      const trimmed = line.trim();
      if (!trimmed) {
        const budgetReason = headBudgetStopReason();
        if (budgetReason) {
          stopEarly(budgetReason);
          break;
        }
        continue;
      }

      const entry = parseCodexSessionEntry(trimmed);
      if (!entry) {
        const budgetReason = headBudgetStopReason();
        if (budgetReason) {
          stopEarly(budgetReason);
          break;
        }
        continue;
      }

      if (applyParsedEntry(entry)) break;
    }
  }
  const parseMs = Date.now() - parseStartedAt;

  const read = {
    state,
    lineCount,
    parsedEntries,
    dedupedEntries,
    skippedDuplicateEntries,
    maxLineLength,
    parseMs,
    readMode,
    stoppedEarly,
    stopReason,
  };
  return read;
}

function hasHeadSummary(state: CodexSummaryState): boolean {
  return !!state.metaEntry && state.eventUserMessageCount > 0;
}

function applySummaryEntry(
  state: CodexSummaryState,
  entry: CodexSessionEntry,
): void {
  const precedingResponseUser = state.pendingResponseUser;
  state.pendingResponseUser = undefined;

  if (entry.type === "session_meta") {
    state.metaEntry ??= entry;
    return;
  }

  if (entry.type === "turn_context") {
    state.firstTurnContext ??= entry;
    state.latestTurnContext = entry;
    if (entry.payload.model) {
      state.model = entry.payload.model;
    }
    return;
  }

  if (entry.type === "event_msg") {
    if (isCodexUserMessageEventEntry(entry)) {
      state.eventUserMessageCount += 1;
      if (!state.firstEventUserTitle) {
        const fullTitle =
          codexUserMessageEventText(entry) ||
          (precedingResponseUser
            ? codexUserResponseText(precedingResponseUser.payload)
            : "");
        if (fullTitle) {
          state.firstEventUserTitle = {
            title: truncateSessionTitle(fullTitle) || null,
            fullTitle,
          };
        }
      }
      return;
    }

    if (getCodexAsyncAgentMessageItem(entry)) {
      state.assistantMessageCount += 1;
      return;
    }

    if (entry.payload.type === "token_count") {
      const info = entry.payload.info;
      const usage = info?.last_token_usage ?? info?.total_token_usage;
      const inputTokens = usage?.input_tokens ?? 0;
      if (inputTokens > 0) {
        state.contextCandidate = {
          inputTokens,
          ...(info?.model_context_window && info.model_context_window > 0
            ? { contextWindow: info.model_context_window }
            : {}),
        };
      }
    }
    return;
  }

  if (entry.type !== "response_item") {
    return;
  }

  const payload = entry.payload;
  if (payload.type !== "message") {
    return;
  }

  if (payload.role === "assistant") {
    state.assistantMessageCount += 1;
    return;
  }

  if (!isCodexUserResponseEntry(entry)) {
    return;
  }

  state.pendingResponseUser = entry;
  if (isCodexContextualUserResponse(payload)) {
    return;
  }

  state.legacyResponseUserCount += 1;
  if (state.firstLegacyResponseUserTitle) {
    return;
  }
  const fullTitle = codexUserResponseText(payload);
  if (fullTitle) {
    state.firstLegacyResponseUserTitle = {
      title: truncateSessionTitle(fullTitle) || null,
      fullTitle,
    };
  }
}

export function buildSessionSummaryFromState(
  sessionId: string,
  projectId: UrlProjectId,
  filePath: string,
  stats: Awaited<ReturnType<typeof stat>>,
  state: CodexSummaryState,
): SessionSummary | null {
  const metaEntry = state.metaEntry;
  if (!metaEntry) return null;

  const userMessageCount =
    state.eventUserMessageCount > 0
      ? state.eventUserMessageCount
      : state.legacyResponseUserCount;
  const messageCount = state.assistantMessageCount + userMessageCount;
  if (messageCount === 0) return null;

  const model = state.model;
  const provider = determineProvider(metaEntry, model);
  const contextUsage = codexContextUsageFromCandidate(
    state.contextCandidate,
    model,
    provider,
  );
  const title = (state.eventUserMessageCount > 0
    ? state.firstEventUserTitle
    : state.firstLegacyResponseUserTitle) ?? {
    title: null,
    fullTitle: null,
  };
  const forkedFromSessionId =
    typeof metaEntry.payload.forked_from_id === "string"
      ? metaEntry.payload.forked_from_id
      : undefined;

  return {
    id: sessionId,
    projectId,
    title: title.title,
    fullTitle: title.fullTitle,
    createdAt: metaEntry.payload.timestamp,
    updatedAt: new Date(
      getCodexRolloutActivityTimeMs(filePath, stats),
    ).toISOString(),
    messageCount,
    ownership: { owner: "none" },
    contextUsage,
    provider,
    model,
    forkedFromSessionId,
    originator: metaEntry.payload.originator,
    cliVersion: metaEntry.payload.cli_version,
    source: codexSessionSourceLabel(metaEntry.payload.source),
    approvalPolicy: state.firstTurnContext?.payload.approval_policy,
    sandboxPolicy: state.firstTurnContext?.payload.sandbox_policy
      ? {
          type: state.firstTurnContext.payload.sandbox_policy.type,
          networkAccess:
            state.firstTurnContext.payload.sandbox_policy.network_access,
          excludeTmpdirEnvVar:
            state.firstTurnContext.payload.sandbox_policy
              .exclude_tmpdir_env_var,
          excludeSlashTmp:
            state.firstTurnContext.payload.sandbox_policy.exclude_slash_tmp,
        }
      : undefined,
  };
}

export async function buildSessionSummaryFromEntries(
  sessionId: string,
  projectId: UrlProjectId,
  entries: CodexSessionEntry[],
  transcriptSnapshotUpdatedAt: string,
): Promise<SessionSummary | null> {
  if (entries.length === 0) return null;

  const metaEntry = entries.find((e) => e.type === "session_meta") as
    | CodexSessionMetaEntry
    | undefined;
  if (!metaEntry) return null;

  const { title, fullTitle } = extractTitle(entries);
  const messageCount = countMessages(entries);
  const model = extractModel(entries);
  const provider = determineProvider(metaEntry, model);
  const turnContext = extractTurnContext(entries);
  const contextUsage = extractCodexContextUsage(entries, model, provider);
  const forkedFromSessionId =
    typeof metaEntry.payload.forked_from_id === "string"
      ? metaEntry.payload.forked_from_id
      : undefined;

  if (messageCount === 0) return null;

  return {
    id: sessionId,
    projectId,
    title,
    fullTitle,
    createdAt: metaEntry.payload.timestamp,
    updatedAt: transcriptSnapshotUpdatedAt,
    messageCount,
    ownership: { owner: "none" },
    contextUsage,
    provider,
    model,
    forkedFromSessionId,
    originator: metaEntry.payload.originator,
    cliVersion: metaEntry.payload.cli_version,
    source: codexSessionSourceLabel(metaEntry.payload.source),
    approvalPolicy: turnContext?.payload.approval_policy,
    sandboxPolicy: turnContext?.payload.sandbox_policy
      ? {
          type: turnContext.payload.sandbox_policy.type,
          networkAccess: turnContext.payload.sandbox_policy.network_access,
          excludeTmpdirEnvVar:
            turnContext.payload.sandbox_policy.exclude_tmpdir_env_var,
          excludeSlashTmp: turnContext.payload.sandbox_policy.exclude_slash_tmp,
        }
      : undefined,
  };
}

/**
 * A compact-tail response pairs an indexed summary with entries read from
 * the live file, so the index may predate recent appends. Re-derive the
 * fields the tail window itself carries; head-derived fields (title,
 * creation, originator, provider) cannot change under append. An older page
 * is not the session's current state, so it refreshes nothing.
 *
 * `messageCount` still reflects only what was indexed and therefore lags a
 * session that is still being written. It feeds session-list ordering and
 * the empty-session check, neither of which depends on an exact count.
 */
export function refreshTailDerivedSummary(
  summary: SessionSummary | null,
  window: CodexCompactWindowSnapshot,
): SessionSummary | null {
  if (!summary || window.kind !== "compact-tail") return summary;

  const provider = summary.provider === "codex-oss" ? "codex-oss" : "codex";
  const model = extractModel(window.entries) ?? summary.model;
  const contextUsage =
    extractCodexContextUsage(window.entries, model, provider) ??
    summary.contextUsage;
  return {
    ...summary,
    updatedAt: window.transcriptSnapshotUpdatedAt,
    ...(model !== undefined ? { model } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  };
}

/**
 * Extract title from entries (first user message).
 */
export function extractTitle(entries: CodexSessionEntry[]): {
  title: string | null;
  fullTitle: string | null;
} {
  const firstTurn = findFirstCodexUserTurn(entries);
  if (!firstTurn) {
    return { title: null, fullTitle: null };
  }
  return {
    title: truncateSessionTitle(firstTurn.text) || null,
    fullTitle: firstTurn.text,
  };
}

/**
 * Count user/assistant messages in entries.
 *
 * Matches the logic in convertEntriesToMessages - we count user_message
 * events and response_item messages. Async completed agent items are
 * standalone rows; ordinary agent events are streaming duplicates.
 */
export function countMessages(entries: CodexSessionEntry[]): number {
  const provenance = buildCodexUserTurnProvenance(entries);
  const assistantCount = entries.reduce(
    (count, entry) =>
      (entry.type === "response_item" &&
        entry.payload.type === "message" &&
        entry.payload.role === "assistant") ||
      getCodexAsyncAgentMessageItem(entry) !== null
        ? count + 1
        : count,
    0,
  );
  return assistantCount + countCodexUserTurns(entries, provenance);
}

/**
 * Extract the model from turn_context entries.
 */
function extractModel(entries: CodexSessionEntry[]): string | undefined {
  // Last turn_context with a model: per-turn context tracks the model the
  // session is currently using, which can change mid-transcript.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "turn_context" && entry.payload.model) {
      return entry.payload.model;
    }
  }
  return undefined;
}

/**
 * Extract the first turn_context entry, which captures session launch policy.
 */
function extractTurnContext(
  entries: CodexSessionEntry[],
): CodexTurnContextEntry | undefined {
  for (const entry of entries) {
    if (entry.type === "turn_context") {
      return entry;
    }
  }
  return undefined;
}

/**
 * Determine provider based on session metadata or model.
 */
function determineProvider(
  metaEntry: CodexSessionMetaEntry,
  model?: string,
): "codex" | "codex-oss" {
  // Check explicit provider field if available
  if (metaEntry.payload.model_provider) {
    const provider = metaEntry.payload.model_provider.toLowerCase();
    if (
      ["ollama", "lmstudio", "local"].includes(provider) ||
      provider.startsWith("ya_")
    ) {
      return "codex-oss";
    }
    if (provider === "openai" || provider === "azure") {
      return "codex";
    }
  }

  // fallback: check model name for known local models if provider not set
  if (model) {
    const lowerModel = model.toLowerCase();
    // Heuristic: models starting with "gpt-" or "o1-" are usually OpenAI
    if (lowerModel.startsWith("gpt-") || lowerModel.startsWith("o1-")) {
      return "codex";
    }
    // Heuristic: other models often implying local usage (llama, mistral, qwen, etc)
    // or if we just default to everything else being oss?
    // For safety, let's just stick to specific local keywords for now to avoid false positives.
    if (
      lowerModel.includes("llama") ||
      lowerModel.includes("mistral") ||
      lowerModel.includes("qwen") ||
      lowerModel.includes("gemma") ||
      lowerModel.includes("deepseek") ||
      lowerModel.includes("phi")
    ) {
      return "codex-oss";
    }
  }

  // Default to codex if we can't be sure
  return "codex";
}

/**
 * Helper to determine provider from a list of entries.
 */
export function determineProviderFromEntries(
  entries: CodexSessionEntry[],
): "codex" | "codex-oss" {
  const metaEntry = entries.find((e) => e.type === "session_meta") as
    | CodexSessionMetaEntry
    | undefined;

  if (!metaEntry) return "codex";

  const model = extractModel(entries);
  return determineProvider(metaEntry, model);
}

function codexSessionSourceLabel(source: unknown): string | undefined {
  if (typeof source === "string") {
    const trimmed = source.trim();
    return trimmed || undefined;
  }

  if (isRecord(source) && isRecord(source.subagent)) {
    return "subagent";
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
