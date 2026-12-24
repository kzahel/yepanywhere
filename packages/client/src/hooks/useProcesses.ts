import type { SessionClearloopBadge } from "@yep-anywhere/shared";
import type { SessionSandboxEnforcement } from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { fetchJSON } from "../api/client";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import {
  activityBus,
  type SessionMetadataChangedEvent,
  type SessionProviderPhaseEvent,
} from "../lib/activityBus";
import { createClientQueryKey } from "../lib/clientQueryController";
import { normalizedJsonEqual } from "../lib/clientSummaryEquality";
import type { ClientSummarySourceKey } from "../lib/clientSummaryStore";
import { isRemoteClient } from "../lib/connection";
import {
  type ChildReport,
  childReport,
  providerChildrenAfterPhase,
  withChildReport,
} from "../lib/liveProviderChildren";
import type {
  AgentActivity,
  ContextUsage,
  ProviderName,
  ProviderChildSessionSummary,
  ProviderRuntimeStatus,
  SessionLivenessSnapshot,
  UrlProjectId,
} from "../types";
import { useRetainedClientQuery } from "./useRetainedClientQuery";

/**
 * Process info returned from the API.
 */
export interface ProcessInfo {
  steering?: import("@yep-anywhere/shared").ProviderSteeringState;
  id: string;
  sessionId: string;
  projectId: UrlProjectId;
  projectPath: string;
  projectName: string;
  state: AgentActivity;
  startedAt: string;
  queueDepth: number;
  /** OS PID of the spawned agent child process, when available. */
  pid?: number;
  /** Session title from first user message */
  sessionTitle: string | null;
  /** Iterations a running `/clearloop` still has to do; absent when none runs. */
  clearloop?: SessionClearloopBadge;
  /** Only present for terminated processes */
  terminatedAt?: string;
  terminationReason?: string;
  permissionMode?: string;
  /** Provider running this process (claude, codex, antigravity, etc.) */
  provider?: ProviderName;
  model?: string;
  /** Context window usage from the last assistant message */
  contextUsage?: ContextUsage;
  /** Provider/session progress evidence, separate from transport liveness. */
  liveness?: SessionLivenessSnapshot;
  /** Current provider retry/failure status for the live turn, when available. */
  providerRuntimeStatus?: ProviderRuntimeStatus;
  /** Browser-away duration before YA asks this process for a recap. */
  recapAfterSeconds?: number;
  /** Verified YA host filesystem confinement for this process. */
  sandboxEnforcement?: SessionSandboxEnforcement;
  /** Provider-native child work attached to this canonical YA session. */
  providerChildren?: ProviderChildSessionSummary[];
  /** Set here, when an event reported on the children after the list read. */
  childReport?: ChildReport;
}

interface ProcessesResponse {
  processes: ProcessInfo[];
  terminatedProcesses?: ProcessInfo[];
}

interface ProcessSnapshot {
  processes: readonly ProcessInfo[];
  liveBySessionId: ReadonlyMap<string, ProcessInfo>;
  terminatedProcesses: readonly ProcessInfo[];
  requestStartedAt?: number;
  receivedAt?: number;
}

const EMPTY_PROCESS_SNAPSHOT: ProcessSnapshot = {
  processes: [],
  liveBySessionId: new Map(),
  terminatedProcesses: [],
};

const PROCESS_LIST_QUERY_KEY = createClientQueryKey({
  endpoint: "processes",
  includeTerminated: true,
});
const PROCESS_LIST_REVALIDATE_EVENTS = [
  "refresh",
  "reconnect",
  "process-state-changed",
  "session-created",
  "session-metadata-changed",
  "provider-runtime-status-changed",
] as const;

function indexLiveProcesses(processes: readonly ProcessInfo[]) {
  return new Map(processes.map((process) => [process.sessionId, process]));
}

const processSnapshotsBySource = new Map<
  ClientSummarySourceKey,
  ProcessSnapshot
>();
const processSnapshotListeners = new Set<() => void>();
/** By session, those that a process list read could still predate. */
const childReportsBySource = new Map<
  ClientSummarySourceKey,
  Map<string, ChildReport>
>();

function emitProcessSnapshotChange(): void {
  for (const listener of Array.from(processSnapshotListeners)) {
    listener();
  }
}

function subscribeProcessSnapshots(listener: () => void): () => void {
  processSnapshotListeners.add(listener);
  return () => {
    processSnapshotListeners.delete(listener);
  };
}

