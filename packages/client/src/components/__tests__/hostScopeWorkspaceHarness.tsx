/**
 * A fixed, enabled multi-host workspace for page tests of the host selector.
 * Self-contained (no source runtimes), so page suites that mock the summary
 * store can still mount the real `HostScopeDropdown`.
 */
import { type ReactNode, useState } from "react";
import { MultiHostWorkspaceControllerContext } from "../../contexts/MultiHostWorkspaceControllerContext";
import type { ClientSummarySourceKey } from "../../lib/clientSummarySourceKey";
import {
  EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT,
  type MultiHostWorkspaceController,
  type MultiHostWorkspaceHostState,
} from "../../lib/multiHostWorkspace";

export function workspaceHost(
  name: string,
  overrides: Partial<MultiHostWorkspaceHostState> = {},
): MultiHostWorkspaceHostState {
  const hostId = overrides.hostId ?? `host-${name}`;
  return {
    hostId,
    displayName: name,
    relayUsername: name,
    relayUrl: "wss://relay.test/ws",
    sourceKey: `host:${hostId}` as ClientSummarySourceKey,
    status: "connected",
    hostIdentity: null,
    runtime: null,
    transportKind: "mux",
    borrowed: false,
    ...overrides,
  };
}

export function WorkspaceHosts({
  hosts,
  children,
}: {
  hosts: readonly MultiHostWorkspaceHostState[];
  children: ReactNode;
}) {
  const [controller] = useState(() => {
    const snapshot = {
      ...EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT,
      enabled: true,
      hosts,
    };
    return {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
    } as unknown as MultiHostWorkspaceController;
  });
  return (
    <MultiHostWorkspaceControllerContext.Provider value={controller}>
      {children}
    </MultiHostWorkspaceControllerContext.Provider>
  );
}

/** Opens the host selector and picks a host by its saved id. */
export function chooseWorkspaceHost(
  click: (element: Element) => void,
  hostId: string,
): void {
  const trigger = document.querySelector("[data-host-scope-trigger]");
  if (!trigger) throw new Error("no host selector");
  click(trigger);
  const row = document.querySelector(`[data-host-scope-host='${hostId}']`);
  if (!row) throw new Error(`no host row ${hostId}`);
  click(row);
}
