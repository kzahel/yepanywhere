import {
  normalizeProviderWorkItems,
  type ProviderWorkItem,
  type SessionLivenessSnapshot,
  type SessionProviderPhase,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { parseTimestampMs } from "./sessionQuietStatus";
import { canonicalizeToolName } from "./toolNames";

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
export const PENDING_TOOL_WORK_SOURCE = "transcript-pending-tool";

function phaseWithWork(
  phase: ComposerProviderPhase["phase"],
  work: ProviderWorkItem[],
): ComposerProviderPhase {
  return { phase, work, workCount: work.length };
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

function latestTurnItems(items: readonly RenderItem[]): readonly RenderItem[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const type = items[index]?.type;
    if (type === "user_prompt" || type === "session_setup") {
      return items.slice(index + 1);
    }
  }
  return items;
}

/**
 * Pending tool calls of the latest turn as work items, for providers or
 * servers that do not report foreground waits.
 */
function pendingToolWork(items: readonly RenderItem[]): ProviderWorkItem[] {
  const work = latestTurnItems(items).flatMap((item) => {
    if (item.type !== "tool_call" || item.status !== "pending") return [];
    const toolName = canonicalizeToolName(item.toolName);
    const command =
      stringField(item.toolInput, "command") ??
      stringField(item.toolInput, "cmd");
    const description =
      stringField(item.toolInput, "description") ??
      stringField(item.toolInput, "prompt");
    const startedAt = item.sourceMessages.find(
      (message) => parseTimestampMs(message.timestamp) !== null,
    )?.timestamp;
    return [
      {
        id: item.id,
        kind: command ? "shell" : toolName === "Task" ? "subagent" : "other",
        label: item.toolName,
        providerType: item.toolName,
        command: command ?? description,
        startedAt,
        source: PENDING_TOOL_WORK_SOURCE,
      },
    ];
  });
  return normalizeProviderWorkItems(work) ?? [];
}

/**
 * What the session's provider is holding while the composer is shown,
 * matching the inbox row phase (`sessionProviderPhaseFromProcess` on the
 * server) from the live liveness snapshot. Null when nothing is held: the
 * provider is generating, idle, waiting on the user, or not owned here.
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
  } else if (
    liveness &&
    (liveness.state === "idle" ||
      liveness.derivedStatus === "verified-waiting-provider") &&
    (retention?.retained || background.length)
  ) {
    return phaseWithWork("background", background);
  }
  if (
    !canStopOwnedProcess ||
    liveness?.derivedStatus === "verified-idle" ||
    (liveness && liveness.state !== "in-turn")
  ) {
    return null;
  }
  const pending = pendingToolWork(items);
  return pending.length ? phaseWithWork("waiting", pending) : null;
}

/** Timestamp of the newest transcript message behind the rendered items. */
export function lastRenderItemMessageAtMs(
  items: readonly RenderItem[],
): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const messages = items[index]?.sourceMessages ?? [];
    let newest: number | null = null;
    for (const message of messages) {
      const ms = parseTimestampMs(message.timestamp);
      if (ms !== null && (newest === null || ms > newest)) newest = ms;
    }
    if (newest !== null) return newest;
  }
  return null;
}
