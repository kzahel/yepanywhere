import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
  type ProviderChildStatus,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import type { NotifiedOutcome } from "./notifiedChildOutcomes";
import type { ProviderChildDisplayStatus } from "./providerChildStatus";

/** A native subagent as its parent's transcript shows it. */
export interface LaunchedChild {
  id: string;
  title?: string;
  agentType?: string;
  toolUseId?: string;
  /** The status every surface shows; absent while nothing is known. */
  status?: ProviderChildDisplayStatus;
  /** What was said about it, where `status` can also be inferred. */
  reported?: ProviderChildStatus | "settled";
  saved?: SavedOutcome;
}

/** How one call's run ended, as the transcript tells; says nothing of others. */
export interface SavedOutcome {
  toolUseId: string;
  status: ProviderChildStatus;
}

export type KnownChild = ProviderChildSessionSummary & {
  saved?: SavedOutcome;
};

export interface SubagentLaunches {
  children: readonly LaunchedChild[];
  /** Launch call to child id, for children whose summary names no call. */
  childIdByCall: ReadonlyMap<string, string>;
}

/**
 * Claude saves the notification after the child's last record. The file's own
 * time came at most 0.1 s later in recorded sessions.
 */
const TRAILING_WRITE_MS = 1_000;

/**
 * The live child summaries, plus what a launch row can know without them: the
 * state of a child that only the live record names yet, and the outcome that a
 * saved notification gave, also for a child that nothing else names after a
 * load. A live report stands, and activity after a notification means that a
 * new run began.
 */
export function childrenWithSavedOutcomes(
  children: ProviderChildSessionSummary[],
  evidence: ProviderChildEvidence | undefined,
  notified: ReadonlyMap<string, NotifiedOutcome>,
): KnownChild[] {
  const listed = new Set(children.map(({ id }) => id));
  const ended = [...notified].flatMap(([id, { run, toolUseId }]) =>
    run ? [{ id, toolUseId: run === "launched" ? toolUseId : undefined }] : [],
  );
  const work = [
    ...(evidence?.foregroundWaits ?? []),
    ...(evidence?.backgroundWork ?? []),
  ].filter(({ kind }) => kind === "subagent");
  const named = [...(evidence?.subagents ?? []), ...work];
  const calls = new Map(ended.map(({ id, toolUseId }) => [id, toolUseId]));
  const unlisted = [...new Set([...named, ...ended].map(({ id }) => id))]
    .filter((id) => !listed.has(id))
    .map((id) => ({
      id,
      parentSessionId: "",
      updatedAt: "",
      toolUseId: calls.get(id),
    }));
  return [...children, ...withProviderChildStatuses(unlisted, evidence)].map(
    (child) => {
      const outcome = child.status ? undefined : notified.get(child.id);
      return !outcome ||
        Date.parse(child.updatedAt) > outcome.atMs + TRAILING_WRITE_MS
        ? child
        : {
            ...child,
            saved: { toolUseId: outcome.toolUseId, status: outcome.status },
          };
    },
  );
}

/** The part of a Codex agent path or target that the parent chose. */
export function agentPathName(path: string | undefined): string | undefined {
  return path?.split("/").filter(Boolean).at(-1);
}

/**
 * The child a launch call started, by identifiers only: the summary that names
 * the call, else the id that the call's result or a child frame supplied. Two
 * children can share a name, so a name never decides.
 */
export function findLaunchedChild(
  { children, childIdByCall }: SubagentLaunches,
  { toolUseId, childId }: { toolUseId?: string; childId?: string },
): LaunchedChild | undefined {
  const named =
    toolUseId && children.find((child) => child.toolUseId === toolUseId);
  const id = childId ?? (toolUseId ? childIdByCall.get(toolUseId) : undefined);
  const child: LaunchedChild | undefined =
    named ||
    (id ? (children.find((other) => other.id === id) ?? { id }) : undefined);
  // One child can have several calls, and a saved outcome belongs to its own.
  return child?.saved && child.saved.toolUseId === toolUseId
    ? { ...child, status: child.saved.status, reported: child.saved.status }
    : child;
}

/** What only the call can say, while nothing is known of its child. */
export type LaunchStatus =
  | ProviderChildDisplayStatus
  | "launching"
  | "launched"
  | "timeout"
  /** The call ended without a readable result. */
  | "unavailable";

/** What the launch call's own result says about the child. */
export type LaunchOutcome = "completed" | "failed" | "interrupted" | "timeout";

/**
 * A report on the child outranks the launch call's result, and only positive
 * evidence ends a launch: a background launch answers at once.
 */
export function launchStatus(
  call: { status: ToolCallItem["status"]; outcome?: LaunchOutcome },
  child: LaunchedChild | undefined,
): LaunchStatus {
  if (child?.reported && child.reported !== "settled") return child.reported;
  if (call.outcome) return call.outcome;
  if (child?.reported) return "finished";
  if (call.status === "error") return "failed";
  if (call.status === "aborted") return "interrupted";
  if (call.status === "pending") return child ? "running" : "launching";
  return (
    child?.status ?? (call.status === "incomplete" ? "unavailable" : "launched")
  );
}
