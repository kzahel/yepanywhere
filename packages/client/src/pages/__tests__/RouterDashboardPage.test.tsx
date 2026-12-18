// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  AgentAuthRouterOverview,
  AgentAuthRouterRecovery,
} from "@yep-anywhere/shared";
import type { AgentAuthRouterDashboardSnapshot } from "@yep-anywhere/shared/agent-auth-router";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RouterDashboardStreamExit,
  RouterDashboardStreamHandlers,
} from "../../api/routerDashboard";
import {
  elapsedPercent,
  groupAccountResets,
  quotaLabel,
  quotaPaceLevel,
} from "../../components/router-dashboard/quotaUtils";
import english from "../../i18n/en.json";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { UI_KEYS } from "../../lib/storageKeys";
import { RouterDashboardPage } from "../RouterDashboardPage";
import { RouterSidebarSetting } from "../settings/RouterSidebarSetting";

interface StreamCall {
  connectionId: string;
  range: string;
  handlers: RouterDashboardStreamHandlers;
  signal: AbortSignal;
  resolve: (exit: RouterDashboardStreamExit) => void;
}

const fixture = vi.hoisted(() => ({
  capabilities: [
    "agent-auth-router",
    "agent-auth-router-recovery",
    "agent-auth-router-pools",
    "agent-auth-router-multi",
    "agent-auth-router-dashboard",
  ] as string[],
  username: null as string | null,
  streamCalls: [] as StreamCall[],
  api: {
    routerConnectionsRecovery: vi.fn(),
    routerConnectionOverview: vi.fn(),
    routerConnectionRefreshOverview: vi.fn(),
    routerRecovery: vi.fn(),
    routerStatus: vi.fn(),
    routerOverview: vi.fn(),
    routerRefreshOverview: vi.fn(),
    routerAccounts: vi.fn(),
  },
  dashboardApi: {
    fetchRouterDashboard: vi.fn(),
    streamRouterDashboard: vi.fn(),
  },
}));

const translate = (key: string, params?: Record<string, unknown>) => {
  let value = (english as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replace(`{${name}}`, String(replacement));
  }
  return value;
};

vi.mock("../../api/client", () => ({ api: fixture.api }));
vi.mock("../../api/routerDashboard", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../api/routerDashboard")>();
  return {
    ...actual,
    fetchRouterDashboard: fixture.dashboardApi.fetchRouterDashboard,
    streamRouterDashboard: fixture.dashboardApi.streamRouterDashboard,
  };
});
vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({
    version: { capabilities: fixture.capabilities },
    loading: false,
  }),
}));
vi.mock("../../hooks/useActingPrincipal", () => ({
  useActingPrincipal: () => ({
    principal: { username: fixture.username, switched: false },
    resolved: true,
  }),
}));
vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "",
}));
vi.mock("../../layouts", () => ({
  MainContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  useNavigationLayout: () => ({ isWideScreen: true, openSidebar: vi.fn() }),
}));
vi.mock("../../components/PageHeader", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: translate }) }));

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function makeOverview(nowMs: number): AgentAuthRouterOverview {
  const in2h = new Date(nowMs + 2 * 3_600_000).toISOString();
  const in12h = new Date(nowMs + 12 * 3_600_000).toISOString();
  const in4d = new Date(nowMs + 4 * 86_400_000).toISOString();
  return {
    observedAt: new Date(nowMs).toISOString(),
    quotaFreshSeconds: 120,
    canManagePools: false,
    pools: [
      {
        id: "pool-claude",
        name: "Main Claude",
        provider: "claude",
        accountIds: ["acct-a"],
        policy: "weekly-pace",
        revision: 1,
        bindings: [],
      },
    ],
    accounts: [
      {
        id: "acct-a",
        displayName: "Work Claude",
        provider: "claude",
        enabled: true,
        renewal: "manual",
        freshness: "fresh",
        models: [],
        catalogAt: new Date(nowMs).toISOString(),
        attemptedAt: new Date(nowMs).toISOString(),
        error: null,
        quota: {
          observedAt: new Date(nowMs - 60_000).toISOString(),
          source: "inference",
          limitResets: {
            observedAt: new Date(nowMs).toISOString(),
            available: 2,
            resets: [
              {
                label: "Daily reset",
                available: 1,
                total: 1,
                expiresAt: in12h,
                usableNow: true,
              },
              {
                label: "Weekly reset",
                available: 1,
                total: 1,
                expiresAt: in4d,
                usableNow: true,
              },
            ],
          },
        },
        windows: [
          {
            bucket: "five_hour",
            windowMinutes: 300,
            usedPercent: 60,
            remainingPercent: 40,
            resetsAt: in2h,
            scope: "all",
          },
        ],
      },
      {
        id: "acct-b",
        displayName: "Personal Codex",
        provider: "codex",
        enabled: true,
        renewal: "manual",
        freshness: "fresh",
        models: [],
        catalogAt: new Date(nowMs).toISOString(),
        attemptedAt: new Date(nowMs).toISOString(),
        error: null,
        quota: {
          observedAt: new Date(nowMs - 60_000).toISOString(),
          source: "probe",
        },
        windows: [
          {
            bucket: "codex:primary",
            windowMinutes: 300,
            usedPercent: 25,
            remainingPercent: 75,
            resetsAt: in2h,
            scope: "all",
          },
        ],
      },
    ],
  };
}

