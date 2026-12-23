import {
  normalizeProviderWorkItems,
  type ProviderWorkItem,
  type SessionLivenessSnapshot,
  type SessionProviderPhase,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { parseTimestampMs } from "./sessionQuietStatus";
import { canonicalizeToolName } from "@yep-anywhere/shared/transcript/toolNames";

/** The phases the composer bar shows; `generating` needs no bar. */
export interface ComposerProviderPhase extends SessionProviderPhase {
  phase: "waiting" | "background";
  work: ProviderWorkItem[];
}

export interface ComposerProviderPhaseInput {
  liveness: SessionLivenessSnapshot | null | undefined;
  /** This client's session owns the provider process. */
  ownsProcess: boolean;
  canStopOwnedProcess: boolean;
  items: readonly RenderItem[];
}

/** Source tag for work inferred from the transcript, not reported by YA. */
const PENDING_TOOL_WORK_SOURCE = "transcript-pending-tool";

function phaseWithWork(
  phase: ComposerProviderPhase["phase"],
  work: ProviderWorkItem[],
): ComposerProviderPhase {
  return { phase, work };
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
    return value.join(" ") || undefined;
  }
  return undefined;
}

/**
 * Earlier prompts may be steers within the same provider turn. Only
 * cross them while their timestamps corroborate the live turn boundary.
 */
function pendingToolWork(
  items: readonly RenderItem[],
  turnStartedAtMs: number | null,
): ProviderWorkItem[] {
  const work: ProviderWorkItem[] = [];
  let crossedPrompt = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    if (item.type === "session_setup") break;
    if (item.type === "user_prompt") {
      const promptAtMs = newestSourceMessageAtMs(item);
      if (
        turnStartedAtMs === null ||
        promptAtMs === null ||
        promptAtMs < turnStartedAtMs
      ) {
        break;
      }
      crossedPrompt = true;
      continue;
    }
    if (item.type !== "tool_call" || item.status !== "pending") continue;
    const startedAt = item.sourceMessages.find(
      (message) => parseTimestampMs(message.timestamp) !== null,
    )?.timestamp;
    const startedAtMs = parseTimestampMs(startedAt);
    if (
      crossedPrompt &&
      (startedAtMs === null ||
        turnStartedAtMs === null ||
        startedAtMs < turnStartedAtMs)
    ) {
      continue;
    }
    const toolName = canonicalizeToolName(item.toolName);
    const command =
      stringField(item.toolInput, "command") ??
      stringField(item.toolInput, "cmd") ??
      stringField(item.toolInput, "CommandLine");
    const description =
      stringField(item.toolInput, "description") ??
      stringField(item.toolInput, "prompt");
    work.push({
      id: item.id,
      kind: command ? "shell" : toolName === "Task" ? "subagent" : "other",
      label: item.toolName,
      providerType: item.toolName,
      command: command ?? description,
      startedAt,
      source: PENDING_TOOL_WORK_SOURCE,
    });
  }
  return normalizeProviderWorkItems(work.reverse()) ?? [];
}

/**
 * What the session's provider is holding while the composer is shown,
 * Shares the inbox's reported waits and idle retention rules. The
 * composer also surfaces recorded background work during a live turn and
 * can infer a wait from an unsettled tool call.
 */
export function deriveComposerProviderPhase({
  liveness,
  ownsProcess,
  canStopOwnedProcess,
  items,
}: ComposerProviderPhaseInput): ComposerProviderPhase | null {
  if (!ownsProcess) return null;
  const retention = liveness?.providerRetention;
  const waits = retention?.foregroundWaits ?? [];
  const background = retention?.backgroundWork ?? [];
  if (liveness?.state === "in-turn") {
    if (waits.length) return phaseWithWork("waiting", waits);
    if (background.length) return phaseWithWork("background", background);
  } else if (liveness?.state === "idle" && retention?.retained) {
    return phaseWithWork("background", background);
  }
  if (
    !canStopOwnedProcess ||
    liveness?.derivedStatus === "verified-idle" ||
    (liveness && liveness.state !== "in-turn")
  ) {
    return null;
  }
  const pending = pendingToolWork(
    items,
    parseTimestampMs(liveness?.lastStateChangeAt),
  );
  return pending.length ? phaseWithWork("waiting", pending) : null;
}

function newestSourceMessageAtMs(item: RenderItem): number | null {
  let newest: number | null = null;
  for (const message of item.sourceMessages) {
    const ms = parseTimestampMs(message.timestamp);
    if (ms !== null && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

/** Timestamp from the tip-most rendered item with dated source messages. */
export function lastRenderItemMessageAtMs(
  items: readonly RenderItem[],
): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const newest = item ? newestSourceMessageAtMs(item) : null;
    if (newest !== null) return newest;
  }
  return null;
}
