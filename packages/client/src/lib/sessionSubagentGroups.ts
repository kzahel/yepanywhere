import type {
  PendingInputType,
  ProviderChildSessionSummary,
  ProviderName,
} from "@yep-anywhere/shared";
import type { ProviderChildDisplayStatus } from "./providerChildStatus";

export type CreatedSessionStatus =
  | "generating"
  | "waiting"
  | "waiting-input"
  | "background"
  | "idle"
  | "done"
  | "finished";

interface SubagentDetails {
  id: string;
  href: string;
  title?: string;
  updatedAt?: string;
}

export type SessionSubagent = SubagentDetails &
  (
    | {
        kind: "created_session";
        projectId: string;
        /** Project whose roster this worker appears on. */
        bossProjectId?: string;
        status: CreatedSessionStatus;
        provider?: ProviderName;
        model?: string;
        pendingInputType?: PendingInputType;
        unread: boolean;
        /** Under this boss, which has not read about it yet. */
        bossPending?: boolean;
      }
    | {
        kind: "provider_child";
        status: ProviderChildDisplayStatus;
        agentType?: string;
        pendingInputType?: undefined;
        unread?: undefined;
      }
  );

/** The composer rail's rows, split and counted for its header. */
export interface SessionSubagentGroups {
  active: SessionSubagent[];
  inactive: SessionSubagent[];
  approvalCount: number;
  unreadInactiveCount: number;
  failedCount: number;
  interruptedCount: number;
  idleCount: number;
  /** Explicitly ended boss members, kept apart from idle workers. */
  done: SessionSubagent[];
  /** Ended rows that neither failed nor were interrupted. */
  finishedCount: number;
}

/** A native child as a rail row. */
export function providerChildSubagent(
  child: ProviderChildSessionSummary,
  status: ProviderChildDisplayStatus = "finished",
  href: string,
): SessionSubagent {
  return {
    kind: "provider_child",
    id: child.id,
    href,
    title: child.title || child.agentType,
    agentType: child.agentType,
    updatedAt: child.updatedAt,
    status,
  };
}

function timestamp(value: string | undefined): number {
  return (value && Date.parse(value)) || 0;
}

const laterFirst = (a: SessionSubagent, b: SessionSubagent) =>
  timestamp(b.updatedAt) - timestamp(a.updatedAt);

/** Every row contributes to exactly one lifecycle count. */
export function groupSessionSubagents(
  rows: readonly SessionSubagent[],
): SessionSubagentGroups {
  const groups: SessionSubagentGroups = {
    active: [],
    inactive: [],
    approvalCount: 0,
    unreadInactiveCount: 0,
    failedCount: 0,
    interruptedCount: 0,
    idleCount: 0,
    done: [],
    finishedCount: 0,
  };
  for (const row of rows) {
    if (row.pendingInputType) groups.approvalCount++;
    switch (row.pendingInputType ? "waiting-input" : row.status) {
      case "idle":
        groups.idleCount++;
        break;
      case "done":
        groups.done.push(row);
        continue;
      case "failed":
        groups.failedCount++;
        break;
      case "interrupted":
        groups.interruptedCount++;
        break;
      case "completed":
      case "finished":
        groups.finishedCount++;
        break;
      default:
        groups.active.push(row);
        continue;
    }
    groups.inactive.push(row);
    if (row.unread) groups.unreadInactiveCount++;
  }
  groups.active.sort(
    (a, b) =>
      Number(Boolean(b.pendingInputType)) -
        Number(Boolean(a.pendingInputType)) || laterFirst(a, b),
  );
  groups.done.sort(laterFirst);
  groups.inactive.sort(
    (a, b) =>
      Number(Boolean(b.unread)) - Number(Boolean(a.unread)) || laterFirst(a, b),
  );
  return groups;
}

export interface SubagentCount {
  key:
    | "composerSubagentsActive"
    | "composerSubagentsIdle"
    | "composerSubagentsDone"
    | "composerSubagentsFailed"
    | "composerSubagentsInterrupted"
    | "composerSubagentsFinished"
    | "composerSubagentsUnread";
  count: number;
}

/** The inactive rows in words: failures first, then the rest. */
export function settledSubagentCounts(
  groups: SessionSubagentGroups,
): SubagentCount[] {
  const counts: SubagentCount[] = [
    { key: "composerSubagentsFailed", count: groups.failedCount },
    { key: "composerSubagentsInterrupted", count: groups.interruptedCount },
    { key: "composerSubagentsIdle", count: groups.idleCount },
    { key: "composerSubagentsDone", count: groups.done.length },
    { key: "composerSubagentsFinished", count: groups.finishedCount },
  ];
  return counts.filter(({ count }) => count > 0);
}

/** The collapsed header; unread shows there only once nothing is active. */
export function subagentHeaderCounts(
  groups: SessionSubagentGroups,
  isBoss = false,
): SubagentCount[] {
  const settled = settledSubagentCounts(groups);
  if (groups.active.length)
    return [
      { key: "composerSubagentsActive", count: groups.active.length },
      ...settled,
    ];
  return groups.unreadInactiveCount && !isBoss
    ? [
        ...settled,
        { key: "composerSubagentsUnread", count: groups.unreadInactiveCount },
      ]
    : settled;
}
