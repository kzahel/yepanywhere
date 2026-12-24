import {
  CODEX_TOOL_CORRELATION_FIELD,
  getCodexToolCorrelation,
  unwrapCodexCommandExecutionShell,
  type CodexToolCorrelationMetadata,
} from "@yep-anywhere/shared";
import type { Message } from "../types";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import {
  isBodyTrimmed,
  mayBeTrimmedInput,
} from "@yep-anywhere/shared/transcript/trimmedBody";
import { getMessageContent, mergeMessage } from "./mergeMessages";
import { wasLoadedTrimmed } from "./sessionDetail/trimmedBodyMerge";

// A durable tool call is written near its live nested-tool or plan-update
// event. Keep this window deliberately narrow and require exact normalized
// input plus the same provider turn; the timestamp is only used to pair
// repeated identical calls one-to-one.
const CODEX_TOOL_CORRELATION_WINDOW_MS = 10_000;

/**
 * The server stamps a live call when it handles the event, so a live time can
 * be this much later than the saved one of the same run.
 */
const LIVE_STAMP_LAG_MS = 1_000;

/** Ends this close are one moment. A native capture had them 1 ms apart. */
const SAME_END_MS = 50;

/** What a call ran, in a form its live and its saved copy share. */
interface ToolSemantics {
  name: string;
  input: unknown;
  displayActions?: unknown;
}

interface ToolUseCandidate {
  semantics: ToolSemantics;
  fingerprint: string;
  /** Set when the input itself was trimmed, so only what is left can match. */
  inputTrimmed: boolean;
  metadata: CodexToolCorrelationMetadata;
  timestampMs: number;
  toolUseId: string;
}

function isDurableOrigin(
  origin: CodexToolCorrelationMetadata["origin"],
): boolean {
  return origin === "custom_tool_call" || origin === "function_call";
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right),
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return String(value);
}

function getToolBlock(
  message: Message,
  type: "tool_use" | "tool_result",
): Record<string, unknown> | null {
  const content = getMessageContent(message);
  if (!Array.isArray(content)) return null;
  const block = content.find(
    (item) =>
      !!item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === type,
  );
  return block && typeof block === "object"
    ? (block as Record<string, unknown>)
    : null;
}

const BASH_CORRELATION_INPUTS = new Set([
  "command",
  "cmd",
  "cwd",
  "workdir",
  "yield_time_ms",
  "max_output_tokens",
]);

/**
 * What a call was given. The server adds project path links to either copy for
 * display, so they say nothing about what it ran.
 */
function getCallInput(block: Record<string, unknown>): unknown {
  const { input } = block;
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const { _projectPathLinks: _links, ...given } = input as Record<
    string,
    unknown
  >;
  return given;
}

function getBashSemantics(
  block: Record<string, unknown>,
  origin: CodexToolCorrelationMetadata["origin"],
): ToolSemantics | null {
  const input = getCallInput(block);
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !BASH_CORRELATION_INPUTS.has(key)))
    return null;
  const command = fields.command ?? fields.cmd,
    cwd = fields.cwd ?? fields.workdir;
  if (typeof command !== "string" || typeof cwd !== "string" || !cwd)
    return null;
  if (
    (fields.cmd !== undefined && fields.cmd !== command) ||
    (fields.command !== undefined && fields.command !== command) ||
    (fields.cwd !== undefined && fields.cwd !== cwd) ||
    (fields.workdir !== undefined && fields.workdir !== cwd)
  )
    return null;
  for (const key of ["yield_time_ms", "max_output_tokens"])
    if (
      fields[key] !== undefined &&
      (!Number.isInteger(fields[key]) || (fields[key] as number) < 0)
    )
      return null;
  // Only the live native item carries the provider-added shell wrapper.
  // Preserve an explicit shell invocation in the durable user command.
  const normalized =
    origin === "command_execution"
      ? (unwrapCodexCommandExecutionShell(command) ?? command)
      : command;
  return {
    name: "Bash",
    input: { command: normalized, cwd },
    displayActions: block._displayActions,
  };
}