function getProcessSnapshot(
  sourceKey: ClientSummarySourceKey,
): ProcessSnapshot {
  return processSnapshotsBySource.get(sourceKey) ?? EMPTY_PROCESS_SNAPSHOT;
}

function reportedProcess(
  process: ProcessInfo,
  readAt: number,
  reports: ReadonlyMap<string, ChildReport>,
): ProcessInfo {
  const report = reports.get(process.sessionId);
  return report && process.providerChildren
    ? {
        ...process,
        childReport: report,
        providerChildren: withChildReport(
          process.providerChildren,
          readAt,
          report,
        ),
      }
    : process;
}

function acceptProcessSnapshot(
  sourceKey: ClientSummarySourceKey,
  response: ProcessesResponse,
  requestStartedAt: number,
): boolean {
  const current = processSnapshotsBySource.get(sourceKey);
  if (
    current?.requestStartedAt !== undefined &&
    current.requestStartedAt > requestStartedAt
  ) {
    return false;
  }

  const reports = childReportsBySource.get(sourceKey);
  for (const [sessionId, { at }] of reports ?? [])
    if (at < requestStartedAt) reports?.delete(sessionId);
  // An event can overtake the answer to a request that began before it.
  const processes = reports?.size
    ? response.processes.map((process) =>
        reportedProcess(process, requestStartedAt, reports),
      )
    : response.processes;
  processSnapshotsBySource.set(sourceKey, {
    processes,
    liveBySessionId: indexLiveProcesses(processes),
    terminatedProcesses: response.terminatedProcesses ?? [],
    requestStartedAt,
    receivedAt: Date.now(),
  });
  emitProcessSnapshotChange();
  return true;
}

/** `patch` returns its argument when it has nothing to change. */
function patchProcessSnapshot(
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
  patch: (process: ProcessInfo) => ProcessInfo,
): boolean {
  const current = processSnapshotsBySource.get(sourceKey);
  if (!current) {
    return false;
  }

  let changed = false;
  const patchSession = (process: ProcessInfo): ProcessInfo => {
    if (process.sessionId !== sessionId) return process;
    const patched = patch(process);
    changed ||= patched !== process;
    return patched;
  };
  const processes = current.processes.map(patchSession);
  const terminatedProcesses = current.terminatedProcesses.map(patchSession);

  if (!changed) {
    return false;
  }

  processSnapshotsBySource.set(sourceKey, {
    ...current,
    processes,
    liveBySessionId: indexLiveProcesses(processes),
    terminatedProcesses,
  });
  emitProcessSnapshotChange();
  return true;
}

function acceptChildReport(
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
  report: ChildReport,
): void {
  const reports = childReportsBySource.get(sourceKey) ?? new Map();
  childReportsBySource.set(sourceKey, reports);
  // Most phase changes move no child, and every mounted reader gets the event.
  if (normalizedJsonEqual(reports.get(sessionId)?.states, report.states))
    return;
  reports.set(sessionId, report);
  patchProcessSnapshot(sourceKey, sessionId, (process) =>
    process.terminatedAt ? process : reportedProcess(process, 0, reports),
  );
}

function useProcessSnapshot(
  sourceKey: ClientSummarySourceKey,
): ProcessSnapshot {
  return useSyncExternalStore(
    subscribeProcessSnapshots,
    () => getProcessSnapshot(sourceKey),
    () => EMPTY_PROCESS_SNAPSHOT,
  );
}

export function resetProcessesForTests(): void {
  processSnapshotsBySource.clear();
  childReportsBySource.clear();
  processSnapshotListeners.clear();
}

