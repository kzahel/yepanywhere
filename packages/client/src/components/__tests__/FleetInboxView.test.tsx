// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../test/pointerEventShim";
import { I18nProvider } from "../../i18n";
import type { FleetViewer } from "../../lib/fleetSessionUrl";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { FleetInboxView } from "../FleetInboxView";

const { api, viewer } = vi.hoisted(() => ({
  api: {
    refreshFleetPeer: vi.fn(async (_serverId?: string) => ({ ok: true })),
    getFleetSessionRequests: vi.fn(
      async (_serverId: string, _sessionId: string) => ({
        items: [] as unknown[],
      }),
    ),
    respondFleetSessionRequest: vi.fn(
      async (..._args: unknown[]): Promise<unknown> => ({}),
    ),
  },
  viewer: {
    basePath: "",
    origin: "http://hub.lan:3400",
    servesRelayRoutes: false,
  } as FleetViewer,
}));

vi.mock("../../api/fleetInbox", () => api);
vi.mock("../../hooks/useFleetViewer", () => ({
  useFleetViewer: () => viewer,
}));

const HUB = "hub-id";
const GYM = "gym-id";
const MAC = "mac-id";

const hosts: FleetHostSummary[] = [
  {
    serverId: HUB,
    local: true,
    icon: "☁️",
    label: "work-desktop",
    status: "connected",
    // Warm idle processes count here and have no row in a live tier.
    health: { load1: 1.26, nproc: 24, memAvailGiB: 61.7, activeSessions: 9 },
  },
  {
    serverId: GYM,
    local: false,
    icon: "🏋️",
    hostname: "gym.lan",
    status: "connected",
    health: { load1: 0.5, memAvailGiB: 7.1, activeSessions: 0 },
    webTarget: { directUrl: "http://gym.lan:3400", relayUsername: "gym" },
  },
  {
    serverId: MAC,
    local: false,
    icon: "🍏",
    label: "mac-mini",
    status: "reconnecting",
    stale: true,
    lastError: "connect timeout",
  },
];

const item = (
  serverId: string,
  sessionId: string,
  extra: Partial<FleetInboxItem> = {},
): FleetInboxItem => ({
  serverId,
  sessionId,
  projectId: `${serverId}-project`,
  projectName: "yep",
  sessionTitle: `Title ${sessionId}`,
  updatedAt: new Date().toISOString(),
  ...extra,
});

const fromHub = (sessionId: string): Pick<FleetInboxItem, "createdBy"> => ({
  createdBy: { serverId: HUB, sessionId, trust: "local-authenticated" },
});

function snapshot(
  tiers: Partial<FleetInboxResponse>,
  listed = hosts,
): FleetInboxResponse {
  return {
    revision: 1,
    observedAt: new Date().toISOString(),
    hosts: listed,
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
    ...tiers,
  };
}

/** A hub session running work on the gym and, cached, on the mac. */
const crossHost = () =>
  snapshot({
    active: [
      item(HUB, "boss", { activity: "in-turn" }),
      item(HUB, "solo", { activity: "in-turn" }),
      item(GYM, "worker", {
        activity: "in-turn",
        labels: ["wip", "reviewer"],
        modelConfig: { provider: "codex", model: "gpt-5" },
        ...fromHub("boss"),
      }),
      item(MAC, "cached", {
        activity: "in-turn",
        stale: true,
        ...fromHub("boss"),
      }),
    ],
  });

const refresh = vi.fn(async () => {});

const fleetView = (
  response: FleetInboxResponse | null,
  error?: Error,
  refreshing = false,
  orderVersion = 1,
) => (
  <I18nProvider>
    <MemoryRouter>
      <FleetInboxView
        fleet={{
          snapshot: response,
          orderVersion,
          loading: response === null && !error,
          error: error ?? null,
          unavailable: false,
          refresh,
          refreshing,
        }}
      />
    </MemoryRouter>
  </I18nProvider>
);

const renderFleet = (response: FleetInboxResponse | null, error?: Error) =>
  render(fleetView(response, error));

const tree = (key: string) =>
  document.querySelector<HTMLElement>(`[data-fleet-tree="${key}"]`)!;
const child = (key: string) =>
  document.querySelector<HTMLElement>(`[data-fleet-child="${key}"]`)!;