function getToolSemantics(
  block: Record<string, unknown>,
  origin: CodexToolCorrelationMetadata["origin"],
): ToolSemantics | null {
  if (typeof block.name !== "string") return null;
  if (block.name === "Bash") {
    const semantics = getBashSemantics(block, origin);
    if (semantics) return semantics;
  }
  if (block.name === "ViewImage") {
    const input = block.input;
    if (!input || typeof input !== "object" || Array.isArray(input))
      return null;
    const path = (input as { path?: unknown }).path;
    if (typeof path !== "string") return null;
    // Codex's live imageView omits outer-only view options such as detail.
    return { name: block.name, input: { path } };
  }
  return {
    name: block.name,
    input: getCallInput(block),
    displayActions: block._displayActions,
  };
}

function getFingerprint({ name, input, displayActions }: ToolSemantics) {
  return `${name}:${stableStringify(input)}:${stableStringify(displayActions)}`;
}

function ranTheSame(durable: ToolUseCandidate, live: ToolUseCandidate) {
  if (!durable.inputTrimmed) return durable.fingerprint === live.fingerprint;
  const [kept, full] = [durable.semantics, live.semantics];
  return (
    kept.name === full.name &&
    stableStringify(kept.displayActions) ===
      stableStringify(full.displayActions) &&
    mayBeTrimmedInput(kept.input, full.input)
  );
}

function getTimestampMs(
  message: Message,
  metadata: CodexToolCorrelationMetadata,
): number | null {
  const timestamp = metadata.startedAt ?? message.timestamp;
  if (typeof timestamp !== "string") return null;
  const timestampMs = Date.parse(timestamp);
  return Number.isFinite(timestampMs) ? timestampMs : null;
}

function collectToolUseCandidates(messages: Message[]): {
  candidates: ToolUseCandidate[];
  /**
   * Calls loaded trimmed. They ended long before their window was read, so a
   * live call that looks the same is normally another run.
   */
  settledCallIds: Set<unknown>;
  /** When each finished call ended, by tool ID. */
  resultTimes: Map<unknown, number>;
} {
  const candidates: ToolUseCandidate[] = [];
  const settledCallIds = new Set<unknown>();
  const resultTimes = new Map<unknown, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    if (wasLoadedTrimmed(message)) {
      settledCallIds.add(getToolBlock(message, "tool_use")?.id);
      settledCallIds.add(getToolBlock(message, "tool_result")?.tool_use_id);
    }
    const result = getToolBlock(message, "tool_result");
    if (result) {
      const resultMs = Date.parse(message.timestamp ?? "");
      if (Number.isFinite(resultMs) && !message._isStreaming)
        resultTimes.set(result.tool_use_id, resultMs);
      continue;
    }
    const metadata = getCodexToolCorrelation(message);
    const block = getToolBlock(message, "tool_use");
    if (!metadata || !block) continue;
    const timestampMs = getTimestampMs(message, metadata);
    if (timestampMs === null) continue;
    const toolUseId = block.id;
    const semantics = getToolSemantics(block, metadata.origin);
    if (typeof toolUseId !== "string" || !semantics) continue;
    candidates.push({
      semantics,
      fingerprint: getFingerprint(semantics),
      inputTrimmed: isBodyTrimmed(message),
      metadata,
      timestampMs,
      toolUseId,
    });
  }
  return { candidates, settledCallIds, resultTimes };
}

function replaceToolBlockId(
  message: Message,
  blockType: "tool_use" | "tool_result",
  durableCallId: string,
): Message {
  const replace = (content: Message["content"]): Message["content"] => {
    if (!Array.isArray(content)) return content;
    return content.map((block) => {
      if (!block || typeof block !== "object" || block.type !== blockType) {
        return block;
      }
      return blockType === "tool_use"
        ? { ...block, id: durableCallId }
        : { ...block, tool_use_id: durableCallId };
    });
  };

  const nestedContent = message.message?.content;
  const topContent = message.content;
  return {
    ...message,
    ...(Array.isArray(topContent) ? { content: replace(topContent) } : {}),
    ...(message.message && Array.isArray(nestedContent)
      ? {
          message: {
            ...message.message,
            content: replace(nestedContent),
          },
        }
      : {}),
  };
}

