// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalSessionItem } from "../../api/globalSessionItem";
import { selectRecentSessionRecords } from "../clientSummaryQueries";
import { asClientSummarySourceKey } from "../clientSourceIdentity";
import type { ClientSummarySourceKey } from "../clientSummarySourceKey";
import { retainBackgroundRecentSessions } from "../multiHostWorkspaceRecent";
import { createSourceRuntimeRegistry } from "../sourceRuntime";
import { FakeSourceTransport } from "../transport";

const releases: Array<() => void> = [];

// The feed debounces its reads for a second.
beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const release of releases.splice(0)) release();
  vi.useRealTimers();
});

function session(id: string, minutesAgo: number): GlobalSessionItem {
  return {
    id,
    title: `Session ${id}`,
    updatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    provider: "claude",
    projectId: "project",
    projectName: "Project",
    ownership: { owner: "none" },
    hasUnread: false,
  } as GlobalSessionItem;
}

/** A real background host runtime whose `/sessions` page the test scripts. */
function backgroundHost(name: string) {
  let page: GlobalSessionItem[] = [];
  const sessionReads: string[] = [];
  const transport = new FakeSourceTransport({
    kind: "secure",
    fetch: async <T>(path: string) => {
      if (path === "/version") return { capabilities: [] } as T;
      sessionReads.push(path);
      return { sessions: page, hasMore: false } as T;
    },
  });
  const registry = createSourceRuntimeRegistry();
  const sourceKey = asClientSummarySourceKey(`host:${name}`);
  registry.registerSourceTransport(sourceKey, {
    kind: "custom",
    createTransport: () => transport,
  });
  const runtime = registry.getOrCreateSourceRuntime(sourceKey);
  releases.push(runtime.summary.retainActivitySubscription());
  let activityId: string | null = null;
  // The host's activity stream subscribes asynchronously, as in the pool.
  const activity = async () => {
    if (activityId) return activityId;
    await vi.waitFor(() =>
      expect(transport.getSubscriptions("activity")).toHaveLength(1),
    );
    activityId = transport.getSubscriptions("activity")[0]!.id;
    transport.openSubscription(activityId);
    return activityId;
  };
  return {
    runtime,
    sessionReads,
    setPage: (next: GlobalSessionItem[]) => {
      page = next;
    },
    emit: async (eventType: string, data: object) =>
      transport.emitSubscriptionEvent(await activity(), eventType, data),
    recentIds: () =>
      selectRecentSessionRecords(runtime.summary.getSnapshot()).map(
        (record) => record.id,
      ),
  };
}

const routeSource = (key: ClientSummarySourceKey) => ({
  getCurrentSourceKey: () => key,
  subscribeCurrentSourceKey: () => () => {},
});

describe("background Recent feed", () => {
  it("keeps a background host's read sessions in its Recent feed, shared and activity-driven", async () => {
    const host = backgroundHost("beta");
    host.setPage([session("read-earlier", 30)]);
    const options = routeSource(asClientSummarySourceKey("host:route"));

    // The desktop rail and the mobile overlay share one feed.
    const releaseRail = retainBackgroundRecentSessions(host.runtime, options);
    const releaseOverlay = retainBackgroundRecentSessions(
      host.runtime,
      options,
    );
    await vi.waitFor(() => expect(host.recentIds()).toEqual(["read-earlier"]));
    expect(host.sessionReads).toEqual([
      "/sessions?limit=30&summaryMode=retained",
    ]);

    host.setPage([session("read-later", 0), session("read-earlier", 30)]);
    // A catalog change carries no row; the feed's own read brings it in.
    await host.emit("session-catalog-updated", {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.recentIds()).toContain("read-later");
    expect(host.sessionReads).toHaveLength(2);

    releaseRail();
    releaseOverlay();
    await host.emit("session-catalog-updated", {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(host.sessionReads).toHaveLength(2);
  });

  it("leaves the route's own host to the sidebar feed", async () => {
    const host = backgroundHost("alpha");
    releases.push(
      retainBackgroundRecentSessions(
        host.runtime,
        routeSource(host.runtime.sourceKey),
      ),
    );
    await Promise.resolve();
    expect(host.sessionReads).toEqual([]);
  });
});