function makeSnapshot(
  nowMs: number,
  overrides: Partial<AgentAuthRouterDashboardSnapshot> = {},
): AgentAuthRouterDashboardSnapshot {
  return {
    integrationId: "int-1",
    integrationName: "Yep Anywhere",
    grantAll: true,
    showFableQuota: false,
    limitResetsEnabled: true,
    range: "1h",
    overview: makeOverview(nowMs),
    live: {
      at: nowMs,
      scopes: {
        all: {
          active: 2,
          rate: { input: 60, cacheRead: 120, cacheWrite: 0, output: 30 },
          minute: {
            requests: 10,
            errors: 1,
            input: 600,
            cacheRead: 2400,
            cacheWrite: 0,
            output: 300,
          },
        },
      },
      quota: {},
      quotaAt: {},
      quotaChecking: [],
    },
    requests: [
      {
        id: 1,
        startedAt: nowMs - 10_000,
        endedAt: null,
        client: "Yep Anywhere",
        accountId: "acct-a",
        poolId: "pool-claude",
        sessionId: "sess-self",
        route: "/claude/v1/messages",
        model: "claude-opus-4-6",
        status: null,
        outcome: "active",
        usage: { input: 100, cacheRead: 400, cacheWrite: 0, output: 50 },
        estimated: true,
        cost: 0.12,
        costFlags: 1,
        isSelf: true,
      },
      {
        id: 2,
        startedAt: nowMs - 30_000,
        endedAt: nowMs - 20_000,
        client: "Other Client",
        accountId: "acct-b",
        poolId: null,
        sessionId: "sess-other",
        route: "/codex/responses",
        model: "gpt-5.4",
        status: 200,
        outcome: "ok",
        usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 100 },
        estimated: false,
        cost: 0.05,
        costFlags: 0,
        isSelf: false,
      },
    ],
    sessions: [
      {
        sessionId: "sess-self",
        client: "Yep Anywhere",
        accountIds: ["acct-a"],
        model: "claude-opus-4-6",
        firstAt: nowMs - 60_000,
        lastAt: nowMs - 5_000,
        requests: 4,
        errors: 0,
        usage: { input: 500, cacheRead: 1500, cacheWrite: 0, output: 200 },
        estimated: false,
        cost: { cost: 1.5, low: 1.5, requests: 4, unpriced: 0, estimated: 0 },
        isSelf: true,
      },
      {
        sessionId: "sess-other",
        client: "Other Client",
        accountIds: ["acct-b"],
        model: "gpt-5.4",
        firstAt: nowMs - 120_000,
        lastAt: nowMs - 25_000,
        requests: 2,
        errors: 0,
        usage: { input: 300, cacheRead: 0, cacheWrite: 0, output: 80 },
        estimated: false,
        cost: { cost: 0.4, low: 0.4, requests: 2, unpriced: 0, estimated: 0 },
        isSelf: false,
      },
    ],
    activity: {
      bucketMs: 60_000,
      accounts: {
        "acct-a": [10, 40, 25],
        "acct-b": [5, 15, 0],
      },
    },
    cost: { total: 1.9, estimated: true, unpriced: 0 },
    ...overrides,
  };
}

const ROUTER_LOCAL: AgentAuthRouterRecovery = {
  id: "conn-local",
  routerId: "router-local",
  label: "Local Router",
  state: "connected",
  isDefault: true,
  checkedAt: "2026-12-18T10:00:00.000Z",
  reachable: true,
  pendingCancellations: 0,
  accounts: [],
};

