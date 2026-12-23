import type { Page } from "@playwright/test";
import type {
  ProviderChildSessionSummary,
  ProviderWorkItem,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import type { ProviderSubagentState } from "@yep-anywhere/shared/provider-child-status";
import { projectId, sessionId } from "./session-page-harness.js";

/**
 * Native subagents of the harness's session and the liveness their provider
 * reports, in the shapes the Claude and Codex adapters publish.
 */
export const ago = (seconds: number) =>
  new Date(Date.now() - seconds * 1000).toISOString();

export function nativeChild(
  id: string,
  title: string,
  fields: Partial<ProviderChildSessionSummary> = {},
): ProviderChildSessionSummary {
  return {
    id,
    parentSessionId: sessionId,
    title,
    agentType: "Explore",
    toolUseId: `toolu_${id}`,
    updatedAt: ago(20),
    ...fields,
  };
}

/** The work item a Claude `task_started` frame yields for a child. */
export const childWork = (id: string, label: string): ProviderWorkItem => ({
  id,
  kind: "subagent",
  label,
  providerType: "local_agent",
  startedAt: ago(30),
  source: "claude:task_started",
});

export const shellWork = (id: string, command: string): ProviderWorkItem => ({
  id,
  kind: "shell",
  label: command,
  command,
  providerType: "local_bash",
  startedAt: ago(45),
  source: "claude:task_started",
});

export function liveness(
  state: "in-turn" | "idle",
  work: {
    backgroundWork?: ProviderWorkItem[];
    foregroundWaits?: ProviderWorkItem[];
    subagents?: ProviderSubagentState[];
  } = {},
  {
    turnStartedSecondsAgo = 60,
    /** Past 30 seconds the provider phase bar may speak. */
    quietSeconds = 0,
  } = {},
): SessionLivenessSnapshot {
  const now = new Date().toISOString();
  const lastOutputAt = ago(quietSeconds);
  return {
    checkedAt: now,
    derivedStatus: state === "idle" ? "verified-idle" : "verified-progressing",
    activeWorkKind: state === "idle" ? "none" : "agent-turn",
    state,
    evidence: [`state:${state}`],
    lastProviderMessageAt: lastOutputAt,
    lastRawProviderEventAt: lastOutputAt,
    lastRawProviderEventSource: "claude:assistant",
    lastStateChangeAt: ago(turnStartedSecondsAgo),
    lastVerifiedProgressAt: lastOutputAt,
    lastVerifiedIdleAt: null,
    lastLivenessProbeAt: null,
    lastLivenessProbeStatus: null,
    lastLivenessProbeSource: null,
    silenceMs: 0,
    longSilenceThresholdMs: 300_000,
    processAlive: true,
    providerRetention: {
      retained: Boolean(work.backgroundWork?.length),
      reasons: work.backgroundWork?.length ? ["background-tasks"] : [],
      lastUpdatedAt: now,
      ...work,
    },
    queueDepth: 0,
    deferredQueueDepth: 0,
  };
}

/**
 * Serves the harness's session as the one listed session, owned by one live
 * process, so the sidebar, cards and Agents page show the same children.
 */
export async function listSessionWithChildren(
  page: Page,
  current: () => {
    providerChildren: ProviderChildSessionSummary[];
    liveness: SessionLivenessSnapshot;
  },
) {
  const startedAt = ago(600);
  const row = {
    projectId,
    projectName: "mockproject",
    provider: "claude",
    title: "Coordinate the review",
    createdAt: startedAt,
    messageCount: 4,
    ownership: { owner: "self", processId: "pin-process" },
  };
  const reads = { processes: 0 };
  await page.route(/\/api\/sessions(?:\?|$)/, (route) => {
    const { providerChildren, liveness } = current();
    return route.fulfill({
      json: {
        sessions: [
          {
            ...row,
            id: sessionId,
            updatedAt: ago(5),
            providerChildren,
            activity:
              liveness.state === "in-turn" ||
              liveness.providerRetention?.retained
                ? "in-turn"
                : undefined,
          },
        ],
        hasMore: false,
        projects: [{ id: projectId, name: "mockproject" }],
        stats: {
          totalCount: 1,
          unreadCount: 0,
          starredCount: 0,
          archivedCount: 0,
          providerCounts: { claude: 1 },
          executorCounts: { local: 1 },
        },
      },
    });
  });
  await page.route("**/api/processes?includeTerminated=true", (route) => {
    reads.processes += 1;
    const { providerChildren, liveness } = current();
    return route.fulfill({
      json: {
        processes: [
          {
            id: "pin-process",
            sessionId,
            sessionTitle: row.title,
            projectId,
            projectName: row.projectName,
            provider: row.provider,
            state: liveness.state,
            startedAt,
            queueDepth: 0,
            liveness,
            providerChildren,
          },
        ],
        terminatedProcesses: [],
      },
    });
  });
  return reads;
}
