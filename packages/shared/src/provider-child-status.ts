import type { ProviderChildSessionSummary } from "./app-types.js";
import type { SessionProviderRetentionSnapshot } from "./session-liveness.js";
import { PROVIDER_WORK_ITEM_LIMIT } from "./session-liveness.js";

/** What a provider-launched child is doing, or how its latest run ended. */
export type ProviderChildStatus =
  | "running"
  | "completed"
  | "failed"
  | "interrupted";

/** One child's latest state as its provider process reported it. */
export interface ProviderSubagentState {
  /** The provider-native child id, as on `ProviderChildSessionSummary.id`. */
  id: string;
  status: ProviderChildStatus;
  /** ISO time YA observed the state. */
  at: string;
}

/** States kept per process. Ended children leave first. */
export const PROVIDER_SUBAGENT_STATE_LIMIT = 32;

const STATUSES: ReadonlySet<unknown> = new Set<ProviderChildStatus>([
  "running",
  "completed",
  "failed",
  "interrupted",
]);

/**
 * Validate and bound subagent states crossing a process or wire boundary.
 * Returns undefined when the input is not a list, which means the provider
 * (or an older worker) reports no subagent lifecycle.
 */
export function normalizeProviderSubagentStates(
  value: unknown,
): ProviderSubagentState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const states: ProviderSubagentState[] = [];
  for (const entry of value) {
    if (states.length >= PROVIDER_SUBAGENT_STATE_LIMIT) break;
    const raw = entry as Partial<ProviderSubagentState> | null | undefined;
    if (
      typeof raw?.id !== "string" ||
      !raw.id ||
      raw.id.length > 512 ||
      !STATUSES.has(raw.status) ||
      typeof raw.at !== "string"
    )
      continue;
    states.push({ id: raw.id, status: raw.status!, at: raw.at });
  }
  return states;
}

/** The provider work a live, owned process reports for its session. */
export type ProviderChildEvidence = Pick<
  SessionProviderRetentionSnapshot,
  "backgroundWork" | "foregroundWaits" | "subagents"
>;

export type ProviderChildStatusFields = Pick<
  ProviderChildSessionSummary,
  "status" | "settled"
>;

/**
 * A child's status according to its parent's live provider process.
 *
 * - `{ status }`: the provider reported it.
 * - `{ settled: true }`: the provider reports subagent lifecycle and this
 *   child is not running, but how it ended is unknown.
 * - `{}`: no evidence. The process reports no lifecycle (yet), its record is
 *   full, or the child is nested and only its own parent hears about it.
 */
export function providerChildStatus(
  child: Pick<ProviderChildSessionSummary, "id" | "spawnDepth">,
  evidence: ProviderChildEvidence,
): ProviderChildStatusFields {
  const { subagents, backgroundWork = [], foregroundWaits = [] } = evidence;
  // A reported end precedes the work item's removal, so it wins.
  const reported = subagents?.find(({ id }) => id === child.id);
  if (reported) return { status: reported.status };
  const isChild = (item: { id: string; kind: string }) =>
    item.kind === "subagent" && item.id === child.id;
  if (foregroundWaits.some(isChild) || backgroundWork.some(isChild))
    return { status: "running" };
  if (
    !subagents ||
    subagents.length >= PROVIDER_SUBAGENT_STATE_LIMIT ||
    backgroundWork.length + foregroundWaits.length >=
      PROVIDER_WORK_ITEM_LIMIT ||
    (child.spawnDepth ?? 1) > 1
  )
    return {};
  return { settled: true };
}

/**
 * Overlay live status on child summaries, replacing any earlier overlay.
 * `evidence` is undefined when no live owned process reports on them; the
 * summaries are then returned as they are. Unchanged children keep identity.
 */
export function withProviderChildStatuses(
  children: ProviderChildSessionSummary[],
  evidence: ProviderChildEvidence | undefined,
): ProviderChildSessionSummary[] {
  if (!evidence) return children;
  let changed = false;
  const next = children.map((child) => {
    const live = providerChildStatus(child, evidence);
    if (child.status === live.status && child.settled === live.settled)
      return child;
    changed = true;
    const { status: _status, settled: _settled, ...summary } = child;
    return { ...summary, ...live };
  });
  return changed ? next : children;
}