function useProcessListQuery(
  runtime: ReturnType<typeof useCurrentSourceRuntime>,
  hasData: boolean,
) {
  const sourceKey = runtime.sourceKey;
  const sourceSummary = runtime.summary;
  const remoteConnection = useOptionalRemoteConnection();
  const ready =
    !isRemoteClient() ||
    (remoteConnection !== null && remoteConnection.connection !== null);

  const applySnapshot = useCallback(
    (
      data: ProcessesResponse,
      context: { sourceKey: ClientSummarySourceKey; requestStartedAt: number },
    ) => {
      const accepted = acceptProcessSnapshot(
        context.sourceKey,
        data,
        context.requestStartedAt,
      );
      if (!accepted) {
        return;
      }
      for (const process of [
        ...data.processes,
        ...(data.terminatedProcesses ?? []),
      ]) {
        sourceSummary.reportProviderRuntimeStatusSnapshot(
          {
            sessionId: process.sessionId,
            projectId: process.projectId,
            providerRuntimeStatus: process.providerRuntimeStatus ?? null,
          },
          context.requestStartedAt,
        );
      }
    },
    [sourceSummary],
  );

  const { loading, error, refetch } = useRetainedClientQuery<ProcessesResponse>(
    {
      sourceKey,
      key: PROCESS_LIST_QUERY_KEY,
      bootstrapTier: "supplementary",
      ready,
      hasData,
      revalidateOn: PROCESS_LIST_REVALIDATE_EVENTS,
      fetcher: () =>
        fetchJSON<ProcessesResponse>("/processes?includeTerminated=true"),
      applySnapshot,
    },
  );

  useEffect(() => {
    const handleMetadataChange = (event: SessionMetadataChangedEvent) => {
      const { title } = event;
      if (title === undefined) return;
      patchProcessSnapshot(sourceKey, event.sessionId, (process) =>
        process.sessionTitle === title
          ? process
          : { ...process, sessionTitle: title },
      );
    };
    const handleProviderPhase = (event: SessionProviderPhaseEvent) => {
      const report = childReport(event.subagents, Date.now());
      if (report) {
        acceptChildReport(sourceKey, event.sessionId, report);
        return;
      }
      patchProcessSnapshot(sourceKey, event.sessionId, (process) => {
        const children = process.providerChildren;
        const next =
          children && providerChildrenAfterPhase(children, event.providerPhase);
        return next === children
          ? process
          : { ...process, providerChildren: next };
      });
    };
    const unsubscribeMetadata = activityBus.on(
      "session-metadata-changed",
      handleMetadataChange,
    );
    const unsubscribePhase = activityBus.on(
      "session-provider-phase-changed",
      handleProviderPhase,
    );

    return () => {
      unsubscribeMetadata();
      unsubscribePhase();
    };
  }, [sourceKey]);

  useEffect(() => {
    return activityBus.on("file-change", (event) => {
      if (event.fileType === "agent-session" && event.changeType === "create") {
        void refetch();
      }
    });
  }, [refetch]);

  return { loading, error, refetch };
}

/** Read only the live process fields a mounted surface actually displays. */
export function useSelectedProcesses<T>(
  select: (
    processes: ReadonlyMap<string, ProcessInfo>,
    requestStartedAt: number | undefined,
    receivedAt: number | undefined,
  ) => T,
  isEqual: (a: T, b: T) => boolean,
): T {
  const runtime = useCurrentSourceRuntime();
  const { sourceKey } = runtime;
  useProcessListQuery(
    runtime,
    getProcessSnapshot(sourceKey).requestStartedAt !== undefined,
  );

  const read = useMemo(() => {
    let previous: { source: ProcessSnapshot; value: T } | undefined;
    return () => {
      const source = getProcessSnapshot(sourceKey);
      if (previous?.source === source) return previous.value;
      const selected = select(
        source.liveBySessionId,
        source.requestStartedAt,
        source.receivedAt,
      );
      const value =
        previous && isEqual(previous.value, selected)
          ? previous.value
          : selected;
      previous = { source, value };
      return value;
    };
  }, [sourceKey, select, isEqual]);
  return useSyncExternalStore(subscribeProcessSnapshots, read, read);
}

/** Returns active and terminated processes for the Agents page. */
export function useProcesses() {
  const runtime = useCurrentSourceRuntime();
  const snapshot = useProcessSnapshot(runtime.sourceKey);
  const { loading, error, refetch } = useProcessListQuery(
    runtime,
    snapshot.requestStartedAt !== undefined,
  );
  const processes = snapshot.processes;
  const terminatedProcesses = snapshot.terminatedProcesses;

  // Count of active processes (in-turn or waiting-input)
  const activeCount = useMemo(() => {
    return processes.filter(
      (p) => p.state === "in-turn" || p.state === "waiting-input",
    ).length;
  }, [processes]);

  return {
    processes,
    terminatedProcesses,
    /** When the current list was requested; undefined before the first. */
    observedAt: snapshot.requestStartedAt,
    loading,
    error,
    activeCount,
    refetch,
  };
}
