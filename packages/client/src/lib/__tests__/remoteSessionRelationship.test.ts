import { describe, expect, it } from "vitest";
import type { SessionCollectionRecord } from "../clientSummaryCollections";
import { asClientSummarySourceKey } from "../clientSummaryStore";
import type { SavedHost } from "../hostStorage";
import { resolveRemoteSessionRelationship } from "../remoteSessionRelationship";

function savedRelay(
  id: string,
  relayUsername: string,
  displayName = relayUsername,
): SavedHost {
  return {
    id,
    displayName,
    mode: "relay",
    relayUrl: "wss://relay.example/ws",
    relayUsername,
    srpUsername: relayUsername,
    createdAt: "2026-11-06T00:00:00Z",
  };
}

describe("resolveRemoteSessionRelationship", () => {
  it("resolves a clickable cross-host link and title from a cached multi-host summary", () => {
    const hosts = [
      savedRelay("h-mac", "macbook", "MacBook"),
      savedRelay("h-rex", "rex", "Rex"),
    ];
    const resolved = resolveRemoteSessionRelationship({
      endpoint: {
        kind: "remote-session",
        serverId: "peer-mac",
        sessionId: "parent-123",
        serverHostname: "kmacbook",
        serverIcon: "🍏",
      },
      currentBasePath: "/-/relay/rex",
      currentSourceKey: asClientSummarySourceKey("host:h-rex"),
      savedHosts: hosts,
      lookupSummary: (sourceKey, sessionId) =>
        sourceKey === "host:h-mac" && sessionId === "parent-123"
          ? ({
              id: "parent-123",
              projectId: "proj-realsim",
              title: "Supervisor session",
            } as SessionCollectionRecord)
          : undefined,
    });
    expect(resolved).toEqual({
      hostLabel: "🍏 kmacbook",
      title: "Supervisor session",
      href: "/-/relay/macbook/projects/proj-realsim/sessions/parent-123",
      linkState: { hostId: "h-mac" },
      hostId: "h-mac",
      sessionId: "parent-123",
      serverId: "peer-mac",
    });
  });

  it("adds ?host= disambiguation when two saved hosts share a relay username", () => {
    const hosts = [
      savedRelay("h-mac-1", "macbook", "MacBook A"),
      savedRelay("h-mac-2", "macbook", "MacBook B"),
      savedRelay("h-rex", "rex", "Rex"),
    ];
    const resolved = resolveRemoteSessionRelationship({
      endpoint: {
        kind: "remote-session",
        serverId: "peer-mac",
        sessionId: "parent-123",
        serverLabel: "MacBook B",
      },
      currentBasePath: "/-/relay/rex",
      currentSourceKey: asClientSummarySourceKey("host:h-rex"),
      savedHosts: hosts,
      lookupSummary: (sourceKey, sessionId) =>
        sourceKey === "host:h-mac-2" && sessionId === "parent-123"
          ? ({
              id: "parent-123",
              projectId: "proj-1",
              title: "Parent",
            } as SessionCollectionRecord)
          : undefined,
    });
    expect(resolved.href).toBe(
      "/-/relay/macbook/projects/proj-1/sessions/parent-123?host=h-mac-2",
    );
    expect(resolved.linkState).toEqual({ hostId: "h-mac-2" });
  });

  it("constructs a relay link from server projectId and relayUsername on outgoing peer launches", () => {
    const resolved = resolveRemoteSessionRelationship({
      endpoint: {
        kind: "remote-session",
        serverId: "peer-rex",
        sessionId: "worker-456",
        serverHostname: "rex",
        serverIcon: "🕋",
        relayUsername: "rex",
        projectId: "proj-work",
      },
      currentBasePath: "/-/relay/macbook",
      currentSourceKey: asClientSummarySourceKey("host:h-mac"),
      savedHosts: [savedRelay("h-mac", "macbook")],
      lookupSummary: () => undefined,
    });
    expect(resolved).toEqual({
      hostLabel: "🕋 rex",
      href: "/-/relay/rex/projects/proj-work/sessions/worker-456",
      sessionId: "worker-456",
      serverId: "peer-rex",
    });
  });

  it("returns host label and sessionId without a broken href when projectId is unknown or not in relay mode", () => {
    const endpoint = {
      kind: "remote-session" as const,
      serverId: "peer-mac",
      sessionId: "parent-789",
      serverHostname: "kmacbook",
      serverIcon: "🍏",
      relayUsername: "macbook",
    };
    const withoutProject = resolveRemoteSessionRelationship({
      endpoint,
      currentBasePath: "/-/relay/rex",
      currentSourceKey: asClientSummarySourceKey("host:h-rex"),
      savedHosts: [savedRelay("h-mac", "macbook")],
      lookupSummary: () => undefined,
    });
    expect(withoutProject.href).toBeUndefined();
    expect(withoutProject.hostLabel).toBe("🍏 kmacbook");
    expect(withoutProject.sessionId).toBe("parent-789");

    const localMode = resolveRemoteSessionRelationship({
      endpoint: { ...endpoint, projectId: "proj-1" },
      currentBasePath: "",
      currentSourceKey: asClientSummarySourceKey("local"),
      savedHosts: [savedRelay("h-mac", "macbook")],
      lookupSummary: () => undefined,
    });
    expect(localMode.href).toBeUndefined();
    expect(localMode.hostLabel).toBe("🍏 kmacbook");
  });
});
