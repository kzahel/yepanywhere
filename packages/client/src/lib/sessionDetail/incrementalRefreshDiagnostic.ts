import { isClientLogCollectionActive } from "../diagnostics";

const INCREMENTAL_REFRESH_DIAGNOSTIC_INTERVAL_MS = 30_000;

export interface IncrementalRefreshDiagnosticState {
  routeKey: string;
  lastReportedAtMs: number;
  suppressedCount: number;
}

export function debugLogIncrementalRefreshDiagnostic(
  state: IncrementalRefreshDiagnosticState,
  input: {
    projectId: string;
    sessionId: string;
    afterMessageId?: string;
    incrementalError: Error;
    reconciliationError?: Error;
    outcome: "failed" | "recovered";
  },
): void {
  if (!import.meta.env.DEV && !isClientLogCollectionActive()) {
    return;
  }

  const nowMs = Date.now();
  if (
    nowMs - state.lastReportedAtMs <
    INCREMENTAL_REFRESH_DIAGNOSTIC_INTERVAL_MS
  ) {
    state.suppressedCount += 1;
    return;
  }

  const suppressedCount = state.suppressedCount;
  state.lastReportedAtMs = nowMs;
  state.suppressedCount = 0;
  console.info("[SessionIncrementalRefresh]", {
    event: "incremental-refresh-reconciliation",
    outcome: input.outcome,
    projectId: input.projectId,
    sessionId: input.sessionId,
    afterMessageId: input.afterMessageId,
    incrementalError: input.incrementalError.message,
    reconciliationError: input.reconciliationError?.message,
    ...(suppressedCount > 0 && { suppressedCount }),
  });
}
