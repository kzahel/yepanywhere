import type {
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import {
  buildFleetSections,
  type FleetFilters,
  type FleetLayout,
  type FleetTreeSections,
  fleetHostSpread,
  fleetLaunchRoute,
  fleetProjectOptions,
  fleetSessionKey,
  indexFleetInbox,
  summarizeFleetConnections,
} from "../fleetInboxHierarchy";

const HUB = "hub";
const GYM = "gym";
const MAC = "mac";

const item = (
  serverId: string,
  sessionId: string,
  extra: Partial<FleetInboxItem> = {},
): FleetInboxItem => ({
  serverId,
  sessionId,
  projectId: "p",
  projectName: "yep",
  updatedAt: "2026-12-26T00:00:00.000Z",
  ...extra,
});

const launchedBy = (
  serverId: string,
  sessionId: string,
): Pick<FleetInboxItem, "createdBy"> => ({
  createdBy: { serverId, sessionId, trust: "peer-attested" },
});

const host = (
  serverId: string,
  extra: Partial<FleetHostSummary> = {},
): FleetHostSummary => ({
  serverId,
  local: serverId === HUB,
  status: "connected",
  ...extra,
});

function fleet(
  tiers: Partial<
    Pick<
      FleetInboxResponse,
      "needsAttention" | "active" | "recentActivity" | "unread8h" | "unread24h"
    >
  >,
  parents: FleetInboxItem[] = [],
  hiddenChildCounts?: Record<string, number>,
): FleetInboxResponse {
  return {
    revision: 1,
    observedAt: "2026-12-26T00:00:00.000Z",
    hosts: [host(HUB), host(GYM), host(MAC)],
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
    ...tiers,
    parents: Object.fromEntries(
      parents.map((parent) => [
        fleetSessionKey(parent.serverId, parent.sessionId),
        parent,
      ]),
    ),
    hiddenChildCounts,
  };
}

const sections = (
  response: FleetInboxResponse,
  layout: FleetLayout = "grouped",
  filters?: FleetFilters,
) => buildFleetSections(indexFleetInbox(response), layout, filters);

/** Non-empty sections as `root[child,child]`, by composite key. */
function shape(result: FleetTreeSections): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(result)
      .filter(([, groups]) => groups.length > 0)
      .map(([section, groups]) => [
        section,
        groups.map(({ root, children }) =>
          children.length
            ? `${root.sessionId}[${children.map((child) => child.item.sessionId).join(",")}]`
            : root.sessionId,
        ),
      ]),
  );
}