const ROUTER_HOSTED: AgentAuthRouterRecovery = {
  id: "conn-hosted",
  routerId: "router-hosted",
  label: "Hosted Router",
  state: "connected",
  connectionKind: "hosted",
  host: "aar.example.com",
  isDefault: false,
  checkedAt: "2026-12-18T10:00:00.000Z",
  reachable: true,
  pendingCancellations: 0,
  accounts: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  invalidateLocalStorageValues();
  setVisibilityState("visible");
  fixture.username = null;
  fixture.capabilities = [
    "agent-auth-router",
    "agent-auth-router-recovery",
    "agent-auth-router-pools",
    "agent-auth-router-multi",
    "agent-auth-router-dashboard",
  ];
  fixture.streamCalls = [];
  fixture.api.routerConnectionsRecovery.mockResolvedValue({
    routers: [ROUTER_LOCAL, ROUTER_HOSTED],
    defaultRouterId: "router-local",
    defaultPairingName: "Yep Anywhere",
  });
  fixture.dashboardApi.streamRouterDashboard.mockImplementation(
    (
      connectionId: string,
      range: string,
      handlers: RouterDashboardStreamHandlers,
      signal: AbortSignal,
    ) =>
      new Promise<RouterDashboardStreamExit>((resolve) => {
        const call: StreamCall = {
          connectionId,
          range,
          handlers,
          signal,
          resolve,
        };
        fixture.streamCalls.push(call);
        signal.addEventListener("abort", () => resolve({ kind: "aborted" }), {
          once: true,
        });
      }),
  );
});

afterEach(cleanup);

describe("quotaUtils pure calculations", () => {
  it("computes elapsed pace percentage and semantic pace levels accurately", () => {
    const now = Date.parse("2026-12-18T12:00:00.000Z");
    // 5-hour window resetting in 2 hours -> 3h / 5h = 60% elapsed.
    const resetsAt = new Date(now + 2 * 3_600_000).toISOString();
    expect(elapsedPercent({ windowMinutes: 300, resetsAt }, now)).toBeCloseTo(
      60,
      5,
    );
    expect(quotaLabel({ bucket: "five_hour", windowMinutes: 300 })).toBe("5h");
    expect(quotaLabel({ bucket: "seven_day", windowMinutes: 10080 })).toBe(
      "7d all",
    );
    expect(
      quotaLabel({ bucket: "seven_day_fable", windowMinutes: 10080 }),
    ).toBe("7d Fable");
    expect(quotaLabel({ bucket: "codex:primary", windowMinutes: 300 })).toBe(
      "5h",
    );
    expect(quotaPaceLevel(40, 60, false)).toBe("normal");
    // Burning notably ahead of pace (65% used at 40% elapsed) -> warning.
    expect(quotaPaceLevel(65, 40, false)).toBe("warning");
    expect(quotaPaceLevel(82, 85, false)).toBe("warning");
    expect(quotaPaceLevel(96, 50, false)).toBe("critical");
  });

  it("groups unused limit resets by urgency bucket", () => {
    const now = Date.parse("2026-12-18T12:00:00.000Z");
    const overview = makeOverview(now);
    const groups = groupAccountResets(overview.accounts, now);
    expect(groups.map((g) => g.urgency)).toEqual(["day", "week"]);
    expect(groups[0]?.totalCount).toBe(1);
    expect(groups[1]?.totalCount).toBe(1);
  });
});