function withCorrelation(
  message: Message,
  metadata: CodexToolCorrelationMetadata,
): Message {
  return {
    ...message,
    [CODEX_TOOL_CORRELATION_FIELD]: metadata,
  };
}

function mergeCanonicalMessage(existing: Message, incoming: Message): Message {
  return mergeMessage(
    existing,
    incoming,
    (incoming._source ?? "sdk") === "jsonl" ? "jsonl" : "sdk",
  );
}

/**
 * Reconcile bounded Codex live/durable tool identity mismatches:
 *
 * - app-server exposes a nested command as commandExecution(exec-*);
 * - app-server exposes a nested image view as imageView(item-*);
 * - app-server exposes a checklist as turn/plan/updated without a call id;
 * - rollout persists the corresponding function/custom tool call(call_*).
 *
 * Exact normalized semantics, turn id, nearest timestamp, and one-to-one
 * pairing are all required. Once paired, the durable call id becomes the
 * canonical parent/result identity. Ambiguous or multi-call orchestration is
 * left untouched rather than content-deduped heuristically.
 *
 * A stream can replay a call whose saved copy was trimmed, when the window was
 * read long after the stream opened. Such a pair must also show that it is one
 * run: the saved call was running when the live one started, and it is the only
 * such saved call, or the only one that can have ended when the live one did.
 * Otherwise both rows stay, since a second row is better than another run's
 * output. These are times the server and Codex wrote on one machine; the
 * browser's clock and arrival times play no part.
 */
