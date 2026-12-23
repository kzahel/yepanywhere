import {
  normalizeProviderWorkItems,
  type ProviderChildSessionSummary,
  type ProviderWorkItem,
  type SessionLivenessSnapshot,
  type SessionProviderPhase,
  type SessionProviderRetentionSnapshot,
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
  /** Native subagents that the rail below the bar shows as running now. */
  runningChildren?: readonly RunningChild[];
}

type RunningChild = Pick<ProviderChildSessionSummary, "id" | "toolUseId">;

/** Codex's `wait_agent` call, which names no child. */
const isAnonymousWait = ({ providerType }: ProviderWorkItem) =>
  /(^|\.)wait_agent$/.test(providerType ?? "");

/**
 * Drops work that the subagents rail shows as running, matched by child id or
 * by the call that launched the child. A wait that names no child is dropped
 * only when the record's subagent work is known and the rail shows all of it
 * running. In doubt the work stays: shown twice is better than nowhere.
 */
function workBesideRail(
  runningChildren: readonly RunningChild[],
  retention: SessionProviderRetentionSnapshot | undefined,
): (work: ProviderWorkItem[]) => ProviderWorkItem[] {
  if (!runningChildren.length) return (work) => work;
  const running = new Set<string>();
  for (const { id, toolUseId } of runningChildren) {
    running.add(id);
    if (toolUseId) running.add(toolUseId);
  }
  const subagents = [
    ...(retention?.foregroundWaits ?? []),
    ...(retention?.backgroundWork ?? []),
  ].filter((item) => item.kind === "subagent" && !isAnonymousWait(item));
  const railHasAll =
    subagents.length > 0 &&
    subagents.every(({ id }) => running.has(id)) &&
    (retention?.subagents ?? []).every(
      ({ id, status }) => status !== "running" || running.has(id),
    );
  return (work) =>
    work.filter((item) =>
      isAnonymousWait(item) ? !railHasAll : !running.has(item.id),
    );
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
  runningChildren = [],
}: ComposerProviderPhaseInput): ComposerProviderPhase | null {
  if (!ownsProcess) return null;
  const retention = liveness?.providerRetention;
  const waits = retention?.foregroundWaits ?? [];
  const background = retention?.backgroundWork ?? [];
  const besideRail = workBesideRail(runningChildren, retention);
  if (liveness?.state === "in-turn") {
    const otherWaits = besideRail(waits);
    if (otherWaits.length) return phaseWithWork("waiting", otherWaits);
    const otherBackground = besideRail(background);
    if (otherBackground.length)
      return phaseWithWork("background", otherBackground);
  } else if (liveness?.state === "idle" && retention?.retained) {
    const otherBackground = besideRail(background);
    return background.length && !otherBackground.length
      ? null
      : phaseWithWork("background", otherBackground);
  }
  if (
    !canStopOwnedProcess ||
    liveness?.derivedStatus === "verified-idle" ||
    (liveness && liveness.state !== "in-turn")
  ) {
    return null;
  }
  const pending = besideRail(
    pendingToolWork(items, parseTimestampMs(liveness?.lastStateChangeAt)),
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