describe("RouterDashboardPage", () => {
  it("renders unavailable notice with zero router API calls when server lacks agent-auth-router", async () => {
    fixture.capabilities = [];
    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );
    await screen.findByText(english.routerDashUnavailable);
    expect(fixture.api.routerConnectionsRecovery).not.toHaveBeenCalled();
    expect(fixture.api.routerConnectionOverview).not.toHaveBeenCalled();
    expect(fixture.dashboardApi.fetchRouterDashboard).not.toHaveBeenCalled();
    expect(fixture.dashboardApi.streamRouterDashboard).not.toHaveBeenCalled();
  });

  it("sends zero /dashboard or /dashboard/stream requests when server lacks agent-auth-router-dashboard and still renders quotas, pace, and resets", async () => {
    const now = Date.now();
    fixture.capabilities = [
      "agent-auth-router",
      "agent-auth-router-recovery",
      "agent-auth-router-pools",
      "agent-auth-router-multi",
    ];
    fixture.api.routerConnectionOverview.mockResolvedValue(makeOverview(now));

    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );

    expect(await screen.findAllByText("Work Claude")).toBeTruthy();
    expect(screen.getAllByTestId("pace-mark-five_hour").length).toBeGreaterThan(
      0,
    );
    expect(
      screen.getByText(english.routerDashResetsExpiringToday),
    ).toBeTruthy();
    expect(screen.getByText(english.routerDashResetsThisWeek)).toBeTruthy();
    expect(screen.queryByTestId("router-dashboard-kpi-strip")).toBeNull();
    expect(fixture.dashboardApi.fetchRouterDashboard).not.toHaveBeenCalled();
    expect(fixture.dashboardApi.streamRouterDashboard).not.toHaveBeenCalled();
    expect(fixture.api.routerConnectionOverview).toHaveBeenCalledWith(
      "conn-local",
      {},
    );
  });

  it("switches multi-router tabs, aborts the previous stream, and filters Recent Activity by All clients | This server", async () => {
    const now = Date.now();
    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fixture.streamCalls).toHaveLength(1));
    const firstStream = fixture.streamCalls[0]!;
    expect(firstStream.connectionId).toBe("conn-local");

    await act(async () => {
      firstStream.handlers.onSnapshot(makeSnapshot(now));
    });

    // Both self and other client sessions are shown under "All clients".
    expect(
      screen.getAllByText(/Yep Anywhere → Work Claude/).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/Other Client → Personal Codex/).length,
    ).toBeGreaterThan(0);

    // Switch scope to "This server" -> filters out non-self sessions.
    fireEvent.click(
      screen.getByRole("radio", { name: english.routerDashScopeThisServer }),
    );
    expect(screen.queryByText(/Other Client → Personal Codex/)).toBeNull();
    expect(
      screen.getAllByText(/Yep Anywhere → Work Claude/).length,
    ).toBeGreaterThan(0);

    // Switch to Hosted Router tab -> previous stream aborts immediately and new stream opens.
    fireEvent.click(screen.getByRole("tab", { name: "Hosted Router" }));
    await waitFor(() => expect(fixture.streamCalls).toHaveLength(2));
    expect(firstStream.signal.aborted).toBe(true);
    expect(fixture.streamCalls[1]?.connectionId).toBe("conn-hosted");
  });

  it("tears down SSE stream immediately when the tab becomes hidden and reconnects when visible", async () => {
    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fixture.streamCalls).toHaveLength(1));
    const first = fixture.streamCalls[0]!;
    expect(first.signal.aborted).toBe(false);

    await act(async () => {
      setVisibilityState("hidden");
    });
    expect(first.signal.aborted).toBe(true);

    await act(async () => {
      setVisibilityState("visible");
    });
    await waitFor(() => expect(fixture.streamCalls).toHaveLength(2));
    expect(fixture.streamCalls[1]?.signal.aborted).toBe(false);
  });

  it("gates RouterSidebarSetting to owners on servers with agent-auth-router", () => {
    fixture.username = "limited-user";
    const { rerender } = render(<RouterSidebarSetting />);
    expect(
      screen.queryByRole("switch", {
        name: english.appearanceRouterSidebarTitle,
      }),
    ).toBeNull();

    fixture.username = null;
    rerender(<RouterSidebarSetting />);
    const sw = screen.getByRole("switch", {
      name: english.appearanceRouterSidebarTitle,
    }) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    fireEvent.click(sw);
    expect(localStorage.getItem(UI_KEYS.routerDashboardSidebarEnabled)).toBe(
      "true",
    );
  });

  it("ignores late refresh responses from router A after switching to router B", async () => {
    const now = Date.now();
    const localSnapshot = makeSnapshot(now);
    const hostedOverview = makeOverview(now);
    hostedOverview.accounts = [
      {
        ...hostedOverview.accounts[0]!,
        id: "hosted-acct",
        displayName: "Hosted Only Account",
      },
    ];
    const hostedSnapshot = makeSnapshot(now, { overview: hostedOverview });

    let resolveSlowRefresh!: (overview: AgentAuthRouterOverview) => void;
    fixture.api.routerConnectionRefreshOverview.mockImplementationOnce(
      () =>
        new Promise<AgentAuthRouterOverview>((resolve) => {
          resolveSlowRefresh = resolve;
        }),
    );

    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fixture.streamCalls).toHaveLength(1));
    await act(async () => {
      fixture.streamCalls[0]!.handlers.onSnapshot(localSnapshot);
    });

    // Start a slow refresh on router A ("conn-local").
    const refreshButtons = screen.getAllByRole("button", {
      name: "Refresh usage for Work Claude",
    });
    fireEvent.click(refreshButtons[0]!);
    expect(fixture.api.routerConnectionRefreshOverview).toHaveBeenCalledWith(
      "conn-local",
      { accountId: "acct-a" },
    );

    // Switch to router B ("conn-hosted") before router A's refresh resolves.
    fireEvent.click(screen.getByRole("tab", { name: "Hosted Router" }));
    await waitFor(() => expect(fixture.streamCalls).toHaveLength(2));
    await act(async () => {
      fixture.streamCalls[1]!.handlers.onSnapshot(hostedSnapshot);
    });
    expect(screen.getAllByText("Hosted Only Account").length).toBeGreaterThan(
      0,
    );

    // Router A's slow refresh resolves late; router B's overview must stay intact.
    await act(async () => {
      resolveSlowRefresh(makeOverview(now + 10_000));
    });
    expect(screen.getAllByText("Hosted Only Account").length).toBeGreaterThan(
      0,
    );
    expect(screen.queryByText("Work Claude")).toBeNull();
  });

  it("stops retrying and displays revoked banner when the stream fails with code: revoked", async () => {
    vi.useFakeTimers();
    try {
      fixture.dashboardApi.streamRouterDashboard.mockRejectedValue(
        Object.assign(new Error("Router connection revoked"), {
          status: 409,
          code: "revoked",
        }),
      );
      render(
        <MemoryRouter>
          <RouterDashboardPage />
        </MemoryRouter>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText(english.routerDashStreamRevoked)).toBeTruthy();
      expect(fixture.dashboardApi.streamRouterDashboard).toHaveBeenCalledTimes(
        1,
      );

      // Advance well past reconnect backoff: zero retries should happen.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(fixture.dashboardApi.streamRouterDashboard).toHaveBeenCalledTimes(
        1,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("displays a newer manual refresh immediately even when live.quota holds an older reading", async () => {
    const now = Date.now();
    const snapshot = makeSnapshot(now);
    snapshot.live.quota = {
      "acct-a": [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          usedPercent: 88,
          remainingPercent: 12,
          resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
        },
      ],
    };
    snapshot.live.quotaAt = { "acct-a": now - 5_000 };

    const refreshedOverview = makeOverview(now);
    refreshedOverview.accounts[0]!.quota = {
      observedAt: new Date(now + 10_000).toISOString(),
      source: "probe",
    };
    refreshedOverview.accounts[0]!.windows = [
      {
        bucket: "five_hour",
        windowMinutes: 300,
        usedPercent: 15,
        remainingPercent: 85,
        resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
        scope: "all",
      },
    ];
    fixture.api.routerConnectionRefreshOverview.mockResolvedValueOnce(
      refreshedOverview,
    );

    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fixture.streamCalls).toHaveLength(1));
    await act(async () => {
      fixture.streamCalls[0]!.handlers.onSnapshot(snapshot);
    });
    expect(screen.getAllByText("88%").length).toBeGreaterThan(0);

    const refreshButtons = screen.getAllByRole("button", {
      name: "Refresh usage for Work Claude",
    });
    fireEvent.click(refreshButtons[0]!);
    await waitFor(() => {
      expect(screen.getAllByText("15%").length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("88%")).toBeNull();
  });

  it("excludes expired resets from the Limit Resets header count badge", async () => {
    const now = Date.now();
    const snapshot = makeSnapshot(now);
    snapshot.overview.accounts[0]!.quota!.limitResets = {
      observedAt: new Date(now).toISOString(),
      available: 3,
      resets: [
        {
          label: "Active reset",
          available: 1,
          total: 1,
          expiresAt: new Date(now + 6 * 3_600_000).toISOString(),
          usableNow: true,
        },
        {
          label: "Old expired reset",
          available: 2,
          total: 2,
          expiresAt: new Date(now - 3_600_000).toISOString(),
          usableNow: false,
        },
      ],
    };

    render(
      <MemoryRouter>
        <RouterDashboardPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fixture.streamCalls).toHaveLength(1));
    await act(async () => {
      fixture.streamCalls[0]!.handlers.onSnapshot(snapshot);
    });

    const resetsSection = screen.getByRole("region", {
      name: english.routerDashResetsHeading,
    });
    const heading = resetsSection.querySelector("h2")!;
    // Active count badge next to the heading counts only the 1 non-expired reset.
    expect(heading.parentElement?.textContent).toBe(
      `${english.routerDashResetsHeading}1`,
    );
  });
});