const hostChip = (serverId: string) =>
  document.querySelector<HTMLElement>(`[data-fleet-host="${serverId}"]`)!;
const treeKeys = () =>
  [...document.querySelectorAll("[data-fleet-tree]")].map((node) =>
    node.getAttribute("data-fleet-tree"),
  );

beforeEach(() => {
  localStorage.clear();
  invalidateLocalStorageValues();
  for (const mock of [...Object.values(api), refresh]) mock.mockClear();
});
afterEach(cleanup);

describe("FleetInboxView host strip", () => {
  it("shows each server with its emoji, name, live rows and CPU load", () => {
    renderFleet(crossHost());
    const hub = within(hostChip(HUB));
    expect(hub.getByText("☁️")).toBeTruthy();
    expect(hub.getByText("work-desktop")).toBeTruthy();
    const count = hub.getByTestId("fleet-host-active");
    expect(count.textContent).toBe("2");
    expect(count.getAttribute("aria-label")).toBe("2 active");
    expect(count.getAttribute("data-tooltip")).toBe("2 active");
    expect(hub.getByText("load 1.3/24").getAttribute("title")).toBe(
      "1-minute CPU load 1.3 across 24 cores",
    );
    // A server with no label is named by its hostname, and one that reports
    // no core count shows no load.
    const gym = within(hostChip(GYM));
    expect(gym.getByText("gym.lan")).toBeTruthy();
    expect(gym.getByRole("img", { name: "1 active" })).toBeTruthy();
    expect(
      hostChip(GYM).querySelector("[data-fleet-host-telemetry]"),
    ).toBeNull();
    expect(screen.getByTestId("fleet-host-strip").textContent).not.toMatch(
      /\d(\.\d)?\s*G/,
    );
    expect(screen.getByTestId("fleet-connection-summary").textContent).toBe(
      "2/3 warm · 1 reconnecting",
    );
  });

  it("counts a server's attention rows ahead of its active ones", () => {
    const waiting = (sessionId: string) =>
      item(GYM, sessionId, { pendingInputType: "tool-approval" });
    const running = [
      item(GYM, "x", { activity: "in-turn" }),
      item(GYM, "y", { activity: "in-turn" }),
    ];
    const view = renderFleet(
      snapshot({ needsAttention: [waiting("a")], active: running }),
    );
    const attention = () =>
      within(hostChip(GYM)).getByTestId("fleet-host-attention");
    expect(attention().textContent).toBe("1");
    expect(attention().getAttribute("aria-label")).toBe(
      "1 needs attention · 2 active",
    );
    view.rerender(
      fleetView(snapshot({ needsAttention: [waiting("a"), waiting("b")] })),
    );
    expect(attention().getAttribute("aria-label")).toBe("2 need attention");
    // The hub reports sessions of its own, but none is listed as live.
    expect(within(hostChip(HUB)).queryByRole("img")).toBeNull();
  });

  it("marks a server that is not answering and retries only that one", async () => {
    renderFleet(crossHost());
    const mac = hostChip(MAC);
    expect(mac.getAttribute("data-fleet-host-status")).toBe("reconnecting");
    expect(mac.getAttribute("data-fleet-host-stale")).toBe("true");
    expect(within(mac).getByText("reconnecting")).toBeTruthy();
    expect(within(hostChip(GYM)).queryByTestId("fleet-host-retry")).toBeNull();
    expect(within(hostChip(HUB)).queryByTestId("fleet-host-retry")).toBeNull();

    fireEvent.click(
      within(mac).getByRole("button", { name: "Retry mac-mini" }),
    );
    await waitFor(() =>
      expect(api.refreshFleetPeer).toHaveBeenCalledExactlyOnceWith(MAC),
    );
  });

  it("filters to one server while its launcher still heads the tree", () => {
    renderFleet(crossHost());
    expect(treeKeys()).toEqual([`${HUB}:boss`, `${HUB}:solo`]);

    fireEvent.click(within(hostChip(GYM)).getByTestId("fleet-host-chip"));
    expect(treeKeys()).toEqual([`${HUB}:boss`]);
    fireEvent.click(
      document.querySelector(`[data-fleet-tree-toggle="${HUB}:boss"]`)!,
    );
    expect(child(`${GYM}:worker`)).toBeTruthy();
    expect(child(`${MAC}:cached`)).toBeNull();

    fireEvent.click(screen.getByTestId("fleet-host-all"));
    expect(treeKeys()).toEqual([`${HUB}:boss`, `${HUB}:solo`]);
  });
});

