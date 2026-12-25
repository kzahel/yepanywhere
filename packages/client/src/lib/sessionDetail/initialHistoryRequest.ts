import type { GetSessionInput } from "../sourceRuntimeTypes";

const INITIAL_HISTORY_FULL_REASON = "browser initial history preference";

/** The window a session view loads first, and reloads when it must start over. */
export function buildInitialHistoryRequest(options: {
  projectId: string;
  sessionId: string;
  compactBoundaries: number | null;
  afterMessageId?: string;
  tailTurns?: number;
  tailFrom?: string;
}): GetSessionInput {
  const {
    projectId,
    sessionId,
    compactBoundaries,
    afterMessageId,
    tailTurns,
    tailFrom,
  } = options;
  if (compactBoundaries === null) {
    return {
      projectId,
      sessionId,
      fullHistory: true,
      fullHistoryReason: INITIAL_HISTORY_FULL_REASON,
      ...(tailTurns !== undefined ? { tailTurns } : {}),
      ...(tailFrom ? { tailFrom } : {}),
    };
  }
  return {
    projectId,
    sessionId,
    tailCompactions: compactBoundaries,
    ...(afterMessageId ? { afterMessageId } : {}),
    ...(tailTurns !== undefined ? { tailTurns } : {}),
    ...(tailFrom ? { tailFrom } : {}),
  };
}