export function reconcileCodexToolMessages(messages: Message[]): Message[] {
  const { candidates, settledCallIds, resultTimes } =
    collectToolUseCandidates(messages);
  const liveCandidates = candidates.filter(
    (candidate) => !isDurableOrigin(candidate.metadata.origin),
  );
  const durableCandidates = candidates.filter((candidate) =>
    isDurableOrigin(candidate.metadata.origin),
  );

  const liveToDurable = new Map<string, string>();
  const durableToLive = new Map<string, string>();
  for (const message of messages) {
    const metadata = getCodexToolCorrelation(message);
    if (!metadata) continue;
    if (!isDurableOrigin(metadata.origin) && metadata.durableCallId) {
      liveToDurable.set(metadata.itemId, metadata.durableCallId);
      durableToLive.set(metadata.durableCallId, metadata.itemId);
    }
    if (isDurableOrigin(metadata.origin) && metadata.liveItemId) {
      liveToDurable.set(metadata.liveItemId, metadata.itemId);
      durableToLive.set(metadata.itemId, metadata.liveItemId);
    }
  }

  if (
    liveToDurable.size === 0 &&
    (liveCandidates.length === 0 || durableCandidates.length === 0)
  ) {
    return messages;
  }

  const startDelta = (live: ToolUseCandidate, durable: ToolUseCandidate) =>
    Math.abs(live.timestampMs - durable.timestampMs);
  const isSameCommand = (live: ToolUseCandidate, durable: ToolUseCandidate) =>
    live.metadata.turnId === durable.metadata.turnId &&
    ranTheSame(durable, live);
  const endedBefore = (durable: ToolUseCandidate, live: ToolUseCandidate) =>
    (resultTimes.get(durable.toolUseId) ?? Number.POSITIVE_INFINITY) +
      LIVE_STAMP_LAG_MS <
    live.timestampMs;
  /** Codex saves a call before it starts to run. */
  const wasRunningAtStart = (
    durable: ToolUseCandidate,
    live: ToolUseCandidate,
  ) => durable.timestampMs <= live.timestampMs && !endedBefore(durable, live);
  /**
   * A pair of a settled call was made by the rule below. Any other pair only
   * took the nearest start, so its live copy can belong to a parallel run.
   */
  const hasProvenCopy = (durable: ToolUseCandidate) =>
    durableToLive.has(durable.toolUseId) &&
    settledCallIds.has(durable.toolUseId);
  const isSettledRunOf = (
    durable: ToolUseCandidate,
    live: ToolUseCandidate,
  ) => {
    if (
      !resultTimes.has(durable.toolUseId) ||
      !wasRunningAtStart(durable, live)
    )
      return false;
    // However far apart the starts are: this one may have waited for approval.
    const rivals = durableCandidates.filter(
      (other) =>
        other !== durable &&
        !hasProvenCopy(other) &&
        wasRunningAtStart(other, live) &&
        isSameCommand(live, other),
    );
    if (rivals.length === 0) return true;
    // Starts cannot tell parallel runs apart, as a live start lags its saved
    // one by more than they differ. Ends can, unless Codex saved them together.
    const endLag = (saved: ToolUseCandidate) =>
      (resultTimes.get(live.toolUseId) ?? Number.NaN) -
      (resultTimes.get(saved.toolUseId) ?? Number.POSITIVE_INFINITY);
    return (
      Math.abs(endLag(durable)) <= SAME_END_MS &&
      rivals.every(
        (rival) =>
          endLag(rival) < -SAME_END_MS || endLag(rival) > LIVE_STAMP_LAG_MS,
      )
    );
  };

  const matchedLiveIds = new Set(liveToDurable.keys());
  for (const durable of durableCandidates) {
    if (durableToLive.has(durable.toolUseId)) continue;
    const settled = settledCallIds.has(durable.toolUseId);
    let best: ToolUseCandidate | null = null;
    let bestDeltaMs = Number.POSITIVE_INFINITY;
    for (const live of liveCandidates) {
      if (matchedLiveIds.has(live.metadata.itemId)) continue;
      const deltaMs = startDelta(live, durable);
      if (deltaMs > CODEX_TOOL_CORRELATION_WINDOW_MS) continue;
      if (!isSameCommand(live, durable)) continue;
      if (settled && !isSettledRunOf(durable, live)) continue;
      if (deltaMs < bestDeltaMs) {
        best = live;
        bestDeltaMs = deltaMs;
      }
    }
    if (!best) continue;
    liveToDurable.set(best.metadata.itemId, durable.toolUseId);
    durableToLive.set(durable.toolUseId, best.metadata.itemId);
    matchedLiveIds.add(best.metadata.itemId);
  }

  if (liveToDurable.size === 0) return messages;

  const canonicalIds = new Set<string>();
  let changed = false;
  const remapped = messages.map((message) => {
    const metadata = getCodexToolCorrelation(message);
    if (!metadata) return message;

    if (isDurableOrigin(metadata.origin)) {
      const toolUse = getToolBlock(message, "tool_use");
      const toolResult = getToolBlock(message, "tool_result");
      const durableCallId =
        typeof toolUse?.id === "string"
          ? toolUse.id
          : typeof toolResult?.tool_use_id === "string"
            ? toolResult.tool_use_id
            : metadata.itemId;
      const liveItemId = durableToLive.get(durableCallId);
      if (!liveItemId || metadata.liveItemId === liveItemId) return message;
      canonicalIds.add(durableCallId);
      changed = true;
      return withCorrelation(message, { ...metadata, liveItemId });
    }

    const durableCallId = liveToDurable.get(metadata.itemId);
    if (!durableCallId) return message;
    canonicalIds.add(durableCallId);
    const isToolUse = getToolBlock(message, "tool_use") !== null;
    const isToolResult = getToolBlock(message, "tool_result") !== null;
    if (!isToolUse && !isToolResult) return message;

    changed = true;
    const remappedMessage = replaceToolBlockId(
      message,
      isToolUse ? "tool_use" : "tool_result",
      durableCallId,
    );
    return withCorrelation(
      {
        ...remappedMessage,
        uuid: isToolUse ? durableCallId : `${durableCallId}-result`,
      },
      { ...metadata, durableCallId },
    );
  });

  if (!changed) return messages;

  const canonicalMessageIds = new Set(
    [...canonicalIds].flatMap((callId) => [callId, `${callId}-result`]),
  );
  const result: Message[] = [];
  const resultIndexById = new Map<string, number>();
  for (const message of remapped) {
    const messageId = getMessageId(message);
    const existingIndex = resultIndexById.get(messageId);
    if (existingIndex === undefined || !canonicalMessageIds.has(messageId)) {
      resultIndexById.set(messageId, result.length);
      result.push(message);
      continue;
    }
    const existing = result[existingIndex];
    if (existing) {
      result[existingIndex] = mergeCanonicalMessage(existing, message);
    }
  }
  return result;
}