describe("buildFleetSections", () => {
  it("nests a session under the creator that launched it from another server", () => {
    const result = sections(
      fleet({
        active: [
          item(HUB, "boss", { activity: "in-turn" }),
          item(GYM, "worker", {
            activity: "in-turn",
            ...launchedBy(HUB, "boss"),
          }),
          item(MAC, "review", {
            activity: "in-turn",
            ...launchedBy(GYM, "worker"),
          }),
        ],
      }),
    );
    expect(shape(result)).toEqual({
      active: ["hub:boss[gym:worker,mac:review]"],
    });
    expect(fleetHostSpread(result.active[0]!)).toEqual([HUB, GYM, MAC]);
  });

  it("stitches through an ancestor that is in no tier", () => {
    const result = sections(
      fleet(
        {
          active: [
            item(GYM, "worker", {
              activity: "in-turn",
              ...launchedBy(HUB, "boss"),
            }),
          ],
        },
        [item(HUB, "boss")],
        { "hub:boss": 3 },
      ),
    );
    expect(shape(result)).toEqual({ active: ["hub:boss[gym:worker]"] });
    const [tree] = result.active;
    expect(tree?.rootSection).toBeNull();
    expect(tree?.root.item).toMatchObject({ serverId: HUB, sessionId: "boss" });
    expect(tree?.hiddenChildCount).toBe(3);
  });

  it("keeps sessions that share an id on different servers apart", () => {
    const result = sections(
      fleet(
        {
          active: [
            item(HUB, "same", { activity: "in-turn" }),
            item(GYM, "same", { activity: "in-turn" }),
            // Its creator is the gym's `same`, never the hub's.
            item(GYM, "child", {
              activity: "in-turn",
              createdBySessionId: "same",
              createdBy: {
                serverId: GYM,
                sessionId: "same",
                trust: "local-authenticated",
              },
            }),
          ],
        },
        [],
        { "hub:same": 1, "gym:same": 4 },
      ),
    );
    expect(shape(result)).toEqual({
      active: ["hub:same", "gym:same[gym:child]"],
    });
    expect(result.active.map((tree) => tree.hiddenChildCount)).toEqual([1, 4]);
    expect(result.active.map((tree) => tree.root.item.serverId)).toEqual([
      HUB,
      GYM,
    ]);
  });

  it("falls back to the same-server creator id of an older peer row", () => {
    const result = sections(
      fleet({
        active: [
          item(GYM, "parent", { activity: "in-turn" }),
          item(GYM, "child", {
            activity: "in-turn",
            createdBySessionId: "parent",
          }),
        ],
      }),
    );
    expect(shape(result)).toEqual({ active: ["gym:parent[gym:child]"] });
  });

  it("keeps the root of a tree when filtering to a server its children run on", () => {
    const response = fleet({
      active: [
        item(HUB, "boss", { activity: "in-turn" }),
        item(HUB, "solo", { activity: "in-turn" }),
        item(GYM, "worker", {
          activity: "in-turn",
          ...launchedBy(HUB, "boss"),
        }),
      ],
    });
    const result = sections(response, "grouped", { serverId: GYM });
    // The hub's other session is filtered out; the launcher still heads the
    // gym's work, out of any tier.
    expect(shape(result)).toEqual({ active: ["hub:boss[gym:worker]"] });
    expect(result.active[0]?.rootSection).toBeNull();
    expect(result.active[0]?.rootState).toBe("active");
    expect(shape(sections(response, "grouped", { serverId: HUB }))).toEqual({
      active: ["hub:boss", "hub:solo"],
    });
  });

  it("drops an ancestor outside the project filter, leaving its children top-level", () => {
    const result = sections(
      fleet({
        active: [
          item(HUB, "boss", { activity: "in-turn", projectName: "dotfiles" }),
          item(GYM, "worker", {
            activity: "in-turn",
            ...launchedBy(HUB, "boss"),
          }),
        ],
      }),
      "grouped",
      { projectName: "yep" },
    );
    expect(shape(result)).toEqual({ active: ["gym:worker"] });
  });

  it("never heads a tree with an ancestor its own visibility hides", () => {
    const response = (
      inboxVisibility: FleetInboxItem["inboxVisibility"],
      extra: Partial<FleetInboxItem> = {},
    ) =>
      fleet(
        {
          active: [
            item(GYM, "worker", {
              activity: "in-turn",
              ...launchedBy(HUB, "boss"),
            }),
          ],
        },
        [
          item(HUB, "boss", {
            inboxVisibility,
            ...launchedBy(MAC, "top"),
            ...extra,
          }),
          item(MAC, "top"),
        ],
      );
    for (const visibility of ["active-only", "attention-only"] as const)
      expect(shape(sections(response(visibility)))).toEqual({
        active: ["gym:worker"],
      });
    // While it qualifies, it heads the tree as any other ancestor does.
    for (const shown of [
      response("active-only", { activity: "in-turn" }),
      response("attention-only", { pendingInputType: "tool-approval" }),
      response("default"),
    ])
      expect(shape(sections(shown))).toEqual({
        active: ["mac:top[gym:worker]"],
      });
  });

  it("puts a tree in Needs Attention when a child on a peer is blocked", () => {
    const result = sections(
      fleet({
        needsAttention: [
          item(GYM, "worker", {
            pendingInputType: "tool-approval",
            pendingRequestId: "req-1",
            ...launchedBy(HUB, "boss"),
          }),
        ],
        active: [item(HUB, "boss", { activity: "in-turn" })],
      }),
    );
    expect(shape(result)).toEqual({
      needsAttention: ["hub:boss[gym:worker]"],
    });
    const [tree] = result.needsAttention;
    expect(tree?.rootState).toBe("active");
    expect(tree?.childCounts.attention).toBe(1);
    expect(tree?.children[0]?.status).toBe("attention");
  });

  it("keeps cached rows of an unreachable server in their trees", () => {
    const result = sections(
      fleet({
        active: [
          item(HUB, "boss", { activity: "in-turn" }),
          item(GYM, "worker", {
            activity: "in-turn",
            stale: true,
            ...launchedBy(HUB, "boss"),
          }),
        ],
        recentActivity: [item(GYM, "done", { stale: true })],
      }),
    );
    expect(shape(result)).toEqual({
      active: ["hub:boss[gym:worker]"],
      recentActivity: ["gym:done"],
    });
    expect(result.active[0]?.children[0]?.item.item.stale).toBe(true);
    expect(result.recentActivity[0]?.root.item.stale).toBe(true);
  });

  it("cuts a creation cycle that crosses servers", () => {
    const result = sections(
      fleet({
        active: [
          item(HUB, "a", { activity: "in-turn", ...launchedBy(GYM, "b") }),
          item(GYM, "b", { activity: "in-turn", ...launchedBy(HUB, "a") }),
        ],
      }),
    );
    expect(shape(result)).toEqual({ active: ["gym:b[hub:a]"] });
  });

  it("gives every row its own card when Flat, with its launch route", () => {
    const worker = item(GYM, "worker", {
      activity: "in-turn",
      ...launchedBy(HUB, "boss"),
    });
    const boss = item(HUB, "boss", { activity: "in-turn" });
    const result = sections(fleet({ active: [boss, worker] }), "flat");
    expect(shape(result)).toEqual({ active: ["hub:boss", "gym:worker"] });
    expect(fleetLaunchRoute(worker)).toEqual({ from: HUB, to: GYM });
    expect(fleetLaunchRoute(boss)).toBeNull();
    // A same-server creator is a parent, not a route.
    expect(
      fleetLaunchRoute(item(GYM, "x", launchedBy(GYM, "worker"))),
    ).toBeNull();
  });

  it("splits background-held rows into their own section", () => {
    const result = sections(
      fleet({
        active: [
          item(GYM, "held", { providerPhase: { phase: "background" } }),
          item(GYM, "busy", { activity: "in-turn" }),
        ],
      }),
    );
    expect(shape(result)).toEqual({
      active: ["gym:busy"],
      background: ["gym:held"],
    });
  });
});

describe("fleet summaries", () => {
  it("offers projects by name across servers, busiest first", () => {
    const index = indexFleetInbox(
      fleet({
        active: [
          item(HUB, "a", { projectId: "hub-yep" }),
          item(GYM, "b", { projectId: "gym-yep" }),
          item(GYM, "c", { projectName: "dotfiles" }),
        ],
      }),
    );
    expect(fleetProjectOptions(index, undefined)).toEqual([
      { name: "yep", count: 2 },
      { name: "dotfiles", count: 1 },
    ]);
    expect(fleetProjectOptions(index, "gone", 1)).toEqual([
      { name: "yep", count: 2 },
      { name: "gone", count: 0 },
    ]);
  });

  it("counts a host as warm only while its rows are current", () => {
    expect(
      summarizeFleetConnections([
        host(HUB),
        host(GYM, { stale: true }),
        host(MAC, { status: "reconnecting", stale: true }),
        host("deck", { status: "offline", stale: true }),
        host("old", { status: "unsupported" }),
      ]),
    ).toEqual({ total: 5, warm: 1, reconnecting: 2, unavailable: 2 });
  });
});
