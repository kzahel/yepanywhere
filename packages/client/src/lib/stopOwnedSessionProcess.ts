import { api } from "../api/client";
import type { useSession } from "../hooks/useSession";
import { logSessionUiTrace } from "./diagnostics/uiTrace";

/** Stops this session's own process: interrupt first, abort as the fallback. */
export async function stopOwnedSessionProcess(
  source: "esc" | "button",
  sessionId: string,
  {
    status,
    processState,
    setStatus,
    setProcessState,
  }: Pick<
    ReturnType<typeof useSession>,
    "status" | "processState" | "setStatus" | "setProcessState"
  >,
): Promise<void> {
  if (status.owner === "self" && status.processId) {
    // Try interrupt first (graceful stop), fall back to abort if not supported
    try {
      logSessionUiTrace("stop-request", {
        sessionId,
        processId: status.processId,
        processState,
      });
      const result = await api.interruptProcess(status.processId, source);
      logSessionUiTrace("stop-interrupt-result", {
        sessionId,
        processId: status.processId,
        interrupted: result.interrupted,
        aborted: result.aborted,
        supported: result.supported,
      });
      if (result.interrupted || result.aborted) {
        if (result.aborted) {
          setStatus({ owner: "none" });
          setProcessState("idle");
        }
        return;
      }
      // Interrupt not supported or failed, fall back to abort
    } catch {
      logSessionUiTrace("stop-interrupt-error", {
        sessionId,
        processId: status.processId,
      });
      // Interrupt endpoint failed (404 = old server, or other error)
    }
    // Fall back to abort (kills the process)
    await api.abortProcess(status.processId);
    logSessionUiTrace("stop-abort-fallback", {
      sessionId,
      processId: status.processId,
    });
  }
}
