import type { ProviderChildSessionSummary } from "./app-types.js";
import type { SessionProviderRetentionSnapshot } from "./session-liveness.js";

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
  /** `settled`: reported to have stopped, without saying how. */
  status: ProviderChildStatus | "settled";
}

/** States kept per process. Ended children leave first. */
export const PROVIDER_SUBAGENT_STATE_LIMIT = 32;

const STATUSES: ReadonlySet<unknown> = new Set<ProviderSubagentState["status"]>(
  ["running", "completed", "failed", "interrupted", "settled"],
);

/** Validate and bound subagent states crossing a process or wire boundary. */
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
      !STATUSES.has(raw.status)
    )
      continue;
    states.push({ id: raw.id, status: raw.status! });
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
 * What its parent's live provider process says about a child: the state it
 * reported, else running while a work item names the child. A child nothing
 * names is unknown (`{}`), never finished: a record can start late, miss a
 * frame or drop an entry.
 */
export function providerChildStatus(
  childId: string,
  evidence: ProviderChildEvidence,
): ProviderChildStatusFields {
  // A reported end precedes the work item's removal, so it wins.
  const reported = evidence.subagents?.find(({ id }) => id === childId);
  if (reported)
    return reported.status === "settled"
      ? { settled: true }
      : { status: reported.status };
  return [evidence.foregroundWaits, evidence.backgroundWork].some((items) =>
    items?.some(({ id, kind }) => kind === "subagent" && id === childId),
  )
    ? { status: "running" }
    : {};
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
    const live = providerChildStatus(child.id, evidence);
    if (child.status === live.status && child.settled === live.settled)
      return child;
    changed = true;
    const { status: _status, settled: _settled, ...summary } = child;
    return { ...summary, ...live };
  });
  return changed ? next : children;
}
