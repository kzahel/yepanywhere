import type {
  AgentStatus,
  ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import {
  PROVIDER_SUBAGENT_STATE_LIMIT,
  type ProviderChildEvidence,
  type ProviderSubagentState,
  providerChildStatus,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import type { ProviderRetentionRead } from "../sdk/types.js";

/** The live-process state a child's status reads, and nothing else. */
export interface ProviderChildStatusProcess {
  readonly state: { readonly type: string };
  readonly isProcessAlive?: boolean;
  getProviderRetentionSnapshot?: ProviderRetentionRead;
}

/** Unreported activity counts as current this long, as in the client. */
const RECENT_ACTIVITY_MS = 3 * 60 * 1000;

function isLive(
  process: ProviderChildStatusProcess | null | undefined,
): process is ProviderChildStatusProcess {
  // A stopped provider's last record still lists the work that died with it.
  return (
    !!process &&
    process.state.type !== "terminated" &&
    process.isProcessAlive !== false
  );
}

function liveEvidence(
  process: ProviderChildStatusProcess | null | undefined,
): ProviderChildEvidence | undefined {
  return isLive(process)
    ? process.getProviderRetentionSnapshot?.({ reconcile: false })
    : undefined;
}

/**
 * Overlay the owning process's live record on accepted child summaries. It
 * reads memory only: no transcript, native reconciliation or SQL.
 */
export function overlayProviderChildStatuses(
  children: ProviderChildSessionSummary[],
  process: ProviderChildStatusProcess | null | undefined,
): ProviderChildSessionSummary[] {
  return children.length
    ? withProviderChildStatuses(children, liveEvidence(process))
    : children;
}

/** The overlay for collection rows. Rows that a cache holds stay without it. */
export function withRowChildStatuses<
  T extends { id: string; providerChildren?: ProviderChildSessionSummary[] },
>(
  rows: T[],
  processes:
    | {
        getProcessForSession(
          sessionId: string,
        ): ProviderChildStatusProcess | undefined;
      }
    | undefined,
): T[] {
  return rows.map((row) => {
    if (!row.providerChildren?.length) return row;
    const providerChildren = overlayProviderChildStatuses(
      row.providerChildren,
      processes?.getProcessForSession(row.id),
    );
    return providerChildren === row.providerChildren
      ? row
      : { ...row, providerChildren };
  });
}

/** Every child that a provider's record names, with its state, by id. */
export function providerChildStates(
  evidence: ProviderChildEvidence,
): ProviderSubagentState[] {
  const {
    subagents = [],
    foregroundWaits = [],
    backgroundWork = [],
  } = evidence;
  const working = [...foregroundWaits, ...backgroundWork]
    .filter(({ kind }) => kind === "subagent")
    .map(({ id }) => id);
  const ids = new Set([...subagents.map(({ id }) => id), ...working]);
  // Each of these ids has a state; one without an outcome has settled.
  return [...ids].sort().map((id) => ({
    id,
    status: providerChildStatus(id, evidence).status ?? "settled",
  }));
}

/**
 * The states to publish: all that a live process reports, or nothing when
 * they are too many, so that a reader can take what it gets as complete.
 */
export function publishedChildStates(
  states: ProviderSubagentState[],
  process: ProviderChildStatusProcess,
): ProviderSubagentState[] | undefined {
  return isLive(process) && states.length <= PROVIDER_SUBAGENT_STATE_LIMIT
    ? states
    : undefined;
}

function lastRecordMs(messages: readonly { timestamp?: unknown }[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const timestamp = messages[index]?.timestamp;
    if (typeof timestamp === "string") return Date.parse(timestamp);
  }
  return Number.NaN;
}

/**
 * The child page's status. The live record outranks what the transcript
 * suggests, so a child that died mid-turn does not read as running. An
 * unfinished transcript that no record explains counts as running while its
 * parent is in a live turn or active elsewhere, and otherwise only while it
 * is recent. A status the reader took from a native record does not age.
 */
export function providerChildPageStatus(
  child: {
    id: string;
    /** The reader's own status, and whether it only read the transcript. */
    status: AgentStatus;
    statusFromTranscript?: true;
    messages: readonly { timestamp?: unknown }[];
  },
  {
    process,
    isExternal,
  }: {
    process: ProviderChildStatusProcess | null | undefined;
    isExternal: boolean;
  },
  nowMs = Date.now(),
): AgentStatus {
  const { status } = child;
  const evidence = liveEvidence(process);
  const live = evidence ? providerChildStatus(child.id, evidence) : {};
  if (live.status) return live.status;
  if (live.settled)
    return status === "running" || status === "pending"
      ? "interrupted"
      : status;
  if (status !== "running" || !child.statusFromTranscript || isExternal)
    return status;
  return (isLive(process) && process.state.type !== "idle") ||
    nowMs - lastRecordMs(child.messages) < RECENT_ACTIVITY_MS
    ? "running"
    : "interrupted";
}