describe("FleetInboxView trees", () => {
  it("shows rows in the feed's order, whatever their age, and refreshes", () => {
    const aged = (first: number, second: number) =>
      snapshot({
        active: [
          item(HUB, "one", { updatedAt: new Date(first).toISOString() }),
          item(GYM, "two", { updatedAt: new Date(second).toISOString() }),
        ],
      });
    const now = Date.now();
    const view = renderFleet(aged(now, now - 1000));
    const card = tree(`${GYM}:two`);
    view.rerender(fleetView(aged(now, now + 1000)));
    expect(treeKeys()).toEqual([`${HUB}:one`, `${GYM}:two`]);
    expect(tree(`${GYM}:two`)).toBe(card);

    fireEvent.click(screen.getByTestId("fleet-refresh"));
    expect(refresh).toHaveBeenCalledOnce();
    view.rerender(fleetView(aged(now, now + 1000), undefined, true));
    fireEvent.click(screen.getByTestId("fleet-refresh"));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("nests sessions on other servers under the session that launched them", () => {
    renderFleet(crossHost());
    expect(
      screen.getByTestId("fleet-layout").querySelector('[aria-checked="true"]')
        ?.textContent,
    ).toBe("Grouped");
    const boss = tree(`${HUB}:boss`);
    expect(
      [
        ...within(boss)
          .getByTestId("fleet-host-spread")
          .querySelectorAll("span"),
      ].map((node) => node.textContent),
    ).toEqual(["☁️", "🏋️", "🍏"]);

    fireEvent.click(within(boss).getByRole("button", { expanded: false }));
    const worker = within(child(`${GYM}:worker`));
    expect(worker.getByText("Title worker")).toBeTruthy();
    expect(worker.getByRole("img", { name: "gym.lan" }).textContent).toBe("🏋️");
    expect(worker.getByTestId("fleet-remote-from").textContent).toBe(
      "remote from ☁️",
    );
    // The role label leads, whatever order the labels were saved in.
    expect(worker.getByTestId("fleet-role").textContent).toBe("reviewer");
    expect(worker.queryByTestId("fleet-cached")).toBeNull();
    expect(
      within(child(`${MAC}:cached`)).getByTestId("fleet-cached").textContent,
    ).toBe("cached");
  });

  describe("when the first of a tree's running children finishes", () => {
    const childOf = (creator: string, sessionId: string) =>
      item(GYM, sessionId, { activity: "in-turn", ...fromHub(creator) });
    const [a1, b, a2] = [
      childOf("a", "a1"),
      childOf("b", "b1"),
      childOf("a", "a2"),
    ];
    const parents = {
      [`${HUB}:a`]: item(HUB, "a"),
      [`${HUB}:b`]: item(HUB, "b"),
    };
    const working = () => snapshot({ active: [a1, b, a2], parents });
    const finished = () =>
      snapshot({ active: [b, a2], recentActivity: [a1], parents });
    const activeTrees = () =>
      [
        ...document.querySelectorAll(
          '[data-fleet-section="active"] [data-fleet-tree]',
        ),
      ].map((node) => node.getAttribute("data-fleet-tree"));
    const treeA = `${HUB}:a`;
    const treeB = `${HUB}:b`;

    it("keeps the cards in place until a refresh", () => {
      const view = renderFleet(working());
      expect(activeTrees()).toEqual([treeA, treeB]);
      view.rerender(fleetView(finished()));
      expect(activeTrees()).toEqual([treeA, treeB]);
      // Later updates keep the held order, not the rows'.
      view.rerender(fleetView(finished()));
      expect(activeTrees()).toEqual([treeA, treeB]);
      view.rerender(fleetView(finished(), undefined, false, 2));
      expect(activeTrees()).toEqual([treeB, treeA]);
    });

    it("starts over from the rows when a filter or the layout changes", () => {
      const view = renderFleet(working());
      view.rerender(fleetView(finished()));
      fireEvent.click(within(hostChip(GYM)).getByTestId("fleet-host-chip"));
      expect(activeTrees()).toEqual([treeB, treeA]);
      fireEvent.click(screen.getByRole("radio", { name: "Flat" }));
      expect(activeTrees()).toEqual([`${GYM}:b1`, `${GYM}:a2`]);
    });
  });

  it("links a local session in the app and a peer's in a new tab", () => {
    renderFleet(crossHost());
    const boss = tree(`${HUB}:boss`);
    fireEvent.click(within(boss).getByRole("button", { expanded: false }));

    const local = boss.querySelector<HTMLAnchorElement>(
      '[data-fleet-link="local"]',
    )!;
    expect(local.getAttribute("href")).toBe(
      `/projects/${HUB}-project/sessions/boss`,
    );
    expect(local.getAttribute("target")).toBeNull();
    expect(local.querySelector("[data-fleet-external-mark]")).toBeNull();

    const external = child(`${GYM}:worker`).querySelector<HTMLAnchorElement>(
      '[data-fleet-link="external"]',
    )!;
    expect(external.getAttribute("href")).toBe(
      `http://gym.lan:3400/projects/${GYM}-project/sessions/worker`,
    );
    expect(external.getAttribute("target")).toBe("_blank");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");
    expect(external.querySelector("[data-fleet-external-mark]")).toBeTruthy();

    // The mac has no web address: its row is content, with the reason.
    const unlinked = child(`${MAC}:cached`).querySelector<HTMLElement>(
      '[data-fleet-link="none"]',
    )!;
    expect(unlinked.tagName).toBe("SPAN");
    expect(unlinked.getAttribute("title")).toBe(
      "No web address is configured for mac-mini",
    );
  });

  it("shows the launch route on each row when Flat, and remembers Flat", () => {
    const first = renderFleet(crossHost());
    fireEvent.click(screen.getByRole("radio", { name: "Flat" }));
    expect(treeKeys()).toEqual([
      `${HUB}:boss`,
      `${HUB}:solo`,
      `${GYM}:worker`,
      `${MAC}:cached`,
    ]);
    const worker = within(tree(`${GYM}:worker`));
    const route = worker.getByTestId("fleet-route");
    expect(route.textContent).toBe("☁️→🏋️");
    expect(route.getAttribute("aria-label")).toBe(
      "Launched from work-desktop, runs on gym.lan",
    );
    expect(worker.getByTestId("fleet-via-parent").textContent).toBe(
      "via ☁️ Title boss",
    );
    expect(within(tree(`${HUB}:boss`)).queryByTestId("fleet-route")).toBeNull();

    first.unmount();
    renderFleet(crossHost());
    expect(treeKeys()).toHaveLength(4);
  });

  it("names a launching server the fleet does not list from the row", () => {
    const launchedElsewhere = (serverId: string) =>
      snapshot({
        active: [
          item(HUB, "worker", {
            activity: "in-turn",
            createdBy: {
              serverId: "away-id",
              sessionId: "boss",
              trust: "peer-attested",
            },
            createdByPeer: {
              serverId,
              sessionId: "boss",
              serverIcon: "🚀",
              serverLabel: "away",
            },
          }),
        ],
      });
    const view = renderFleet(launchedElsewhere("away-id"));
    const route = screen.getByTestId("fleet-route");
    expect(route.textContent).toBe("🚀→☁️");
    expect(route.getAttribute("aria-label")).toBe(
      "Launched from away, runs on work-desktop",
    );
    expect(screen.getByTestId("fleet-via-parent").textContent).toBe(
      "via 🚀 away",
    );
    // Details of some other server are not borrowed.
    view.rerender(fleetView(launchedElsewhere("other-id")));
    expect(screen.getByTestId("fleet-route").textContent).toBe("🖥️→☁️");
  });

  it("says when a root is unread or holds only background work", () => {
    renderFleet(
      snapshot({
        active: [
          item(HUB, "boss", {
            hasUnread: true,
            providerPhase: { phase: "background" },
          }),
          item(GYM, "worker", { activity: "in-turn", ...fromHub("boss") }),
          item(HUB, "held", { providerPhase: { phase: "background" } }),
        ],
      }),
    );
    const boss = within(tree(`${HUB}:boss`));
    expect(boss.getByText("Unread")).toBeTruthy();
    expect(boss.getByText("parent bg")).toBeTruthy();
    // In the Background section the section already says so.
    const held = within(tree(`${HUB}:held`));
    expect(held.queryByText("Unread")).toBeNull();
    expect(held.queryByText("parent bg")).toBeNull();
  });

  it("keeps the last rows on screen when the stream fails", () => {
    renderFleet(crossHost(), new Error("stream down"));
    expect(screen.getByText(/stream down/)).toBeTruthy();
    expect(treeKeys()).toEqual([`${HUB}:boss`, `${HUB}:solo`]);
  });
});

describe("FleetInboxView approvals", () => {
  const blocked = (extra: Partial<FleetInboxItem> = {}) =>
    snapshot({
      needsAttention: [
        item(GYM, "worker", {
          pendingInputType: "tool-approval",
          pendingRequestId: "req-1",
          ...fromHub("boss"),
          ...extra,
        }),
      ],
      active: [item(HUB, "boss", { activity: "in-turn" })],
    });

  it("opens the tree of a child blocked on a peer and answers it inline", async () => {
    renderFleet(blocked());
    const boss = tree(`${HUB}:boss`);
    expect(
      boss.closest("[data-fleet-section]")?.getAttribute("data-fleet-section"),
    ).toBe("needsAttention");
    // No click: a blocked child opens its tree.
    const worker = within(child(`${GYM}:worker`));
    expect(worker.getByText("Approval")).toBeTruthy();

    fireEvent.click(worker.getByTestId("fleet-approve"));
    await waitFor(() => expect(worker.getByText("Allowed")).toBeTruthy());
    expect(api.respondFleetSessionRequest).toHaveBeenCalledExactlyOnceWith(
      GYM,
      "worker",
      "req-1",
      "approve",
    );
    expect(api.getFleetSessionRequests).not.toHaveBeenCalled();
    expect(worker.queryByTestId("fleet-approve")).toBeNull();
  });

  it("keeps a sent answer through unrelated updates, until the next request", async () => {
    const view = renderFleet(blocked());
    const worker = () => within(child(`${GYM}:worker`));
    fireEvent.click(worker().getByTestId("fleet-approve"));
    await waitFor(() => expect(worker().getByText("Allowed")).toBeTruthy());
    const updatedAt = new Date(Date.now() + 60_000).toISOString();
    view.rerender(fleetView(blocked({ updatedAt })));
    expect(worker().getByText("Allowed")).toBeTruthy();
    view.rerender(fleetView(blocked({ updatedAt, pendingRequestId: "req-2" })));
    expect(worker().queryByText("Allowed")).toBeNull();
    expect(worker().getByTestId("fleet-approve")).toBeTruthy();
  });

  it("looks up the request when the row carries no id", async () => {
    api.getFleetSessionRequests.mockResolvedValueOnce({
      items: [
        { id: "found", kind: "permission", description: "", canRespond: true },
      ],
    });
    renderFleet(blocked({ pendingRequestId: undefined }));
    fireEvent.click(within(child(`${GYM}:worker`)).getByTestId("fleet-deny"));
    await waitFor(() =>
      expect(api.respondFleetSessionRequest).toHaveBeenCalledExactlyOnceWith(
        GYM,
        "worker",
        "found",
        "deny",
      ),
    );
    expect(api.getFleetSessionRequests).toHaveBeenCalledExactlyOnceWith(
      GYM,
      "worker",
    );
    expect(within(child(`${GYM}:worker`)).getByText("Denied")).toBeTruthy();
  });

  it("reports a refused answer and leaves both choices available", async () => {
    api.respondFleetSessionRequest.mockRejectedValueOnce(
      new Error("peer offline"),
    );
    renderFleet(blocked());
    const worker = within(child(`${GYM}:worker`));
    fireEvent.click(worker.getByTestId("fleet-approve"));
    const alert = await worker.findByRole("alert");
    expect(alert.textContent).toBe("Could not answer: peer offline");
    expect(
      worker.getByTestId("fleet-approve").getAttribute("aria-busy"),
    ).toBeNull();
    expect(worker.getByTestId("fleet-deny")).toBeTruthy();
  });

  it("offers no inline answer for a question", () => {
    renderFleet(
      blocked({ pendingInputType: "user-question", pendingRequestId: "q" }),
    );
    const worker = within(child(`${GYM}:worker`));
    expect(worker.getByText("Question")).toBeTruthy();
    expect(worker.queryByTestId("fleet-approval")).toBeNull();
  });
});
