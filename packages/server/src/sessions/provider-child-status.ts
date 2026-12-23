import type {
  AgentStatus,
  ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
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

/** Changes whenever a live record says something else about any child. */
export function providerChildStatusKey(
  evidence: ProviderChildEvidence,
): string {
  const {
    subagents = [],
    foregroundWaits = [],
    backgroundWork = [],
  } = evidence;
  const working = [...foregroundWaits, ...backgroundWork]
    .filter(({ kind }) => kind === "subagent")
    .map(({ id }) => id);
  const ids = new Set([...subagents.map(({ id }) => id), ...working]);
  return JSON.stringify(
    [...ids].sort().map((id) => [id, providerChildStatus(id, evidence)]),
  );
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
 * unfinished transcript that no record explains counts as running during its
 * parent's live turn, and otherwise only while it is recent.
 */
export function providerChildPageStatus(
  child: {
    id: string;
    /** Inferred by the provider's reader from the transcript. */
    transcriptStatus: AgentStatus;
    messages: readonly { timestamp?: unknown }[];
  },
  process: ProviderChildStatusProcess | null | undefined,
  nowMs = Date.now(),
): AgentStatus {
  const { transcriptStatus } = child;
  const evidence = liveEvidence(process);
  const live = evidence ? providerChildStatus(child.id, evidence) : {};
  if (live.status) return live.status;
  if (live.settled)
    return transcriptStatus === "running" || transcriptStatus === "pending"
      ? "interrupted"
      : transcriptStatus;
  if (transcriptStatus !== "running") return transcriptStatus;
  return (isLive(process) && process.state.type !== "idle") ||
    nowMs - lastRecordMs(child.messages) < RECENT_ACTIVITY_MS
    ? "running"
    : "interrupted";
}
