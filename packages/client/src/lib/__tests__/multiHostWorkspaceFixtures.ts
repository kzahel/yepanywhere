/**
 * Shared multi-host workspace test fixtures: host states backed by real
 * source runtimes (so Inbox snapshots go through the production summary
 * store) and a scriptable stand-in for the pool controller.
 */
import { type Mock, vi } from "vitest";
import type { InboxItem, InboxResponse } from "../../api/client";
import { createClientSummaryHostSourceKey } from "../clientSummarySourceKey";
import {
  EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT,
  type MultiHostWorkspaceAvailableHost,
  type MultiHostWorkspaceController,
  type MultiHostWorkspaceHostState,
  type MultiHostWorkspaceSnapshot,
} from "../multiHostWorkspace";
import { getSourceRuntimeRegistry } from "../sourceRuntime";

export function makeHostState(
  name: string,
  overrides: Partial<MultiHostWorkspaceHostState> = {},
): MultiHostWorkspaceHostState {
  const hostId = overrides.hostId ?? `host-${name}`;
  const sourceKey =
    overrides.sourceKey ?? createClientSummaryHostSourceKey(hostId);
  const status = overrides.status ?? "connected";
  const live = status === "connected" || status === "connecting";
  return {
    hostId,
    displayName: name,
    relayUsername: name,
    relayUrl: "wss://relay.test/ws",
    sourceKey,
    status,
    hostIdentity: null,
    runtime: live
      ? getSourceRuntimeRegistry().getOrCreateSourceRuntime(sourceKey)
      : null,
    transportKind: live ? "mux" : null,
    borrowed: false,
    ...overrides,
  };
}

export function inboxItem(
  sessionId: string,
  overrides: Partial<InboxItem> = {},
): InboxItem {
  return {
    sessionId,
    projectId: "project-1",
    projectName: "Project One",
    sessionTitle: `Session ${sessionId}`,
    updatedAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

let reportClock = Date.parse("2026-12-06T12:00:00.000Z");

/** Accept an Inbox snapshot into the host's real summary store. */
export function reportInbox(
  host: MultiHostWorkspaceHostState,
  inbox: Partial<InboxResponse>,
): void {
  if (!host.runtime) throw new Error(`${host.displayName} has no runtime`);
  reportClock += 1000;
  host.runtime.summary.reportInboxCollectionSnapshot(
    {
      needsAttention: [],
      active: [],
      recentActivity: [],
      unread8h: [],
      unread24h: [],
      ...inbox,
    },
    reportClock,
  );
}

export function makeSnapshot(
  hosts: readonly MultiHostWorkspaceHostState[],
  extraAvailable: readonly MultiHostWorkspaceAvailableHost[] = [],
  sockets: Partial<MultiHostWorkspaceSnapshot["sockets"]> = {},
): MultiHostWorkspaceSnapshot {
  return {
    enabled: true,
    hosts,
    availableHosts: [
      ...hosts.map((host) => ({
        hostId: host.hostId,
        displayName: host.displayName,
        relayUsername: host.relayUsername,
        hasSession: host.status !== "sign-in-required",
        checked: true,
      })),
      ...extraAvailable,
    ],
    connectedCount: hosts.filter((host) => host.status === "connected").length,
    offlineCount: hosts.filter(
      (host) => host.status === "offline" || host.status === "error",
    ).length,
    signInRequiredCount: hosts.filter(
      (host) => host.status === "sign-in-required",
    ).length,
    sockets: {
      ...EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT.sockets,
      muxHostCount: hosts.filter((host) => host.transportKind === "mux").length,
      muxSocketCount: 1,
      ...sockets,
    },
  };
}

/** Scriptable controller: tests publish snapshots and observe commands. */
export class FakeWorkspaceController {
  private snapshot: MultiHostWorkspaceSnapshot;
  private readonly listeners = new Set<() => void>();
  readonly setHostEnabled: Mock<(hostId: string, enabled: boolean) => void> =
    vi.fn();
  readonly retryHost: Mock<(hostId: string) => void> = vi.fn();
  readonly retryAllOffline: Mock<() => void> = vi.fn();
  readonly getWarmConnection: Mock<(hostId: string) => null> = vi.fn(
    () => null,
  );
  readonly borrowHostConnection: Mock<(hostId: string) => null> = vi.fn(
    () => null,
  );

  constructor(snapshot: MultiHostWorkspaceSnapshot) {
    this.snapshot = snapshot;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  publish(snapshot: MultiHostWorkspaceSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of [...this.listeners]) listener();
  }

  asController(): MultiHostWorkspaceController {
    return this as unknown as MultiHostWorkspaceController;
  }
}
