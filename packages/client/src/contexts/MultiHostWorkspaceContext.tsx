import {
  type ReactNode,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useMultiHostWorkspaceEnabled } from "../hooks/useMultiHostWorkspacePreference";
import { setMultiHostWorkspaceEnabled } from "../lib/multiHostWorkspacePreference";
import {
  EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT,
  MultiHostWorkspaceController,
  type MultiHostWorkspaceLease,
  type MultiHostWorkspaceSnapshot,
  type MultiHostWorkspaceWarmConnection,
} from "../lib/multiHostWorkspace";
import {
  MultiHostWorkspaceControllerContext,
  useOptionalMultiHostWorkspaceController,
} from "./MultiHostWorkspaceControllerContext";

const subscribeNothing = () => () => {};
const readInertSnapshot = () => EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT;

export interface MultiHostWorkspaceProviderProps {
  children: ReactNode;
  /** Injected by tests; production creates the default pool controller. */
  controller?: MultiHostWorkspaceController;
}

/**
 * Remote web mode only. Mounted above the route tree so pooled connections
 * outlive route switches between hosts; the controller stays inert until the
 * experimental preference is enabled.
 */
export function MultiHostWorkspaceProvider({
  children,
  controller: injectedController,
}: MultiHostWorkspaceProviderProps) {
  const [ownController] = useState(
    () => injectedController ?? new MultiHostWorkspaceController(),
  );
  const controller = injectedController ?? ownController;
  useEffect(() => controller.mount(), [controller]);
  return (
    <MultiHostWorkspaceControllerContext.Provider value={controller}>
      {children}
    </MultiHostWorkspaceControllerContext.Provider>
  );
}

export interface MultiHostWorkspaceValue {
  /** False in local and native modes, where the workspace cannot be enabled. */
  available: boolean;
  snapshot: MultiHostWorkspaceSnapshot;
  setEnabled(enabled: boolean): void;
  setHostEnabled(hostId: string, enabled: boolean): void;
  retryHost(hostId: string): void;
  retryAllOffline(): void;
  getWarmConnection(hostId: string): MultiHostWorkspaceWarmConnection | null;
  borrowHostConnection(hostId: string): MultiHostWorkspaceLease | null;
}

/** Live workspace state and commands for Inbox, Active Hosts and selectors. */
export function useMultiHostWorkspace(): MultiHostWorkspaceValue {
  const controller = useOptionalMultiHostWorkspaceController();
  // Disabled, only the opt-in is observed; pool state is followed once on.
  const enabled = useMultiHostWorkspaceEnabled(controller !== null);
  const live = enabled ? controller : null;
  const snapshot = useSyncExternalStore(
    live?.subscribe ?? subscribeNothing,
    live?.getSnapshot ?? readInertSnapshot,
    live?.getSnapshot ?? readInertSnapshot,
  );
  return useMemo(
    () => ({
      available: controller !== null,
      snapshot,
      setEnabled: setMultiHostWorkspaceEnabled,
      setHostEnabled: (hostId: string, enabled: boolean) =>
        controller?.setHostEnabled(hostId, enabled),
      retryHost: (hostId: string) => controller?.retryHost(hostId),
      retryAllOffline: () => controller?.retryAllOffline(),
      getWarmConnection: (hostId: string) =>
        controller?.getWarmConnection(hostId) ?? null,
      borrowHostConnection: (hostId: string) =>
        controller?.borrowHostConnection(hostId) ?? null,
    }),
    [controller, snapshot],
  );
}
