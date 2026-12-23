import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";
import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { providerChildActivityDeadline } from "./providerChildSessions";

/** A native subagent as its parent's transcript shows it. */
export interface LaunchedChild {
  id: string;
  title?: string;
  agentType?: string;
  toolUseId?: string;
  status?: ProviderChildStatus;
  settled?: true;
  /**
   * Set when nothing reports on it: whether its transcript changed within the
   * last three minutes of its parent's turn.
   */
  inferred?: "active" | "quiet";
}

export interface SubagentLaunches {
  children: readonly LaunchedChild[];
  /** Launch call to child id, for children whose summary names no call. */
  childIdByCall: ReadonlyMap<string, string>;
}

/**
 * What a session's launch rows may say about its children. Leaves out times,
 * so that ordinary child progress changes nothing here. `inTurn` allows the
 * activity inference for children that nothing reports on; `nextExpiry` is
 * when the first of those inferences ends.
 */
export function describeLaunchedChildren(
  summaries: readonly ProviderChildSessionSummary[],
  { inTurn, now }: { inTurn: boolean; now: number },
): { children: LaunchedChild[]; nextExpiry: number | undefined } {
  let nextExpiry: number | undefined;
  const children = summaries.map((summary) => {
    const { id, title, agentType, toolUseId, status, settled } = summary;
    const child: LaunchedChild = { id, title, agentType, toolUseId };
    if (status) return { ...child, status };
    if (settled) return { ...child, settled };
    const expiry = providerChildActivityDeadline(summary);
    if (!inTurn || !(now < expiry))
      return { ...child, inferred: "quiet" as const };
    nextExpiry = Math.min(nextExpiry ?? expiry, expiry);
    return { ...child, inferred: "active" as const };
  });
  return { children, nextExpiry };
}

/** The part of a Codex agent path or target that the parent chose. */
export function agentPathName(path: string | undefined): string | undefined {
  return path?.split("/").filter(Boolean).at(-1);
}

/**
 * The child a launch call started: the one whose summary names the call, else
 * the one the call or a live frame named. A Codex result gives only the task
 * name, so before the launch record is read the name decides, if it is unique.
 */
export function findLaunchedChild(
  { children, childIdByCall }: SubagentLaunches,
  launch: { toolUseId?: string; childId?: string; taskName?: string },
): LaunchedChild | undefined {
  const { toolUseId, taskName } = launch;
  const named =
    toolUseId && children.find((child) => child.toolUseId === toolUseId);
  if (named) return named;
  const id =
    launch.childId ?? (toolUseId ? childIdByCall.get(toolUseId) : undefined);
  if (id) return children.find((child) => child.id === id) ?? { id };
  if (!taskName) return undefined;
  const candidates = children.filter(
    (child) => !child.toolUseId && child.title === taskName,
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

export type LaunchStatus =
  | ProviderChildStatus
  | "timeout"
  /** No longer running, without a reported outcome. */
  | "finished"
  /** Started; nothing else is known about the child yet. */
  | "launched"
  /** The call ended without a readable result. */
  | "unavailable";

/** What the launch call's own result says about the child. */
export type LaunchOutcome = "completed" | "failed" | "timeout";

/**
 * The provider's word on the child outranks the launch call's result, and only
 * positive evidence ends a launch: a background launch answers at once.
 */
export function launchStatus(
  call: { status: ToolCallItem["status"]; outcome?: LaunchOutcome },
  child: LaunchedChild | undefined,
): LaunchStatus {
  if (child?.status) return child.status;
  if (call.outcome) return call.outcome;
  if (child?.settled) return "finished";
  if (call.status === "error") return "failed";
  if (call.status === "aborted") return "interrupted";
  if (call.status === "pending" || child?.inferred === "active")
    return "running";
  if (child?.inferred) return "finished";
  return call.status === "incomplete" ? "unavailable" : "launched";
}
