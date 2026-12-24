import { useCallback, useEffect, useSyncExternalStore } from "react";
import { browserDebugLeaseController } from "../lib/browserDebugLease";
import { useSecondNow } from "./useRelativeNow";

export function useBrowserDebugLease() {
  const snapshot = useSyncExternalStore(
    browserDebugLeaseController.subscribe,
    browserDebugLeaseController.getSnapshot,
  );
  const enable = useCallback(
    (sessionId: string) => browserDebugLeaseController.enable(sessionId),
    [],
  );
  const disable = useCallback(() => browserDebugLeaseController.disable(), []);
  const reactivate = useCallback(
    () => browserDebugLeaseController.reactivate(),
    [],
  );
  const prepareFrontendReload = useCallback(
    (currentUrl: string, reloadToken: string) =>
      browserDebugLeaseController.prepareFrontendReload(
        currentUrl,
        reloadToken,
      ),
    [],
  );

  useEffect(() => {
    void browserDebugLeaseController.reconcilePersistedLease();
  }, []);

  // Re-render each second so the countdown and performance summary stay live.
  useSecondNow(snapshot.phase === "active");

  const performanceSummary =
    snapshot.phase === "active"
      ? browserDebugLeaseController.getPerformanceSummary()
      : null;

  return {
    ...snapshot,
    performanceSummary,
    enable,
    disable,
    reactivate,
    prepareFrontendReload,
  };
}
